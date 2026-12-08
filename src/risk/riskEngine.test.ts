// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { describe, it, expect } from "vitest";
import { RiskEngine, type RiskConfig } from "./riskEngine.js";
import type { JevSignal, SignalResult } from "../types.js";

const BASE_CONFIG: RiskConfig = {
  confidenceThreshold: 0.75,
  riskPerTradePct: 0.01,
  stopLossPct: 0.0035,
  riskRewardRatio: 3,
  maxDrawdownPct: 0.15,
};

function fakeSignal(overrides: Partial<JevSignal> = {}): JevSignal {
  return {
    requestId: "req-1",
    symbol: "XAUUSDT",
    askedAt: 1000,
    receivedAt: 1050,
    probabilityLong: 0.9,
    confidence: 0.8,
    rawRequest: {},
    rawResponse: {},
    ...overrides,
  };
}

function ok(overrides: Partial<JevSignal> = {}): SignalResult {
  return { ok: true, signal: fakeSignal(overrides) };
}

function errored(message = "network error"): SignalResult {
  return {
    ok: false,
    error: {
      requestId: "req-err",
      symbol: "XAUUSDT",
      askedAt: 1000,
      error: message,
    },
  };
}

describe("RiskEngine.decide - confidence threshold", () => {
  it("accepts a long signal when confidence clears the threshold", () => {
    const engine = new RiskEngine(BASE_CONFIG, 10000);
    const decision = engine.decide(
      "XAUUSDT",
      ok({ probabilityLong: 0.9, confidence: 0.8 }),
      { equity: 10000 },
      4000
    );
    expect(decision.outcome).toBe("accepted");
    expect(decision.side).toBe("long");
    expect(decision.plan).toBeDefined();
  });

  it("accepts a short signal when probabilityLong is low and confidence clears threshold", () => {
    const engine = new RiskEngine(BASE_CONFIG, 10000);
    const decision = engine.decide(
      "XAUUSDT",
      ok({ probabilityLong: 0.05, confidence: 0.9 }),
      { equity: 10000 },
      4000
    );
    expect(decision.outcome).toBe("accepted");
    expect(decision.side).toBe("short");
  });

  it("rejects when confidence is below threshold (e.g. 62/38 split, confidence 0.24)", () => {
    const engine = new RiskEngine(BASE_CONFIG, 10000);
    const decision = engine.decide(
      "XAUUSDT",
      ok({ probabilityLong: 0.62, confidence: 0.24 }),
      { equity: 10000 },
      4000
    );
    expect(decision.outcome).toBe("rejected_below_threshold");
    expect(decision.plan).toBeUndefined();
    expect(decision.reason).toContain("below threshold");
  });

  it("rejects when confidence exactly equals threshold minus epsilon", () => {
    const engine = new RiskEngine(BASE_CONFIG, 10000);
    const decision = engine.decide(
      "XAUUSDT",
      ok({ probabilityLong: 0.8, confidence: 0.7499 }),
      { equity: 10000 },
      4000
    );
    expect(decision.outcome).toBe("rejected_below_threshold");
  });

  it("accepts when confidence exactly equals the threshold", () => {
    const engine = new RiskEngine(BASE_CONFIG, 10000);
    const decision = engine.decide(
      "XAUUSDT",
      ok({ probabilityLong: 0.8, confidence: 0.75 }),
      { equity: 10000 },
      4000
    );
    expect(decision.outcome).toBe("accepted");
  });

  it("treats a missing confidence field as zero confidence (rejects)", () => {
    const engine = new RiskEngine(BASE_CONFIG, 10000);
    const signal = fakeSignal({ probabilityLong: 0.9 });
    delete (signal as { confidence?: number }).confidence;
    const decision = engine.decide(
      "XAUUSDT",
      { ok: true, signal },
      { equity: 10000 },
      4000
    );
    expect(decision.outcome).toBe("rejected_below_threshold");
  });
});

describe("RiskEngine.decide - signal errors (hold, no fallback)", () => {
  it("rejects with rejected_signal_error and does not throw when the signal layer errors", () => {
    const engine = new RiskEngine(BASE_CONFIG, 10000);
    const decision = engine.decide(
      "XAUUSDT",
      errored("401 unauthorized"),
      { equity: 10000 },
      4000
    );
    expect(decision.outcome).toBe("rejected_signal_error");
    expect(decision.plan).toBeUndefined();
    expect(decision.reason).toContain("401 unauthorized");
  });
});

