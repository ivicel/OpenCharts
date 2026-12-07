/**
 * IBKR interface client. Talks to the `ibkr` service's `/api/ibkr/broker` routes
 * and `/api/tv/history`, then maps the responses onto the terminal's Account,
 * Order, Position, Symbol and Candle shapes so the trading UI runs unchanged.
 *
 * The service only exposes DU-prefixed paper accounts and rejects writes unless
 * it runs with IBKR_TRADING_ENABLED=1, so this client cannot reach a live account.
 */

import { apiBaseUrl } from "../drill/dataset.ts";
import type {
  Account,
  Candle,
  Order,
  PlaceOrderInput,
  Position,
  Symbol as TradingSymbol,
} from "../schemas.ts";

export interface IbkrContractSpec {
  root: string;
  description: string;
  contractSize: number;
  tickSize: number;
  tickValue: number;
}

export const IBKR_CONTRACTS: IbkrContractSpec[] = [
  {
    root: "MES",
    description: "Micro E-mini S&P 500 Futures",
    contractSize: 5,
    tickSize: 0.25,
    tickValue: 1.25,
  },
  {
    root: "MNQ",
    description: "Micro E-mini Nasdaq-100 Futures",
    contractSize: 2,
    tickSize: 0.25,
    tickValue: 0.5,
  },
];

export interface IbkrBrokerAccount {
  id: string;
  name: string;
}

export interface IbkrAccountSummary extends IbkrBrokerAccount {
  values: Record<string, number>;
}

interface BrokerSummaryItem {
  key: string;
  value: string;
  currency: string;
}

interface BrokerOrder {
  id: string;
  symbol: string;
  type: number | null;
  side: number;
  qty: number;
  limitPrice: number | null;
  stopPrice: number | null;
  ibStatus: string;
  filledQty: number;
  avgPrice: number | null;
}

interface BrokerPosition {
  id: string;
  account: string;
  symbol: string;
  side: number;
  qty: number;
  avgPrice: number;
}

interface BrokerPlacedOrder {
  id: string;
}

interface BrokerCancelResult {
  id: string;
  ok: boolean;
  errmsg?: string;
}

interface BarPayload {
  s: "ok" | "no_data" | "error";
  t?: number[];
  o?: number[];
  h?: number[];
  l?: number[];
  c?: number[];
  v?: number[];
  errmsg?: string;
}

const SIDE_BUY = 1;
const SIDE_SELL = -1;

const ORDER_TYPE_CODE = { LIMIT: 1, MARKET: 2, STOP: 3, STOP_LIMIT: 4 } as const;

const RESOLUTIONS: Record<string, string> = {
  "5m": "5",
  "15m": "15",
  "30m": "30",
  "1h": "60",
  "4h": "240",
  "1d": "1D",
  "1w": "1W",
};

const IBKR_STATUS: Record<string, string> = {
  PendingSubmit: "PENDING",
  ApiPending: "PENDING",
  PreSubmitted: "PENDING",
  Submitted: "PENDING",
  PendingCancel: "PENDING",
  Filled: "FILLED",
  Cancelled: "CANCELLED",
  ApiCancelled: "CANCELLED",
  Inactive: "REJECTED",
  Rejected: "REJECTED",
  ApiRejected: "REJECTED",
};

export function isIbkrSymbol(symbol: string): boolean {
  return IBKR_CONTRACTS.some((contract) => contract.root === symbol);
}

function contractSpec(symbol: string): IbkrContractSpec | undefined {
  return IBKR_CONTRACTS.find((contract) => contract.root === symbol);
}

function nowIso(): string {
  return new Date().toISOString();
}

function brokerUrl(path: string): string {
  return `${apiBaseUrl()}/ibkr/broker${path}`;
}

function accountQuery(accountId: string | null | undefined): string {
  return accountId ? `?accountId=${encodeURIComponent(accountId)}` : "";
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const errmsg =
      payload && typeof payload === "object" && "errmsg" in payload
        ? String(payload.errmsg)
        : null;
    throw new Error(errmsg ?? `IBKR 接口请求失败 (HTTP ${response.status})`);
  }
  return payload as T;
}

