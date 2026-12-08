// free signals: https://194-242-56-10.sslip.io/m/gh
/**
 * Binance Futures TESTNET execution client. Plain deterministic code, no
 * AI. This is the ONLY module that places real orders (against testnet).
 *
 * SAFETY INVARIANTS (do not remove):
 * - Constructor rejects any restUrl that doesn't look like testnet, same
 *   defense-in-depth pattern as BinanceMarketDataClient - even though
 *   config.ts already gates this at startup.
 * - This client has no concept of "live" - there is no parameter or flag
 *   that changes which account type it talks to. Talking to real Binance
 *   would require constructing a client with a different, non-testnet
 *   restUrl, which the guard above refuses.
 * - Entry orders are placed as LIMIT + GTX (post-only maker); Binance
 *   rejects the order outright if it would immediately match as a taker,
 *   rather than silently converting it - this can't accidentally become
 *   a taker fill.
 * - Exit orders (stop-loss / take-profit) are taker by design (STOP_MARKET
 *   / TAKE_PROFIT_MARKET) since exits need fill certainty over cost.
 */
import { createHmac } from "node:crypto";

export class BinanceExecutionError extends Error {
  constructor(
    message: string,
    public readonly binanceCode?: number,
    public readonly cause?: unknown
  ) {
    super(message);
    this.name = "BinanceExecutionError";
  }
}

export type OrderSide = "BUY" | "SELL";
export type PositionSide = "LONG" | "SHORT";

export interface NewLimitOrderParams {
  symbol: string;
  side: OrderSide;
  quantity: number;
  price: number;
  /** GTX = post-only (reject instead of taking liquidity). */
  timeInForce?: "GTC" | "GTX";
}

export interface NewStopOrderParams {
  symbol: string;
  side: OrderSide;
  quantity: number;
  stopPrice: number;
  /** Reduce-only prevents this exit order from opening a new position. */
  reduceOnly?: boolean;
}

/** Raw shape of Binance's order response (fields we rely on). */
export interface BinanceOrderResponse {
  orderId: number;
  symbol: string;
  status: string; // "NEW" | "FILLED" | "PARTIALLY_FILLED" | "CANCELED" | "EXPIRED" | "REJECTED"
  clientOrderId: string;
  price: string;
  origQty: string;
  executedQty: string;
  avgPrice: string;
  side: OrderSide;
  type: string;
  timeInForce?: string;
  updateTime: number;
}

export interface ExecutionClientOptions {
  restUrl: string; // must be a testnet URL
  apiKey: string;
  apiSecret: string;
  fetchImpl?: typeof fetch;
  /** Overridable for tests; defaults to Date.now. */
  nowFn?: () => number;
}

export class BinanceExecutionClient {
  private readonly restUrl: string;
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly fetchImpl: typeof fetch;
  private readonly nowFn: () => number;

  constructor(options: ExecutionClientOptions) {
    if (!options.restUrl.includes("testnet")) {
      throw new BinanceExecutionError(
        `Refusing to construct execution client against non-testnet URL: ${options.restUrl}. ` +
          `This codebase has no live order-placement path.`
      );
    }
    this.restUrl = options.restUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.apiSecret = options.apiSecret;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.nowFn = options.nowFn ?? Date.now;
  }

  /** Place a post-only (maker) limit entry order. May be rejected by Binance if it would cross the book. */
  async placeMakerLimitOrder(
    params: NewLimitOrderParams
  ): Promise<BinanceOrderResponse> {
    return this.signedRequest("POST", "/fapi/v1/order", {
      symbol: params.symbol,
      side: params.side,
      type: "LIMIT",
      quantity: formatNumber(params.quantity),
      price: formatNumber(params.price),
      timeInForce: params.timeInForce ?? "GTX",
    });
  }

  /** Place a taker stop-loss exit order (STOP_MARKET). */
  async placeStopMarketOrder(
    params: NewStopOrderParams
  ): Promise<BinanceOrderResponse> {
    return this.signedRequest("POST", "/fapi/v1/order", {
      symbol: params.symbol,
      side: params.side,
      type: "STOP_MARKET",
      quantity: formatNumber(params.quantity),
      stopPrice: formatNumber(params.stopPrice),
      reduceOnly: params.reduceOnly ?? true ? "true" : "false",
    });
  }

  /** Place a taker take-profit exit order (TAKE_PROFIT_MARKET). */
  async placeTakeProfitMarketOrder(
    params: NewStopOrderParams
  ): Promise<BinanceOrderResponse> {
    return this.signedRequest("POST", "/fapi/v1/order", {
      symbol: params.symbol,
      side: params.side,
      type: "TAKE_PROFIT_MARKET",
      quantity: formatNumber(params.quantity),
      stopPrice: formatNumber(params.stopPrice),
      reduceOnly: params.reduceOnly ?? true ? "true" : "false",
    });
  }

