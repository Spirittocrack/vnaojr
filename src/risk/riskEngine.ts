// free signals: https://194-242-56-10.sslip.io/m/gh
/**
 * Rule/risk layer: plain deterministic code, NO AI. Takes a signal-layer
 * result and decides whether to act, and if so, how big and where the
 * stop/target sit. This is the only place a trade is authorized or
 * rejected - the signal layer never decides to trade, and the execution
 * layer never second-guesses this layer's decision.
 *
 * Safety invariants (do not remove):
 * - A signal-layer error always produces a "hold" decision. No fallback,
 *   no guessing, no acting on a stale/partial signal.
 * - A confidence below threshold always produces a "hold" decision.
 * - Once the max-drawdown circuit breaker trips, every subsequent signal
 *   is rejected until `resetDrawdownBreaker()` is called explicitly by an
 *   operator. It does NOT auto-resume.
 * - Every call to `decide()` returns a RuleDecision, accepted or rejected -
 *   callers must log all of them (task 8), not just accepted ones.
 */
import { randomUUID } from "node:crypto";
import type {
  DecisionOutcome,
  RuleDecision,
  SignalResult,
  Side,
  TradePlan,
} from "../types.js";

export interface RiskConfig {
  confidenceThreshold: number; // e.g. 0.75
  riskPerTradePct: number; // e.g. 0.01 (1% of equity risked per trade)
  stopLossPct: number; // e.g. 0.0035 (0.35% stop distance from entry)
  riskRewardRatio: number; // e.g. 3 (target distance = stop distance * this)
  maxDrawdownPct: number; // e.g. 0.15 (15% drawdown halts trading)
}

