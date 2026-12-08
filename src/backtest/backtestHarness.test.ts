import { describe, it, expect } from "vitest";
import {
  replayDecisions,
  computeWhatIfPnl,
  buildBacktestReport,
  type WhatIfRiskConfig,
} from "./backtestHarness.js";
import type { RuleDecision, TradeRecord } from "../types.js";

function decisionWithSignal(
  outcome: RuleDecision["outcome"],
  confidence: number,
  probabilityLong = 0.9
): RuleDecision {
  return {
    decisionId: `d-${confidence}`,
    symbol: "XAUUSDT",
    timestamp: 1000,
    outcome,
    confidenceThreshold: 0.75,
    reason: "test",
    side: probabilityLong >= 0.5 ? "long" : "short",
    probabilityLong,
    signal: {
      requestId: "r",
      symbol: "XAUUSDT",
      askedAt: 1,
      receivedAt: 2,
      probabilityLong,
      confidence,
      rawRequest: {},
      rawResponse: {},
    },
  };
}

function decisionWithoutSignal(outcome: RuleDecision["outcome"]): RuleDecision {
  return {
    decisionId: "d-no-signal",
    symbol: "XAUUSDT",
    timestamp: 1000,
    outcome,
    confidenceThreshold: 0.75,
    reason: "test",
  };
}

const WHAT_IF: WhatIfRiskConfig = {
  confidenceThreshold: 0.6,
  riskPerTradePct: 0.02,
  stopLossPct: 0.0035,
  riskRewardRatio: 3,
};

describe("replayDecisions", () => {
  it("flags a historically-rejected decision that would now accept under a lower threshold", () => {
    const decisions = [decisionWithSignal("rejected_below_threshold", 0.63)];
    const replayed = replayDecisions(decisions, WHAT_IF);
    expect(replayed[0]?.actualOutcome).toBe("rejected_below_threshold");
    expect(replayed[0]?.whatIfOutcome).toBe("accepted"); // 0.63 >= 0.6
  });

  it("flags a historically-accepted decision that would now reject under a higher threshold", () => {
    const decisions = [decisionWithSignal("accepted", 0.8)];
    const strictWhatIf: WhatIfRiskConfig = { ...WHAT_IF, confidenceThreshold: 0.9 };
    const replayed = replayDecisions(decisions, strictWhatIf);
    expect(replayed[0]?.actualOutcome).toBe("accepted");
    expect(replayed[0]?.whatIfOutcome).toBe("rejected_below_threshold");
  });

  it("marks decisions with no signal (drawdown breaker / signal error) as not_applicable", () => {
    const decisions = [
      decisionWithoutSignal("rejected_drawdown_breaker"),
      decisionWithoutSignal("rejected_signal_error"),
    ];
    const replayed = replayDecisions(decisions, WHAT_IF);
    expect(replayed[0]?.whatIfOutcome).toBe("not_applicable");
    expect(replayed[1]?.whatIfOutcome).toBe("not_applicable");
  });
});

function closedTrade(overrides: Partial<TradeRecord> = {}): TradeRecord {
  return {
    tradeId: "t1",
    decisionId: "d1",
    symbol: "XAUUSDT",
    side: "long",
    entryOrder: {
      orderId: "1",
      decisionId: "d1",
      symbol: "XAUUSDT",
      side: "long",
      role: "maker_entry",
      requestedPrice: 4000,
      requestedQuantity: 0.025,
      status: "filled",
      timestamp: 1000,
    },
    entryPrice: 4000,
    exitPrice: 4042,
    quantity: 0.025,
    feesUsdt: 0.1,
    fundingUsdt: 0,
    realizedPnlUsdt: 1.0, // (4042-4000)*0.025 - fees, matches executionLayer test fixture
    openedAt: 1000,
    closedAt: 2000,
    status: "closed",
    ...overrides,
  };
}

describe("computeWhatIfPnl", () => {
  it("scales PnL linearly with the ratio of risk percentages", () => {
    const trade = closedTrade({ realizedPnlUsdt: 1.0 });
    const result = computeWhatIfPnl(trade, 0.01, 0.02); // double the risk
    expect(result?.whatIfPnlUsdt).toBeCloseTo(2.0);
  });

  it("returns a smaller what-if PnL for a lower what-if risk %", () => {
    const trade = closedTrade({ realizedPnlUsdt: 1.0 });
    const result = computeWhatIfPnl(trade, 0.01, 0.005); // half the risk
    expect(result?.whatIfPnlUsdt).toBeCloseTo(0.5);
  });

  it("returns null for an open (not closed) trade", () => {
    const trade = closedTrade({ status: "open", realizedPnlUsdt: undefined });
    expect(computeWhatIfPnl(trade, 0.01, 0.02)).toBeNull();
  });

  it("throws if actualRiskPerTradePct is non-positive (programmer error)", () => {
    const trade = closedTrade();
    expect(() => computeWhatIfPnl(trade, 0, 0.02)).toThrow();
  });
});

describe("buildBacktestReport", () => {
  it("flags a small pnl sample size explicitly rather than presenting it as conclusive", () => {
    const decisions = [decisionWithSignal("accepted", 0.8)];
    const trades = [closedTrade()];
    const report = buildBacktestReport(decisions, trades, WHAT_IF, 0.01);

    expect(report.pnlComparisons).toHaveLength(1);
    expect(report.pnlSampleSizeWarning).not.toBeNull();
    expect(report.pnlSampleSizeWarning).toContain("cannot be backtested retroactively");
  });

  it("counts wouldNowAccept and wouldNowReject correctly across a mixed batch", () => {
    const decisions = [
      decisionWithSignal("rejected_below_threshold", 0.65), // would accept at 0.6
      decisionWithSignal("rejected_below_threshold", 0.5), // would still reject at 0.6
      decisionWithSignal("accepted", 0.95), // still accepts at 0.6
    ];
    const report = buildBacktestReport(decisions, [], WHAT_IF, 0.01);
    expect(report.wouldNowAccept).toBe(1);
    expect(report.wouldNowReject).toBe(0);
  });

  it("does not fabricate PnL for decisions that were rejected historically", () => {
    // A decision that would now accept under the what-if config has no
    // real trade behind it, so it must not appear in pnlComparisons at all.
    const decisions = [decisionWithSignal("rejected_below_threshold", 0.65)];
    const report = buildBacktestReport(decisions, [], WHAT_IF, 0.01);
    expect(report.pnlComparisons).toHaveLength(0);
  });
});