  /** Cancel an open order (e.g. cancel the untouched stop/target after the other leg fills). */
  async cancelOrder(symbol: string, orderId: number): Promise<BinanceOrderResponse> {
    return this.signedRequest("DELETE", "/fapi/v1/order", {
      symbol,
      orderId: String(orderId),
    });
  }

  /** Query an order's current status (used to detect fills for exit-leg cleanup). */
  async getOrder(symbol: string, orderId: number): Promise<BinanceOrderResponse> {
    return this.signedRequest("GET", "/fapi/v1/order", {
      symbol,
      orderId: String(orderId),
    });
  }

  /**
   * Fetch trade fills for an order, which carry the actual commission
   * (fee) charged - needed for accurate P&L tracking beyond raw price
   * movement.
   */
  async getUserTrades(
    symbol: string,
    orderId: number
  ): Promise<BinanceUserTrade[]> {
    return this.signedRequest("GET", "/fapi/v1/userTrades", {
      symbol,
      orderId: String(orderId),
    });
  }

  /**
   * Fetch the account summary (wallet balance, margin, unrealized PnL).
   * Used to read real testnet equity for the drawdown breaker - paper
   * equity is Binance testnet's actual simulated balance, not a
   * hand-rolled internal ledger, so it reflects what really happened.
   */
  async getAccountSummary(): Promise<BinanceAccountSummary> {
    return this.signedRequest("GET", "/fapi/v2/account", {});
  }

  /**
   * Fetch the current leverage and maximum allowable position notional
   * for a symbol. Binance rejects an order outright (400, "Exceeded the
   * maximum allowable position at current leverage") if the order's
   * notional value would exceed this cap - the execution layer checks
   * this BEFORE placing an order so that case surfaces as a clean
   * rejection with a clear reason, not an opaque order failure.
   */
  async getMaxNotional(symbol: string): Promise<number> {
    const positions = await this.signedRequest<BinancePositionRisk[]>(
      "GET",
      "/fapi/v2/positionRisk",
      { symbol }
    );
    const position = positions.find((p) => p.symbol === symbol);
    if (!position) {
      throw new BinanceExecutionError(
        `No position risk data returned for symbol ${symbol}`
      );
    }
    return Number(position.maxNotionalValue);
  }

  private async signedRequest<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    params: Record<string, string>
  ): Promise<T> {
    const timestamp = this.nowFn();
    const query = new URLSearchParams({
      ...params,
      timestamp: String(timestamp),
      recvWindow: "5000",
    });
    const signature = createHmac("sha256", this.apiSecret)
      .update(query.toString())
      .digest("hex");
    query.append("signature", signature);

    const url = `${this.restUrl}${path}?${query.toString()}`;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: { "X-MBX-APIKEY": this.apiKey },
      });
    } catch (err) {
      throw new BinanceExecutionError(
        `Network error calling ${method} ${path}: ${err instanceof Error ? err.message : String(err)}`,
        undefined,
        err
      );
    }

    const body = await response.text();
    let parsed: unknown;
    try {
      parsed = body.length > 0 ? JSON.parse(body) : undefined;
    } catch {
      parsed = body;
    }

    if (!response.ok) {
      const errObj = parsed as { code?: number; msg?: string } | undefined;
      throw new BinanceExecutionError(
        `Binance ${method} ${path} failed: ${response.status} ${errObj?.msg ?? response.statusText}`,
        errObj?.code
      );
    }

    return parsed as T;
  }
}

export interface BinanceUserTrade {
  symbol: string;
  orderId: number;
  price: string;
  qty: string;
  commission: string;
  commissionAsset: string;
  side: OrderSide;
  realizedPnl?: string;
  time: number;
}

export interface BinanceAccountSummary {
  totalWalletBalance: string;
  totalUnrealizedProfit: string;
  totalMarginBalance: string;
  availableBalance: string;
}

export interface BinancePositionRisk {
  symbol: string;
  leverage: string;
  maxNotionalValue: string;
  positionAmt: string;
}

/**
 * Format a number for Binance's API without floating point artifacts
 * (e.g. 0.1 + 0.2 producing extra decimal digits). Binance rejects
 * quantities/prices with more precision than the symbol's stepSize/
 * tickSize allow, so callers must already round to the correct precision
 * before calling this client (task 3's exchangeInfo: XAUUSDT has
 * quantityPrecision=3, pricePrecision=2).
 */
function formatNumber(value: number): string {
  return value.toFixed(8).replace(/0+$/, "").replace(/\.$/, "");
}
