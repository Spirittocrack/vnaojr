// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
/**
 * Binance Futures TESTNET market data client.
 *
 * Public REST endpoints only (klines) - no API key required or used here.
 * This module must never be pointed at a non-testnet host; getConfig()
 * already enforces that at startup, and we additionally accept the base
 * URL as a parameter (not a hardcoded live host) to keep that invariant
 * visible at the call site.
 */
import type { Candle, MarketSnapshot } from "../types.js";

export class BinanceMarketDataError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = "BinanceMarketDataError";
  }
}

export type KlineInterval =
  | "1m"
  | "3m"
  | "5m"
  | "15m"
  | "30m"
  | "1h"
  | "2h"
  | "4h";

/** Raw kline tuple shape returned by Binance's /fapi/v1/klines endpoint. */
type RawKline = [
  number, // open time
  string, // open
  string, // high
  string, // low
  string, // close
  string, // volume
  number, // close time
  string, // quote asset volume
  number, // number of trades
  string, // taker buy base asset volume
  string, // taker buy quote asset volume
  string // unused field, ignore
];

function parseKline(raw: RawKline): Candle {
  const [openTime, open, high, low, close, volume, closeTime] = raw;
  return {
    openTime,
    closeTime,
    open: Number(open),
    high: Number(high),
    low: Number(low),
    close: Number(close),
    volume: Number(volume),
  };
}

export interface MarketDataClientOptions {
  restUrl: string; // must be a testnet URL; caller (config) enforces this
  symbol: string;
  fetchImpl?: typeof fetch;
}

export class BinanceMarketDataClient {
  private readonly restUrl: string;
  private readonly symbol: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: MarketDataClientOptions) {
    if (!options.restUrl.includes("testnet")) {
      // Defense in depth - config.ts already gates this at startup, but a
      // future caller could construct this client directly.
      throw new BinanceMarketDataError(
        `Refusing to construct market data client against non-testnet URL: ${options.restUrl}`
      );
    }
    this.restUrl = options.restUrl.replace(/\/+$/, "");
    this.symbol = options.symbol;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /**
   * Fetch recent OHLCV candles for the configured symbol.
   * @param interval kline interval, e.g. "1m"
   * @param limit number of candles to fetch (Binance max is 1500)
   */
  async getKlines(interval: KlineInterval, limit = 100): Promise<Candle[]> {
    const url = `${this.restUrl}/fapi/v1/klines?symbol=${encodeURIComponent(
      this.symbol
    )}&interval=${interval}&limit=${limit}`;

    let response: Response;
    try {
      response = await this.fetchImpl(url);
    } catch (err) {
      throw new BinanceMarketDataError(
        `Network error fetching klines for ${this.symbol}: ${err instanceof Error ? err.message : String(err)}`,
        err
      );
    }

    if (!response.ok) {
      const body = await response.text().catch(() => "<unreadable body>");
      throw new BinanceMarketDataError(
        `Binance klines request failed: ${response.status} ${response.statusText} - ${body}`
      );
    }

    const raw = (await response.json()) as RawKline[];
    return raw.map(parseKline);
  }

  /**
   * Build a MarketSnapshot suitable as input state for the signal layer.
   * Uses the most recent completed candles plus the latest close as "last price".
   */
  async getSnapshot(
    interval: KlineInterval = "5m",
    candleCount = 50
  ): Promise<MarketSnapshot> {
    const candles = await this.getKlines(interval, candleCount);
    const last = candles.at(-1);
    if (!last) {
      throw new BinanceMarketDataError(
        `No candle data returned for ${this.symbol}`
      );
    }
    return {
      symbol: this.symbol,
      asOf: Date.now(),
      lastPrice: last.close,
      recentCandles: candles,
    };
  }
}
