import { create } from "zustand";

export type TradingSource = "sim" | "ibkr";

const STORAGE_KEY = "trading_source";

function readSource(): TradingSource {
  return localStorage.getItem(STORAGE_KEY) === "ibkr" ? "ibkr" : "sim";
}

interface TradingSourceState {
  source: TradingSource;
  setSource: (source: TradingSource) => void;
}

export const useTradingSourceStore = create<TradingSourceState>((set) => ({
  source: readSource(),
  setSource: (source) => {
    localStorage.setItem(STORAGE_KEY, source);
    set({ source });
  },
}));

export function isIbkrSource(): boolean {
  return useTradingSourceStore.getState().source === "ibkr";
}
