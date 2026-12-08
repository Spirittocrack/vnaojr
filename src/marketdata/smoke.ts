// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
/**
 * Manual smoke test against the REAL Binance Futures testnet REST API.
 * Not part of the automated test suite (network-dependent, not mocked).
 * Run manually with: npx tsx src/marketdata/smoke.ts
 */
import { BinanceMarketDataClient } from "./binanceClient.js";

async function main(): Promise<void> {
  const client = new BinanceMarketDataClient({
    restUrl: "https://testnet.binancefuture.com",
    symbol: "XAUUSDT",
  });

  const snapshot = await client.getSnapshot("5m", 5);
  console.log(JSON.stringify(snapshot, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
