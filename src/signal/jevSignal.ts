// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
/**
 * Signal layer: wraps a single Jev (TypeSafe System One) call per evaluation
 * cycle. This is the ONLY AI call in the system - everything downstream
 * (rule/risk layer, execution) is plain deterministic code.
 *
 * Design notes (see docs read at build time - docs.typesafe.ai):
 * - Modeled as a single "choice" primitive with two options: "long" and
 *   "short". A Choice gives us both a probability distribution over the
 *   two options AND a `confidence` scalar derived from that distribution -
 *   exactly what the rule layer's CONFIDENCE_THRESHOLD needs. A Noul would
 *   give only a single 0..1 number with no separate confidence field.
 * - State is a structured JSON object (per docs.typesafe.ai/concepts/state),
 *   not a bare string, since we have multiple related pieces of context
 *   (symbol, price, recent candle summary).
 * - IMPORTANT LIMITATION: Jev is a general "System One" judgment model
 *   trained for calibrated semantic decisions (e.g. ticket triage), not a
 *   quantitative time-series forecaster. It has no special statistical
 *   training signal for OHLCV data. We are asking it to make a judgment
 *   call on the same footing as any other Choice question, informed only
 *   by the state we hand it. Treat its output as one probabilistic input,
 *   not a ground-truth prediction - this is exactly why it goes through a
 *   deterministic confidence threshold + risk layer rather than being
 *   trusted directly.
 * - On any error (network, auth, rate limit exhausted after SDK retries,
 *   validation) the caller must HOLD - no trade, no fallback, no guessing.
 *   This module never swallows an error into a fabricated signal.
 */
import { randomUUID } from "node:crypto";
import { TypeSafeClient, choice } from "@typesafe-ai/sdk";
import type { MarketSnapshot, SignalResult } from "../types.js";

export interface SignalLayerOptions {
  apiKey: string;
  model?: string; // defaults to the SDK's own default ("jev-latest")
  /** Called with every raw call/response, success or failure, for logging (task 8 wires this to disk). */
  onCallLogged?: (entry: SignalCallLogEntry) => void;
}

export interface SignalCallLogEntry {
  requestId: string;
  symbol: string;
  askedAt: number;
  receivedAt: number;
  durationMs: number;
  outcome: "ok" | "error";
  rawRequest: unknown;
  rawResponse?: unknown;
  error?: string;
}

/** Derived, deterministic features computed in code (not by Jev) from recent candles. */
function summarizeCandles(snapshot: MarketSnapshot) {
  const candles = snapshot.recentCandles;
  const first = candles[0];
  const last = candles.at(-1);
  if (!first || !last) {
    throw new Error("summarizeCandles requires at least one candle");
  }
  const periodReturnPct = ((last.close - first.open) / first.open) * 100;
  const high = Math.max(...candles.map((c) => c.high));
  const low = Math.min(...candles.map((c) => c.low));
  const totalVolume = candles.reduce((sum, c) => sum + c.volume, 0);

  return {
    candleCount: candles.length,
    windowStart: first.openTime,
    windowEnd: last.closeTime,
    periodReturnPct: Number(periodReturnPct.toFixed(4)),
    high,
    low,
    rangePct: Number((((high - low) / low) * 100).toFixed(4)),
    totalVolume,
    // last few candles verbatim, for the model to see short-term shape
    lastCandles: candles.slice(-10).map((c) => ({
      openTime: c.openTime,
      closeTime: c.closeTime,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume,
    })),
  };
}

function buildState(snapshot: MarketSnapshot) {
  return {
    symbol: snapshot.symbol,
    as_of: new Date(snapshot.asOf).toISOString(),
    last_price: snapshot.lastPrice,
    recent_window_summary: summarizeCandles(snapshot),
  };
}

const DIRECTION_QUESTION = {
  direction: choice(
    {
      question:
        "Given `symbol`, `last_price`, and `recent_window_summary`, is the next price move more likely to be long (up) or short (down)?",
      focus:
        "Judge short-term directional bias from the recent price action described in recent_window_summary (period return, high/low range, and the last few candles), not general knowledge about the asset.",
    },
    {
      long: "The next move is more likely up: price rises from last_price.",
      short: "The next move is more likely down: price falls from last_price.",
    }
  ),
};

export class SignalLayer {
  private readonly client: TypeSafeClient;
  private readonly onCallLogged?: (entry: SignalCallLogEntry) => void;

  constructor(options: SignalLayerOptions) {
    this.client = new TypeSafeClient({
      apiKey: options.apiKey,
      defaultModel: options.model,
    });
    this.onCallLogged = options.onCallLogged;
  }

  /**
   * Ask Jev for a single long/short judgment on the given market snapshot.
   * Never throws for expected API failure modes - returns a SignalResult
   * so the caller (rule layer) can hold cleanly. Only throws for
   * programmer errors (e.g. empty candle array).
   */
  async getSignal(snapshot: MarketSnapshot): Promise<SignalResult> {
    const requestId = randomUUID();
    const askedAt = Date.now();
    const state = buildState(snapshot);
    const rawRequest = { state, questions: DIRECTION_QUESTION };

    try {
      const response = await this.client.systemOne({
        state,
        questions: DIRECTION_QUESTION,
      });
      const receivedAt = Date.now();

      this.onCallLogged?.({
        requestId,
        symbol: snapshot.symbol,
        askedAt,
        receivedAt,
        durationMs: receivedAt - askedAt,
        outcome: "ok",
        rawRequest,
        rawResponse: response,
      });

      const answer = response.answers.direction;
      return {
        ok: true,
        signal: {
          requestId,
          symbol: snapshot.symbol,
          askedAt,
          receivedAt,
          probabilityLong: answer.probabilities.long,
          confidence: answer.confidence,
          rawRequest,
          rawResponse: response,
        },
      };
    } catch (err) {
      const receivedAt = Date.now();
      const message = err instanceof Error ? err.message : String(err);

      this.onCallLogged?.({
        requestId,
        symbol: snapshot.symbol,
        askedAt,
        receivedAt,
        durationMs: receivedAt - askedAt,
        outcome: "error",
        rawRequest,
        error: message,
      });

      return {
        ok: false,
        error: {
          requestId,
          symbol: snapshot.symbol,
          askedAt,
          error: message,
          rawError: err,
        },
      };
    }
  }
}
