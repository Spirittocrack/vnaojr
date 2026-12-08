// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
/**
 * Manual smoke test against the REAL Binance Futures TESTNET account.
 * Places a GTX limit order deliberately far from market (so it rests
 * without filling), queries it, then cancels it. Not part of the
 * automated test suite. Run manually with: npx tsx src/execution/smoke.ts
 */
import { getConfig } from "../config.js";
import { BinanceMarketDataClient } from "../marketdata/binanceClient.js";
import { BinanceExecutionClient } from "./binanceExecutionClient.js";
import { roundPrice, roundQuantity } from "./precision.js";

async function main(): Promise<void> {
  const config = getConfig();

  const marketData = new BinanceMarketDataClient({
    restUrl: config.binance.restUrl,
    symbol: config.symbol,
  });
  const snapshot = await marketData.getSnapshot("1m", 1);
  console.log(`Current ${config.symbol} price: ${snapshot.lastPrice}`);

  const client = new BinanceExecutionClient({
    restUrl: config.binance.restUrl,
    apiKey: config.binance.apiKey,
    apiSecret: config.binance.apiSecret,
  });

  // Price the test order 10% below market so it rests as a maker order
  // without any realistic chance of filling during this smoke test.
  const farPrice = roundPrice(snapshot.lastPrice * 0.9);
  const quantity = roundQuantity(5 / farPrice + 0.001); // clears $5 min notional

  console.log(`Placing GTX limit BUY ${quantity} @ ${farPrice} (far from market, should rest)...`);
  const placed = await client.placeMakerLimitOrder({
    symbol: config.symbol,
    side: "BUY",
    quantity,
    price: farPrice,
    timeInForce: "GTX",
  });
  console.log("--- placed order ---");
  console.log(JSON.stringify(placed, null, 2));

  console.log("Querying order status...");
  const queried = await client.getOrder(config.symbol, placed.orderId);
  console.log("--- queried order ---");
  console.log(JSON.stringify(queried, null, 2));

  console.log("Canceling order...");
  const canceled = await client.cancelOrder(config.symbol, placed.orderId);
  console.log("--- canceled order ---");
  console.log(JSON.stringify(canceled, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
