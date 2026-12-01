import type { DrawingLine } from "../../pages/trading/constants.ts";
import type { Candle } from "../schemas.ts";
import type { AllPayoutsResponse, ReplaySessionPayload } from "../api/accounts.ts";
import type { MarketDataCandlesPayload } from "../api/market-data.ts";
import type { CreateJournalEntryInput, JournalEntry } from "../api/journal.ts";
import type { Account, LedgerEntry, Order, PlaceOrderInput, Position } from "../schemas.ts";
import { drillClosePosition, drillSubmitOrder, isDrillActive } from "../drill/router.ts";
import * as ibkr from "../ibkr/broker.ts";
import { isIbkrSource } from "../trading-source.ts";
import { getHistory } from "./candles.ts";
import * as engine from "./engine.ts";
import { DEMO_SYMBOLS } from "./instruments.ts";

/**
 * Demo-mode API. Replaces the HTTP client for everything the terminal needs:
 * trading actions hit the in-browser paper engine, market data comes from the
 * bundled real OHLC, and chart drawings persist to localStorage. Methods not
 * implemented here fall through to a benign stub (see services/api.ts).
 *
 * Signatures deliberately mirror the real HTTP client (including arguments the
 * demo ignores) so the terminal's call sites stay type-checked against the same
 * contract a real backend would have to satisfy.
 */

const DEMO_USER = {
  id: "demo-user",
  email: "demo@opencharts.dev",
  firstName: "Demo",
  lastName: "Trader",
  roles: ["trader"],
  status: "ACTIVE",
  createdAt: new Date().toISOString(),
};

function authResponse() {
  return { accessToken: "demo-token", refreshToken: "demo-refresh", user: DEMO_USER };
}

// ── Chart drawings (localStorage) ─────────────────────────
const DRAW_KEY = (symbol: string) => `oc_drawings_${symbol}`;

function readDrawings(symbol: string): DrawingLine[] {
  try {
    return JSON.parse(localStorage.getItem(DRAW_KEY(symbol)) ?? "[]");
  } catch {
    return [];
  }
}
function writeDrawings(symbol: string, list: DrawingLine[]): void {
  localStorage.setItem(DRAW_KEY(symbol), JSON.stringify(list));
}

const chartDrawings = {
  list: (symbol: string) => Promise.resolve(readDrawings(symbol)),
  save: (symbol: string, _tf: string, drawing: DrawingLine) => {
    const list = readDrawings(symbol).filter((d) => d.id !== drawing.id);
    list.push(drawing);
    writeDrawings(symbol, list);
    return Promise.resolve({ saved: true });
  },
  remove: (drawingId: string) => {
    for (const s of DEMO_SYMBOLS) {
      writeDrawings(s.name, readDrawings(s.name).filter((d) => d.id !== drawingId));
    }
    return Promise.resolve({ deleted: true });
  },
  clear: (symbol: string) => {
    writeDrawings(symbol, []);
    return Promise.resolve({ cleared: true });
  },
};

const candlesMeta = (candles: Candle[]): MarketDataCandlesPayload => ({
  candles: candles.map((candle) => ({ ...candle, timestamp: candle.timestamp ?? candle.time })),
  metadata: { isPartial: false, backfillQueued: false, historicalCoverageStart: null },
});

