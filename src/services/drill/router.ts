/**
 * Trading router: while a drill is running, orders and closes are queued on the
 * drill session (they fill at the next bar's open). Otherwise they go straight
 * to the paper engine.
 *
 * `services/demo/api.ts` calls this so no UI component needs to know which
 * execution model is active.
 */

import * as engine from "../demo/engine.ts";
import type { Order } from "../schemas.ts";
import { useDrillStore } from "./store.ts";

export function isDrillActive(): boolean {
  return useDrillStore.getState().session.status === "active";
}

export function drillSubmitOrder(input: {
  symbol: string;
  side: string;
  type: string;
  quantity: number;
  takeProfit?: number;
  stopLoss?: number;
}): Order {
  const trainingSymbol = useDrillStore.getState().session.symbol ?? "";
  if (input.symbol !== trainingSymbol) {
    throw new Error(`训练模式下只能交易当前训练品种 ${trainingSymbol}`);
  }
  if (input.type !== "MARKET") {
    throw new Error("训练模式目前只支持市价单（限价/止损撮合在后续版本加入）");
  }
  const accepted = useDrillStore.getState().submitEntry({
    side: input.side === "SELL" ? "SELL" : "BUY",
    quantity: input.quantity,
    ...(input.takeProfit != null ? { takeProfit: input.takeProfit } : {}),
    ...(input.stopLoss != null ? { stopLoss: input.stopLoss } : {}),
  });
  if (!accepted) throw new Error("已有持仓或待成交指令");
  const now = new Date().toISOString();
  return {
    id: `drill-pending-${Date.now()}`,
    accountId: engine.getAccount().id,
    symbolName: input.symbol,
    side: input.side === "SELL" ? "SELL" : "BUY",
    type: "MARKET",
    quantity: input.quantity,
    price: null,
    stopPrice: null,
    takeProfit: input.takeProfit ?? null,
    stopLoss: input.stopLoss ?? null,
    status: "PENDING",
    filledQuantity: 0,
    avgFillPrice: null,
    comment: "drill: fills at next bar open",
    createdAt: now,
    updatedAt: now,
  };
}

export function drillClosePosition(): { success: boolean } {
  return { success: useDrillStore.getState().submitExit() };
}
