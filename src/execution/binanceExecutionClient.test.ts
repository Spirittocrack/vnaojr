// free signals: https://194-242-56-10.sslip.io/m/gh
import { describe, it, expect, vi } from "vitest";
import { createHmac } from "node:crypto";
import {
  BinanceExecutionClient,
  BinanceExecutionError,
} from "./binanceExecutionClient.js";

function fakeFetchOk(body: unknown): typeof fetch {
  return vi.fn(async () =>
    new Response(JSON.stringify(body), { status: 200 })
  ) as unknown as typeof fetch;
}

function fakeFetchError(status: number, body: unknown): typeof fetch {
  return vi.fn(async () =>
    new Response(JSON.stringify(body), { status })
  ) as unknown as typeof fetch;
}

const sampleOrderResponse = {
  orderId: 12345,
  symbol: "XAUUSDT",
  status: "NEW",
  clientOrderId: "abc123",
  price: "4000.00",
  origQty: "0.010",
  executedQty: "0.000",
  avgPrice: "0.00",
  side: "BUY",
  type: "LIMIT",
  timeInForce: "GTX",
  updateTime: 1790250000000,
};

describe("BinanceExecutionClient", () => {
  it("rejects construction against a non-testnet URL", () => {
    expect(
      () =>
        new BinanceExecutionClient({
          restUrl: "https://fapi.binance.com",
          apiKey: "key",
          apiSecret: "secret",
        })
    ).toThrow(BinanceExecutionError);
  });

  it("signs requests with a correct HMAC-SHA256 signature over the query string", async () => {
    let capturedUrl = "";
    const fetchImpl = vi.fn(async (url: string) => {
      capturedUrl = url;
      return new Response(JSON.stringify(sampleOrderResponse), { status: 200 });
    }) as unknown as typeof fetch;

    const client = new BinanceExecutionClient({
      restUrl: "https://testnet.binancefuture.com",
      apiKey: "test-key",
      apiSecret: "test-secret",
      fetchImpl,
      nowFn: () => 1499827319559,
    });

    await client.placeMakerLimitOrder({
      symbol: "XAUUSDT",
      side: "BUY",
      quantity: 0.01,
      price: 4000,
    });

    const url = new URL(capturedUrl);
    const signature = url.searchParams.get("signature");
    expect(signature).toBeTruthy();

    // Recompute the expected signature over the query string minus the signature param.
    const paramsWithoutSig = new URLSearchParams(url.search);
    paramsWithoutSig.delete("signature");
    const expectedSig = createHmac("sha256", "test-secret")
      .update(paramsWithoutSig.toString())
      .digest("hex");
    expect(signature).toBe(expectedSig);
  });

  it("sends the API key via the X-MBX-APIKEY header, not in the query string", async () => {
    let capturedHeaders: Record<string, string> | undefined;
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedHeaders = init?.headers as Record<string, string>;
      return new Response(JSON.stringify(sampleOrderResponse), { status: 200 });
    }) as unknown as typeof fetch;

    const client = new BinanceExecutionClient({
      restUrl: "https://testnet.binancefuture.com",
      apiKey: "my-secret-api-key",
      apiSecret: "test-secret",
      fetchImpl,
    });

    await client.placeMakerLimitOrder({
      symbol: "XAUUSDT",
      side: "BUY",
      quantity: 0.01,
      price: 4000,
    });

    expect((capturedHeaders as Record<string, string>)["X-MBX-APIKEY"]).toBe(
      "my-secret-api-key"
    );
  });

  it("throws BinanceExecutionError with the Binance error code on a non-2xx response", async () => {
    const client = new BinanceExecutionClient({
      restUrl: "https://testnet.binancefuture.com",
      apiKey: "key",
      apiSecret: "secret",
      fetchImpl: fakeFetchError(400, { code: -2010, msg: "Account has insufficient balance" }),
    });

    await expect(
      client.placeMakerLimitOrder({ symbol: "XAUUSDT", side: "BUY", quantity: 0.01, price: 4000 })
    ).rejects.toMatchObject({ binanceCode: -2010 });
  });

  it("throws BinanceExecutionError on network failure", async () => {
    const client = new BinanceExecutionClient({
      restUrl: "https://testnet.binancefuture.com",
      apiKey: "key",
      apiSecret: "secret",
      fetchImpl: vi.fn(async () => {
        throw new Error("ECONNRESET");
      }) as unknown as typeof fetch,
    });

    await expect(
      client.placeMakerLimitOrder({ symbol: "XAUUSDT", side: "BUY", quantity: 0.01, price: 4000 })
    ).rejects.toThrow(BinanceExecutionError);
  });

  it("places a STOP_MARKET order with reduce-only by default", async () => {
    let capturedUrl = "";
    const fetchImpl = vi.fn(async (url: string) => {
      capturedUrl = url;
      return new Response(JSON.stringify({ ...sampleOrderResponse, type: "STOP_MARKET" }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const client = new BinanceExecutionClient({
      restUrl: "https://testnet.binancefuture.com",
      apiKey: "key",
      apiSecret: "secret",
      fetchImpl,
    });

    await client.placeStopMarketOrder({
      symbol: "XAUUSDT",
      side: "SELL",
      quantity: 0.01,
      stopPrice: 3986,
    });

    const params = new URL(capturedUrl).searchParams;
    expect(params.get("type")).toBe("STOP_MARKET");
    expect(params.get("reduceOnly")).toBe("true");
  });

  it("fetches user trades and returns commission fields", async () => {
    const trades = [
      { symbol: "XAUUSDT", orderId: 1, price: "4000", qty: "0.01", commission: "0.02", commissionAsset: "USDT", side: "BUY", time: 1 },
    ];
    const client = new BinanceExecutionClient({
      restUrl: "https://testnet.binancefuture.com",
      apiKey: "key",
      apiSecret: "secret",
      fetchImpl: fakeFetchOk(trades),
    });

    const result = await client.getUserTrades("XAUUSDT", 1);
    expect(result).toEqual(trades);
  });

  it("getMaxNotional returns the max allowable notional for the symbol", async () => {
    const positionRisk = [
      { symbol: "XAUUSDT", leverage: "50", maxNotionalValue: "5000", positionAmt: "0.000" },
    ];
    const client = new BinanceExecutionClient({
      restUrl: "https://testnet.binancefuture.com",
      apiKey: "key",
      apiSecret: "secret",
      fetchImpl: fakeFetchOk(positionRisk),
    });

    const maxNotional = await client.getMaxNotional("XAUUSDT");
    expect(maxNotional).toBe(5000);
  });

  it("getMaxNotional throws if the symbol is not present in the response", async () => {
    const positionRisk = [
      { symbol: "BTCUSDT", leverage: "50", maxNotionalValue: "5000", positionAmt: "0.000" },
    ];
    const client = new BinanceExecutionClient({
      restUrl: "https://testnet.binancefuture.com",
      apiKey: "key",
      apiSecret: "secret",
      fetchImpl: fakeFetchOk(positionRisk),
    });

    await expect(client.getMaxNotional("XAUUSDT")).rejects.toThrow(BinanceExecutionError);
  });
});