describe("RiskEngine - position sizing and stop/target", () => {
  it("sizes a long position so a full stop-out loses exactly riskPerTradePct of equity", () => {
    const engine = new RiskEngine(BASE_CONFIG, 10000);
    const plan = engine.planTrade("XAUUSDT", "long", 4000, { equity: 10000 });

    // riskUsdt = 10000 * 0.01 = 100
    expect(plan.riskUsdt).toBeCloseTo(100);
    // stopDistance = 4000 * 0.0035 = 14
    expect(plan.stopPrice).toBeCloseTo(4000 - 14);
    // targetDistance = 14 * 3 = 42
    expect(plan.targetPrice).toBeCloseTo(4000 + 42);
    // quantity = 100 / 14
    expect(plan.quantity).toBeCloseTo(100 / 14);
    // loss at stop = quantity * stopDistance = riskUsdt
    expect(plan.quantity * 14).toBeCloseTo(plan.riskUsdt);
  });

  it("sizes a short position with stop above entry and target below entry", () => {
    const engine = new RiskEngine(BASE_CONFIG, 10000);
    const plan = engine.planTrade("XAUUSDT", "short", 4000, { equity: 10000 });

    expect(plan.stopPrice).toBeGreaterThan(plan.entryPrice);
    expect(plan.targetPrice).toBeLessThan(plan.entryPrice);
    expect(plan.riskUsdt).toBeCloseTo(100);
  });

  it("maintains a 1:3 risk-reward ratio between stop distance and target distance", () => {
    const engine = new RiskEngine(BASE_CONFIG, 10000);
    const plan = engine.planTrade("XAUUSDT", "long", 4000, { equity: 10000 });
    const stopDistance = plan.entryPrice - plan.stopPrice;
    const targetDistance = plan.targetPrice - plan.entryPrice;
    expect(targetDistance / stopDistance).toBeCloseTo(3);
  });

  it("scales position size with account equity", () => {
    const engine = new RiskEngine(BASE_CONFIG, 10000);
    const smallPlan = engine.planTrade("XAUUSDT", "long", 4000, { equity: 10000 });
    const bigPlan = engine.planTrade("XAUUSDT", "long", 4000, { equity: 20000 });
    expect(bigPlan.quantity).toBeCloseTo(smallPlan.quantity * 2);
    expect(bigPlan.riskUsdt).toBeCloseTo(smallPlan.riskUsdt * 2);
  });

  it("throws on non-positive entry price (programmer error)", () => {
    const engine = new RiskEngine(BASE_CONFIG, 10000);
    expect(() => engine.planTrade("XAUUSDT", "long", 0, { equity: 10000 })).toThrow();
    expect(() => engine.planTrade("XAUUSDT", "long", -5, { equity: 10000 })).toThrow();
  });
});

describe("RiskEngine - max drawdown circuit breaker", () => {
  it("does not trip below the drawdown threshold", () => {
    const engine = new RiskEngine(BASE_CONFIG, 10000);
    engine.updateEquity(9000); // 10% drawdown, threshold is 15%
    expect(engine.isDrawdownBreakerTripped).toBe(false);
  });

  it("trips exactly at the drawdown threshold", () => {
    const engine = new RiskEngine(BASE_CONFIG, 10000);
    engine.updateEquity(8500); // exactly 15% drawdown
    expect(engine.isDrawdownBreakerTripped).toBe(true);
  });

  it("trips beyond the drawdown threshold", () => {
    const engine = new RiskEngine(BASE_CONFIG, 10000);
    engine.updateEquity(7000); // 30% drawdown
    expect(engine.isDrawdownBreakerTripped).toBe(true);
  });

  it("rejects all subsequent decisions once tripped, even high-confidence ones", () => {
    const engine = new RiskEngine(BASE_CONFIG, 10000);
    engine.updateEquity(8000); // 20% drawdown, breaker trips

    const decision = engine.decide(
      "XAUUSDT",
      ok({ probabilityLong: 0.99, confidence: 0.99 }),
      { equity: 8000 },
      4000
    );
    expect(decision.outcome).toBe("rejected_drawdown_breaker");
    expect(decision.plan).toBeUndefined();
  });

  it("does NOT auto-resume after equity recovers - stays tripped until manual reset", () => {
    const engine = new RiskEngine(BASE_CONFIG, 10000);
    engine.updateEquity(8000); // trips breaker
    expect(engine.isDrawdownBreakerTripped).toBe(true);

    engine.updateEquity(10000); // equity fully recovers
    expect(engine.isDrawdownBreakerTripped).toBe(true); // still tripped

    engine.resetDrawdownBreaker(); // explicit operator action
    expect(engine.isDrawdownBreakerTripped).toBe(false);
  });

  it("tracks a rising equity peak, so drawdown is measured from the new high", () => {
    const engine = new RiskEngine(BASE_CONFIG, 10000);
    engine.updateEquity(12000); // new peak
    expect(engine.currentDrawdown(12000)).toBeCloseTo(0);

    engine.updateEquity(10500); // down from the new peak of 12000, ~12.5% drawdown
    expect(engine.currentDrawdown(10500)).toBeCloseTo((12000 - 10500) / 12000);
    expect(engine.isDrawdownBreakerTripped).toBe(false); // 12.5% < 15%
  });

  it("resetDrawdownBreaker does not reset the equity peak", () => {
    const engine = new RiskEngine(BASE_CONFIG, 10000);
    engine.updateEquity(8000); // trips at 20% drawdown from peak 10000
    engine.resetDrawdownBreaker();
    // Peak is still 10000, so a small further dip should measure from 10000, not 8000.
    expect(engine.currentDrawdown(8500)).toBeCloseTo(0.15);
  });
});

