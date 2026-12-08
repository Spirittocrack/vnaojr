import { describe, it, expect, vi } from "vitest";
import { SignalLayer, type SignalCallLogEntry } from "./jevSignal.js";
import type { MarketSnapshot } from "../types.js";

function sampleSnapshot(): MarketSnapshot {
  return {
    symbol: "XAUUSDT",
    asOf: 1790250167873,
    lastPrice: 4263.69,
    recentCandles: [
      {
        openTime: 1790249700000,
        closeTime: 1790249999999,
        open: 4265.43,
        high: 4266.05,
        low: 4262.77,
        close: 4263.8,
        volume: 18.916,
      },
      {
        openTime: 1790250000000,
        closeTime: 1790250299999,
        open: 4263.8,
        high: 4264.99,
        low: 4263.66,
        close: 4263.69,
        volume: 1.377,
      },
    ],
  };
}

function fakeFetchWithBody(body: unknown, status = 200): typeof fetch {
  return vi.fn(async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    })
  ) as unknown as typeof fetch;
}

describe("SignalLayer", () => {
  it("returns ok:true with probabilityLong/confidence on a successful Choice response", async () => {
    const fakeFetch = fakeFetchWithBody({
      model: "jev-1.13.0",
      answers: {
        direction: {
          type: "choice",
          choice: "long",
          confidence: 0.82,
          probabilities: { long: 0.83, short: 0.17 },
        },
      },
      usage: { input_tokens: 200, output_tokens: 20 },
    });

    const logs: SignalCallLogEntry[] = [];
    const layer = new SignalLayer({
      apiKey: "test-key",
      onCallLogged: (entry) => logs.push(entry),
    });
    // inject fake fetch via the underlying TypeSafeClient - reach through
    // the private client by re-creating with fetch override support.
    // @ts-expect-error - test-only access to swap transport fetch impl
    layer["client"].fetch = fakeFetch;

    const result = await layer.getSignal(sampleSnapshot());

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.signal.probabilityLong).toBeCloseTo(0.83);
      expect(result.signal.confidence).toBeCloseTo(0.82);
      expect(result.signal.symbol).toBe("XAUUSDT");
    }
    expect(logs).toHaveLength(1);
    expect(logs[0]?.outcome).toBe("ok");
  });

  it("returns ok:false (hold) on a non-2xx response, without throwing", async () => {
    const fakeFetch = fakeFetchWithBody(
      { error: { message: "invalid api key" } },
      401
    );

    const logs: SignalCallLogEntry[] = [];
    const layer = new SignalLayer({
      apiKey: "bad-key",
      onCallLogged: (entry) => logs.push(entry),
    });
    // @ts-expect-error - test-only access to swap transport fetch impl
    layer["client"].fetch = fakeFetch;

    const result = await layer.getSignal(sampleSnapshot());

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.symbol).toBe("XAUUSDT");
      expect(result.error.error).toBeTruthy();
    }
    expect(logs).toHaveLength(1);
    expect(logs[0]?.outcome).toBe("error");
  });

  it("returns ok:false (hold) on a network failure, without throwing", async () => {
    const throwingFetch = vi.fn(async () => {
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch;

    const layer = new SignalLayer({ apiKey: "test-key" });
    // @ts-expect-error - test-only access to swap transport fetch impl
    layer["client"].fetch = throwingFetch;
    // @ts-expect-error - test-only access to disable retry backoff for speed
    layer["client"].retry = { ...layer["client"].retry, maxRetries: 0 };

    const result = await layer.getSignal(sampleSnapshot());

    expect(result.ok).toBe(false);
  });
});
