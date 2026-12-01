import { describe, it, expect } from "vitest";
import { DrillSession, type EnginePort } from "@/services/drill/controller";
import type { ClosedPosition, Order, Position } from "@/services/schemas";
import type { PlaceOrderArgs } from "@/services/demo/engine";
import type { DrillBar, DrillScenario } from "@/services/drill/types";

/**
 * Minimal stand-in for the paper engine that mirrors its fill rules:
 * a position closes as soon as the marked price crosses its SL/TP, at that price.
 */
class FakeEngine implements EnginePort {
  price = 0;
  positions: Position[] = [];
  closed: ClosedPosition[] = [];

  mark(symbol: string, price: number): void {
    this.price = price;
    for (const position of [...this.positions]) {
      if (position.symbolName !== symbol) continue;
      const hitTp =
        position.takeProfit != null &&
        (position.side === "LONG" ? price >= position.takeProfit : price <= position.takeProfit);
      const hitSl =
        position.stopLoss != null &&
        (position.side === "LONG" ? price <= position.stopLoss : price >= position.stopLoss);
      if (hitTp || hitSl) this.closePositionAt(position.id, price);
    }
  }

  placeOrder(input: PlaceOrderArgs): Order {
    const price = input.price ?? this.price;
    const now = new Date().toISOString();
    const position = {
      id: `pos-${this.positions.length + 1}`,
      accountId: "acc",
      symbolName: input.symbol,
      side: input.side === "BUY" ? "LONG" : "SHORT",
      quantity: input.quantity,
      entryPrice: price,
      currentPrice: price,
      unrealizedPnl: 0,
      margin: 0,
      openedAt: now,
      takeProfit: input.takeProfit ?? null,
      stopLoss: input.stopLoss ?? null,
    } as Position;
    this.positions.push(position);
    return {
      id: `order-${position.id}`,
      accountId: "acc",
      symbolName: input.symbol,
      side: input.side === "BUY" ? "BUY" : "SELL",
      type: "MARKET",
      quantity: input.quantity,
      price,
      stopPrice: null,
      takeProfit: input.takeProfit ?? null,
      stopLoss: input.stopLoss ?? null,
      status: "FILLED",
      filledQuantity: input.quantity,
      avgFillPrice: price,
      comment: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  closePositionAt(positionId: string, price: number, quantity?: number): { success: boolean } {
    const index = this.positions.findIndex((p) => p.id === positionId);
    if (index < 0) return { success: false };
    const position = this.positions[index]!;
    const qty = quantity && quantity < position.quantity ? quantity : position.quantity;
    const direction = position.side === "LONG" ? 1 : -1;
    const realized = (price - position.entryPrice) * qty * 50 * direction;
    const commission = 2.5 * qty * 2;
    this.closed.unshift({
      id: `closed-${this.closed.length + 1}`,
      accountId: "acc",
      symbolName: position.symbolName,
      side: position.side,
      quantity: qty,
      entryPrice: position.entryPrice,
      exitPrice: price,
      realizedPnl: realized,
      commission,
      swap: 0,
      openedAt: position.openedAt,
      closedAt: new Date().toISOString(),
      isPartialClose: qty < position.quantity,
    });
    if (qty >= position.quantity) this.positions.splice(index, 1);
    else position.quantity -= qty;
    return { success: true };
  }

  getPositions(): Position[] {
    return this.positions.map((p) => ({ ...p }));
  }

  getClosedPositions(): ClosedPosition[] {
    return this.closed.map((c) => ({ ...c }));
  }
}

const T0 = Date.UTC(2024, 10, 15, 15, 0, 0); // 10:00 ET

function bar(offset: number, o: number, h: number, l: number, c: number, v = 100): DrillBar {
  return { t: T0 + offset * 300_000, o, h, l, c, v };
}

const ES_INSTRUMENT = { symbol: "ES", tickSize: 0.25, contractSize: 50 };

class TestDrillSession extends DrillSession {
  override begin(scenario: DrillScenario, seed: number): void {
    super.begin(scenario, seed, ES_INSTRUMENT);
  }
}

function scenario(bars: DrillBar[], anchor = 0, forwardBars = bars.length - 1 - anchor): DrillScenario {
  return {
    contract: "ESZ4",
    expiry: "2024-12-20",
    sessionDay: "2024-11-15",
    bars,
    anchor,
    forwardBars,
  };
}

function makeSession(engine: FakeEngine): TestDrillSession {
  return new TestDrillSession({
    engine,
    accountId: "acc",
    publishTick: () => undefined,
  });
}

describe("drill fill model", () => {
  it("fills a market buy at the next bar's open plus one tick", () => {
    const engine = new FakeEngine();
    const session = makeSession(engine);
    session.begin(
      scenario([
        bar(0, 5_000, 5_001, 4_999, 5_000),
        bar(1, 5_001, 5_003, 4_999, 5_002),
        bar(2, 5_002, 5_004, 5_001, 5_003),
      ]),
      7,
    );

    expect(session.submitEntry({ side: "BUY", quantity: 1 })).toBe(true);
    session.next();

    expect(session.getState().trade?.entryPrice).toBe(5_001.25);
    expect(session.getState().trade?.quantity).toBe(1);
    expect(session.getState().pending).toBeNull();
  });

  it("fills a market sell at the next bar's open (bid)", () => {
    const engine = new FakeEngine();
    const session = makeSession(engine);
    session.begin(
      scenario([
        bar(0, 5_000, 5_001, 4_999, 5_000),
        bar(1, 5_002, 5_004, 5_000, 5_003),
        bar(2, 5_003, 5_005, 5_002, 5_004),
      ]),
      1,
    );
    session.submitEntry({ side: "SELL", quantity: 2 });
    session.next();
    expect(session.getState().trade?.entryPrice).toBe(5_002);
  });

  it("refuses a second entry while one is working", () => {
    const engine = new FakeEngine();
    const session = makeSession(engine);
    session.begin(
      scenario([
        bar(0, 5_000, 5_001, 4_999, 5_000),
        bar(1, 5_001, 5_002, 5_000, 5_001),
        bar(2, 5_002, 5_003, 5_001, 5_002),
      ]),
      1,
    );
    expect(session.submitEntry({ side: "BUY", quantity: 1 })).toBe(true);
    expect(session.submitEntry({ side: "BUY", quantity: 1 })).toBe(false);
  });
});

describe("drill stop handling", () => {
  it("books the stop, not the take-profit, when a bar touches both", () => {
    const engine = new FakeEngine();
    const session = makeSession(engine);
    session.begin(
      scenario([
        bar(0, 5_000, 5_001, 4_999, 5_000),
        bar(1, 5_000, 5_002, 4_999, 5_001),
        bar(2, 5_001, 5_012, 4_990, 5_000), // touches TP 5010 and SL 4995
      ]),
      0,
    );
    session.submitEntry({ side: "BUY", quantity: 1, takeProfit: 5_010, stopLoss: 4_995 });
    session.next(); // fill at 5000 + 0.25
    session.next(); // the ambiguous bar

    const state = session.getState();
    expect(state.result?.outcome).toBe("sl");
    expect(state.result?.exitPrice).toBe(4_990);
    expect(state.result?.netPnl).toBeLessThan(0);
  });

  it("books the take-profit when only that level is reached", () => {
    const engine = new FakeEngine();
    const session = makeSession(engine);
    session.begin(
      scenario([
        bar(0, 5_000, 5_001, 4_999, 5_000),
        bar(1, 5_000, 5_002, 4_999, 5_001),
        bar(2, 5_001, 5_013, 5_000, 5_012),
      ]),
      0,
    );
    session.submitEntry({ side: "BUY", quantity: 1, takeProfit: 5_012, stopLoss: 4_990 });
    session.next();
    session.next();

    const result = session.getState().result;
    expect(result?.outcome).toBe("tp");
    expect(result?.exitPrice).toBe(5_013);
    expect(result?.grossPnl).toBeCloseTo((5_013 - 5_000.25) * 50, 5);
    expect(result?.commission).toBeCloseTo(5, 5);
    expect(result?.netPnl).toBeCloseTo((5_013 - 5_000.25) * 50 - 5, 5);
  });

  it("fills a gap through the stop at the open", () => {
    const engine = new FakeEngine();
    const session = makeSession(engine);
    session.begin(
      scenario([
        bar(0, 5_000, 5_001, 4_999, 5_000),
        bar(1, 5_000, 5_002, 4_999, 5_001),
        bar(2, 4_960, 4_965, 4_950, 4_955), // opens far below the stop
      ]),
      0,
    );
    session.submitEntry({ side: "BUY", quantity: 1, stopLoss: 4_990 });
    session.next();
    session.next();

    expect(session.getState().result?.outcome).toBe("sl");
    expect(session.getState().result?.exitPrice).toBe(4_960);
  });
});

describe("drill lifecycle", () => {
  it("closes a queued exit at the next bar's open", () => {
    const engine = new FakeEngine();
    const session = makeSession(engine);
    session.begin(
      scenario([
        bar(0, 5_000, 5_001, 4_999, 5_000),
        bar(1, 5_000, 5_002, 4_999, 5_001),
        bar(2, 5_010, 5_012, 5_008, 5_011),
      ]),
      0,
    );
    session.submitEntry({ side: "BUY", quantity: 1 });
    session.next();
    expect(session.submitExit()).toBe(true);
    session.next();

    const result = session.getState().result;
    expect(result?.outcome).toBe("manual");
    expect(result?.exitPrice).toBe(5_010);
    expect(result?.netPnl).toBeCloseTo((5_010 - 5_000.25) * 50 - 5, 5);
    expect(session.getState().trade).toBeNull();
  });

  it("times out at the last forward bar and closes at the close", () => {
    const engine = new FakeEngine();
    const session = makeSession(engine);
    session.begin(
      scenario([
        bar(0, 5_000, 5_001, 4_999, 5_000),
        bar(1, 5_000, 5_002, 4_999, 5_001),
        bar(2, 5_001, 5_003, 5_000, 5_002),
      ]),
      0,
    );
    session.submitEntry({ side: "BUY", quantity: 1 });
    session.next();
    session.next();

    const state = session.getState();
    expect(state.status).toBe("finished");
    expect(state.result?.outcome).toBe("timeout");
    expect(state.result?.exitPrice).toBe(5_002);
    expect(state.result?.barsHeld).toBe(1);
  });

  it("records an empty run when no trade was taken", () => {
    const engine = new FakeEngine();
    const session = makeSession(engine);
    session.begin(scenario([bar(0, 5_000, 5_001, 4_999, 5_000), bar(1, 5_001, 5_002, 5_000, 5_001)]), 0);
    session.next();
    session.next();

    const result = session.getState().result;
    expect(result?.outcome).toBe("none");
    expect(result?.side).toBeNull();
    expect(result?.netPnl).toBe(0);
  });

  it("never reveals bars beyond the anchor + forwardBars window", () => {
    const engine = new FakeEngine();
    const session = makeSession(engine);
    const bars = [bar(0, 5_000, 5_001, 4_999, 5_000), bar(1, 5_001, 5_002, 5_000, 5_001), bar(2, 5_002, 5_003, 5_001, 5_002)];
    session.begin(scenario(bars, 0, 2), 1);
    session.next();
    session.next();
    session.next(); // already finished — must be a no-op
    expect(session.getState().cursor).toBe(2);
    expect(session.getState().status).toBe("finished");
  });
});
