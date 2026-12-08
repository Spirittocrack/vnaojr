/**
 * Execution layer: composes the low-level BinanceExecutionClient into the
 * maker-entry / taker-exit workflow the architecture calls for, and
 * tracks fees explicitly (not just raw price movement) in the resulting
 * TradeRecord. Plain deterministic code, no AI.
 *
 * Workflow for one TradePlan:
 * 1. Place a maker (LIMIT + GTX) entry order at the plan's entry price.
 *    GTX means Binance rejects it outright if it would cross the book
 *    and take liquidity - it never silently becomes a taker fill.
 * 2. Poll the entry order until it fills, is rejected/expired, or a
 *    timeout elapses. If it never fills, the caller should re-plan
 *    against a fresh price rather than chase the market.
 * 3. Once filled, place both exit orders (STOP_MARKET and
 *    TAKE_PROFIT_MARKET, both reduce-only) so either can close the
 *    position without needing to come back to this layer first.
 * 4. When one exit order fills, cancel the other (OCO is emulated in
 *    code since Binance USDS-M futures does not have native OCO for
 *    this contract type at time of writing).
 * 5. Fees are read from userTrades' `commission` field for both legs and
 *    summed into the TradeRecord; funding is out of scope for a single
 *    short paper trade cycle but the field is tracked for completeness
 *    and future funding-fetch wiring.
 */
import { randomUUID } from "node:crypto";
import type { OrderRecord, TradePlan, TradeRecord } from "../types.js";
import {
  BinanceExecutionClient,
  BinanceExecutionError,
  type BinanceOrderResponse,
} from "./binanceExecutionClient.js";
import { meetsMinNotional, roundPrice, roundQuantity } from "./precision.js";

export interface ExecutionLayerOptions {
  client: BinanceExecutionClient;
  /** Poll interval while waiting for the maker entry to fill, in ms. */
  pollIntervalMs?: number;
  /** Max time to wait for the maker entry to fill before giving up, in ms. */
  entryTimeoutMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
}

export type EntryOutcome =
  | { status: "filled"; order: BinanceOrderResponse }
  | { status: "not_filled"; order: BinanceOrderResponse; reason: string }
  | { status: "rejected"; reason: string };

function toOrderRecord(
  decisionId: string,
  side: TradePlan["side"],
  role: OrderRecord["role"],
  response: BinanceOrderResponse
): OrderRecord {
  const statusMap: Record<string, OrderRecord["status"]> = {
    NEW: "new",
    FILLED: "filled",
    PARTIALLY_FILLED: "partially_filled",
    CANCELED: "canceled",
    EXPIRED: "expired",
    REJECTED: "rejected",
  };
  return {
    orderId: String(response.orderId),
    decisionId,
    symbol: response.symbol,
    side,
    role,
    requestedPrice: Number(response.price),
    requestedQuantity: Number(response.origQty),
    status: statusMap[response.status] ?? "new",
    filledPrice: Number(response.avgPrice) || undefined,
    filledQuantity: Number(response.executedQty) || undefined,
    timestamp: response.updateTime,
    raw: response,
  };
}

