/**
 * Drill store: the trainer UI's view of one server-side training account.
 *
 * The ibkr simulator (`/api/sim`) owns the bar cursor, fills, stops and the
 * ledger. This store only sends intents, mirrors each returned account state
 * into the paper engine (so the positions and orders panels keep working) and
 * writes every closed trade to the local training log once.
 */

import { create } from "zustand";
import * as engine from "../demo/engine.ts";
import { isTrainingSymbol } from "../demo/instruments.ts";
import type { Order } from "../schemas.ts";
import { wsClient } from "../ws.ts";
import { isIbkrSource, useTradingSourceStore } from "../trading-source.ts";
import { datasetForSymbol, loadManifest } from "./dataset.ts";
import { clearHistory, loadHistory, recordResult } from "./history.ts";
import { toDrillResult, toOrder, toSessionState, toSimulationSnapshot } from "./mirror.ts";
import {
  advanceSimAccount,
  cancelSimOrder,
  closeSimPositions,
  createSimAccount,
  finishSimAccount,
  placeSimOrder,
  setSimProtection,
  type SimAccountState,
  type SimOrderRequest,
  type SimProtectionRequest,
} from "./simClient.ts";
import {
  DRILL_DEFAULTS,
  idleDrillSession,
  type DrillHistoryEntry,
  type DrillManifest,
  type DrillSessionState,
} from "./types.ts";

const DEFAULT_TRAINING_SYMBOL = "MES";

interface DrillStoreState {
  manifest: DrillManifest | null;
  loading: boolean;
  error: string | null;
  session: DrillSessionState;
  history: DrillHistoryEntry[];
  playing: boolean;
  speed: number;
  synthetic: boolean;
  /** Reveal the real date/contract in the HUD (off by default to avoid look-ahead). */
  revealIdentity: boolean;
  accountId: string | null;

  start: (seed?: number, symbol?: string) => Promise<void>;
  next: () => Promise<void>;
  play: () => void;
  pause: () => void;
  setSpeed: (speed: number) => void;
  placeOrder: (input: SimOrderRequest) => Promise<Order>;
  cancelOrder: (orderId: string) => Promise<void>;
  closePosition: (positionId?: string, quantity?: number) => Promise<void>;
  setProtection: (positionId: string, protection: SimProtectionRequest) => Promise<void>;
  finish: () => Promise<void>;
  reset: () => void;
  clearHistory: () => void;
  toggleIdentity: () => void;
}

let timer: ReturnType<typeof setInterval> | null = null;
let queue: Promise<void> = Promise.resolve();
let stepping = false;
let trainingSymbol = DEFAULT_TRAINING_SYMBOL;
const recordedTradeIds = new Set<string>();

function stopTimer(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

/** Serialises account requests so their responses are applied in the order the server processed them. */
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task);
  queue = run.then(() => undefined, () => undefined);
  return run;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function recordClosedTrades(state: SimAccountState): void {
  let history: DrillHistoryEntry[] | null = null;
  for (const trade of state.trades) {
    const result = toDrillResult(trade, state);
    if (recordedTradeIds.has(result.id)) continue;
    recordedTradeIds.add(result.id);
    history = recordResult(result, state.dataSource === "FIXTURE");
  }
  if (history) useDrillStore.setState({ history });
}

function applyAccount(state: SimAccountState): void {
  recordClosedTrades(state);
  if (engine.getAccount().id === state.id) {
    engine.syncSimulationState(toSimulationSnapshot(state, trainingSymbol));
    const bar = state.currentBar;
    if (bar) {
      wsClient.emit("market-data", {
        eventType: "MarketTick",
        symbol: trainingSymbol,
        bid: bar.close,
        ask: bar.close + state.config.tickSize,
        occurredAt: bar.time,
      });
    }
  }
  const current = useDrillStore.getState();
  if (current.accountId !== state.id) return;
  const session = toSessionState(state, trainingSymbol);
  const finished = session.status === "finished";
  if (finished) stopTimer();
  useDrillStore.setState({
    session,
    synthetic: state.dataSource === "FIXTURE",
    playing: finished ? false : current.playing,
  });
}

