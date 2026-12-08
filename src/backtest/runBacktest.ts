// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
/**
 * Backtest CLI: replays real logged decisions/trades against a what-if
 * risk config supplied via env vars (or defaults to the live config).
 * Run with: npx tsx src/backtest/runBacktest.ts
 *
 * See backtestHarness.ts for the retroactive-limitation explanation -
 * this only replays decisions actually logged by real Jev calls.
 */
import { getConfig } from "../config.js";
import { JsonlDecisionLogger, readJsonl } from "../logging/decisionLogger.js";
import { buildBacktestReport, type WhatIfRiskConfig } from "./backtestHarness.js";
import type { RuleDecision, TradeRecord } from "../types.js";

async function main(): Promise<void> {
  const config = getConfig();
  const logger = new JsonlDecisionLogger(config.logging.dir);
  const { decisionLogPath, tradeLogPath } = logger.getPaths();

  const decisions = await readJsonl<RuleDecision>(decisionLogPath);
  const trades = await readJsonl<TradeRecord>(tradeLogPath);

  if (decisions.length === 0) {
    console.log(
      "No logged decisions found yet. This harness can only replay decisions " +
        "that were actually logged during real paper-trading runs - run the bot " +
        "for a while first (npm run dev), then re-run this backtest."
    );
    return;
  }

  // What-if config: env overrides let you experiment without touching
  // the live .env. Defaults to the live config (a no-op comparison) if
  // not overridden.
  const whatIfConfig: WhatIfRiskConfig = {
    confidenceThreshold: Number(process.env.BACKTEST_CONFIDENCE_THRESHOLD ?? config.risk.confidenceThreshold),
    riskPerTradePct: Number(process.env.BACKTEST_RISK_PER_TRADE_PCT ?? config.risk.riskPerTradePct),
    stopLossPct: Number(process.env.BACKTEST_STOP_LOSS_PCT ?? config.risk.stopLossPct),
    riskRewardRatio: Number(process.env.BACKTEST_RISK_REWARD_RATIO ?? config.risk.riskRewardRatio),
  };

  const report = buildBacktestReport(decisions, trades, whatIfConfig, config.risk.riskPerTradePct);

  console.log("=== Backtest Report (what-if replay of logged decisions) ===\n");
  console.log("IMPORTANT: Jev's live probabilities cannot be backtested retroactively.");
  console.log("This replays only decisions that were actually logged during real runs.\n");

  console.log(`What-if config: ${JSON.stringify(report.whatIfConfig)}`);
  console.log(`(live config confidenceThreshold=${config.risk.confidenceThreshold}, riskPerTradePct=${config.risk.riskPerTradePct})\n`);

  console.log(`Total decisions replayed: ${report.totalDecisionsReplayed}`);
  console.log(`Would now ACCEPT (was rejected_below_threshold live): ${report.wouldNowAccept}`);
  console.log(`Would now REJECT (was accepted live): ${report.wouldNowReject}\n`);

  console.log("--- PnL comparison (closed trades only) ---");
  if (report.pnlComparisons.length === 0) {
    console.log("No closed trades yet - nothing to compare.");
  } else {
    for (const cmp of report.pnlComparisons) {
      console.log(
        `  trade ${cmp.tradeId}: actual=${cmp.actualPnlUsdt.toFixed(2)} USDT ` +
          `(risk ${(cmp.actualRiskPerTradePct * 100).toFixed(2)}%) -> ` +
          `what-if=${cmp.whatIfPnlUsdt.toFixed(2)} USDT (risk ${(cmp.whatIfRiskPerTradePct * 100).toFixed(2)}%)`
      );
    }
  }
  if (report.pnlSampleSizeWarning) {
    console.log(`\n⚠ ${report.pnlSampleSizeWarning}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
