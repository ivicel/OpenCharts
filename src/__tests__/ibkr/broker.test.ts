import { describe, it, expect } from "vitest";
import {
  ibkrSymbols,
  toAccount,
  toCandles,
  toOrder,
  toPlaceOrderBody,
  toPosition,
} from "@/services/ibkr/broker";

describe("IBKR broker mapping", () => {
  it("maps the broker summary onto the account shape", () => {
    const account = toAccount({
      id: "DU1234567",
      name: "Paper DU1234567",
      values: { NetLiquidation: 105000, TotalCashValue: 100000, AvailableFunds: 90000 },
    });
    expect(account.id).toBe("DU1234567");
    expect(account.equity).toBe(105000);
    expect(account.balance).toBe(100000);
    expect(account.freeMargin).toBe(90000);
    expect(account.margin).toBe(15000);
  });

  it("maps broker order codes onto terminal order fields", () => {
    const order = toOrder(
      {
        id: "42",
        symbol: "MES",
        type: 1,
        side: -1,
        qty: 2,
        limitPrice: 5000.25,
        stopPrice: null,
        ibStatus: "PreSubmitted",
        filledQty: 0,
        avgPrice: null,
      },
      "DU1234567",
    );
    expect(order).toMatchObject({
      id: "42",
      symbolName: "MES",
      side: "SELL",
      type: "LIMIT",
      quantity: 2,
      price: 5000.25,
      status: "PENDING",
    });
  });

  it("maps broker position side and contract multiplier", () => {
    const position = toPosition({
      id: "MNQ",
      account: "DU1234567",
      symbol: "MNQ",
      side: 1,
      qty: 3,
      avgPrice: 18000,
    });
    expect(position).toMatchObject({
      id: "MNQ",
      accountId: "DU1234567",
      side: "LONG",
      quantity: 3,
      entryPrice: 18000,
      contractSize: 2,
    });
  });

  it("builds a place-order body with the prices that apply to each order type", () => {
    const body = toPlaceOrderBody("DU1234567", {
      accountId: "DU1234567",
      symbol: "MES",
      side: "BUY",
      type: "STOP_LIMIT",
      quantity: 1,
      price: 5001,
      stopPrice: 5000,
      takeProfit: 5010,
      stopLoss: 4990,
    });
    expect(body).toMatchObject({
      accountId: "DU1234567",
      side: 1,
      type: 4,
      qty: 1,
      limitPrice: 5001,
      stopPrice: 5000,
      takeProfit: 5010,
      stopLoss: 4990,
    });

    const market = toPlaceOrderBody("DU1234567", {
      accountId: "DU1234567",
      symbol: "MES",
      side: "SELL",
      type: "MARKET",
      quantity: 1,
      price: 5001,
    });
    expect(market.limitPrice).toBeUndefined();
    expect(market.stopPrice).toBeUndefined();
    expect(market.side).toBe(-1);
  });

  it("converts UDF bars into candles and ignores no-data responses", () => {
    expect(toCandles({ s: "no_data" })).toEqual([]);
    expect(
      toCandles({
        s: "ok",
        t: [1700000000, 1700000300],
        o: [1, 2],
        h: [3, 4],
        l: [0, 1],
        c: [2, 3],
        v: [10, 20],
      }),
    ).toEqual([
      { time: 1700000000, open: 1, high: 3, low: 0, close: 2, volume: 10 },
      { time: 1700000300, open: 2, high: 4, low: 1, close: 3, volume: 20 },
    ]);
  });

  it("exposes only the MES and MNQ contracts", () => {
    expect(ibkrSymbols().map((symbol) => symbol.name)).toEqual(["MES", "MNQ"]);
    expect(ibkrSymbols()[0]).toMatchObject({ contractSize: 5, tickSize: 0.25, tickValue: 1.25 });
  });
});
