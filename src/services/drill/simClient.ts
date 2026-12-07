/**
 * Client for the ibkr training simulator (`/api/sim`). The server owns the bar
 * cursor, fills, stops and the ledger; the browser only sends intents and
 * mirrors the account state it gets back.
 */

import { apiBaseUrl } from "./dataset.ts";

export type SimSide = "BUY" | "SELL";
export type SimOrderType = "MARKET" | "LIMIT" | "STOP";

export interface SimBar {
  index: number;
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface SimConfig {
  startingBalance: number;
  marginPercent: number;
  commissionPerSide: number;
  contractSize: number;
  tickSize: number;
}

export interface SimPosition {
  id: string;
  side: "LONG" | "SHORT";
  quantity: number;
  entryPrice: number;
  currentPrice: number;
  entryTime: number;
  takeProfit: number | null;
  stopLoss: number | null;
  margin: number;
  entryCommission: number;
  unrealizedPnl: number;
  mfePoints: number;
  maePoints: number;
}

export interface SimOrder {
  id: string;
  clientOrderId: string;
  side: SimSide;
  orderType: SimOrderType;
  quantity: number;
  limitPrice: number | null;
  stopPrice: number | null;
  takeProfit: number | null;
  stopLoss: number | null;
  status: "PENDING" | "FILLED" | "CANCELED" | "REJECTED";
  reduceOnly: boolean;
  positionId: string | null;
  createdTime: number;
  filledQuantity: number;
  avgFillPrice: number | null;
  filledTime: number | null;
  rejectReason: string | null;
}

export interface SimFill {
  id: string;
  orderId: string | null;
  positionId: string | null;
  time: number;
  side: SimSide;
  quantity: number;
  price: number;
  commission: number;
  realizedPnl: number;
  reason: "ENTRY" | "EXIT" | "TAKE_PROFIT" | "STOP_LOSS" | "MANUAL" | "TIMEOUT";
}

export interface SimTrade {
  id: string;
  positionId: string;
  contract: string;
  side: "LONG" | "SHORT";
  quantity: number;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  grossPnl: number;
  commission: number;
  netPnl: number;
  exitReason: "TAKE_PROFIT" | "STOP_LOSS" | "MANUAL" | "TIMEOUT";
  barsHeld: number;
  mfePoints: number;
  maePoints: number;
}

export interface SimAccountState {
  id: string;
  status: "ACTIVE" | "FINISHED";
  dataset: string;
  symbol: string;
  dataSource: string;
  contract: string;
  expiry: string;
  sessionDay: string;
  seed: number;
  anchorIndex: number;
  contextStart: number;
  cursor: number;
  endIndex: number;
  startingBalance: number;
  balance: number;
  equity: number;
  marginUsed: number;
  freeMargin: number;
  config: SimConfig;
  positions: SimPosition[];
  /** Legacy ibkr builds returned one `position` field. Keep it optional while services restart. */
  position?: SimPosition | null;
  orders: SimOrder[];
  fills: SimFill[];
  trades: SimTrade[];
  currentBar: SimBar | null;
  bars: SimBar[];
  barsRemaining: number;
}

export interface SimOrderRequest {
  clientOrderId: string;
  side: SimSide;
  orderType: SimOrderType;
  quantity: number;
  limitPrice?: number;
  stopPrice?: number;
  takeProfit?: number;
  stopLoss?: number;
}

export interface SimCloseRequest {
  positionId?: string;
  quantity?: number;
}

export interface SimProtectionRequest {
  takeProfit: number | null;
  stopLoss: number | null;
}

async function call<T>(path: string, method: string, body?: unknown): Promise<T> {
  const response = await fetch(`${apiBaseUrl()}/sim${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as { message?: string } | null;
    throw new Error(payload?.message ?? `IBKR 训练接口请求失败 (HTTP ${response.status})`);
  }
  return (await response.json()) as T;
}

/** Normalises responses from both the current multi-position API and an older running binary. */
function normalizeAccountState(value: SimAccountState): SimAccountState {
  if (Array.isArray(value.positions)) return value;
  return {
    ...value,
    positions: value.position ? [value.position] : [],
  };
}

export async function createSimAccount(dataset: string, seed?: number): Promise<SimAccountState> {
  const state = await call<SimAccountState>("/accounts", "POST", {
    dataset,
    ...(seed == null ? {} : { seed }),
  });
  return normalizeAccountState(state);
}

export async function advanceSimAccount(accountId: string): Promise<SimAccountState> {
  const payload = await call<{ account: SimAccountState }>(`/accounts/${accountId}/advance`, "POST");
  return normalizeAccountState(payload.account);
}

export async function placeSimOrder(accountId: string, request: SimOrderRequest): Promise<SimAccountState> {
  return normalizeAccountState(await call<SimAccountState>(`/accounts/${accountId}/orders`, "POST", request));
}

export async function cancelSimOrder(accountId: string, orderId: string): Promise<SimAccountState> {
  return normalizeAccountState(await call<SimAccountState>(`/accounts/${accountId}/orders/${orderId}`, "DELETE"));
}

export async function closeSimPositions(accountId: string, request: SimCloseRequest): Promise<SimAccountState> {
  return normalizeAccountState(
    await call<SimAccountState>(`/accounts/${accountId}/positions/close`, "POST", request),
  );
}

export async function setSimProtection(
  accountId: string,
  positionId: string,
  request: SimProtectionRequest,
): Promise<SimAccountState> {
  return normalizeAccountState(
    await call<SimAccountState>(`/accounts/${accountId}/positions/${positionId}/protection`, "POST", request),
  );
}

export async function finishSimAccount(accountId: string): Promise<SimAccountState> {
  return normalizeAccountState(await call<SimAccountState>(`/accounts/${accountId}/finish`, "POST"));
}

