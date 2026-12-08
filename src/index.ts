// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
/**
 * Entry point: wires signal -> rule/risk -> execution -> logging and runs
 * paper trading cycles on an interval. Paper mode only - getConfig()
 * refuses to start in any other mode (see config.ts).
 */
import { getConfig } from "./config.js";
import { BinanceMarketDataClient } from "./marketdata/binanceClient.js";
import { SignalLayer, type SignalCallLogEntry } from "./signal/jevSignal.js";
import { RiskEngine } from "./risk/riskEngine.js";
import { BinanceExecutionClient } from "./execution/binanceExecutionClient.js";
import { ExecutionLayer } from "./execution/executionLayer.js";
import { runCycle, fetchAccountEquity } from "./tradingCycle.js";
import { JsonlDecisionLogger } from "./logging/decisionLogger.js";

const CYCLE_INTERVAL_MS = 5 * 60 * 1000; // one cycle per 5m candle

async function main(): Promise<void> {
  const config = getConfig();
  console.log(
    `[startup] mode=${config.mode} symbol=${config.symbol} ` +
      `binanceRestUrl=${config.binance.restUrl} ` +
      `confidenceThreshold=${config.risk.confidenceThreshold} ` +
      `riskPerTradePct=${config.risk.riskPerTradePct} ` +
      `maxDrawdownPct=${config.risk.maxDrawdownPct}`
  );

  const logger = new JsonlDecisionLogger(config.logging.dir);
  console.log(`[startup] logging decisions/trades/signals to ${config.logging.dir}`);

  const marketData = new BinanceMarketDataClient({
    restUrl: config.binance.restUrl,
    symbol: config.symbol,
  });

  const signalLayer = new SignalLayer({
    apiKey: config.typesafe.apiKey,
    onCallLogged: (entry: SignalCallLogEntry) => {
      console.log(
        `[signal ${entry.outcome}] requestId=${entry.requestId} durationMs=${entry.durationMs}` +
          (entry.error ? ` error=${entry.error}` : "")
      );
      void logger.logSignalCall(entry);
    },
  });

  const executionClient = new BinanceExecutionClient({
    restUrl: config.binance.restUrl,
    apiKey: config.binance.apiKey,
    apiSecret: config.binance.apiSecret,
  });
  const executionLayer = new ExecutionLayer({ client: executionClient });

  // Seed the drawdown-tracking peak from the REAL testnet balance, not
  // the configured PAPER_STARTING_CAPITAL_USDT assumption - otherwise a
  // mismatch between the two would look like a false drawdown (or mask
  // a real one that happened before this process started).
  const initialEquity = await fetchAccountEquity(executionClient);
  console.log(`[startup] seeding drawdown tracking from real testnet equity: ${initialEquity.toFixed(2)} USDT`);

  const riskEngine = new RiskEngine(
    {
      confidenceThreshold: config.risk.confidenceThreshold,
      riskPerTradePct: config.risk.riskPerTradePct,
      stopLossPct: config.risk.stopLossPct,
      riskRewardRatio: config.risk.riskRewardRatio,
      maxDrawdownPct: config.risk.maxDrawdownPct,
    },
    initialEquity
  );

  const deps = {
    marketData,
    signalLayer,
    riskEngine,
    executionClient,
    executionLayer,
    symbol: config.symbol,
    logger,
  };

  // Run one cycle immediately, then on an interval.
  await runCycle(deps).catch((err) => console.error("[cycle error]", err));
  setInterval(() => {
    runCycle(deps).catch((err) => console.error("[cycle error]", err));
  }, CYCLE_INTERVAL_MS);

  console.log(`[startup] running paper trading cycles every ${CYCLE_INTERVAL_MS}ms. Ctrl+C to stop.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
