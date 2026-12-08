// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
/**
 * Backtest harness: replays LOGGED rule/risk decisions through fresh
 * "what-if" rule/risk parameters, to evaluate whether a different
 * confidence threshold / risk % / stop-target ratio would have produced
 * different accept/reject outcomes and different P&L.
 *
 * ============================================================
 * IMPORTANT LIMITATION - READ BEFORE USING THIS MODULE
 * ============================================================
 * Jev's probabilities are a LIVE model call. There is no way to ask Jev
 * "what would you have said about XAUUSDT at 3pm last Tuesday" after the
 * fact - it evaluates the state it's given at the moment it's called,
 * and that evaluation is not deterministic or reproducible from historical
 * price data alone. This harness therefore:
 *
 * - ONLY replays probabilityLong/confidence values that were ACTUALLY
 *   returned by Jev and logged to decisions.jsonl during real operation
 *   (whether the original decision was accepted or rejected).
 * - Does NOT fabricate what Jev "would have said" for any period before
 *   logging started, and does NOT call Jev again to regenerate a
 *   probability for a past timestamp.
 * - For what-if ACCEPT outcomes, this harness computes a hypothetical
 *   TradePlan (position size / stop / target) using the what-if risk
 *   config, but it does NOT fabricate whether that hypothetical order
 *   would have filled or what its exit price would have been - that
 *   would require simulating market microstructure the bot doesn't have
 *   a model for. Hypothetical P&L is therefore only computed for
 *   decisions that were actually accepted AND actually closed for real
 *   (using the real logged TradeRecord's entry/exit prices), by re-scaling
 *   position size to the what-if risk %. It is NOT computed for
 *   decisions that were rejected historically but would be accepted
 *   under the what-if config, since there is no real fill to re-scale.
 *
 * Practical consequence: with only a few days/weeks of live paper
 * decisions logged, what-if P&L comparisons will have a small sample
 * size. This harness reports sample sizes explicitly so that limitation
 * is visible rather than hidden behind a single misleading number.
 */
import type { DecisionOutcome, RuleDecision, Side, TradeRecord } from "../types.js";

export interface WhatIfRiskConfig {
  confidenceThreshold: number;
  riskPerTradePct: number;
  stopLossPct: number;
  riskRewardRatio: number;
}

export interface ReplayedDecision {
  decisionId: string;
  timestamp: number;
  /** The decision actually made at the time, using the live config. */
  actualOutcome: DecisionOutcome;
  /** What the decision would have been under the what-if config, based purely on threshold. */
  whatIfOutcome: "accepted" | "rejected_below_threshold" | "not_applicable";
  probabilityLong?: number;
  confidence?: number;
  side?: Side;
}

export interface WhatIfPnlComparison {
  tradeId: string;
  decisionId: string;
  /** Real realized PnL from the actual logged trade (actual risk %). */
  actualPnlUsdt: number;
  /** Hypothetical PnL if the same real entry/exit prices were used but
   *  position size were scaled to the what-if risk %. Linear rescaling
   *  is valid here because quantity is the only variable that changes -
   *  entry/exit prices are real, not simulated. */
  whatIfPnlUsdt: number;
  actualRiskPerTradePct: number;
  whatIfRiskPerTradePct: number;
}

export interface BacktestReport {
  whatIfConfig: WhatIfRiskConfig;
  totalDecisionsReplayed: number;
  decisions: ReplayedDecision[];
  /** Decisions that were rejected_below_threshold live but would clear the what-if threshold. */
  wouldNowAccept: number;
  /** Decisions that were accepted live but would NOT clear the what-if threshold. */
  wouldNowReject: number;
  pnlComparisons: WhatIfPnlComparison[];
  /** Explicit sample-size flag so a small-N result isn't read as a solid conclusion. */
  pnlSampleSizeWarning: string | null;
}

/**
 * Replay logged decisions against a what-if confidence threshold only.
 * Sizing/stop/target what-ifs are evaluated separately in
 * replayPnlForClosedTrades, since those require a real closed trade to
 * rescale rather than a hypothetical one.
 */
