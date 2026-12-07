/**
 * Trading router for the 5-minute drill. While a training account is active,
 * order and position actions go to the ibkr simulator (`/api/sim`) through the
 * drill store; otherwise they use the in-browser paper engine.
 *
 * `services/demo/api.ts` calls this so no UI component needs to know which
 * execution model is active.
 */

import * as engine from "../demo/engine.ts";
import type { Order, Position } from "../schemas.ts";
import type { SimOrderType } from "./simClient.ts";
import { useDrillStore } from "./store.ts";

const SIM_ORDER_TYPES: readonly string[] = ["MARKET", "LIMIT", "STOP"];

export function isDrillActive(): boolean {
  return useDrillStore.getState().session.status === "active";
}

export function drillSubmitOrder(input: {
  symbol: string;
  side: string;
  type: string;
  quantity: number;
  price?: number;
  stopPrice?: number;
  takeProfit?: number;
  stopLoss?: number;
}): Promise<Order> {
  const trainingSymbol = useDrillStore.getState().session.symbol ?? "";
  if (input.symbol !== trainingSymbol) {
    return Promise.reject(new Error(`训练模式下只能交易当前训练品种 ${trainingSymbol}`));
  }
  if (!SIM_ORDER_TYPES.includes(input.type)) {
    return Promise.reject(new Error("训练模式支持市价单、限价单和 STOP 订单"));
  }
  return useDrillStore.getState().placeOrder({
    clientOrderId: crypto.randomUUID(),
    side: input.side === "SELL" ? "SELL" : "BUY",
    orderType: input.type as SimOrderType,
    quantity: input.quantity,
    ...(input.price != null ? { limitPrice: input.price } : {}),
    ...(input.stopPrice != null ? { stopPrice: input.stopPrice } : {}),
    ...(input.takeProfit != null ? { takeProfit: input.takeProfit } : {}),
    ...(input.stopLoss != null ? { stopLoss: input.stopLoss } : {}),
  });
}

export async function drillClosePosition(
  positionId?: string,
  quantity?: number,
): Promise<{ success: boolean }> {
  await useDrillStore.getState().closePosition(positionId, quantity);
  return { success: true };
}

export async function drillCancelOrder(orderId: string): Promise<{ success: boolean }> {
  await useDrillStore.getState().cancelOrder(orderId);
  return { success: true };
}

export async function drillModifyPosition(
  positionId: string,
  mods: { takeProfit?: number | null; stopLoss?: number | null },
): Promise<Position | undefined> {
  const current = engine.getPositions().find((position) => position.id === positionId);
  if (!current) return undefined;
  await useDrillStore.getState().setProtection(positionId, {
    takeProfit: mods.takeProfit !== undefined ? mods.takeProfit : current.takeProfit,
    stopLoss: mods.stopLoss !== undefined ? mods.stopLoss : current.stopLoss,
  });
  return engine.getPositions().find((position) => position.id === positionId);
}
