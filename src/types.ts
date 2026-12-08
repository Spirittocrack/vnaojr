// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
/**
 * Shared domain types for the signal -> rule/risk -> execution pipeline.
 * Keep these stable; downstream layers (logging, backtest) depend on shape.
 */

export type Side = "long" | "short";

/** Minimal OHLCV candle used by the market data + signal layers. */
export interface Candle {
  openTime: number; // ms epoch
  closeTime: number; // ms epoch
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** Snapshot of market state handed to the signal layer to build Jev's "state". */
export interface MarketSnapshot {
  symbol: string;
  asOf: number; // ms epoch
  lastPrice: number;
  recentCandles: Candle[]; // most recent last
}

/**
 * Raw output of the signal layer (Jev call). This is intentionally close to
 * what Jev returns (probability + optional confidence) rather than a
 * pre-decided long/short - the rule layer decides what to do with it.
 */
export interface JevSignal {
  requestId: string;
  symbol: string;
  askedAt: number; // ms epoch
  receivedAt: number; // ms epoch
  /** Probability that the next move is "long" (0..1). */
  probabilityLong: number;
  /** Jev's own confidence/calibration signal, if the primitive provides one. */
  confidence?: number;
  /** Raw request/response payloads, for audit + backtest replay. */
  rawRequest: unknown;
  rawResponse: unknown;
}

/** Signal layer failure - Jev errored or was unreachable. Bot must hold. */
export interface JevSignalError {
  requestId: string;
  symbol: string;
  askedAt: number;
  error: string;
  rawError?: unknown;
}

export type SignalResult =
  | { ok: true; signal: JevSignal }
  | { ok: false; error: JevSignalError };

/** Why the rule layer accepted or rejected a signal. */
export type DecisionOutcome =
  | "accepted"
  | "rejected_below_threshold"
  | "rejected_drawdown_breaker"
  | "rejected_signal_error"
  | "rejected_other";

export interface RuleDecision {
  decisionId: string;
  symbol: string;
  timestamp: number;
  outcome: DecisionOutcome;
  side?: Side; // present only if outcome === "accepted"
  probabilityLong?: number;
  confidenceThreshold: number;
  reason: string;
  /** Present only when accepted. */
  plan?: TradePlan;
  /** Link back to the signal that produced this decision, if any. */
  signal?: JevSignal;
}

export interface TradePlan {
  symbol: string;
  side: Side;
  entryPrice: number;
  stopPrice: number;
  targetPrice: number;
  quantity: number;
  riskUsdt: number; // dollar risk at stop
  accountEquityAtPlan: number;
  /** True if quantity was reduced below the full risk-based size to fit
   *  the account's max allowable notional at its current leverage. */
  notionalClamped?: boolean;
}

export type OrderRole = "maker_entry" | "taker_exit_stop" | "taker_exit_target";

export interface OrderRecord {
  orderId: string;
  decisionId: string;
  symbol: string;
  side: Side;
  role: OrderRole;
  requestedPrice: number;
  requestedQuantity: number;
  status: "new" | "filled" | "partially_filled" | "canceled" | "rejected" | "expired";
  filledPrice?: number;
  filledQuantity?: number;
  feeUsdt?: number;
  timestamp: number;
  raw?: unknown;
}

export interface TradeRecord {
  tradeId: string;
  decisionId: string;
  symbol: string;
  side: Side;
  entryOrder: OrderRecord;
  exitOrder?: OrderRecord;
  entryPrice?: number;
  exitPrice?: number;
  quantity: number;
  feesUsdt: number;
  fundingUsdt: number;
  realizedPnlUsdt?: number;
  openedAt: number;
  closedAt?: number;
  status: "open" | "closed" | "canceled";
}
