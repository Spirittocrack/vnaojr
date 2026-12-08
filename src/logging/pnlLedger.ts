/**
 * Running paper P&L computed from logged trades. Plain deterministic
 * code - reads TradeRecords (already computed net of fees/funding by the
 * execution layer) and aggregates them. Does not recompute P&L
 * differently than the execution layer already did; this module's job
 * is aggregation and reporting, not re-deriving trade economics.
 */
import type { DecisionOutcome, RuleDecision, TradeRecord } from "../types.js";

export interface PnlSummary {
  totalTrades: number;
  closedTrades: number;
  openTrades: number;
  totalRealizedPnlUsdt: number;
  totalFeesUsdt: number;
  totalFundingUsdt: number;
  winCount: number;
  lossCount: number;
  winRate: number | null; // null if no closed trades yet
}

export interface DecisionSummary {
  totalDecisions: number;
  byOutcome: Record<DecisionOutcome, number>;
  acceptRate: number | null; // null if no decisions yet
}

export function summarizePnl(trades: TradeRecord[]): PnlSummary {
  let totalRealizedPnlUsdt = 0;
  let totalFeesUsdt = 0;
  let totalFundingUsdt = 0;
  let winCount = 0;
  let lossCount = 0;
  let closedTrades = 0;

  for (const trade of trades) {
    totalFeesUsdt += trade.feesUsdt;
    totalFundingUsdt += trade.fundingUsdt;
    if (trade.status === "closed" && trade.realizedPnlUsdt !== undefined) {
      closedTrades += 1;
      totalRealizedPnlUsdt += trade.realizedPnlUsdt;
      if (trade.realizedPnlUsdt > 0) winCount += 1;
      else if (trade.realizedPnlUsdt < 0) lossCount += 1;
    }
  }

  return {
    totalTrades: trades.length,
    closedTrades,
    openTrades: trades.length - closedTrades,
    totalRealizedPnlUsdt,
    totalFeesUsdt,
    totalFundingUsdt,
    winCount,
    lossCount,
    winRate: closedTrades > 0 ? winCount / closedTrades : null,
  };
}

const ALL_OUTCOMES: DecisionOutcome[] = [
  "accepted",
  "rejected_below_threshold",
  "rejected_drawdown_breaker",
  "rejected_signal_error",
  "rejected_other",
];

export function summarizeDecisions(decisions: RuleDecision[]): DecisionSummary {
  const byOutcome: Record<DecisionOutcome, number> = {
    accepted: 0,
    rejected_below_threshold: 0,
    rejected_drawdown_breaker: 0,
    rejected_signal_error: 0,
    rejected_other: 0,
  };
  for (const decision of decisions) {
    byOutcome[decision.outcome] += 1;
  }
  for (const outcome of ALL_OUTCOMES) {
    if (byOutcome[outcome] === undefined) byOutcome[outcome] = 0;
  }
  return {
    totalDecisions: decisions.length,
    byOutcome,
    acceptRate: decisions.length > 0 ? byOutcome.accepted / decisions.length : null,
  };
}
