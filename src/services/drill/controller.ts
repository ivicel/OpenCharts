/**
 * Drill controller: reveals one 5-minute bar at a time and runs a deliberately
 * pessimistic bar-level fill model on top of the existing paper engine.
 *
 * Fill model
 *   - A market order never fills on the bar that is already visible. It fills at
 *     the *next* bar's open, buying at the ask (open + 1 tick) or selling at the
 *     bid (open), so the spread is paid exactly once per side.
 *   - Stop-loss / take-profit are evaluated by walking the bar:
 *     open → adverse extreme → favourable extreme → close. A bar that touches
 *     both levels therefore books the loss, and a gap through a stop fills at
 *     the open rather than at the stop price.
 *   - Commission is charged round-turn by the engine when the position closes.
 */

import type { ClosedPosition, Order, Position } from "../schemas.ts";
import type { PlaceOrderArgs } from "../demo/engine.ts";
import { DRILL_DEFAULTS, type DrillResult, type DrillScenario } from "./types.ts";

export interface EnginePort {
  mark(symbol: string, price: number): void;
  placeOrder(input: PlaceOrderArgs): Order;
  closePositionAt(positionId: string, price: number, quantity?: number): { success: boolean };
  getPositions(): Position[];
  getClosedPositions(): ClosedPosition[];
}

export interface DrillDeps {
  engine: EnginePort;
  accountId: string;
  publishTick: (symbol: string, bid: number, ask: number, ts: number) => void;
  now?: () => number;
}

export type DrillStatus = "idle" | "active" | "finished";

/** Contract facts for the traded symbol, taken from the dataset manifest. */
export interface DrillInstrument {
  symbol: string;
  tickSize: number;
  contractSize: number;
}

export interface PendingAction {
  kind: "entry" | "exit";
  side: "BUY" | "SELL";
  quantity: number;
  takeProfit?: number;
  stopLoss?: number;
}

export interface OpenTrade {
  positionId: string;
  openedAt: string;
  side: "LONG" | "SHORT";
  quantity: number;
  entryPrice: number;
  entryTs: number;
  /** Index of the bar the entry filled on (used for bars-held stats). */
  entryBar: number;
  takeProfit: number | null;
  stopLoss: number | null;
  mfePoints: number;
  maePoints: number;
}

export interface DrillSessionState {
  status: DrillStatus;
  seed: number;
  symbol: string | null;
  scenario: DrillScenario | null;
  cursor: number;
  pending: PendingAction | null;
  trade: OpenTrade | null;
  result: DrillResult | null;
  /** Last revealed bar time (simulated clock). */
  clockTs: number | null;
  lastFillPrice: number | null;
  /** Human-readable reason for the most recent rejected action. */
  notice: string | null;
}

const EMPTY_STATE: DrillSessionState = {
  status: "idle",
  seed: 0,
  symbol: null,
  scenario: null,
  cursor: 0,
  pending: null,
  trade: null,
  result: null,
  clockTs: null,
  lastFillPrice: null,
  notice: null,
};

export class DrillSession {
  private state: DrillSessionState = { ...EMPTY_STATE };
  private listeners = new Set<(state: DrillSessionState) => void>();
  private closedBefore = new Set<string>();
  private symbol = "";
  private tickSize: number = DRILL_DEFAULTS.tickSize;
  private contractSize: number = DRILL_DEFAULTS.contractSize;
  private readonly engine: EnginePort;
  private readonly accountId: string;
  private readonly publishTick: DrillDeps["publishTick"];

  constructor(deps: DrillDeps) {
    this.engine = deps.engine;
    this.accountId = deps.accountId;
    this.publishTick = deps.publishTick;
  }

  getState(): DrillSessionState {
    return this.state;
  }