export function fetchIbkrBrokerAccounts(): Promise<IbkrBrokerAccount[]> {
  return requestJson<IbkrBrokerAccount[]>(brokerUrl("/accounts"));
}

export async function resolveIbkrAccountId(requested?: string | null): Promise<string | null> {
  const accounts = await fetchIbkrBrokerAccounts();
  if (requested && accounts.some((account) => account.id === requested)) return requested;
  return accounts[0]?.id ?? null;
}

export async function fetchIbkrAccounts(): Promise<IbkrAccountSummary[]> {
  const accounts = await fetchIbkrBrokerAccounts();
  return Promise.all(
    accounts.map(async (account) => {
      const items = await requestJson<BrokerSummaryItem[]>(
        brokerUrl(`/summary${accountQuery(account.id)}`),
      );
      return { ...account, values: summaryValues(items) };
    }),
  );
}

function summaryValues(items: BrokerSummaryItem[]): Record<string, number> {
  const values: Record<string, number> = {};
  for (const item of items) {
    if (item.key in values) continue;
    const value = Number(item.value);
    if (Number.isFinite(value)) values[item.key] = value;
  }
  return values;
}

export function toAccount(summary: IbkrAccountSummary): Account {
  const timestamp = nowIso();
  const equity = summary.values.NetLiquidation ?? 0;
  const freeMargin = summary.values.AvailableFunds ?? 0;
  return {
    id: summary.id,
    userId: "ibkr",
    templateId: "ibkr-paper",
    label: summary.name,
    status: "ACTIVE",
    balance: summary.values.TotalCashValue ?? equity,
    equity,
    margin: Math.max(0, equity - freeMargin),
    freeMargin,
    phase: "PAPER",
    startDate: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    isHftMode: false,
    template: { name: "IBKR Paper", startingBalance: equity, instrumentType: "FUTURES" },
  };
}

export function ibkrSymbols(): TradingSymbol[] {
  return IBKR_CONTRACTS.map((contract) => ({
    id: `ibkr-${contract.root}`,
    name: contract.root,
    displayName: contract.description,
    category: "FUTURES",
    contractSize: contract.contractSize,
    tickSize: contract.tickSize,
    tickValue: contract.tickValue,
    marginPercent: 0,
    maxLeverage: 1,
    commission: 0,
    swapLong: 0,
    swapShort: 0,
    tradingHoursStart: null,
    tradingHoursEnd: null,
    isActive: true,
  }));
}

function toOrderType(code: number | null): Order["type"] {
  if (code === ORDER_TYPE_CODE.MARKET) return "MARKET";
  if (code === ORDER_TYPE_CODE.LIMIT) return "LIMIT";
  return "STOP";
}

