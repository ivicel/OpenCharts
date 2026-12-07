import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearDatasetCache } from "@/services/drill/dataset";
import { drillCancelOrder, drillSubmitOrder } from "@/services/drill/router";
import { useDrillStore } from "@/services/drill/store";
import type { SimAccountState, SimOrder } from "@/services/drill/simClient";
import type { DrillManifest, DrillShard } from "@/services/drill/types";
import * as engine from "@/services/demo/engine";

/**
 * Store test against a fake `/api/sim` server. The fake builds its account from
 * the shipped fixture shard and, like the ibkr simulator, only exposes bars up
 * to its cursor. Fills are left to the server, so these tests cover the client
 * contract: intents go out, returned account state is mirrored.
 */
const files = import.meta.glob<{ default: unknown }>("../../../public/drill/es5m/*.json", {
  eager: true,
});

function readJson<T>(name: string): T {
  for (const [path, module] of Object.entries(files)) {
    if (path.endsWith(`/${name}`)) return module.default as T;
  }
  throw new Error(`dataset file not found: ${name}`);
}

const manifest = readJson<DrillManifest>("manifest.json");
const shard = readJson<DrillShard>(manifest.contracts[0]!.shard);
const [, anchorIndex] = shard.anchors[0]!;
const contextStart = anchorIndex - manifest.params.contextBars;
const endIndex = anchorIndex + manifest.params.forwardBars;

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status < 400, status, json: async () => body } as unknown as Response;
}

function barView(index: number) {
  return {
    index,
    time: shard.t[index]!,
    open: shard.o[index]!,
    high: shard.h[index]!,
    low: shard.l[index]!,
    close: shard.c[index]!,
    volume: shard.v[index]!,
  };
}

interface FakeAccount {
  id: string;
  status: "ACTIVE" | "FINISHED";
  cursor: number;
  orders: SimOrder[];
}

function createFakeSim(): (url: string, init?: RequestInit) => Promise<Response> {
  let sequence = 0;
  let account: FakeAccount | null = null;

  const view = (current: FakeAccount): SimAccountState => {
    const bars: ReturnType<typeof barView>[] = [];
    for (let index = contextStart; index <= current.cursor; index++) bars.push(barView(index));
    return {
      id: current.id,
      status: current.status,
      dataset: "es5m",
      symbol: "ES",
      dataSource: manifest.dataSource,
      contract: shard.contract,
      expiry: shard.expiry,
      sessionDay: shard.sessions[0]!.d,
      seed: 42,
      anchorIndex,
      contextStart,
      cursor: current.cursor,
      endIndex,
      startingBalance: 100_000,
      balance: 100_000,
      equity: 100_000,
      marginUsed: 0,
      freeMargin: 100_000,
      config: {
        startingBalance: 100_000,
        marginPercent: 6,
        commissionPerSide: 2.5,
        contractSize: manifest.spec.contractSize,
        tickSize: manifest.spec.tickSize,
      },
      positions: [],
      orders: current.orders,
      fills: [],
      trades: [],
      currentBar: bars[bars.length - 1] ?? null,
      bars,
      barsRemaining: endIndex - current.cursor,
    };
  };

  return async (url, init) => {
    const method = init?.method ?? "GET";
    if (url.includes("/drill/")) {
      return jsonResponse(url.endsWith("manifest.json") ? manifest : shard);
    }
    const path = url.slice(url.indexOf("/sim") + "/sim".length);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    if (path === "/accounts" && method === "POST") {
      sequence += 1;
      account = { id: `sim-${sequence}`, status: "ACTIVE", cursor: anchorIndex, orders: [] };
      return jsonResponse(view(account));
    }
    if (!account) return jsonResponse({ code: "NOT_FOUND", message: "simulation account not found" }, 404);
    const current = account;
    if (path.endsWith("/advance")) {
      if (current.cursor < endIndex) current.cursor += 1;
      return jsonResponse({ account: view(current), events: [] });
    }
    if (path.endsWith("/orders") && method === "POST") {
      sequence += 1;
      current.orders.push({
        id: `ord-${sequence}`,
        clientOrderId: String(body.clientOrderId),
        side: body.side as SimOrder["side"],
        orderType: body.orderType as SimOrder["orderType"],
        quantity: Number(body.quantity),
        limitPrice: null,
        stopPrice: null,
        takeProfit: null,
        stopLoss: null,
        status: "PENDING",
        reduceOnly: false,
        positionId: null,
        createdTime: shard.t[current.cursor] ?? 0,
        filledQuantity: 0,
        avgFillPrice: null,
        filledTime: null,
        rejectReason: null,
      });
      return jsonResponse(view(current));
    }
    if (path.includes("/orders/") && method === "DELETE") {
      const orderId = path.slice(path.lastIndexOf("/") + 1);
      const order = current.orders.find((candidate) => candidate.id === orderId);
      if (order) order.status = "CANCELED";
      return jsonResponse(view(current));
    }
    if (path.endsWith("/finish")) {
      current.status = "FINISHED";
      return jsonResponse(view(current));
    }
    return jsonResponse({ code: "BAD_REQUEST", message: `unexpected ${method} ${path}` }, 400);
  };
}