export function replayDecisions(
  decisions: RuleDecision[],
  whatIfConfig: WhatIfRiskConfig
): ReplayedDecision[] {
  return decisions.map((decision) => {
    const base: ReplayedDecision = {
      decisionId: decision.decisionId,
      timestamp: decision.timestamp,
      actualOutcome: decision.outcome,
      whatIfOutcome: "not_applicable",
      probabilityLong: decision.probabilityLong,
      confidence: decision.signal?.confidence,
      side: decision.side,
    };

    // Only decisions where Jev actually returned a probability can be
    // replayed against a different threshold. Signal errors and
    // drawdown-breaker rejections aren't threshold-dependent.
    if (decision.signal?.confidence === undefined) {
      return base;
    }

    const wouldAccept = decision.signal.confidence >= whatIfConfig.confidenceThreshold;
    return {
      ...base,
      whatIfOutcome: wouldAccept ? "accepted" : "rejected_below_threshold",
    };
  });
}

/**
 * Compute what-if PnL for a single closed trade given the actual risk %
 * that was used to size it. Exact because quantity scales linearly with
 * riskPerTradePct (quantity = riskUsdt / stopDistance, riskUsdt = equity
 * * riskPerTradePct) - so PnL at a different risk % is the actual PnL
 * scaled by the ratio of risk percentages, holding entry/exit prices
 * fixed (they are real, not re-simulated).
 */
export function computeWhatIfPnl(
  trade: TradeRecord,
  actualRiskPerTradePct: number,
  whatIfRiskPerTradePct: number
): WhatIfPnlComparison | null {
  if (trade.status !== "closed" || trade.realizedPnlUsdt === undefined) {
    return null;
  }
  if (actualRiskPerTradePct <= 0) {
    throw new Error("actualRiskPerTradePct must be positive to rescale PnL");
  }

  const scale = whatIfRiskPerTradePct / actualRiskPerTradePct;
  // Fees don't scale perfectly linearly with size in reality (exchange
  // fee schedules can have tiers), but for a single-tier taker/maker fee
  // rate (this bot's case) they do scale linearly with notional, so this
  // approximation holds for TradeRecord's feesUsdt too.
  const whatIfPnlUsdt = trade.realizedPnlUsdt * scale;

  return {
    tradeId: trade.tradeId,
    decisionId: trade.decisionId,
    actualPnlUsdt: trade.realizedPnlUsdt,
    whatIfPnlUsdt,
    actualRiskPerTradePct,
    whatIfRiskPerTradePct,
  };
}

export function buildBacktestReport(
  decisions: RuleDecision[],
  trades: TradeRecord[],
  whatIfConfig: WhatIfRiskConfig,
  actualRiskPerTradePct: number
): BacktestReport {
  const replayed = replayDecisions(decisions, whatIfConfig);

  const wouldNowAccept = replayed.filter(
    (d) => d.actualOutcome === "rejected_below_threshold" && d.whatIfOutcome === "accepted"
  ).length;
  const wouldNowReject = replayed.filter(
    (d) => d.actualOutcome === "accepted" && d.whatIfOutcome === "rejected_below_threshold"
  ).length;

  const closedTrades = trades.filter((t) => t.status === "closed");
  const pnlComparisons = closedTrades
    .map((t) => computeWhatIfPnl(t, actualRiskPerTradePct, whatIfConfig.riskPerTradePct))
    .filter((c): c is WhatIfPnlComparison => c !== null);

  const pnlSampleSizeWarning =
    pnlComparisons.length < 20
      ? `Only ${pnlComparisons.length} closed trade(s) available for PnL comparison. ` +
        `This is too small a sample to draw reliable conclusions about threshold or ` +
        `sizing changes - treat these numbers as illustrative, not decisive. Jev's ` +
        `live probabilities cannot be backtested retroactively; this harness can only ` +
        `use decisions logged going forward from when logging started.`
      : null;

  return {
    whatIfConfig,
    totalDecisionsReplayed: replayed.length,
    decisions: replayed,
    wouldNowAccept,
    wouldNowReject,
    pnlComparisons,
    pnlSampleSizeWarning,
  };
}
