// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { describe, it, expect, vi } from "vitest";
import {
  BinanceMarketDataClient,
  BinanceMarketDataError,
} from "./binanceClient.js";

const SAMPLE_RAW_KLINE = [
  1790249940000,
  "4263.52",
  "4263.80",
  "4262.77",
  "4263.80",
  "0.563",
  1790249999999,
  "2400.30228",
  113,
  "0.041",
  "174.81580",
  "0",
];

function fakeFetchOk(body: unknown): typeof fetch {
  return vi.fn(async () =>
    new Response(JSON.stringify(body), { status: 200 })
  ) as unknown as typeof fetch;
}

function fakeFetchError(status: number, statusText: string, body = ""): typeof fetch {
  return vi.fn(async () =>
    new Response(body, { status, statusText })
  ) as unknown as typeof fetch;
}

function fakeFetchThrows(err: Error): typeof fetch {
  return vi.fn(async () => {
    throw err;
  }) as unknown as typeof fetch;
}

describe("BinanceMarketDataClient", () => {
  it("rejects construction against a non-testnet URL", () => {
    expect(
      () =>
        new BinanceMarketDataClient({
          restUrl: "https://fapi.binance.com",
          symbol: "XAUUSDT",
        })
    ).toThrow(BinanceMarketDataError);
  });

  it("parses klines into typed Candle objects", async () => {
    const client = new BinanceMarketDataClient({
      restUrl: "https://testnet.binancefuture.com",
      symbol: "XAUUSDT",
      fetchImpl: fakeFetchOk([SAMPLE_RAW_KLINE]),
    });

    const candles = await client.getKlines("1m", 1);
    expect(candles).toHaveLength(1);
    expect(candles[0]).toEqual({
      openTime: 1790249940000,
      closeTime: 1790249999999,
      open: 4263.52,
      high: 4263.8,
      low: 4262.77,
      close: 4263.8,
      volume: 0.563,
    });
  });

  it("builds a MarketSnapshot from the latest candle", async () => {
    const client = new BinanceMarketDataClient({
      restUrl: "https://testnet.binancefuture.com",
      symbol: "XAUUSDT",
      fetchImpl: fakeFetchOk([SAMPLE_RAW_KLINE]),
    });

    const snapshot = await client.getSnapshot("1m", 1);
    expect(snapshot.symbol).toBe("XAUUSDT");
    expect(snapshot.lastPrice).toBe(4263.8);
    expect(snapshot.recentCandles).toHaveLength(1);
  });

  it("throws BinanceMarketDataError on non-2xx response", async () => {
    const client = new BinanceMarketDataClient({
      restUrl: "https://testnet.binancefuture.com",
      symbol: "XAUUSDT",
      fetchImpl: fakeFetchError(429, "Too Many Requests", "rate limited"),
    });

    await expect(client.getKlines("1m", 1)).rejects.toThrow(
      BinanceMarketDataError
    );
  });

  it("throws BinanceMarketDataError on network failure", async () => {
    const client = new BinanceMarketDataClient({
      restUrl: "https://testnet.binancefuture.com",
      symbol: "XAUUSDT",
      fetchImpl: fakeFetchThrows(new Error("ECONNRESET")),
    });

    await expect(client.getKlines("1m", 1)).rejects.toThrow(
      BinanceMarketDataError
    );
  });

  it("throws when no candle data is returned for a snapshot", async () => {
    const client = new BinanceMarketDataClient({
      restUrl: "https://testnet.binancefuture.com",
      symbol: "XAUUSDT",
      fetchImpl: fakeFetchOk([]),
    });

    await expect(client.getSnapshot("1m", 1)).rejects.toThrow(
      BinanceMarketDataError
    );
  });
});
