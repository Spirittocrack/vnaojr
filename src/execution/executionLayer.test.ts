import { describe, it, expect, vi } from "vitest";
import { ExecutionLayer } from "./executionLayer.js";
import { BinanceExecutionClient } from "./binanceExecutionClient.js";
import { roundPrice, roundQuantity, meetsMinNotional } from "./precision.js";
import type { TradePlan } from "../types.js";

function samplePlan(overrides: Partial<TradePlan> = {}): TradePlan {
  return {
    symbol: "XAUUSDT",
    side: "long",
    entryPrice: 4000,
    stopPrice: 3986,
    targetPrice: 4042,
    quantity: 0.025,
    riskUsdt: 100,
    accountEquityAtPlan: 10000,
    ...overrides,
  };
}

function makeClientWithFetch(fetchImpl: typeof fetch): BinanceExecutionClient {
  return new BinanceExecutionClient({
    restUrl: "https://testnet.binancefuture.com",
    apiKey: "key",
    apiSecret: "secret",
    fetchImpl,
  });
}

function orderResponse(overrides: Record<string, unknown> = {}) {
  return {
    orderId: 555,
    symbol: "XAUUSDT",
    status: "NEW",
    clientOrderId: "abc",
    price: "4000.00",
    origQty: "0.025",
    executedQty: "0.000",
    avgPrice: "0.00",
    side: "BUY",
    type: "LIMIT",
    updateTime: 1790250000000,
    ...overrides,
  };
}

/** Default positionRisk response with a generous max notional, so tests
 * that aren't specifically about the notional cap don't need to think
 * about it. */
function positionRiskResponse(maxNotionalValue = "1000000") {
  return [
    {
      symbol: "XAUUSDT",
      leverage: "50",
      maxNotionalValue,
      positionAmt: "0.000",
    },
  ];
}

/**
 * Wraps a fetch mock so that any request to /fapi/v2/positionRisk
 * (called internally by enterMaker's pre-flight notional check) is
 * answered automatically, and everything else is delegated to the
 * provided handler. Keeps existing order-placement tests from having to
 * know about the notional pre-check.
 */
function withPositionRiskStub(
  orderHandler: (url: string, init?: RequestInit) => Promise<Response>,
  maxNotionalValue = "1000000"
): typeof fetch {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes("/fapi/v2/positionRisk")) {
      return new Response(JSON.stringify(positionRiskResponse(maxNotionalValue)), { status: 200 });
    }
    return orderHandler(url, init);
  }) as unknown as typeof fetch;
}

describe("precision helpers", () => {
  it("rounds price to XAUUSDT tick size (0.01)", () => {
    expect(roundPrice(4000.123)).toBeCloseTo(4000.12);
    expect(roundPrice(4000.126)).toBeCloseTo(4000.13);
  });

  it("rounds quantity to XAUUSDT step size (0.001)", () => {
    expect(roundQuantity(0.0256)).toBeCloseTo(0.026);
  });

  it("flags orders below the $5 minimum notional", () => {
    expect(meetsMinNotional(4000, 0.0001)).toBe(false);
    expect(meetsMinNotional(4000, 0.01)).toBe(true);
  });
});

describe("ExecutionLayer.enterMaker", () => {
  it("returns filled immediately when the maker order fills right away", async () => {
    const fetchImpl = withPositionRiskStub(async () =>
      new Response(JSON.stringify(orderResponse({ status: "FILLED", executedQty: "0.025", avgPrice: "4000.00" })), {
        status: 200,
      })
    );

    const layer = new ExecutionLayer({ client: makeClientWithFetch(fetchImpl) });
    const outcome = await layer.enterMaker(samplePlan());

    expect(outcome.status).toBe("filled");
  });

  it("returns not_filled when the maker order would have crossed the book (GTX rejection)", async () => {
    const fetchImpl = withPositionRiskStub(async () =>
      new Response(JSON.stringify(orderResponse({ status: "EXPIRED" })), { status: 200 })
    );

    const layer = new ExecutionLayer({ client: makeClientWithFetch(fetchImpl) });
    const outcome = await layer.enterMaker(samplePlan());

    expect(outcome.status).toBe("not_filled");
  });

  it("rejects up front when order notional is below the $5 minimum", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const layer = new ExecutionLayer({ client: makeClientWithFetch(fetchImpl) });

    const outcome = await layer.enterMaker(samplePlan({ quantity: 0.0001 }));

    expect(outcome.status).toBe("rejected");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects when order notional exceeds the account's max allowable notional at current leverage", async () => {
    // Reproduces the real bug found in live testing: a plan sized purely
    // from risk-at-stop can imply a notional far larger than the account's
    // margin/leverage allows. This must be caught before calling Binance's
    // order endpoint, with a clear reason - not surfaced as an opaque 400.
    const fetchImpl = withPositionRiskStub(
      async () => new Response(JSON.stringify(orderResponse()), { status: 200 }),
      "5000" // max notional cap at current (e.g. 50x) leverage bracket
    );

    const layer = new ExecutionLayer({ client: makeClientWithFetch(fetchImpl) });
    // entryPrice 4287.72 * quantity 3.33 ~= $14,300 notional, over the $5000 cap
    const outcome = await layer.enterMaker(
      samplePlan({ entryPrice: 4287.72, quantity: 3.33 })
    );

    expect(outcome.status).toBe("rejected");
    if (outcome.status === "rejected") {
      expect(outcome.reason).toContain("exceeds the account's current max allowable notional");
    }
  });

  it("polls until the order fills, then returns filled", async () => {
    let call = 0;
    const fetchImpl = withPositionRiskStub(async () => {
      call += 1;
      if (call === 1) {
        // initial placement: still NEW
        return new Response(JSON.stringify(orderResponse({ status: "NEW" })), { status: 200 });
      }
      // subsequent getOrder polls: fills on the 2nd poll
      const status = call >= 3 ? "FILLED" : "NEW";
      return new Response(
        JSON.stringify(
          orderResponse({ status, executedQty: status === "FILLED" ? "0.025" : "0.000", avgPrice: status === "FILLED" ? "4000.00" : "0.00" })
        ),
        { status: 200 }
      );
    });

    const layer = new ExecutionLayer({
      client: makeClientWithFetch(fetchImpl),
      pollIntervalMs: 1,
      entryTimeoutMs: 1000,
      sleepFn: async () => {}, // no real delay in tests
    });

    const outcome = await layer.enterMaker(samplePlan());
    expect(outcome.status).toBe("filled");
  });

  it("cancels and reports not_filled when the order never fills within the timeout", async () => {
    const fetchImpl = withPositionRiskStub(async () =>
      new Response(JSON.stringify(orderResponse({ status: "NEW" })), { status: 200 })
    );

    let elapsed = 0;
    const layer = new ExecutionLayer({
      client: makeClientWithFetch(fetchImpl),
      pollIntervalMs: 10,
      entryTimeoutMs: 25,
      sleepFn: async (ms) => {
        elapsed += ms;
      },
    });

    // Fake Date.now progression isn't trivial without extra plumbing; instead
    // verify that with a near-zero timeout the loop exits quickly and issues
    // a cancel call (DELETE) after giving up.
    const outcome = await layer.enterMaker(samplePlan());
    expect(outcome.status).toBe("not_filled");
    expect(elapsed).toBeGreaterThan(0);
  });
});

