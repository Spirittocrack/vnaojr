// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
/**
 * Central config loader/validator.
 *
 * SAFETY INVARIANT: `mode` can only be "paper" here. There is no "live"
 * value accepted by this schema. If/when live trading is ever authorized,
 * that will require a deliberate code change (new field + new execution
 * path), not a config flip - this is intentional friction.
 */
import { z } from "zod";
import * as dotenv from "dotenv";

dotenv.config();

const percentage = (max: number) =>
  z.coerce.number().min(0).max(max);

const ConfigSchema = z.object({
  mode: z.literal("paper"),

  symbol: z.string().min(1).default("XAUUSDT"),

  typesafe: z.object({
    apiKey: z.string().min(1, "TYPESAFE_API_KEY is required"),
  }),

  binance: z.object({
    apiKey: z.string().min(1, "BINANCE_TESTNET_API_KEY is required"),
    apiSecret: z.string().min(1, "BINANCE_TESTNET_API_SECRET is required"),
    restUrl: z.string().url().default("https://testnet.binancefuture.com"),
    wsUrl: z.string().url().default("wss://stream.binancefuture.com"),
  }),

  risk: z.object({
    confidenceThreshold: percentage(1).default(0.75),
    riskPerTradePct: percentage(0.05).default(0.01), // hard ceiling 5% here as a sanity backstop
    stopLossPct: percentage(0.05).default(0.0035),
    riskRewardRatio: z.coerce.number().min(1).default(3),
    maxDrawdownPct: percentage(0.5).default(0.15), // hard ceiling 50% as a sanity backstop
  }),

  paper: z.object({
    startingCapitalUsdt: z.coerce.number().positive().default(10000),
  }),

  logging: z.object({
    dir: z.string().default("./data/logs"),
    level: z.enum(["debug", "info", "warn", "error"]).default("info"),
  }),
});

export type AppConfig = z.infer<typeof ConfigSchema>;

function loadConfig(): AppConfig {
  const rawMode = process.env.TRADING_MODE ?? "paper";
  if (rawMode !== "paper") {
    throw new Error(
      `Refusing to start: TRADING_MODE="${rawMode}" is not supported. ` +
        `This codebase only implements paper trading. There is no live ` +
        `execution path. If you believe you need live trading, that ` +
        `requires new code, explicit review, and a funded key - not a ` +
        `config change.`
    );
  }

  const parsed = ConfigSchema.safeParse({
    mode: "paper",
    symbol: process.env.SYMBOL,
    typesafe: {
      apiKey: process.env.TYPESAFE_API_KEY ?? "",
    },
    binance: {
      apiKey: process.env.BINANCE_TESTNET_API_KEY ?? "",
      apiSecret: process.env.BINANCE_TESTNET_API_SECRET ?? "",
      restUrl: process.env.BINANCE_FUTURES_TESTNET_REST_URL,
      wsUrl: process.env.BINANCE_FUTURES_TESTNET_WS_URL,
    },
    risk: {
      confidenceThreshold: process.env.CONFIDENCE_THRESHOLD,
      riskPerTradePct: process.env.RISK_PER_TRADE_PCT,
      stopLossPct: process.env.STOP_LOSS_PCT,
      riskRewardRatio: process.env.RISK_REWARD_RATIO,
      maxDrawdownPct: process.env.MAX_DRAWDOWN_PCT,
    },
    paper: {
      startingCapitalUsdt: process.env.PAPER_STARTING_CAPITAL_USDT,
    },
    logging: {
      dir: process.env.LOG_DIR,
      level: process.env.LOG_LEVEL,
    },
  });

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${issues}`);
  }

  // Guard against a testnet URL being accidentally repointed at live Binance.
  const { restUrl, wsUrl } = parsed.data.binance;
  if (!restUrl.includes("testnet") && !restUrl.includes("localhost")) {
    throw new Error(
      `Refusing to start: BINANCE_FUTURES_TESTNET_REST_URL "${restUrl}" ` +
        `does not look like a testnet URL. This codebase must only talk ` +
        `to Binance's testnet.`
    );
  }
  if (!wsUrl.includes("testnet") && !wsUrl.includes("stream.binancefuture") && !wsUrl.includes("localhost")) {
    throw new Error(
      `Refusing to start: BINANCE_FUTURES_TESTNET_WS_URL "${wsUrl}" does ` +
        `not look like a testnet URL.`
    );
  }

  return parsed.data;
}

let cached: AppConfig | undefined;

export function getConfig(): AppConfig {
  if (!cached) {
    cached = loadConfig();
  }
  return cached;
}