/**
 * Endpoint the demo backend deliberately does not implement. The terminal still
 * ships dormant panels (competitions, firms, bots, scaling plans, support
 * tickets …) that call these; a real backend would implement them. Resolving to
 * `null` mirrors the Proxy fallback in services/api.ts.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const notImplemented = (..._args: unknown[]): Promise<any> => Promise.resolve(null);

const demoPaperApi = {
  // ── Auth (no real auth in demo) ──
  login: (_email?: string, _password?: string) => Promise.resolve(authResponse()),
  demoLogin: () => Promise.resolve(authResponse()),
  register: (_input?: unknown) => Promise.resolve(authResponse()),
  completeMfaLogin: (_mfaToken?: string, _code?: string) => Promise.resolve(authResponse()),
  logout: (_refreshToken?: string) => Promise.resolve({ success: true }),
  refreshToken: (_refreshToken?: string) =>
    Promise.resolve({ accessToken: "demo-token", refreshToken: "demo-refresh" }),
  getMyProfile: () => Promise.resolve(DEMO_USER),
  getMe: () => Promise.resolve(DEMO_USER),
  changePassword: (_currentPassword?: string, _newPassword?: string) =>
    Promise.resolve({ success: true }),

  // ── Accounts ──
  getMyAccounts: () => Promise.resolve(engine.getAccounts()),
  getAccount: (_accountId?: string) => Promise.resolve(engine.getAccount()),
  getEquityHistory: (_accountId?: string) => Promise.resolve([]),
  getLedger: (_accountId?: string, _page?: number) =>
    Promise.resolve({
      data: [] as LedgerEntry[],
      total: 0,
      page: 1,
      pageSize: 50,
      totalPages: 0,
    }),
  getAccountStats: (_accountId?: string) =>
    Promise.resolve({
      totalTrades: 0,
      winRate: 0,
      avgWin: 0,
      avgLoss: 0,
      profitFactor: 0,
      bestTrade: 0,
      worstTrade: 0,
    }),
  setAccountLabel: (_accountId?: string, _label?: string) => Promise.resolve({ success: true }),
  getAccountMetrics: (_accountId?: string) => {
    const a = engine.getAccount();
    return Promise.resolve({
      accountId: a.id,
      equity: a.equity,
      balance: a.balance,
      freeMargin: a.freeMargin,
      marginUsed: a.margin,
      floatingPnl: a.equity - a.balance,
      dailyPnl: 0,
      ddDaily: null,
      ddDailyMax: null,
      ddTotal: null,
      ddTotalMax: null,
      ddTrailing: null,
      ddTrailingMax: null,
      trailingDrawdownFloor: null,
      trailingDrawdownPeak: null,
      trailingDrawdownMode: null,
      trailingDrawdownTrailMode: null,
      trailingDrawdownFloorLocked: false,
      trailingDrawdownTrailToBreakeven: false,
      profitTargetPercent: null,
      profitTargetProgress: 0,
      minTradingDays: null,
      tradingDaysCompleted: 0,
      minDaysProgress: 0,
      status: a.status,
      phase: a.phase,
      highWaterMark: a.balance,
      startingBalance: a.template?.startingBalance ?? a.balance,
      currency: "USD",
      lastMarkTs: new Date().toISOString(),
    });
  },

  // ── Symbols & market data ──
  getSymbols: () => Promise.resolve(DEMO_SYMBOLS),
  getCandles: (symbol: string, timeframe: string, limit?: number, _range?: { fromMs: number; toMs: number }) =>
    Promise.resolve(getHistory(symbol, timeframe, limit)),
  getCandlesWithMeta: (
    symbol: string,
    timeframe: string,
    limit?: number,
    _range?: { fromMs: number; toMs: number },
  ) => Promise.resolve(candlesMeta(getHistory(symbol, timeframe, limit))),
  getTick: (symbol: string) => {
    const price = engine.getLastPrice(symbol);
    return Promise.resolve({ symbol, bid: price, ask: price, timestamp: Date.now() });
  },
  getMarketDataHealth: () => Promise.resolve({ status: "ok" }),
  getEconomicCalendar: (_currencies?: string[], _from?: string, _to?: string) => Promise.resolve([]),

  // ── Trading (paper engine, or the drill session when one is running) ──
  placeOrder: (data: engine.PlaceOrderArgs) => {
    if (isDrillActive()) {
      return Promise.resolve(
        drillSubmitOrder({
          symbol: data.symbol,
          side: data.side,
          type: data.type,
          quantity: data.quantity,
          ...(data.takeProfit != null ? { takeProfit: data.takeProfit } : {}),
          ...(data.stopLoss != null ? { stopLoss: data.stopLoss } : {}),
        }),
      );
    }
    return Promise.resolve(engine.placeOrder(data));
  },
  cancelOrder: (orderId: string) => Promise.resolve(engine.cancelOrder(orderId)),
  modifyOrder: (orderId?: string, _modifications?: unknown) =>
    Promise.resolve(engine.getOrders().find((o) => o.id === orderId)),
  cancelAllOrders: () => Promise.resolve({ success: true }),
  getOrders: (_accountId?: string, _status?: string) => Promise.resolve(engine.getOrders()),
  getPositions: (_accountId?: string) => Promise.resolve(engine.getPositions()),
  getOpenPositionCount: (_accountId?: string) => Promise.resolve(engine.getPositions().length),
  closePosition: (positionId: string, quantity?: number) =>
    Promise.resolve(isDrillActive() ? drillClosePosition() : engine.closePosition(positionId, quantity)),
  closeAllPositions: (_accountId?: string) =>
    Promise.resolve(isDrillActive() ? drillClosePosition() : engine.closeAllPositions()),
  modifyPosition: (positionId: string, mods: { takeProfit?: number | null; stopLoss?: number | null }) =>
    Promise.resolve(engine.modifyPosition(positionId, mods)),
  getFills: (_accountId?: string, _page?: number) =>
    Promise.resolve({
      data: engine.getFills(),
      total: engine.getFills().length,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    }),
  getClosedPositions: (_accountId?: string, _page?: number) =>
    Promise.resolve({
      data: engine.getClosedPositions(),
      total: engine.getClosedPositions().length,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    }),
  getClosedPositionsSummary: (_accountId?: string, _from?: string, _to?: string) =>
    Promise.resolve({ pnl: 0, commission: 0, swap: 0, tradeCount: 0 }),
  getFillQuality: (_accountId?: string) =>
    Promise.resolve({ avgScore: null as number | null, count: 0, entries: [] }),
  getAllPayouts: (): Promise<AllPayoutsResponse> =>
    Promise.resolve({ payouts: [], summary: { totalPaidOut: 0, pendingCount: 0, totalRequests: 0 } }),
  getLeaderboard: (_period?: string) => Promise.resolve([]),
  getFirmLeaderboard: (_period?: string) => Promise.resolve([]),

  // ── Trade journal (demo: empty, but shaped like the real response) ──
  getJournalEntries: (_accountId?: string, _opts?: { limit?: number; symbol?: string }) =>
    Promise.resolve({ entries: [], total: 0 }),
  createJournalEntry: (_input: CreateJournalEntryInput): Promise<JournalEntry | null> =>
    Promise.resolve(null),
  updateJournalEntry: (_id?: string, _input?: unknown) => Promise.resolve(null),
  deleteJournalEntry: (_id?: string) => Promise.resolve({ success: true }),

  // ── Chart persistence ──
  chartDrawings,
  savePreferences: (_prefs?: unknown) => Promise.resolve({ success: true }),
  getPreferences: () => Promise.resolve({}),

  // ── Feature gating / misc (terminal reads these on mount) ──
  getFeatureFlags: () => Promise.resolve({}),
  isAiTraderEnabled: () => Promise.resolve({ enabled: false }),
  getAnnouncements: (_page?: number) => Promise.resolve([]),
  getAnnouncementsUnreadCount: () => Promise.resolve(0),
  replayGetSession: (_accountId?: string, _date?: string) =>
    Promise.resolve(null as ReplaySessionPayload | null),
  // ── Unimplemented demo endpoints (see notImplemented above) ──
  clearAiTraderHistory: notImplemented,
  closeTicket: notImplemented,
  connectBot: notImplemented,
  createAiTraderPlan: notImplemented,
  createBotIntegration: notImplemented,
  createScalingPlan: notImplemented,
  createTicket: notImplemented,
  deleteBotIntegration: notImplemented,
  disconnectBot: notImplemented,
  enrollInCompetition: notImplemented,
  enrollScaling: notImplemented,
  executeAiTraderPlan: notImplemented,
  getActiveCompetitions: notImplemented,
  getAiTraderHistory: notImplemented,
  getAnalyticsAggregate: notImplemented,
  getAnalyticsSnapshots: notImplemented,
  getBotActivityLogs: notImplemented,
  getBotIntegrations: notImplemented,
  getBotStatus: notImplemented,
  getCompetitionRankings: notImplemented,
  getDailyPnl: notImplemented,
  getLeaderboardPrizes: notImplemented,
  getLeaderboardStats: notImplemented,
  getMergeRequests: notImplemented,
  getMyAwards: notImplemented,
  getMyCertificates: notImplemented,
  getMyCompetitionEntries: notImplemented,
  getMyFirm: notImplemented,
  getMyLeaderboardRank: notImplemented,
  getMyProfitSplit: notImplemented,
  getMyTickets: notImplemented,
  getPatterns: notImplemented,
  getProfitSplitConfig: notImplemented,
  getPublicProfile: notImplemented,
  getPublicProfiles: notImplemented,
  getPushSubscriptions: notImplemented,
  getScalingPlans: notImplemented,
  getScalingProgress: notImplemented,
  getTicket: notImplemented,
  getVapidPublicKey: notImplemented,
  markAllAnnouncementsRead: notImplemented,
  markAnnouncementRead: notImplemented,
  processMergeRequest: notImplemented,
  replyToTicket: notImplemented,
  requestAccountMerge: notImplemented,
  sendTestNotification: notImplemented,
  subscribePush: notImplemented,
  testBotIntegration: notImplemented,
  unsubscribePush: notImplemented,
  updateBotIntegration: notImplemented,
  updateProfile: notImplemented,
  updateProfitSplitConfig: notImplemented,
  validateCoupon: notImplemented,
};

const IBKR_UNSUPPORTED = "IBKR 接口模式暂不支持该操作，请在 TWS 中修改";
const IBKR_DEFAULT_CANDLE_LIMIT = 400;

async function requireIbkrAccountId(accountId?: string | null): Promise<string> {
  const resolved = await ibkr.resolveIbkrAccountId(accountId);
  if (!resolved) throw new Error("没有可用的 IBKR 纸面账户（DU 开头）");
  return resolved;
}

async function ibkrAccounts(): Promise<Account[]> {
  try {
    const summaries = await ibkr.fetchIbkrAccounts();
    return summaries.map((summary) => ibkr.toAccount(summary));
  } catch (error) {
    console.warn("IBKR 账户加载失败", error);
    return [];
  }
}

async function ibkrAccount(accountId?: string): Promise<Account> {
  const id = await requireIbkrAccountId(accountId);
  const summary = (await ibkr.fetchIbkrAccounts()).find((item) => item.id === id);
  if (!summary) throw new Error(`账户不存在: ${id}`);
  return ibkr.toAccount(summary);
}

async function ibkrAccountMetrics(accountId?: string) {
  const id = await requireIbkrAccountId(accountId);
  const summary = (await ibkr.fetchIbkrAccounts()).find((item) => item.id === id);
  if (!summary) throw new Error(`账户不存在: ${id}`);
  const account = ibkr.toAccount(summary);
  const base = await demoPaperApi.getAccountMetrics(accountId);
  return {
    ...base,
    accountId: account.id,
    equity: account.equity,
    balance: account.balance,
    freeMargin: account.freeMargin,
    marginUsed: account.margin,
    floatingPnl: summary.values.UnrealizedPnL ?? 0,
    dailyPnl: summary.values.RealizedPnL ?? 0,
    highWaterMark: account.equity,
    startingBalance: account.equity,
    status: account.status,
    phase: account.phase,
    lastMarkTs: new Date().toISOString(),
  };
}

async function ibkrOrders(accountId?: string): Promise<Order[]> {
  const id = await ibkr.resolveIbkrAccountId(accountId);
  return id ? ibkr.fetchIbkrOrders(id) : [];
}

async function ibkrPositions(accountId?: string): Promise<Position[]> {
  const id = await ibkr.resolveIbkrAccountId(accountId);
  return id ? ibkr.fetchIbkrPositions(id) : [];
}

async function ibkrClosePosition(positionId: string, quantity?: number): Promise<{ success: boolean }> {
  const accountId = await requireIbkrAccountId();
  const position = (await ibkr.fetchIbkrPositions(accountId)).find((item) => item.id === positionId);
  if (!position) return { success: false };
  if (quantity != null && quantity !== position.quantity) {
    throw new Error("IBKR 接口暂只支持整仓平仓");
  }
  await ibkr.closeIbkrPosition(accountId, positionId);
  return { success: true };
}

async function ibkrCloseAll(accountId?: string): Promise<{ success: boolean }> {
  const id = await requireIbkrAccountId(accountId);
  for (const position of await ibkr.fetchIbkrPositions(id)) {
    await ibkr.closeIbkrPosition(id, position.id);
  }
  return { success: true };
}

async function ibkrCancelAll(accountId?: string): Promise<{ success: boolean }> {
  const id = await requireIbkrAccountId(accountId);
  const orders = await ibkr.fetchIbkrOrders(id);
  if (orders.length > 0) await ibkr.cancelIbkrOrders(id, orders.map((order) => order.id));
  return { success: true };
}

/**
 * Routes the terminal's API calls to the IBKR interface while the trading source
 * is `ibkr`, and to the in-browser paper engine / drill session otherwise.
 */