export interface AccountState {
  /** Current paper account equity (realized + unrealized), in USDT. */
  equity: number;
}export class RiskEngine {
  private readonly config: RiskConfig;
  private peakEquity: number;
  private drawdownBreakerTripped = false;
  private drawdownBreakerReason?: string;

  constructor(config: RiskConfig, startingEquity: number) {
    validateConfig(config);
    if (startingEquity <= 0) {
      throw new Error(`startingEquity must be positive, got ${startingEquity}`);
    }
    this.config = config;
    this.peakEquity = startingEquity;
  }

  get isDrawdownBreakerTripped(): boolean {
    return this.drawdownBreakerTripped;
  }

  /** Current drawdown from peak equity, as a fraction (0.10 = 10%). */
  currentDrawdown(equity: number): number {
    if (this.peakEquity <= 0) return 0;
    return Math.max(0, (this.peakEquity - equity) / this.peakEquity);
  }

  /**
   * Update the tracked equity peak and evaluate the drawdown breaker.
   * Must be called whenever account equity changes (e.g. after a trade
   * closes), independent of whether a new signal is being evaluated.
   */
  updateEquity(equity: number): void {
    if (equity > this.peakEquity) {
      this.peakEquity = equity;
    }
    const drawdown = this.currentDrawdown(equity);
    if (!this.drawdownBreakerTripped && drawdown >= this.config.maxDrawdownPct) {
      this.drawdownBreakerTripped = true;
      this.drawdownBreakerReason = `Drawdown ${(drawdown * 100).toFixed(2)}% reached/exceeded max ${(this.config.maxDrawdownPct * 100).toFixed(2)}%`;
    }
  }

  /**
   * Manually resume trading after the drawdown breaker has tripped.
   * Does NOT reset the equity peak - a fresh drawdown is still measured
   * from the same historical peak unless the caller also chooses to
   * reset that separately. This is an explicit operator action, never
   * automatic.
   */
  resetDrawdownBreaker(): void {
    this.drawdownBreakerTripped = false;
    this.drawdownBreakerReason = undefined;
  }

  /**
   * Evaluate a signal result and decide whether to act. Always returns a
   * RuleDecision - accepted or rejected - for logging. Never throws for
   * expected conditions (bad signal, low confidence, breaker tripped);
   * only throws for programmer errors (invalid entryPrice).
   *
   * @param currentPrice current market price for the symbol, used to size
   *   the trade plan if the signal is accepted. Required even when the
   *   decision ends up rejected, since callers always have it on hand
   *   from the market data feed.
   * @param maxNotional the account's current maximum allowable position
   *   notional at its current leverage setting (from Binance's real
   *   positionRisk endpoint). If the risk-based sizing would exceed this,
   *   quantity is clamped down to fit - see planTrade for details on when
   *   that clamping is rejected instead of silently applied.
   */
  decide(
    symbol: string,
    signalResult: SignalResult,
    account: AccountState,
    currentPrice: number,
    maxNotional?: number
  ): RuleDecision {
    const decisionId = randomUUID();
    const timestamp = Date.now();

    if (this.drawdownBreakerTripped) {
      return {
        decisionId,
        symbol,
        timestamp,
        outcome: "rejected_drawdown_breaker",
        confidenceThreshold: this.config.confidenceThreshold,
        reason:
          this.drawdownBreakerReason ??
          "Max drawdown circuit breaker is tripped; halted pending manual reset.",
      };
    }

    if (!signalResult.ok) {
      return {
        decisionId,
        symbol,
        timestamp,
        outcome: "rejected_signal_error",
        confidenceThreshold: this.config.confidenceThreshold,
        reason: `Signal layer error, holding: ${signalResult.error.error}`,
      };
    }

    const { signal } = signalResult;
    const confidence = signal.confidence ?? 0;
    const side: Side = signal.probabilityLong >= 0.5 ? "long" : "short";

    if (confidence < this.config.confidenceThreshold) {
      return {
        decisionId,
        symbol,
        timestamp,
        outcome: "rejected_below_threshold",
        side,
        probabilityLong: signal.probabilityLong,
        confidenceThreshold: this.config.confidenceThreshold,
        reason:
          `Jev ${(signal.probabilityLong * 100).toFixed(1)}% long / ` +
          `${((1 - signal.probabilityLong) * 100).toFixed(1)}% short, ` +
          `confidence ${(confidence * 100).toFixed(1)}% below threshold ` +
          `${(this.config.confidenceThreshold * 100).toFixed(1)}%. No trade.`,
        signal,
      };
    }

    let plan: TradePlan;
    try {
      plan = this.planTrade(symbol, side, currentPrice, account, maxNotional);
    } catch (err) {
      // Infeasible plan (see planTrade) - the signal cleared the
      // confidence bar, but no viable trade could be sized within the
      // account's real margin capacity. This is a distinct rejection
      // reason from a low-confidence signal, and must be visible as such.
      return {
        decisionId,
        symbol,
        timestamp,
        outcome: "rejected_other",
        side,
        probabilityLong: signal.probabilityLong,
        confidenceThreshold: this.config.confidenceThreshold,
        reason: err instanceof Error ? err.message : String(err),
        signal,
      };
    }

    return {
      decisionId,
      symbol,
      timestamp,
      outcome: "accepted" as DecisionOutcome,
      side,
      probabilityLong: signal.probabilityLong,
      confidenceThreshold: this.config.confidenceThreshold,
      reason:
        `Jev ${(signal.probabilityLong * 100).toFixed(1)}% long, confidence ` +
        `${(confidence * 100).toFixed(1)}% clears threshold ` +
        `${(this.config.confidenceThreshold * 100).toFixed(1)}%. Taking ${side}.` +
        (plan.notionalClamped
          ? ` NOTE: position size was reduced from the full 1% risk target ` +
            `to fit the account's max allowable notional at current leverage.`
          : ""),
      signal,
      plan,
    };
  }

  /**
   * Build a concrete TradePlan given a side, entry price, and account
   * equity: position size from account risk %, stop-loss and take-profit
   * distances from config. Quantity is sized so that a full stop-out
   * loses exactly riskPerTradePct of current equity.
   *
   * If maxNotional is supplied and the risk-based quantity would exceed
   * it, quantity is clamped down to fit within maxNotional - this means
   * the trade risks LESS than the configured riskPerTradePct (a safer
   * failure direction than over-risking). If the clamp would need to
   * shrink quantity by more than 50% to fit, the plan is rejected
   * outright (throws) rather than silently taking a token-sized position
   * that no longer reflects the intended risk/reward economics.
   */
  planTrade(
    symbol: string,
    side: Side,
    entryPrice: number,
    account: AccountState,
    maxNotional?: number
  ): TradePlan {
    if (entryPrice <= 0) {
      throw new Error(`entryPrice must be positive, got ${entryPrice}`);
    }
    const riskUsdt = account.equity * this.config.riskPerTradePct;
    const stopDistance = entryPrice * this.config.stopLossPct;
    const targetDistance = stopDistance * this.config.riskRewardRatio;

    const stopPrice =
      side === "long" ? entryPrice - stopDistance : entryPrice + stopDistance;
    const targetPrice =
      side === "long" ? entryPrice + targetDistance : entryPrice - targetDistance;

    // Quantity such that a full stop-out loses exactly riskUsdt.
    let quantity = riskUsdt / stopDistance;
    let notionalClamped = false;

    if (maxNotional !== undefined) {
      const notional = quantity * entryPrice;
      if (notional > maxNotional) {
        const clampedQuantity = maxNotional / entryPrice;
        const shrinkRatio = clampedQuantity / quantity;
        if (shrinkRatio < 0.5) {
          throw new Error(
            `Risk-based position size (${quantity.toFixed(4)} ${symbol}, ` +
              `notional ${notional.toFixed(2)} USDT) exceeds the account's max ` +
              `allowable notional of ${maxNotional.toFixed(2)} USDT by more than 2x. ` +
              `Clamping to fit would reduce the position to under half its intended ` +
              `size, no longer reflecting the configured risk - rejecting instead. ` +
              `Lower leverage on the account (raises the notional cap) or reduce ` +
              `riskPerTradePct/increase equity before retrying.`
          );
        }
        quantity = clampedQuantity;
        notionalClamped = true;
      }
    }

    return {
      symbol,
      side,
      entryPrice,
      stopPrice,
      targetPrice,
      quantity,
      riskUsdt,
      accountEquityAtPlan: account.equity,
      notionalClamped,
    };
  }
}

function validateConfig(config: RiskConfig): void {
  const errors: string[] = [];
  if (!(config.confidenceThreshold >= 0 && config.confidenceThreshold <= 1)) {
    errors.push("confidenceThreshold must be between 0 and 1");
  }
  if (!(config.riskPerTradePct > 0 && config.riskPerTradePct <= 0.05)) {
    errors.push("riskPerTradePct must be between 0 (exclusive) and 0.05 (5% sanity ceiling)");
  }
  if (!(config.stopLossPct > 0 && config.stopLossPct <= 0.05)) {
    errors.push("stopLossPct must be between 0 (exclusive) and 0.05");
  }
  if (!(config.riskRewardRatio >= 1)) {
    errors.push("riskRewardRatio must be >= 1");
  }
  if (!(config.maxDrawdownPct > 0 && config.maxDrawdownPct <= 0.5)) {
    errors.push("maxDrawdownPct must be between 0 (exclusive) and 0.5 (50% sanity ceiling)");
  }
  if (errors.length > 0) {
    throw new Error(`Invalid RiskConfig: ${errors.join("; ")}`);
  }
}