export const useDrillStore = create<DrillStoreState>((set, get) => ({
  manifest: null,
  loading: false,
  error: null,
  session: idleDrillSession(),
  history: loadHistory(),
  playing: false,
  speed: 1,
  synthetic: false,
  revealIdentity: false,
  accountId: null,

  start: async (seed?: number, symbol: string = DEFAULT_TRAINING_SYMBOL) => {
    stopTimer();
    set({ loading: true, error: null, playing: false });
    try {
      if (isIbkrSource()) useTradingSourceStore.getState().setSource("sim");
      if (!isTrainingSymbol(symbol)) throw new Error(`训练只支持 MES / MNQ，当前品种: ${symbol}`);
      const dataset = datasetForSymbol(symbol);
      const manifest = await loadManifest(dataset);
      const previousId = get().accountId;
      if (previousId) {
        await enqueue(() => finishSimAccount(previousId)).then(applyAccount, () => undefined);
      }
      const state = await enqueue(() => createSimAccount(dataset, seed));
      trainingSymbol = symbol;
      engine.initializeSimulationAccount(state.id, state.startingBalance);
      const { useTradingStore } = await import("../store.tsx");
      await useTradingStore.getState().loadAccounts();
      useTradingStore.getState().setActiveAccount(engine.getAccount().id);
      set({ manifest, accountId: state.id, loading: false });
      applyAccount(state);
    } catch (error) {
      set({ loading: false, error: errorMessage(error) });
    }
  },

  next: async () => {
    const accountId = get().accountId;
    if (!accountId || stepping || get().session.status !== "active") return;
    stepping = true;
    try {
      applyAccount(await enqueue(() => advanceSimAccount(accountId)));
    } catch (error) {
      stopTimer();
      set({ playing: false, error: errorMessage(error) });
    } finally {
      stepping = false;
    }
  },

  play: () => {
    if (get().playing || get().session.status !== "active") return;
    stopTimer();
    const interval = DRILL_DEFAULTS.msPerBarAt1x / Math.max(0.25, get().speed);
    timer = setInterval(() => void get().next(), interval);
    set({ playing: true });
  },

  pause: () => {
    stopTimer();
    set({ playing: false });
  },

  setSpeed: (speed) => {
    set({ speed });
    if (get().playing) {
      get().pause();
      get().play();
    }
  },

  placeOrder: (input) => {
    const accountId = get().accountId;
    if (!accountId || get().session.status !== "active") {
      return Promise.reject(new Error("请先点击「新训练」开始一题，再下单"));
    }
    const symbol = trainingSymbol;
    return enqueue(async () => {
      const state = await placeSimOrder(accountId, input);
      applyAccount(state);
      const order = state.orders.find((candidate) => candidate.clientOrderId === input.clientOrderId);
      if (!order) throw new Error("订单已提交，但未能初始化订单记录");
      return toOrder(order, state, symbol);
    });
  },

  cancelOrder: (orderId) => {
    const accountId = get().accountId;
    if (!accountId) return Promise.reject(new Error("没有进行中的训练"));
    return enqueue(async () => applyAccount(await cancelSimOrder(accountId, orderId)));
  },

  closePosition: (positionId, quantity) => {
    const accountId = get().accountId;
    if (!accountId) return Promise.reject(new Error("没有进行中的训练"));
    return enqueue(async () =>
      applyAccount(await closeSimPositions(accountId, { positionId, quantity })),
    );
  },

  setProtection: (positionId, protection) => {
    const accountId = get().accountId;
    if (!accountId) return Promise.reject(new Error("没有进行中的训练"));
    return enqueue(async () =>
      applyAccount(await setSimProtection(accountId, positionId, protection)),
    );
  },

  finish: async () => {
    stopTimer();
    set({ playing: false });
    const accountId = get().accountId;
    if (!accountId || get().session.status !== "active") return;
    try {
      applyAccount(await enqueue(() => finishSimAccount(accountId)));
    } catch (error) {
      set({ error: errorMessage(error) });
    }
  },

  reset: () => {
    stopTimer();
    const accountId = get().accountId;
    if (accountId && get().session.status === "active") {
      void enqueue(() => finishSimAccount(accountId)).then(applyAccount, () => undefined);
    }
    set({ playing: false, error: null, accountId: null, session: idleDrillSession() });
  },

  clearHistory: () => set({ history: clearHistory() }),

  toggleIdentity: () => set((state) => ({ revealIdentity: !state.revealIdentity })),
}));
