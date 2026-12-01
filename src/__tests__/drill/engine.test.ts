import { describe, it, expect, vi } from "vitest";

/**
 * The paper engine is a module singleton, so each test re-imports it with a
 * fresh module registry to start from a clean $100k account.
 */
async function freshEngine() {
  vi.resetModules();
  return import("@/services/demo/engine");
}

const ES = { symbol: "ES", type: "MARKET", quantity: 1 } as const;

describe("ES contract economics", () => {
  it("charges 6% margin on notional instead of the legacy 100× leverage", async () => {
    const engine = await freshEngine();
    engine.placeOrder({ ...ES, accountId: "acc", side: "BUY", price: 5_000 });
    const position = engine.getPositions()[0]!;
    // 5000 × $50 × 1 contract × 6%
    expect(position.margin).toBeCloseTo(15_000, 5);
    expect(engine.getAccount().margin).toBeCloseTo(15_000, 5);
  });

  it("marks P&L at $50 per point and $12.50 per tick", async () => {
    const engine = await freshEngine();
    engine.placeOrder({ ...ES, accountId: "acc", side: "BUY", price: 5_000 });
    engine.mark("ES", 5_001);
    expect(engine.getPositions()[0]?.unrealizedPnl).toBeCloseTo(50, 5);
    engine.mark("ES", 5_000.25);
    expect(engine.getPositions()[0]?.unrealizedPnl).toBeCloseTo(12.5, 5);
  });

  it("charges a round-turn commission of $5 per contract", async () => {
    const engine = await freshEngine();
    engine.placeOrder({ ...ES, accountId: "acc", side: "BUY", price: 5_000 });
    engine.mark("ES", 5_010);
    engine.closePosition(engine.getPositions()[0]!.id);

    const closed = engine.getClosedPositions()[0]!;
    expect(closed.realizedPnl).toBeCloseTo(500, 5);
    expect(closed.commission).toBeCloseTo(5, 5);
    expect(engine.getAccount().balance).toBeCloseTo(100_000 + 500 - 5, 5);
    expect(engine.getAccount().equity).toBeCloseTo(100_000 + 500 - 5, 5);
  });

  it("fires a stop-loss at the marked price", async () => {
    const engine = await freshEngine();
    engine.placeOrder({ ...ES, accountId: "acc", side: "BUY", stopLoss: 4_990, price: 5_000 });
    engine.mark("ES", 4_985);

    expect(engine.getPositions()).toHaveLength(0);
    const closed = engine.getClosedPositions()[0]!;
    expect(closed.exitPrice).toBe(4_985);
    expect(closed.realizedPnl).toBeCloseTo(-750, 5);
    expect(engine.getAccount().balance).toBeCloseTo(100_000 - 750 - 5, 5);
  });

  it("closes at an explicit price for bar-replay fills", async () => {
    const engine = await freshEngine();
    engine.placeOrder({ ...ES, accountId: "acc", side: "SELL", price: 5_000 });
    engine.closePositionAt(engine.getPositions()[0]!.id, 4_990);
    expect(engine.getClosedPositions()[0]?.realizedPnl).toBeCloseTo(500, 5);
  });

  it("keeps the legacy leverage for non-futures symbols", async () => {
    const engine = await freshEngine();
    engine.placeOrder({ accountId: "acc", symbol: "BTCUSD", side: "BUY", type: "MARKET", quantity: 1, price: 50_000 });
    expect(engine.getPositions()[0]?.margin).toBeCloseTo(500, 5);
  });
});
