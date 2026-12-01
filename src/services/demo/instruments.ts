import type { Symbol } from "../schemas.ts";

/**
 * Demo instruments.
 *
 * - The crypto pairs mirror the real historical OHLC bundled under ./data
 *   (see scripts/fetch-demo-data.mjs) and drive the live demo feed.
 * - `ES` is the CME E-mini S&P 500 future used by the 5-minute drill mode. It
 *   has **no bundled price series**: the drill controller feeds it bars from
 *   the dataset under public/drill/es5m, so the tick feed deliberately skips it.
 *
 * ES contract facts encoded here: $50 per index point, 0.25 tick = $12.50,
 * ~6% initial margin, $2.50 per contract per side (charged round-turn at close).
 */
function crypto(name: string, displayName: string, tickSize: number): Symbol {
  return {
    id: name,
    name,
    displayName,
    category: "CRYPTO",
    contractSize: 1,
    tickSize,
    tickValue: tickSize,
    marginPercent: 1,
    maxLeverage: 100,
    commission: 0,
    swapLong: 0,
    swapShort: 0,
    tradingHoursStart: null,
    tradingHoursEnd: null,
    isActive: true,
  };
}

export const ES_SYMBOL: Symbol = {
  id: "ES",
  name: "ES",
  displayName: "E-mini S&P 500",
  category: "FUTURES",
  contractSize: 50,
  tickSize: 0.25,
  tickValue: 12.5,
  marginPercent: 6,
  maxLeverage: 16,
  commission: 2.5,
  swapLong: 0,
  swapShort: 0,
  tradingHoursStart: null,
  tradingHoursEnd: null,
  isActive: true,
};

export const DEMO_SYMBOLS: Symbol[] = [
  crypto("BTCUSD", "Bitcoin", 0.01),
  crypto("ETHUSD", "Ethereum", 0.01),
  crypto("SOLUSD", "Solana", 0.01),
  crypto("BNBUSD", "BNB", 0.01),
  crypto("XRPUSD", "XRP", 0.0001),
  crypto("ADAUSD", "Cardano", 0.0001),
  ES_SYMBOL,
];

export const DEMO_SYMBOL_NAMES = DEMO_SYMBOLS.map((s) => s.name);

export function getDemoSymbol(name: string): Symbol | undefined {
  return DEMO_SYMBOLS.find((s) => s.name === name);
}
