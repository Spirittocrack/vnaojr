// free signals: https://194-242-56-10.sslip.io/m/gh
/**
 * Simple text dashboard: reads the JSONL logs and prints decisions,
 * trades, and running paper P&L. Deliberately plain (no UI framework) -
 * per the user's build order, visual polish (task 10) only happens after
 * this backend view is functionally correct. Run with:
 *   npx tsx src/logging/dashboard.ts
 */
import { getConfig } from "../config.js";
import { JsonlDecisionLogger, readJsonl } from "./decisionLogger.js";
import { summarizeDecisions, summarizePnl } from "./pnlLedger.js";
import type { RuleDecision, TradeRecord } from "../types.js";

async function main(): Promise<void> {
  const config = getConfig();
  const logger = new JsonlDecisionLogger(config.logging.dir);
  const { decisionLogPath, tradeLogPath, signalLogPath } = logger.getPaths();

  const decisions = await readJsonl<RuleDecision>(decisionLogPath);
  const trades = await readJsonl<TradeRecord>(tradeLogPath);

  console.log("=== XAUUSDT Paper Trading Dashboard ===\n");
  console.log(`Logs: ${signalLogPath}, ${decisionLogPath}, ${tradeLogPath}\n`);

  const decisionSummary = summarizeDecisions(decisions);
  console.log("--- Decisions ---");
  console.log(`Total: ${decisionSummary.totalDecisions}`);
  for (const [outcome, count] of Object.entries(decisionSummary.byOutcome)) {
    console.log(`  ${outcome}: ${count}`);
  }
  console.log(
    `Accept rate: ${decisionSummary.acceptRate !== null ? (decisionSummary.acceptRate * 100).toFixed(1) + "%" : "n/a (no decisions yet)"}`
  );

  console.log("\n--- Trades ---");
  const pnl = summarizePnl(trades);
  console.log(`Total trades: ${pnl.totalTrades} (open: ${pnl.openTrades}, closed: ${pnl.closedTrades})`);
  console.log(`Realized P&L: ${pnl.totalRealizedPnlUsdt.toFixed(2)} USDT`);
  console.log(`Fees paid: ${pnl.totalFeesUsdt.toFixed(2)} USDT`);
  console.log(`Funding paid: ${pnl.totalFundingUsdt.toFixed(2)} USDT`);
  console.log(
    `Win rate: ${pnl.winRate !== null ? (pnl.winRate * 100).toFixed(1) + "%" : "n/a (no closed trades yet)"} ` +
      `(${pnl.winCount}W / ${pnl.lossCount}L)`
  );

  console.log("\n--- Recent decisions (last 10) ---");
  for (const decision of decisions.slice(-10)) {
    const ts = new Date(decision.timestamp).toISOString();
    console.log(`[${ts}] ${decision.outcome}: ${decision.reason}`);
  }

  console.log("\n--- Recent trades (last 10) ---");
  for (const trade of trades.slice(-10)) {
    const ts = new Date(trade.openedAt).toISOString();
    const pnlStr =
      trade.realizedPnlUsdt !== undefined ? `${trade.realizedPnlUsdt.toFixed(2)} USDT` : "open";
    console.log(`[${ts}] ${trade.side} ${trade.symbol} qty=${trade.quantity} status=${trade.status} pnl=${pnlStr}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