export class ExecutionLayer {
  private readonly client: BinanceExecutionClient;
  private readonly pollIntervalMs: number;
  private readonly entryTimeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: ExecutionLayerOptions) {
    this.client = options.client;
    this.pollIntervalMs = options.pollIntervalMs ?? 2000;
    this.entryTimeoutMs = options.entryTimeoutMs ?? 30000;
    this.sleep =
      options.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /**
   * Place the maker entry order and wait (bounded) for it to fill.
   * Returns without throwing on rejection/timeout so the caller (wiring
   * layer, task 7) can decide to re-plan rather than chase price.
   */
  async enterMaker(plan: TradePlan): Promise<EntryOutcome> {
    const price = roundPrice(plan.entryPrice);
    const quantity = roundQuantity(plan.quantity);
    const notional = price * quantity;

    if (!meetsMinNotional(price, quantity)) {
      return {
        status: "rejected",
        reason: `Order notional ${notional.toFixed(2)} USDT is below Binance's minimum notional.`,
      };
    }

    // Pre-flight check against the account's actual current leverage
    // bracket - Binance rejects an order outright if notional exceeds
    // maxNotionalValue for the symbol's current leverage setting, and we
    // want that to surface as a clear, actionable rejection reason
    // rather than an opaque 400 from the order endpoint.
    let maxNotional: number;
    try {
      maxNotional = await this.client.getMaxNotional(plan.symbol);
    } catch (err) {
      const reason = err instanceof BinanceExecutionError ? err.message : String(err);
      return { status: "rejected", reason: `Could not verify max notional before placing order: ${reason}` };
    }
    if (notional > maxNotional) {
      return {
        status: "rejected",
        reason:
          `Order notional ${notional.toFixed(2)} USDT exceeds the account's current ` +
          `max allowable notional of ${maxNotional.toFixed(2)} USDT for ${plan.symbol} at its ` +
          `current leverage setting. Reduce position size, or lower leverage on ` +
          `Binance to raise the notional cap, before retrying.`,
      };
    }

    const side = plan.side === "long" ? "BUY" : "SELL";

    let placed: BinanceOrderResponse;
    try {
      placed = await this.client.placeMakerLimitOrder({
        symbol: plan.symbol,
        side,
        quantity,
        price,
        timeInForce: "GTX",
      });
    } catch (err) {
      const reason = err instanceof BinanceExecutionError ? err.message : String(err);
      return { status: "rejected", reason };
    }

    if (placed.status === "REJECTED" || placed.status === "EXPIRED") {
      return {
        status: "not_filled",
        order: placed,
        reason: `Maker entry order was ${placed.status.toLowerCase()} (would have crossed the book).`,
      };
    }
    if (placed.status === "FILLED") {
      return { status: "filled", order: placed };
    }

    // Poll for fill, bounded by entryTimeoutMs.
    const deadline = Date.now() + this.entryTimeoutMs;
    let latest = placed;
    while (Date.now() < deadline) {
      await this.sleep(this.pollIntervalMs);
      latest = await this.client.getOrder(plan.symbol, placed.orderId);
      if (latest.status === "FILLED") {
        return { status: "filled", order: latest };
      }
      if (latest.status === "CANCELED" || latest.status === "EXPIRED" || latest.status === "REJECTED") {
        return {
          status: "not_filled",
          order: latest,
          reason: `Maker entry order ended as ${latest.status.toLowerCase()} before filling.`,
        };
      }
    }

    // Timed out waiting - cancel the resting order rather than leave it live.
    try {
      await this.client.cancelOrder(plan.symbol, placed.orderId);
    } catch {
      // If cancel fails (e.g. it filled in the race window), fall through
      // and report based on the last known status rather than throwing.
    }
    return {
      status: "not_filled",
      order: latest,
      reason: `Maker entry order did not fill within ${this.entryTimeoutMs}ms; canceled.`,
    };
  }

  /**
   * Place both exit legs (stop-loss and take-profit) as reduce-only taker
   * orders once the entry has filled.
   */
  async placeExitOrders(
    plan: TradePlan,
    filledQuantity: number
  ): Promise<{ stopOrder: BinanceOrderResponse; targetOrder: BinanceOrderResponse }> {
    const exitSide = plan.side === "long" ? "SELL" : "BUY";
    const quantity = roundQuantity(filledQuantity);

    const stopOrder = await this.client.placeStopMarketOrder({
      symbol: plan.symbol,
      side: exitSide,
      quantity,
      stopPrice: roundPrice(plan.stopPrice),
      reduceOnly: true,
    });

    const targetOrder = await this.client.placeTakeProfitMarketOrder({
      symbol: plan.symbol,
      side: exitSide,
      quantity,
      stopPrice: roundPrice(plan.targetPrice),
      reduceOnly: true,
    });

    return { stopOrder, targetOrder };
  }

  /**
   * Once one exit leg fills, cancel the other so it doesn't also try to
   * close an already-closed position (emulated OCO).
   */
  async cancelRemainingExit(symbol: string, orderId: number): Promise<void> {
    try {
      await this.client.cancelOrder(symbol, orderId);
    } catch (err) {
      // The order may have already been canceled/filled in a race; this
      // is expected and not fatal. Any other error should surface to the
      // caller for logging (task 8), not be swallowed silently beyond this.
      if (
        !(err instanceof BinanceExecutionError) ||
        !/unknown order|order does not exist/i.test(err.message)
      ) {
        throw err;
      }
    }
  }

  /**
   * Sum commission across all fills for an order into a single USDT fee
   * figure. Assumes commissionAsset is USDT (true for USDT-margined
   * futures fee-paid-in-margin-asset mode); if a fill used a different
   * asset (e.g. BNB fee discount), this will under-report - flagged
   * here rather than silently assumed correct.
   */
  async getOrderFeeUsdt(symbol: string, orderId: number): Promise<number> {
    const trades = await this.client.getUserTrades(symbol, orderId);
    let totalFee = 0;
    for (const trade of trades) {
      if (trade.commissionAsset !== "USDT") {
        throw new BinanceExecutionError(
          `Fill for order ${orderId} was charged in ${trade.commissionAsset}, not USDT - ` +
            `fee tracking assumption violated, needs explicit handling before trusting P&L.`
        );
      }
      totalFee += Number(trade.commission);
    }
    return totalFee;
  }

  buildOrderRecord(
    decisionId: string,
    side: TradePlan["side"],
    role: OrderRecord["role"],
    response: BinanceOrderResponse
  ): OrderRecord {
    return toOrderRecord(decisionId, side, role, response);
  }

  buildTradeRecord(params: {
    decisionId: string;
    plan: TradePlan;
    entryOrder: OrderRecord;
    exitOrder?: OrderRecord;
    feesUsdt: number;
    fundingUsdt: number;
    openedAt: number;
    closedAt?: number;
  }): TradeRecord {
    const { plan, entryOrder, exitOrder } = params;
    let realizedPnlUsdt: number | undefined;
    if (exitOrder?.filledPrice !== undefined && entryOrder.filledPrice !== undefined) {
      const priceDiff =
        plan.side === "long"
          ? exitOrder.filledPrice - entryOrder.filledPrice
          : entryOrder.filledPrice - exitOrder.filledPrice;
      const grossPnl = priceDiff * (exitOrder.filledQuantity ?? plan.quantity);
      realizedPnlUsdt = grossPnl - params.feesUsdt - params.fundingUsdt;
    }

    return {
      tradeId: randomUUID(),
      decisionId: params.decisionId,
      symbol: plan.symbol,
      side: plan.side,
      entryOrder,
      exitOrder,
      entryPrice: entryOrder.filledPrice,
      exitPrice: exitOrder?.filledPrice,
      quantity: entryOrder.filledQuantity ?? plan.quantity,
      feesUsdt: params.feesUsdt,
      fundingUsdt: params.fundingUsdt,
      realizedPnlUsdt,
      openedAt: params.openedAt,
      closedAt: params.closedAt,
      status: params.closedAt ? "closed" : "open",
    };
  }
}