describe("RiskEngine - margin/leverage-aware position sizing (maxNotional)", () => {
  it("does not clamp when the risk-based notional is within maxNotional", () => {
    const engine = new RiskEngine(BASE_CONFIG, 10000);
    const plan = engine.planTrade("XAUUSDT", "long", 4000, { equity: 10000 }, 1_000_000);
    expect(plan.notionalClamped).toBeFalsy();
    expect(plan.quantity).toBeCloseTo(100 / 14); // unchanged from the no-cap case
  });

  it("clamps quantity down to fit maxNotional when the shrink needed is moderate (<=50%)", () => {
    const engine = new RiskEngine(BASE_CONFIG, 4999.59);
    // risk-based quantity ~3.57 @ 4000 = ~$14,285 notional; cap $10,000
    // requires shrinking to ~70% of that size - within the clamp range.
    const plan = engine.planTrade("XAUUSDT", "long", 4000, { equity: 4999.59 }, 10000);
    expect(plan.notionalClamped).toBe(true);
    expect(plan.quantity * plan.entryPrice).toBeLessThanOrEqual(10000 + 1e-6);
  });

  it("throws instead of clamping when the shrink needed would exceed 50% (reproduces the real 50x-leverage bug)", () => {
    const engine = new RiskEngine(BASE_CONFIG, 4999.59);
    // risk-based quantity ~3.57 @ 4000 = ~$14,285 notional; real testnet
    // cap was $5,000 - a >2x overshoot, well past the clamp threshold.
    expect(() =>
      engine.planTrade("XAUUSDT", "long", 4000, { equity: 4999.59 }, 5000)
    ).toThrow(/max allowable notional/);
  });

  it("decide() surfaces an infeasible plan as rejected_other, not a thrown error", () => {
    const engine = new RiskEngine(BASE_CONFIG, 4999.59);
    const decision = engine.decide(
      "XAUUSDT",
      ok({ probabilityLong: 0.9, confidence: 0.79 }),
      { equity: 4999.59 },
      4000,
      5000 // the real bug's max notional cap
    );
    expect(decision.outcome).toBe("rejected_other");
    expect(decision.plan).toBeUndefined();
    expect(decision.reason).toContain("max allowable notional");
  });

  it("decide() notes in the reason text when a plan's notional was clamped", () => {
    const engine = new RiskEngine(BASE_CONFIG, 4999.59);
    const decision = engine.decide(
      "XAUUSDT",
      ok({ probabilityLong: 0.9, confidence: 0.79 }),
      { equity: 4999.59 },
      4000,
      10000
    );
    expect(decision.outcome).toBe("accepted");
    expect(decision.plan?.notionalClamped).toBe(true);
    expect(decision.reason).toContain("reduced");
  });

  it("decide() without a maxNotional argument behaves exactly as before (backward compatible)", () => {
    const engine = new RiskEngine(BASE_CONFIG, 10000);
    const decision = engine.decide(
      "XAUUSDT",
      ok({ probabilityLong: 0.9, confidence: 0.8 }),
      { equity: 10000 },
      4000
      // no maxNotional passed
    );
    expect(decision.outcome).toBe("accepted");
    expect(decision.plan?.notionalClamped).toBeFalsy();
  });
});

describe("RiskEngine - config validation", () => {
  it("rejects an out-of-range confidenceThreshold", () => {
    expect(
      () => new RiskEngine({ ...BASE_CONFIG, confidenceThreshold: 1.5 }, 10000)
    ).toThrow();
  });

  it("rejects a riskPerTradePct above the 5% sanity ceiling (guards against a 25% mistake)", () => {
    expect(
      () => new RiskEngine({ ...BASE_CONFIG, riskPerTradePct: 0.25 }, 10000)
    ).toThrow();
  });

  it("rejects a maxDrawdownPct above the 50% sanity ceiling", () => {
    expect(
      () => new RiskEngine({ ...BASE_CONFIG, maxDrawdownPct: 0.6 }, 10000)
    ).toThrow();
  });

  it("rejects a riskRewardRatio below 1", () => {
    expect(
      () => new RiskEngine({ ...BASE_CONFIG, riskRewardRatio: 0.5 }, 10000)
    ).toThrow();
  });

  it("rejects a non-positive starting equity", () => {
    expect(() => new RiskEngine(BASE_CONFIG, 0)).toThrow();
    expect(() => new RiskEngine(BASE_CONFIG, -100)).toThrow();
  });
});
