/**
 * Wiring layer: connects signal -> rule/risk -> execution into one
 * runnable paper-trading cycle. This is the first module that touches
 * all three layers together.
 *
 * SAFETY (non-negotiable, per user's explicit requirement):
 * - Runs only in paper mode (getConfig() already refuses to start
 *   otherwise - see config.ts).
 * - "Paper" here means: real orders against Binance's TESTNET (fake
 *   money, per Binance's own test-money faucet), not a hand-rolled fill
 *   simulator. Account equity for the drawdown breaker is read directly
 *   from the testnet account's real balance via GET /fapi/v2/account,
 *   so the breaker reacts to what actually happened on testnet, not an
 *   internal approximation that could drift from reality.
 * - Every cycle produces a RuleDecision, accepted or rejected, and it is
 *   always logged (console today; task 8 adds durable JSONL logging).
 * - A rejected decision (any reason) takes no further action this cycle.
 * - An accepted decision goes through maker-entry -> (if filled) taker
 *   exit orders. If the maker entry doesn't fill, no exits are placed
 *   and no position exists - this cycle simply produced no trade.
 */
import { BinanceMarketDataClient } from "./marketdata/binanceClient.js";
import { SignalLayer } from "./signal/jevSignal.js";
import { RiskEngine } from "./risk/riskEngine.js";
import { BinanceExecutionClient } from "./execution/binanceExecutionClient.js";
import { ExecutionLayer } from "./execution/executionLayer.js";
import type { DecisionLogger } from "./logging/decisionLogger.js";
import type { RuleDecision, TradeRecord } from "./types.js";

export interface CycleResult {
  decision: RuleDecision;
  trade?: TradeRecord;
  note?: string;
}

/**
 * Fetch current real testnet account equity (wallet balance + unrealized PnL).
 * Also used at startup to seed the RiskEngine's drawdown-tracking peak
 * from the account's ACTUAL current balance, not a configured assumption -
 * otherwise a mismatch between PAPER_STARTING_CAPITAL_USDT and the real
 * testnet balance would look like a false drawdown (or mask a real one).
 */
export async function fetchAccountEquity(client: BinanceExecutionClient): Promise<number> {
  const account = await client.getAccountSummary();
  return Number(account.totalMarginBalance);
}

export async function runCycle(deps: {
  marketData: BinanceMarketDataClient;
  signalLayer: SignalLayer;
  riskEngine: RiskEngine;
  executionClient: BinanceExecutionClient;
  executionLayer: ExecutionLayer;
  symbol: string;
  onLog?: (line: string) => void;
  logger?: DecisionLogger;
}): Promise<CycleResult> {
  const log = deps.onLog ?? console.log;

  const equity = await fetchAccountEquity(deps.executionClient);
  deps.riskEngine.updateEquity(equity);
  log(`[cycle] account equity: ${equity.toFixed(2)} USDT (drawdown breaker tripped: ${deps.riskEngine.isDrawdownBreakerTripped})`);

  const snapshot = await deps.marketData.getSnapshot("5m", 20);
  log(`[cycle] ${deps.symbol} last price: ${snapshot.lastPrice}`);

  const signalResult = await deps.signalLayer.getSignal(snapshot);

  // Fetch the account's real max allowable notional at its current
  // leverage setting BEFORE sizing the trade, so the risk layer never
  // proposes a plan the account can't actually margin (see the real bug
  // found in live testing: a 1%-risk plan implied ~$14.3k notional
  // against a $5k cap at 50x leverage on a small testnet balance).
  let maxNotional: number | undefined;
  try {
    maxNotional = await deps.executionClient.getMaxNotional(deps.symbol);
  } catch (err) {
    log(`[cycle] warning: could not fetch max notional, proceeding without a margin cap check: ${err instanceof Error ? err.message : String(err)}`);
  }

  const decision = deps.riskEngine.decide(
    deps.symbol,
    signalResult,
    { equity },
    snapshot.lastPrice,
    maxNotional
  );
  log(`[decision ${decision.outcome}] ${decision.reason}`);
  await deps.logger?.logDecision(decision);

  if (decision.outcome !== "accepted" || !decision.plan) {
    return { decision };
  }

  const entryOutcome = await deps.executionLayer.enterMaker(decision.plan);
  if (entryOutcome.status !== "filled") {
    log(`[cycle] maker entry not filled: ${entryOutcome.reason}`);
    return { decision, note: "entry_not_filled" };
  }

  const entryOrder = deps.executionLayer.buildOrderRecord(
    decision.decisionId,
    decision.plan.side,
    "maker_entry",
    entryOutcome.order
  );
  log(`[cycle] entry filled: ${entryOrder.filledQuantity} @ ${entryOrder.filledPrice}`);

  const { stopOrder, targetOrder } = await deps.executionLayer.placeExitOrders(
    decision.plan,
    entryOrder.filledQuantity ?? decision.plan.quantity
  );
  log(`[cycle] exit orders placed: stop=${stopOrder.orderId} target=${targetOrder.orderId}`);

  // This cycle's job is to open the position with both exits resting.
  // Monitoring for which exit fills and closing out the TradeRecord
  // happens on a subsequent cycle/poll (see monitorOpenTrade below) -
  // deliberately not blocking this cycle on a full position lifecycle.
  const trade = deps.executionLayer.buildTradeRecord({
    decisionId: decision.decisionId,
    plan: decision.plan,
    entryOrder,
    feesUsdt: 0,
    fundingUsdt: 0,
    openedAt: entryOrder.timestamp,
  });
  await deps.logger?.logTrade(trade);

  return { decision, trade };
}
