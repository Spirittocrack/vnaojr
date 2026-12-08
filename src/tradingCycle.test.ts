// free signals: https://194-242-56-10.sslip.io/m/gh
import { describe, it, expect, vi } from "vitest";
import { runCycle } from "./tradingCycle.js";
import { RiskEngine } from "./risk/riskEngine.js";
import type { MarketSnapshot, SignalResult } from "./types.js";
import type { BinanceOrderResponse } from "./execution/binanceExecutionClient.js";

function sampleSnapshot(): MarketSnapshot {
  return {
    symbol: "XAUUSDT",
    asOf: 1000,
    lastPrice: 4000,
    recentCandles: [
      { openTime: 1, closeTime: 2, open: 3990, high: 4005, low: 3985, close: 4000, volume: 10 },
    ],
  };
}

function fakeMarketData() {
  return { getSnapshot: vi.fn(async () => sampleSnapshot()) } as unknown as import("./marketdata/binanceClient.js").BinanceMarketDataClient;
}

function fakeSignalLayer(result: SignalResult) {
  return { getSignal: vi.fn(async () => result) } as unknown as import("./signal/jevSignal.js").SignalLayer;
}

function fakeExecutionClient(equity: number, maxNotional = 1_000_000) {
  return {
    getAccountSummary: vi.fn(async () => ({
      totalWalletBalance: String(equity),
      totalUnrealizedProfit: "0",
      totalMarginBalance: String(equity),
      availableBalance: String(equity),
    })),
    getMaxNotional: vi.fn(async () => maxNotional),
  } as unknown as import("./execution/binanceExecutionClient.js").BinanceExecutionClient;
}

function fakeExecutionLayer(overrides: Partial<{
  enterMaker: () => Promise<{ status: string; order?: BinanceOrderResponse; reason?: string }>;
}> = {}) {
  const filledOrder: BinanceOrderResponse = {
    orderId: 1,
    symbol: "XAUUSDT",
    status: "FILLED",
    clientOrderId: "c1",
    price: "4000.00",
    origQty: "0.025",
    executedQty: "0.025",
    avgPrice: "4000.00",
    side: "BUY",
    type: "LIMIT",
    updateTime: 1000,
  };

  return {
    enterMaker:
      overrides.enterMaker ??
      vi.fn(async () => ({ status: "filled", order: filledOrder })),
    buildOrderRecord: vi.fn((decisionId, side, role, order) => ({
      orderId: String(order.orderId),
      decisionId,
      symbol: order.symbol,
      side,
      role,
      requestedPrice: Number(order.price),
      requestedQuantity: Number(order.origQty),
      status: "filled",
      filledPrice: Number(order.avgPrice),
      filledQuantity: Number(order.executedQty),
      timestamp: order.updateTime,
      raw: order,
    })),
    placeExitOrders: vi.fn(async () => ({
      stopOrder: { ...filledOrder, orderId: 2, type: "STOP_MARKET" },
      targetOrder: { ...filledOrder, orderId: 3, type: "TAKE_PROFIT_MARKET" },
    })),
    buildTradeRecord: vi.fn((params) => ({
      tradeId: "trade-1",
      decisionId: params.decisionId,
      symbol: params.plan.symbol,
      side: params.plan.side,
      entryOrder: params.entryOrder,
      quantity: params.entryOrder.filledQuantity,
      feesUsdt: params.feesUsdt,
      fundingUsdt: params.fundingUsdt,
      openedAt: params.openedAt,
      status: "open",
    })),
  } as unknown as import("./execution/executionLayer.js").ExecutionLayer;
}

const RISK_CONFIG = {
  confidenceThreshold: 0.75,
  riskPerTradePct: 0.01,
  stopLossPct: 0.0035,
  riskRewardRatio: 3,
  maxDrawdownPct: 0.15,
};

