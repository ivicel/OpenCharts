import type { Symbol } from "../schemas.ts";

/**
 * Training instruments for the 5-minute drill. The specs mirror the IBKR micro
 * futures built into the ibkr dataset manifests (`mes5m`, `mnq5m`), so the
 * paper engine books PnL on the same multiplier the trainer sees on the chart.
 *
 * Market data for these symbols comes only from the ibkr service's drill
 * datasets; no bundled price series is used.
 *
 * Margin and commission follow the previous ES assumptions (6% initial margin,
 * $2.50 per contract per side, charged round-turn at close).
 */
function micro(
  name: string,
  displayName: string,
  contractSize: number,
  tickSize: number,
  tickValue: number,
): Symbol {
  return {
    id: name,
    name,
    displayName,
    category: "FUTURES",
    contractSize,
    tickSize,
    tickValue,
    marginPercent: 6,
    maxLeverage: 16,
    commission: 2.5,
    swapLong: 0,
    swapShort: 0,
    tradingHoursStart: null,
    tradingHoursEnd: null,
    isActive: true,
  };
}

export const TRAINING_SYMBOLS: Symbol[] = [
  micro("MES", "Micro E-mini S&P 500", 5, 0.25, 1.25),
  micro("MNQ", "Micro E-mini Nasdaq-100", 2, 0.25, 0.5),
];

export function isTrainingSymbol(name: string): boolean {
  return TRAINING_SYMBOLS.some((s) => s.name === name);
}

export function getDemoSymbol(name: string): Symbol | undefined {
  return TRAINING_SYMBOLS.find((s) => s.name === name);
}