  subscribe(listener: (state: DrillSessionState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(patch: Partial<DrillSessionState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener(this.state);
  }

  /** Start a scenario: the anchor bar is visible, nothing after it is. */
  begin(scenario: DrillScenario, seed: number, instrument: DrillInstrument): void {
    this.closedBefore = new Set(this.engine.getClosedPositions().map((c) => c.id));
    this.symbol = instrument.symbol;
    this.tickSize = instrument.tickSize;
    this.contractSize = instrument.contractSize;
    const anchorBar = scenario.bars[scenario.anchor];
    this.state = {
      ...EMPTY_STATE,
      status: "active",
      seed,
      symbol: instrument.symbol,
      scenario,
      cursor: scenario.anchor,
      clockTs: anchorBar?.t ?? null,
    };
    if (anchorBar) {
      this.engine.mark(this.symbol, anchorBar.c);
      this.publishPrice(anchorBar.c, anchorBar.t);
    }
    this.emit();
  }

  /** Reveal the next bar (and settle anything queued on it). */
  next(): void {
    const scenario = this.state.scenario;
    if (this.state.status !== "active" || !scenario) return;
    const lastIndex = scenario.anchor + scenario.forwardBars;
    if (this.state.cursor >= lastIndex) {
      this.finish("timeout");
      return;
    }

    const cursor = this.state.cursor + 1;
    const bar = scenario.bars[cursor];
    if (!bar) {
      this.finish("timeout");
      return;
    }

    let pending = this.state.pending;
    let trade = this.state.trade;
    let lastFill: number | null = this.state.lastFillPrice;
    let notice: string | null = null;
    // Set when the trader's queued market exit fills on this bar: the trade is
    // already closed, so it must not take part in this bar's SL/TP walk.
    let exitedTrade: OpenTrade | null = null;

    if (pending?.kind === "entry") {
      const fill = this.fillPrice(pending.side, bar.o);
      const order = this.engine.placeOrder({
        accountId: this.accountId,
        symbol: this.symbol,
        side: pending.side,
        type: "MARKET",
        quantity: pending.quantity,
        price: fill,
        ...(pending.takeProfit != null ? { takeProfit: pending.takeProfit } : {}),
        ...(pending.stopLoss != null ? { stopLoss: pending.stopLoss } : {}),
      });
      const position = this.engine.getPositions().find((p) => p.symbolName === this.symbol);
      lastFill = fill;
      if (position) {
        trade = {
          positionId: position.id,
          openedAt: position.openedAt,
          side: position.side,
          quantity: position.quantity,
          entryPrice: order.avgFillPrice ?? fill,
          entryTs: bar.t,
          entryBar: cursor,
          takeProfit: position.takeProfit,
          stopLoss: position.stopLoss,
          mfePoints: 0,
          maePoints: 0,
        };
      }
      pending = null;
    } else if (pending?.kind === "exit" && trade) {
      const fill = this.fillPrice(pending.side, bar.o);
      this.engine.closePositionAt(trade.positionId, fill);
      lastFill = fill;
      pending = null;
      exitedTrade = trade;
      trade = null;
    }

    // Walk the bar: open → adverse → favourable → close.
    this.engine.mark(this.symbol, bar.o);
    if (trade) {
      // Stop/TP levels may have been edited from the positions table.
      const live = this.engine.getPositions().find((p) => p.id === trade?.positionId);
      if (live) trade = { ...trade, takeProfit: live.takeProfit, stopLoss: live.stopLoss };
      const adverse = trade.side === "LONG" ? bar.l : bar.h;
      const favourable = trade.side === "LONG" ? bar.h : bar.l;
      this.engine.mark(this.symbol, adverse);
      this.engine.mark(this.symbol, favourable);
      trade = {
        ...trade,
        mfePoints: Math.max(trade.mfePoints, this.excursion(trade, favourable)),
        maePoints: Math.min(trade.maePoints, this.excursion(trade, adverse)),
      };
    }
    this.engine.mark(this.symbol, bar.c);
    this.publishPrice(bar.c, bar.t);

    this.set({ cursor, pending, trade, lastFillPrice: lastFill, clockTs: bar.t, notice });

    if (exitedTrade) {
      this.finishClosed(exitedTrade, "manual");
      return;
    }
    if (trade && this.closedRecordFor(trade)) {
      this.finishClosed(trade, this.outcomeFor(trade));
      return;
    }
    if (cursor >= lastIndex) this.finish("timeout");
  }

  /** Queue a market entry for the next bar's open. */
  submitEntry(input: {
    side: "BUY" | "SELL";
    quantity: number;
    takeProfit?: number;
    stopLoss?: number;
  }): boolean {
    if (this.state.status !== "active") return false;
    if (this.state.trade || this.state.pending) {
      this.set({ notice: "已有持仓或待成交指令，先平仓再开新仓" });
      return false;
    }
    if (!(input.quantity > 0)) {
      this.set({ notice: "手数必须大于 0" });
      return false;
    }
    this.set({
      pending: {
        kind: "entry",
        side: input.side,
        quantity: input.quantity,
        ...(input.takeProfit != null ? { takeProfit: input.takeProfit } : {}),
        ...(input.stopLoss != null ? { stopLoss: input.stopLoss } : {}),
      },
      notice: "已挂单：下一根开盘成交（买价 +1 tick / 卖价）",
    });
    return true;
  }

  /** Queue a market exit for the next bar's open. */
  submitExit(): boolean {
    if (this.state.status !== "active" || !this.state.trade) return false;
    if (this.state.pending) return false;
    this.set({
      pending: {
        kind: "exit",
        side: this.state.trade.side === "LONG" ? "SELL" : "BUY",
        quantity: this.state.trade.quantity,
      },
      notice: "已挂平仓：下一根开盘成交",
    });
    return true;
  }

  /** Force-finish the drill (flat any open trade at the last close). */
  finish(reason: "timeout" | "manual" | "tp" | "sl" = "manual"): void {
    if (this.state.status !== "active") return;
    const scenario = this.state.scenario;
    let trade = this.state.trade;
    if (trade) {
      const lastBar = scenario ? scenario.bars[this.state.cursor] : undefined;
      const price = lastBar?.c ?? trade.entryPrice;
      if (this.engine.getPositions().some((position) => position.id === trade.positionId)) {
        this.engine.closePositionAt(trade.positionId, price);
      }
      this.finishClosed(trade, reason);
      return;
    }
    const result: DrillResult = {
      id: `drill-${Date.now()}`,
      seed: this.state.seed,
      contract: scenario?.contract ?? "",
      expiry: scenario?.expiry ?? "",
      sessionDay: scenario?.sessionDay ?? "",
      anchorTs: scenario?.bars[scenario.anchor]?.t ?? 0,
      entryTs: null,
      exitTs: null,
      side: null,
      quantity: 0,
      entryPrice: null,
      exitPrice: null,
      grossPnl: 0,
      commission: 0,
      netPnl: 0,
      barsHeld: 0,
      mfePoints: 0,
      maePoints: 0,
      outcome: "none",
      finishedAt: new Date().toISOString(),
    };
    this.set({ status: "finished", pending: null, result });
  }

  /** Leave drill mode: flat any open trade, then drop the scenario. */
  clear(): void {
    if (this.state.status === "active" && this.state.trade) this.finish("manual");
    this.state = { ...EMPTY_STATE };
    this.emit();
  }

  /**
   * Book the result for a trade that is already closed in the engine (stop,
   * target, queued exit) or that we just flattened.
   */
  private finishClosed(trade: OpenTrade, reason: "timeout" | "manual" | "tp" | "sl"): void {
    if (this.state.status !== "active") return;
    const lastBar = this.state.scenario?.bars[this.state.cursor];
    const result = this.buildResult(
      trade,
      this.closedRecordFor(trade),
      reason,
      lastBar?.c ?? trade.entryPrice,
    );
    this.set({ status: "finished", trade: null, pending: null, result });
  }

  private buildResult(
    trade: OpenTrade,
    closed: ClosedPosition | null,
    reason: "timeout" | "manual" | "tp" | "sl",
    fallbackExit: number,
  ): DrillResult {
    const scenario = this.state.scenario;
    const exitPrice = closed?.exitPrice ?? fallbackExit;
    const gross = closed?.realizedPnl ?? this.grossPnl(trade, exitPrice);
    const commission = closed?.commission ?? commissionFor(trade.quantity);
    return {
      id: `drill-${Date.now()}`,
      seed: this.state.seed,
      contract: scenario?.contract ?? "",
      expiry: scenario?.expiry ?? "",
      sessionDay: scenario?.sessionDay ?? "",
      anchorTs: scenario?.bars[scenario.anchor]?.t ?? 0,
      entryTs: trade.entryTs,
      exitTs: this.state.clockTs,
      side: trade.side,
      quantity: trade.quantity,
      entryPrice: trade.entryPrice,
      exitPrice,
      grossPnl: gross,
      commission,
      netPnl: gross - commission,
      barsHeld: Math.max(0, this.state.cursor - trade.entryBar),
      mfePoints: trade.mfePoints,
      maePoints: trade.maePoints,
      outcome: reason,
      finishedAt: new Date().toISOString(),
    };
  }

  /** Which label to book when the engine closed the trade inside a bar walk. */
  private outcomeFor(trade: OpenTrade): "tp" | "sl" | "manual" {
    const closed = this.closedRecordFor(trade);
    if (!closed) return "manual";
    const { takeProfit, stopLoss } = trade;
    if (takeProfit != null) {
      if (trade.side === "LONG" ? closed.exitPrice >= takeProfit : closed.exitPrice <= takeProfit) {
        return "tp";
      }
    }
    if (stopLoss != null) {
      if (trade.side === "LONG" ? closed.exitPrice <= stopLoss : closed.exitPrice >= stopLoss) {
        return "sl";
      }
    }
    return "manual";
  }

  private closedRecordFor(trade: OpenTrade): ClosedPosition | null {
    for (const closed of this.engine.getClosedPositions()) {
      if (this.closedBefore.has(closed.id)) continue;
      if (closed.symbolName !== this.symbol) continue;
      if (closed.openedAt !== trade.openedAt) continue;
      return closed;
    }
    return null;
  }

  private excursion(trade: OpenTrade, price: number): number {
    return trade.side === "LONG" ? price - trade.entryPrice : trade.entryPrice - price;
  }

  private grossPnl(trade: OpenTrade, exitPrice: number): number {
    const direction = trade.side === "LONG" ? 1 : -1;
    return (exitPrice - trade.entryPrice) * trade.quantity * this.contractSize * direction;
  }

  /** Buy at the ask, sell at the bid. */
  private fillPrice(side: "BUY" | "SELL", rawPrice: number): number {
    return side === "BUY" ? rawPrice + this.tickSize : rawPrice;
  }

  private publishPrice(mid: number, ts: number): void {
    this.publishTick(this.symbol, mid, mid + this.tickSize, ts);
  }

  private emit(): void {
    for (const listener of this.listeners) listener(this.state);
  }
}

function commissionFor(quantity: number): number {
  return DRILL_DEFAULTS.commissionPerSide * quantity * 2;
}
