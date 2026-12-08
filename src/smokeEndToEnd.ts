// free signals: https://194-242-56-10.sslip.io/m/gh
/**
 * Manual end-to-end smoke test: runs ONE real paper-trading cycle against
 * the live TypeSafe/Jev API and the real Binance testnet account, using
 * the actual runCycle wiring (not mocks). Not part of the automated test
 * suite. Run manually with: npx tsx src/smoke_e2e.ts
 */
import { getConfig } from "./config.js";
import { BinanceMarketDataClient } from "./marketdata/binanceClient.js";
import { SignalLayer } from "./signal/jevSignal.js";
import { RiskEngine } from "./risk/riskEngine.js";
import { BinanceExecutionClient } from "./execution/binanceExecutionClient.js";
import { ExecutionLayer } from "./execution/executionLayer.js";
import { runCycle, fetchAccountEquity } from "./tradingCycle.js";
import { JsonlDecisionLogger } from "./logging/decisionLogger.js";

async function main(): Promise<void> {
  const config = getConfig();
  const logger = new JsonlDecisionLogger(config.logging.dir);

  const marketData = new BinanceMarketDataClient({
    restUrl: config.binance.restUrl,
    symbol: config.symbol,
  });
  const signalLayer = new SignalLayer({
    apiKey: config.typesafe.apiKey,
    onCallLogged: (entry) => void logger.logSignalCall(entry),
  });
  const executionClient = new BinanceExecutionClient({
    restUrl: config.binance.restUrl,
    apiKey: config.binance.apiKey,
    apiSecret: config.binance.apiSecret,
  });
  const executionLayer = new ExecutionLayer({ client: executionClient });

  const initialEquity = await fetchAccountEquity(executionClient);
  console.log(`Seeding drawdown tracking from real testnet equity: ${initialEquity.toFixed(2)} USDT`);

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

  const result = await runCycle({
    marketData,
    signalLayer,
    riskEngine,
    executionClient,
    executionLayer,
    symbol: config.symbol,
    logger,
  });

  console.log("--- cycle result ---");
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
