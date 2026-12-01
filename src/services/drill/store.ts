/**
 * Drill store: owns the single live `DrillSession`, the dataset manifest, the
 * playback clock and the persisted training history.
 *
 * Kept separate from the trading store so drill state can never leak into the
 * live demo session (and vice versa).
 */

import { create } from "zustand";
import * as engine from "../demo/engine.ts";
import { wsClient } from "../ws.ts";
import { DrillSession, type DrillSessionState } from "./controller.ts";
import { createSimAccount, loadManifest, loadShard } from "./dataset.ts";
import { clearHistory, loadHistory, recordResult } from "./history.ts";
import { scenarioFromAnchor } from "./scenario.ts";
import { DRILL_DEFAULTS, type DrillHistoryEntry, type DrillManifest } from "./types.ts";

const DATASET = "es5m";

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

  start: (seed?: number) => Promise<void>;
  next: () => void;
  play: () => void;
  pause: () => void;
  setSpeed: (speed: number) => void;
  submitEntry: (input: {
    side: "BUY" | "SELL";
    quantity: number;
    takeProfit?: number;
    stopLoss?: number;
  }) => boolean;
  submitExit: () => boolean;
  finish: () => void;
  reset: () => void;
  clearHistory: () => void;
  toggleIdentity: () => void;
}

let timer: ReturnType<typeof setInterval> | null = null;

const session = new DrillSession({
  engine,
  accountId: engine.getAccount().id,
  symbol: "ES",
  publishTick: (symbol, bid, ask, ts) => {
    wsClient.emit("market-data", {
      eventType: "MarketTick",
      symbol,
      bid,
      ask,
      occurredAt: ts,
    });
  },
});

function stopTimer(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

export const useDrillStore = create<DrillStoreState>((set, get) => ({
  manifest: null,
  loading: false,
  error: null,
  session: session.getState(),
  history: loadHistory(),
  playing: false,
  speed: 1,
  synthetic: false,
  revealIdentity: false,
  accountId: null,

  start: async (seed?: number) => {
    stopTimer();
    set({ loading: true, error: null, playing: false });
    try {
      const manifest = get().manifest ?? (await loadManifest(DATASET));
      const params = {
        contextBars: manifest.params.contextBars,
        forwardBars: manifest.params.forwardBars,
      };
      // Flat before a new scenario so a leftover ES position can't be marked
      // against a different contract's prices.
      for (const position of engine.getPositions()) {
        if (position.symbolName === "ES") engine.closePosition(position.id);
      }
      const account = await createSimAccount(seed);
      const shard = await loadShard(account.contract, account.dataset);
      const scenario = scenarioFromAnchor(shard, account.anchorIndex, params);
      if (!scenario) throw new Error("IBKR 训练账户返回的锚点无法构建训练场景");
      session.begin(scenario, account.seed);
      set({
        manifest,
        accountId: account.id,
        loading: false,
        synthetic: account.dataSource === "FIXTURE",
      });
    } catch (error) {
      set({ loading: false, error: error instanceof Error ? error.message : String(error) });
    }
  },

  next: () => {
    session.next();
    if (session.getState().status !== "active") stopTimer();
    if (session.getState().status !== "active") set({ playing: false });
  },

  play: () => {
    if (get().playing) return;
    if (session.getState().status !== "active") return;
    const interval = DRILL_DEFAULTS.msPerBarAt1x / Math.max(0.25, get().speed);
    set({ playing: true });
    stopTimer();
    timer = setInterval(() => {
      session.next();
      if (session.getState().status !== "active") {
        stopTimer();
        set({ playing: false });
      }
    }, interval);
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

  submitEntry: (input) => session.submitEntry(input),

  submitExit: () => session.submitExit(),

  finish: () => {
    stopTimer();
    session.finish("manual");
    set({ playing: false });
  },

  reset: () => {
    stopTimer();
    session.clear();
    set({ playing: false, error: null });
  },

  clearHistory: () => set({ history: clearHistory() }),

  toggleIdentity: () => set((state) => ({ revealIdentity: !state.revealIdentity })),
}));

// Mirror every session change into the store, and persist finished drills once.
session.subscribe((state) => {
  const store = useDrillStore.getState();
  useDrillStore.setState({ session: state });
  if (state.status === "finished" && state.result && store.session.status !== "finished") {
    const history = recordResult(state.result, store.synthetic);
    useDrillStore.setState({ history, playing: false });
  }
});