export function toOrder(order: BrokerOrder, accountId: string): Order {
  const timestamp = nowIso();
  return {
    id: order.id,
    accountId,
    symbolName: order.symbol,
    side: order.side === SIDE_BUY ? "BUY" : "SELL",
    type: toOrderType(order.type),
    quantity: order.qty,
    price: order.limitPrice,
    stopPrice: order.stopPrice,
    takeProfit: null,
    stopLoss: null,
    status: IBKR_STATUS[order.ibStatus] ?? order.ibStatus.toUpperCase(),
    filledQuantity: order.filledQty,
    avgFillPrice: order.avgPrice,
    comment: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

export function toPosition(position: BrokerPosition): Position {
  return {
    id: position.id,
    accountId: position.account,
    symbolName: position.symbol,
    side: position.side === SIDE_BUY ? "LONG" : "SHORT",
    quantity: position.qty,
    entryPrice: position.avgPrice,
    unrealizedPnl: 0,
    margin: 0,
    contractSize: contractSpec(position.symbol)?.contractSize,
    openedAt: nowIso(),
    takeProfit: null,
    stopLoss: null,
  };
}

export function toPlaceOrderBody(accountId: string, input: PlaceOrderInput): Record<string, unknown> {
  return {
    accountId,
    symbol: input.symbol,
    side: input.side === "BUY" ? SIDE_BUY : SIDE_SELL,
    type: ORDER_TYPE_CODE[input.type],
    qty: input.quantity,
    limitPrice: input.type === "LIMIT" || input.type === "STOP_LIMIT" ? input.price : undefined,
    stopPrice: input.type === "STOP" || input.type === "STOP_LIMIT" ? input.stopPrice : undefined,
    duration: "day",
    takeProfit: input.takeProfit,
    stopLoss: input.stopLoss,
  };
}

export async function placeIbkrOrder(accountId: string, input: PlaceOrderInput): Promise<Order> {
  const placed = await requestJson<BrokerPlacedOrder>(brokerUrl("/orders"), {
    method: "POST",
    body: JSON.stringify(toPlaceOrderBody(accountId, input)),
  });
  const timestamp = nowIso();
  return {
    id: placed.id,
    accountId,
    symbolName: input.symbol,
    side: input.side,
    type: toOrderType(ORDER_TYPE_CODE[input.type]),
    quantity: input.quantity,
    price: input.price ?? null,
    stopPrice: input.stopPrice ?? null,
    takeProfit: input.takeProfit ?? null,
    stopLoss: input.stopLoss ?? null,
    status: "PENDING",
    filledQuantity: 0,
    avgFillPrice: null,
    comment: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

export async function fetchIbkrOrders(accountId: string): Promise<Order[]> {
  const orders = await requestJson<BrokerOrder[]>(brokerUrl(`/orders${accountQuery(accountId)}`));
  return orders.map((order) => toOrder(order, accountId));
}

export async function fetchIbkrPositions(accountId: string): Promise<Position[]> {
  const positions = await requestJson<BrokerPosition[]>(
    brokerUrl(`/positions${accountQuery(accountId)}`),
  );
  return positions.map(toPosition);
}

export async function cancelIbkrOrder(accountId: string, orderId: string): Promise<void> {
  await requestJson(brokerUrl(`/orders/${encodeURIComponent(orderId)}${accountQuery(accountId)}`), {
    method: "DELETE",
  });
}

export async function cancelIbkrOrders(accountId: string, orderIds: string[]): Promise<void> {
  const { results } = await requestJson<{ results: BrokerCancelResult[] }>(
    brokerUrl("/orders/cancel-batch"),
    { method: "POST", body: JSON.stringify({ accountId, orderIds }) },
  );
  const failed = results.find((result) => !result.ok);
  if (failed) throw new Error(failed.errmsg ?? `撤单失败: ${failed.id}`);
}

export async function closeIbkrPosition(accountId: string, root: string): Promise<void> {
  await requestJson(brokerUrl(`/positions/${encodeURIComponent(root)}/close${accountQuery(accountId)}`), {
    method: "POST",
  });
}

export function toCandles(payload: BarPayload): Candle[] {
  if (payload.s !== "ok" || !payload.t || !payload.c) return [];
  const { t, c, o = c, h = c, l = c, v = [] } = payload;
  return t.map((time, index) => {
    const close = c[index] ?? 0;
    return {
      time,
      open: o[index] ?? close,
      high: h[index] ?? close,
      low: l[index] ?? close,
      close,
      volume: v[index] ?? 0,
    };
  });
}

export async function fetchIbkrCandles(
  symbol: string,
  timeframe: string,
  limit: number,
): Promise<Candle[]> {
  const resolution = RESOLUTIONS[timeframe];
  if (!resolution || !isIbkrSymbol(symbol)) return [];
  const to = Math.floor(Date.now() / 1000);
  const payload = await requestJson<BarPayload>(
    `${apiBaseUrl()}/tv/history?symbol=${encodeURIComponent(symbol)}&resolution=${resolution}&from=0&to=${to}&countback=${limit}`,
  );
  if (payload.s === "error") throw new Error(payload.errmsg ?? "IBKR 历史数据加载失败");
  return toCandles(payload);
}