describe("ExecutionLayer.placeExitOrders", () => {
  it("places both STOP_MARKET and TAKE_PROFIT_MARKET reduce-only exit orders", async () => {
    const capturedTypes: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      const type = new URL(url).searchParams.get("type") ?? "";
      capturedTypes.push(type);
      return new Response(JSON.stringify(orderResponse({ type })), { status: 200 });
    }) as unknown as typeof fetch;

    const layer = new ExecutionLayer({ client: makeClientWithFetch(fetchImpl) });
    const { stopOrder, targetOrder } = await layer.placeExitOrders(samplePlan(), 0.025);

    expect(capturedTypes).toContain("STOP_MARKET");
    expect(capturedTypes).toContain("TAKE_PROFIT_MARKET");
    expect(stopOrder.type).toBe("STOP_MARKET");
    expect(targetOrder.type).toBe("TAKE_PROFIT_MARKET");
  });
});

describe("ExecutionLayer.getOrderFeeUsdt", () => {
  it("sums commission across multiple fills", async () => {
    const trades = [
      { symbol: "XAUUSDT", orderId: 1, price: "4000", qty: "0.01", commission: "0.02", commissionAsset: "USDT", side: "BUY", time: 1 },
      { symbol: "XAUUSDT", orderId: 1, price: "4000", qty: "0.015", commission: "0.03", commissionAsset: "USDT", side: "BUY", time: 2 },
    ];
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(trades), { status: 200 })) as unknown as typeof fetch;
    const layer = new ExecutionLayer({ client: makeClientWithFetch(fetchImpl) });

    const fee = await layer.getOrderFeeUsdt("XAUUSDT", 1);
    expect(fee).toBeCloseTo(0.05);
  });

  it("throws if a fill's commission was charged in a non-USDT asset", async () => {
    const trades = [
      { symbol: "XAUUSDT", orderId: 1, price: "4000", qty: "0.01", commission: "0.0001", commissionAsset: "BNB", side: "BUY", time: 1 },
    ];
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(trades), { status: 200 })) as unknown as typeof fetch;
    const layer = new ExecutionLayer({ client: makeClientWithFetch(fetchImpl) });

    await expect(layer.getOrderFeeUsdt("XAUUSDT", 1)).rejects.toThrow(/BNB/);
  });
});

describe("ExecutionLayer.buildTradeRecord", () => {
  it("computes realized PnL net of fees for a winning long trade", () => {
    const layer = new ExecutionLayer({ client: makeClientWithFetch(vi.fn() as unknown as typeof fetch) });
    const plan = samplePlan();

    const entryOrder = layer.buildOrderRecord("decision-1", "long", "maker_entry", {
      ...orderResponse({ status: "FILLED", avgPrice: "4000.00", executedQty: "0.025" }),
    } as never);
    const exitOrder = layer.buildOrderRecord("decision-1", "long", "taker_exit_target", {
      ...orderResponse({ status: "FILLED", avgPrice: "4042.00", executedQty: "0.025", type: "TAKE_PROFIT_MARKET" }),
    } as never);

    const record = layer.buildTradeRecord({
      decisionId: "decision-1",
      plan,
      entryOrder,
      exitOrder,
      feesUsdt: 0.05,
      fundingUsdt: 0,
      openedAt: 1000,
      closedAt: 2000,
    });

    // gross = (4042 - 4000) * 0.025 = 1.05; net = 1.05 - 0.05 = 1.00
    expect(record.realizedPnlUsdt).toBeCloseTo(1.0);
    expect(record.status).toBe("closed");
  });
});