export const demoApi = {
  ...demoPaperApi,

  getMyAccounts: () => (isIbkrSource() ? ibkrAccounts() : demoPaperApi.getMyAccounts()),
  getAccount: (accountId?: string) =>
    isIbkrSource() ? ibkrAccount(accountId) : demoPaperApi.getAccount(accountId),
  getAccountMetrics: (accountId?: string) =>
    isIbkrSource() ? ibkrAccountMetrics(accountId) : demoPaperApi.getAccountMetrics(accountId),

  getSymbols: () => (isIbkrSource() ? Promise.resolve(ibkr.ibkrSymbols()) : demoPaperApi.getSymbols()),
  getCandles: (
    symbol: string,
    timeframe: string,
    limit?: number,
    range?: { fromMs: number; toMs: number },
  ) =>
    isIbkrSource()
      ? ibkr.fetchIbkrCandles(symbol, timeframe, limit ?? IBKR_DEFAULT_CANDLE_LIMIT)
      : demoPaperApi.getCandles(symbol, timeframe, limit, range),
  getCandlesWithMeta: (
    symbol: string,
    timeframe: string,
    limit?: number,
    range?: { fromMs: number; toMs: number },
  ) =>
    isIbkrSource()
      ? ibkr.fetchIbkrCandles(symbol, timeframe, limit ?? IBKR_DEFAULT_CANDLE_LIMIT).then(candlesMeta)
      : demoPaperApi.getCandlesWithMeta(symbol, timeframe, limit, range),
  getTick: (symbol: string) =>
    isIbkrSource() ? Promise.resolve(null) : demoPaperApi.getTick(symbol),

  placeOrder: (data: engine.PlaceOrderArgs) =>
    isIbkrSource()
      ? requireIbkrAccountId(data.accountId).then((accountId) =>
          ibkr.placeIbkrOrder(accountId, data as PlaceOrderInput),
        )
      : demoPaperApi.placeOrder(data),
  cancelOrder: (orderId: string) =>
    isIbkrSource()
      ? requireIbkrAccountId()
          .then((accountId) => ibkr.cancelIbkrOrder(accountId, orderId))
          .then(() => ({ success: true }))
      : demoPaperApi.cancelOrder(orderId),
  modifyOrder: (orderId?: string, modifications?: unknown) =>
    isIbkrSource()
      ? Promise.reject(new Error(IBKR_UNSUPPORTED))
      : demoPaperApi.modifyOrder(orderId, modifications),
  cancelAllOrders: () => (isIbkrSource() ? ibkrCancelAll() : demoPaperApi.cancelAllOrders()),
  getOrders: (accountId?: string, status?: string) =>
    isIbkrSource() ? ibkrOrders(accountId) : demoPaperApi.getOrders(accountId, status),
  getPositions: (accountId?: string) =>
    isIbkrSource() ? ibkrPositions(accountId) : demoPaperApi.getPositions(accountId),
  getOpenPositionCount: (accountId?: string) =>
    isIbkrSource()
      ? ibkrPositions(accountId).then((positions) => positions.length)
      : demoPaperApi.getOpenPositionCount(accountId),
  closePosition: (positionId: string, quantity?: number) =>
    isIbkrSource()
      ? ibkrClosePosition(positionId, quantity)
      : demoPaperApi.closePosition(positionId, quantity),
  closeAllPositions: (accountId?: string) =>
    isIbkrSource() ? ibkrCloseAll(accountId) : demoPaperApi.closeAllPositions(accountId),
  modifyPosition: (positionId: string, mods: { takeProfit?: number | null; stopLoss?: number | null }) =>
    isIbkrSource()
      ? Promise.reject(new Error(IBKR_UNSUPPORTED))
      : demoPaperApi.modifyPosition(positionId, mods),
  getFills: (accountId?: string, page?: number) =>
    isIbkrSource()
      ? Promise.resolve({ data: [], total: 0, page: 1, pageSize: 50, totalPages: 1 })
      : demoPaperApi.getFills(accountId, page),
  getClosedPositions: (accountId?: string, page?: number) =>
    isIbkrSource()
      ? Promise.resolve({ data: [], total: 0, page: 1, pageSize: 50, totalPages: 1 })
      : demoPaperApi.getClosedPositions(accountId, page),
};