describe("runCycle", () => {
  it("executes a full accept -> maker fill -> exit orders flow on a high-confidence signal", async () => {
    const riskEngine = new RiskEngine(RISK_CONFIG, 10000);
    const signalResult: SignalResult = {
      ok: true,
      signal: {
        requestId: "r1",
        symbol: "XAUUSDT",
        askedAt: 1,
        receivedAt: 2,
        probabilityLong: 0.9,
        confidence: 0.85,
        rawRequest: {},
        rawResponse: {},
      },
    };

    const executionLayer = fakeExecutionLayer();
    const result = await runCycle({
      marketData: fakeMarketData(),
      signalLayer: fakeSignalLayer(signalResult),
      riskEngine,
      executionClient: fakeExecutionClient(10000),
      executionLayer,
      symbol: "XAUUSDT",
      onLog: () => {},
    });

    expect(result.decision.outcome).toBe("accepted");
    expect(result.trade).toBeDefined();
    expect(executionLayer.enterMaker).toHaveBeenCalledOnce();
    expect(executionLayer.placeExitOrders).toHaveBeenCalledOnce();
  });

  it("takes no execution action when confidence is below threshold", async () => {
    const riskEngine = new RiskEngine(RISK_CONFIG, 10000);
    const signalResult: SignalResult = {
      ok: true,
      signal: {
        requestId: "r2",
        symbol: "XAUUSDT",
        askedAt: 1,
        receivedAt: 2,
        probabilityLong: 0.62,
        confidence: 0.24, // the real value seen in the task 4 live smoke test
        rawRequest: {},
        rawResponse: {},
      },
    };

    const executionLayer = fakeExecutionLayer();
    const result = await runCycle({
      marketData: fakeMarketData(),
      signalLayer: fakeSignalLayer(signalResult),
      riskEngine,
      executionClient: fakeExecutionClient(10000),
      executionLayer,
      symbol: "XAUUSDT",
      onLog: () => {},
    });

    expect(result.decision.outcome).toBe("rejected_below_threshold");
    expect(result.trade).toBeUndefined();
    expect(executionLayer.enterMaker).not.toHaveBeenCalled();
  });

  it("holds (no execution action) when the signal layer errors", async () => {
    const riskEngine = new RiskEngine(RISK_CONFIG, 10000);
    const signalResult: SignalResult = {
      ok: false,
      error: { requestId: "r3", symbol: "XAUUSDT", askedAt: 1, error: "401 unauthorized" },
    };

    const executionLayer = fakeExecutionLayer();
    const result = await runCycle({
      marketData: fakeMarketData(),
      signalLayer: fakeSignalLayer(signalResult),
      riskEngine,
      executionClient: fakeExecutionClient(10000),
      executionLayer,
      symbol: "XAUUSDT",
      onLog: () => {},
    });

    expect(result.decision.outcome).toBe("rejected_signal_error");
    expect(executionLayer.enterMaker).not.toHaveBeenCalled();
  });

  it("rejects on drawdown breaker and takes no execution action, even with a high-confidence signal", async () => {
    const riskEngine = new RiskEngine(RISK_CONFIG, 10000);
    const signalResult: SignalResult = {
      ok: true,
      signal: {
        requestId: "r4",
        symbol: "XAUUSDT",
        askedAt: 1,
        receivedAt: 2,
        probabilityLong: 0.95,
        confidence: 0.9,
        rawRequest: {},
        rawResponse: {},
      },
    };

    const executionLayer = fakeExecutionLayer();
    // Account equity crashed 20% - drawdown breaker should trip during
    // this cycle's own equity sync, before the signal is even evaluated.
    const result = await runCycle({
      marketData: fakeMarketData(),
      signalLayer: fakeSignalLayer(signalResult),
      riskEngine,
      executionClient: fakeExecutionClient(8000),
      executionLayer,
      symbol: "XAUUSDT",
      onLog: () => {},
    });

    expect(result.decision.outcome).toBe("rejected_drawdown_breaker");
    expect(executionLayer.enterMaker).not.toHaveBeenCalled();
  });

  it("does not place exit orders when the maker entry does not fill", async () => {
    const riskEngine = new RiskEngine(RISK_CONFIG, 10000);
    const signalResult: SignalResult = {
      ok: true,
      signal: {
        requestId: "r5",
        symbol: "XAUUSDT",
        askedAt: 1,
        receivedAt: 2,
        probabilityLong: 0.9,
        confidence: 0.85,
        rawRequest: {},
        rawResponse: {},
      },
    };

    const executionLayer = fakeExecutionLayer({
      enterMaker: vi.fn(async () => ({ status: "not_filled", reason: "timed out" })),
    });

    const result = await runCycle({
      marketData: fakeMarketData(),
      signalLayer: fakeSignalLayer(signalResult),
      riskEngine,
      executionClient: fakeExecutionClient(10000),
      executionLayer,
      symbol: "XAUUSDT",
      onLog: () => {},
    });

    expect(result.decision.outcome).toBe("accepted");
    expect(result.note).toBe("entry_not_filled");
    expect(result.trade).toBeUndefined();
    expect(executionLayer.placeExitOrders).not.toHaveBeenCalled();
  });

  it("clamps position size to the account's max notional when the shrink needed is moderate", async () => {
    // quantity ~3.57 XAU @ 4000 = ~$14,285 notional at 1% risk on 4999.59
    // equity. A cap of $10,000 requires shrinking to ~70% of that size -
    // within the clamp-rather-than-reject range - so this must come back
    // ACCEPTED with a smaller, feasible quantity, not fail at execution time.
    const riskEngine = new RiskEngine(RISK_CONFIG, 4999.59);
    const signalResult: SignalResult = {
      ok: true,
      signal: {
        requestId: "r6",
        symbol: "XAUUSDT",
        askedAt: 1,
        receivedAt: 2,
        probabilityLong: 0.9,
        confidence: 0.79,
        rawRequest: {},
        rawResponse: {},
      },
    };

    const executionLayer = fakeExecutionLayer();
    const result = await runCycle({
      marketData: fakeMarketData(), // lastPrice: 4000 in this fixture
      signalLayer: fakeSignalLayer(signalResult),
      riskEngine,
      executionClient: fakeExecutionClient(4999.59, 10000),
      executionLayer,
      symbol: "XAUUSDT",
      onLog: () => {},
    });

    expect(result.decision.outcome).toBe("accepted");
    expect(result.decision.plan?.notionalClamped).toBe(true);
    const plan = result.decision.plan!;
    expect(plan.quantity * plan.entryPrice).toBeLessThanOrEqual(10000 + 1e-6);
  });

  it("rejects (rejected_other) instead of silently taking a token position when the account's leverage cap is far below the risk-based size (regression: reproduces the real 50x-leverage bug found in live testing)", async () => {
    // This reproduces the exact real-world numbers from the live bug:
    // ~$14,285 risk-based notional against a real $5,000 max-notional cap
    // at 50x leverage - a >2x overshoot, which the risk engine correctly
    // refuses to silently shrink into a token-sized, no-longer-meaningful
    // position. Before the fix, this scenario surfaced as an opaque
    // Binance 400 error at order-placement time instead of a clear,
    // pre-flight decision-level rejection.
    const riskEngine = new RiskEngine(RISK_CONFIG, 4999.59);
    const signalResult: SignalResult = {
      ok: true,
      signal: {
        requestId: "r7",
        symbol: "XAUUSDT",
        askedAt: 1,
        receivedAt: 2,
        probabilityLong: 0.9,
        confidence: 0.79,
        rawRequest: {},
        rawResponse: {},
      },
    };

    const executionLayer = fakeExecutionLayer();
    const result = await runCycle({
      marketData: fakeMarketData(), // lastPrice: 4000
      signalLayer: fakeSignalLayer(signalResult),
      riskEngine,
      executionClient: fakeExecutionClient(4999.59, 5000), // real testnet cap from the bug
      executionLayer,
      symbol: "XAUUSDT",
      onLog: () => {},
    });

    expect(result.decision.outcome).toBe("rejected_other");
    expect(result.decision.plan).toBeUndefined();
    expect(result.decision.reason).toContain("max allowable notional");
    expect(executionLayer.enterMaker).not.toHaveBeenCalled();
  });
});
