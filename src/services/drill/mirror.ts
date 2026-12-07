/**
 * Maps the ibkr training simulator's account state onto the terminal's trading
 * shapes (Position, Order, Fill, ClosedPosition) and onto the drill session and
 * history types. Pure functions: no fetching and no store access.
 */

import type { SimulationSnapshot } from "../demo/engine.ts";
import type { ClosedPosition, Fill, Order, Position } from "../schemas.ts";
import type { SimAccountState, SimBar, SimFill, SimOrder, SimPosition, SimTrade } from "./simClient.ts";
import type {
  DrillBar,
  DrillOutcome,
  DrillResult,
  DrillScenario,
  DrillSessionState,
  DrillTradeEvent,
} from "./types.ts";

const OUTCOMES: Record<SimTrade["exitReason"], DrillOutcome> = {
  TAKE_PROFIT: "tp",
  STOP_LOSS: "sl",
  MANUAL: "manual",
  TIMEOUT: "timeout",
};

function iso(time: number): string {
  return new Date(time).toISOString();
}

function drillBar(bar: SimBar): DrillBar {
  return { t: bar.time, o: bar.open, h: bar.high, l: bar.low, c: bar.close, v: bar.volume };
}

function toPosition(position: SimPosition, state: SimAccountState, symbol: string): Position {
  return {
    id: position.id,
    accountId: state.id,
    symbolName: symbol,
    side: position.side,
    quantity: position.quantity,
    entryPrice: position.entryPrice,
    currentPrice: position.currentPrice,
    unrealizedPnl: position.unrealizedPnl,
    margin: position.margin,
    contractSize: state.config.contractSize,
    openedAt: iso(position.entryTime),
    takeProfit: position.takeProfit,
    stopLoss: position.stopLoss,
  };
}

export function toOrder(order: SimOrder, state: SimAccountState, symbol: string): Order {
  return {
    id: order.id,
    accountId: state.id,
    symbolName: symbol,
    side: order.side,
    type: order.orderType,
    quantity: order.quantity,
    price: order.limitPrice,
    stopPrice: order.stopPrice,
    takeProfit: order.takeProfit,
    stopLoss: order.stopLoss,
    status: order.status,
    filledQuantity: order.filledQuantity,
    avgFillPrice: order.avgFillPrice,
    comment: order.rejectReason ?? (order.reduceOnly ? "position close" : null),
    createdAt: iso(order.createdTime),
    updatedAt: iso(order.filledTime ?? order.createdTime),
  };
}

function toFill(fill: SimFill, state: SimAccountState, symbol: string): Fill {
  return {
    id: fill.id,
    orderId: fill.orderId ?? fill.positionId ?? fill.id,
    accountId: state.id,
    symbolName: symbol,
    side: fill.side,
    quantity: fill.quantity,
    price: fill.price,
    commission: fill.commission,
    realizedPnl: fill.reason === "ENTRY" ? null : fill.realizedPnl,
    createdAt: iso(fill.time),
  };
}

function toClosedPosition(trade: SimTrade, state: SimAccountState, symbol: string): ClosedPosition {
  return {
    id: trade.id,
    accountId: state.id,
    symbolName: symbol,
    side: trade.side,
    quantity: trade.quantity,
    entryPrice: trade.entryPrice,
    exitPrice: trade.exitPrice,
    realizedPnl: trade.grossPnl,
    commission: trade.commission,
    swap: 0,
    openedAt: iso(trade.entryTime),
    closedAt: iso(trade.exitTime),
    isPartialClose: state.positions.some((position) => position.id === trade.positionId),
  };
}

function toTradeEvent(fill: SimFill, symbol: string): DrillTradeEvent {
  return {
    id: fill.id,
    type: "entry",
    timestamp: iso(fill.time),
    symbolName: symbol,
    side: fill.side,
    price: fill.price,
    pnl: fill.reason === "ENTRY" ? null : fill.realizedPnl,
  };
}

export function toSimulationSnapshot(state: SimAccountState, symbol: string): SimulationSnapshot {
  return {
    symbol,
    balance: state.balance,
    equity: state.equity,
    margin: state.marginUsed,
    freeMargin: state.freeMargin,
    lastPrice: state.currentBar?.close ?? 0,
    positions: state.positions.map((position) => toPosition(position, state, symbol)),
    orders: [...state.orders].reverse().map((order) => toOrder(order, state, symbol)),
    closed: [...state.trades].reverse().map((trade) => toClosedPosition(trade, state, symbol)),
    fills: [...state.fills].reverse().map((fill) => toFill(fill, state, symbol)),
  };
}

export function toDrillResult(trade: SimTrade, state: SimAccountState): DrillResult {
  return {
    id: `${state.id}:${trade.id}`,
    seed: state.seed,
    contract: trade.contract,
    expiry: state.expiry,
    sessionDay: state.sessionDay,
    anchorTs: state.bars.find((bar) => bar.index === state.anchorIndex)?.time ?? 0,
    entryTs: trade.entryTime,
    exitTs: trade.exitTime,
    side: trade.side,
    quantity: trade.quantity,
    entryPrice: trade.entryPrice,
    exitPrice: trade.exitPrice,
    grossPnl: trade.grossPnl,
    commission: trade.commission,
    netPnl: trade.netPnl,
    barsHeld: trade.barsHeld,
    mfePoints: trade.mfePoints,
    maePoints: trade.maePoints,
    outcome: OUTCOMES[trade.exitReason],
    finishedAt: iso(trade.exitTime),
  };
}

export function toSessionState(state: SimAccountState, symbol: string): DrillSessionState {
  const bars = state.bars.map(drillBar);
  const scenario: DrillScenario = {
    contract: state.contract,
    expiry: state.expiry,
    sessionDay: state.sessionDay,
    bars,
    anchor: state.anchorIndex - state.contextStart,
    forwardBars: state.endIndex - state.anchorIndex,
  };
  const lastTrade = state.trades[state.trades.length - 1];
  return {
    status: state.status === "FINISHED" ? "finished" : "active",
    seed: state.seed,
    symbol,
    scenario,
    cursor: bars.length - 1,
    positionCount: state.positions.length,
    netQuantity: state.positions.reduce(
      (sum, position) => sum + (position.side === "LONG" ? position.quantity : -position.quantity),
      0,
    ),
    pendingOrderCount: state.orders.filter((order) => order.status === "PENDING").length,
    tradeEvents: state.fills.map((fill) => toTradeEvent(fill, symbol)),
    result: lastTrade ? toDrillResult(lastTrade, state) : null,
  };
}

