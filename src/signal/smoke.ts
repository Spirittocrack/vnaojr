// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
/**
 * Manual smoke test against the REAL TypeSafe/Jev API. Makes one real,
 * billed API call using TYPESAFE_API_KEY from .env. Not part of the
 * automated test suite. Run manually with: npx tsx src/signal/smoke.ts
 */
import { getConfig } from "../config.js";
import { BinanceMarketDataClient } from "../marketdata/binanceClient.js";
import { SignalLayer } from "./jevSignal.js";

async function main(): Promise<void> {
  const config = getConfig();

  const marketData = new BinanceMarketDataClient({
    restUrl: config.binance.restUrl,
    symbol: config.symbol,
  });
  const snapshot = await marketData.getSnapshot("5m", 20);
  console.log("--- market snapshot ---");
  console.log(JSON.stringify(snapshot, null, 2));

  const signalLayer = new SignalLayer({
    apiKey: config.typesafe.apiKey,
    onCallLogged: (entry) => {
      console.log("--- call log entry ---");
      console.log(JSON.stringify(entry, null, 2));
    },
  });

  const result = await signalLayer.getSignal(snapshot);
  console.log("--- signal result ---");
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