describe("drill store", () => {
  beforeEach(() => {
    clearDatasetCache();
    vi.stubGlobal("fetch", createFakeSim());
  });

  afterEach(() => {
    useDrillStore.getState().reset();
    vi.unstubAllGlobals();
  });

  it("starts from the server account and reveals bars only up to the cursor", async () => {
    await useDrillStore.getState().start(42);
    const { session, accountId, error } = useDrillStore.getState();

    expect(error).toBeNull();
    expect(session.status).toBe("active");
    expect(session.scenario!.contract).toBe(shard.contract);
    expect(session.scenario!.bars).toHaveLength(manifest.params.contextBars + 1);
    expect(session.cursor).toBe(session.scenario!.anchor);
    expect(session.scenario!.forwardBars).toBe(manifest.params.forwardBars);
    expect(engine.getAccount().id).toBe(accountId);
  });

  it("reveals exactly one bar per step", async () => {
    await useDrillStore.getState().start(7);
    const before = useDrillStore.getState().session.cursor;
    await useDrillStore.getState().next();
    expect(useDrillStore.getState().session.cursor).toBe(before + 1);
  });

  it("sends orders to the server and mirrors them into the order book", async () => {
    await useDrillStore.getState().start(11);
    const order = await drillSubmitOrder({ symbol: "MES", side: "BUY", type: "MARKET", quantity: 1 });

    expect(order.status).toBe("PENDING");
    expect(useDrillStore.getState().session.pendingOrderCount).toBe(1);
    expect(engine.getOrders().some((entry) => entry.id === order.id)).toBe(true);

    await expect(drillCancelOrder(order.id)).resolves.toEqual({ success: true });
    expect(engine.getOrders().find((entry) => entry.id === order.id)?.status).toBe("CANCELED");
    expect(useDrillStore.getState().session.pendingOrderCount).toBe(0);
  });

  it("refuses to start when the dataset cannot be fetched", async () => {
    vi.stubGlobal("fetch", async () => jsonResponse({}, 404));
    clearDatasetCache();
    await useDrillStore.getState().start(1);
    const state = useDrillStore.getState();
    expect(state.session.status).toBe("idle");
    expect(state.error).toMatch(/404|数据集/);
  });

  it("only trains on the IBKR micro contracts", async () => {
    await useDrillStore.getState().start(3, "BTCUSD");
    const state = useDrillStore.getState();
    expect(state.session.status).toBe("idle");
    expect(state.error).toMatch(/MES \/ MNQ/);
  });

  it("rejects orders on a symbol other than the training symbol", async () => {
    await useDrillStore.getState().start(5, "MES");
    await expect(
      drillSubmitOrder({ symbol: "MNQ", side: "BUY", type: "MARKET", quantity: 1 }),
    ).rejects.toThrow(/MES/);
  });
});
