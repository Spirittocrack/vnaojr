// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { describe, it, expect } from "vitest";
import { summarizeDecisions, summarizePnl } from "./pnlLedger.js";
import type { RuleDecision, TradeRecord } from "../types.js";

function decision(outcome: RuleDecision["outcome"]): RuleDecision {
  return {
    decisionId: "d",
    symbol: "XAUUSDT",
    timestamp: 1,
    outcome,
    confidenceThreshold: 0.75,
    reason: "r",
  };
}

function trade(overrides: Partial<TradeRecord> = {}): TradeRecord {
  return {
    tradeId: "t",
    decisionId: "d",
    symbol: "XAUUSDT",
    side: "long",
    entryOrder: {
      orderId: "1",
      decisionId: "d",
      symbol: "XAUUSDT",
      side: "long",
      role: "maker_entry",
      requestedPrice: 4000,
      requestedQuantity: 0.01,
      status: "filled",
      timestamp: 1,
    },
    quantity: 0.01,
    feesUsdt: 0.02,
    fundingUsdt: 0,
    openedAt: 1,
    status: "open",
    ...overrides,
  };
}

describe("summarizeDecisions", () => {
  it("counts decisions by outcome and computes accept rate", () => {
    const decisions = [
      decision("accepted"),
      decision("accepted"),
      decision("rejected_below_threshold"),
      decision("rejected_drawdown_breaker"),
    ];
    const summary = summarizeDecisions(decisions);
    expect(summary.totalDecisions).toBe(4);
    expect(summary.byOutcome.accepted).toBe(2);
    expect(summary.byOutcome.rejected_below_threshold).toBe(1);
    expect(summary.byOutcome.rejected_drawdown_breaker).toBe(1);
    expect(summary.byOutcome.rejected_signal_error).toBe(0);
    expect(summary.acceptRate).toBeCloseTo(0.5);
  });

  it("returns null accept rate when there are no decisions", () => {
    const summary = summarizeDecisions([]);
    expect(summary.acceptRate).toBeNull();
    expect(summary.totalDecisions).toBe(0);
  });
});

describe("summarizePnl", () => {
  it("aggregates realized PnL, fees, and win/loss counts across closed trades only", () => {
    const trades = [
      trade({ status: "closed", realizedPnlUsdt: 10, feesUsdt: 0.5 }),
      trade({ status: "closed", realizedPnlUsdt: -4, feesUsdt: 0.3 }),
      trade({ status: "open", feesUsdt: 0.1 }), // open trade: no realized PnL yet
    ];
    const summary = summarizePnl(trades);
    expect(summary.totalTrades).toBe(3);
    expect(summary.closedTrades).toBe(2);
    expect(summary.openTrades).toBe(1);
    expect(summary.totalRealizedPnlUsdt).toBeCloseTo(6); // 10 - 4
    expect(summary.totalFeesUsdt).toBeCloseTo(0.9); // 0.5 + 0.3 + 0.1, fees counted regardless of open/closed
    expect(summary.winCount).toBe(1);
    expect(summary.lossCount).toBe(1);
    expect(summary.winRate).toBeCloseTo(0.5);
  });

  it("returns null win rate when there are no closed trades", () => {
    const summary = summarizePnl([trade({ status: "open" })]);
    expect(summary.winRate).toBeNull();
  });

  it("returns all zeros for an empty trade list", () => {
    const summary = summarizePnl([]);
    expect(summary.totalTrades).toBe(0);
    expect(summary.totalRealizedPnlUsdt).toBe(0);
    expect(summary.winRate).toBeNull();
  });
});
