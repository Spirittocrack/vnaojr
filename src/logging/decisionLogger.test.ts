// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlDecisionLogger, readJsonl } from "./decisionLogger.js";
import type { RuleDecision, TradeRecord } from "../types.js";

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "bot-log-test-"));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

function sampleDecision(overrides: Partial<RuleDecision> = {}): RuleDecision {
  return {
    decisionId: "d1",
    symbol: "XAUUSDT",
    timestamp: 1000,
    outcome: "rejected_below_threshold",
    confidenceThreshold: 0.75,
    reason: "test reason",
    ...overrides,
  };
}

describe("JsonlDecisionLogger", () => {
  it("creates the log directory and appends decisions as JSON lines", async () => {
    const logger = new JsonlDecisionLogger(tempDir);
    await logger.logDecision(sampleDecision({ decisionId: "d1" }));
    await logger.logDecision(sampleDecision({ decisionId: "d2" }));

    const { decisionLogPath } = logger.getPaths();
    const decisions = await readJsonl<RuleDecision>(decisionLogPath);
    expect(decisions).toHaveLength(2);
    expect(decisions[0]?.decisionId).toBe("d1");
    expect(decisions[1]?.decisionId).toBe("d2");
  });

  it("appends trades and signal calls to separate files", async () => {
    const logger = new JsonlDecisionLogger(tempDir);
    const trade: TradeRecord = {
      tradeId: "t1",
      decisionId: "d1",
      symbol: "XAUUSDT",
      side: "long",
      entryOrder: {
        orderId: "1",
        decisionId: "d1",
        symbol: "XAUUSDT",
        side: "long",
        role: "maker_entry",
        requestedPrice: 4000,
        requestedQuantity: 0.01,
        status: "filled",
        timestamp: 1000,
      },
      quantity: 0.01,
      feesUsdt: 0.01,
      fundingUsdt: 0,
      openedAt: 1000,
      status: "open",
    };
    await logger.logTrade(trade);

    const { tradeLogPath, decisionLogPath } = logger.getPaths();
    const trades = await readJsonl<TradeRecord>(tradeLogPath);
    expect(trades).toHaveLength(1);
    expect(trades[0]?.tradeId).toBe("t1");

    // Decision log file should not exist yet / should be empty since we never wrote to it.
    const decisions = await readJsonl<RuleDecision>(decisionLogPath);
    expect(decisions).toHaveLength(0);
  });

  it("readJsonl returns an empty array for a nonexistent file rather than throwing", async () => {
    const results = await readJsonl(join(tempDir, "does-not-exist.jsonl"));
    expect(results).toEqual([]);
  });

  it("readJsonl skips unparsable lines instead of throwing", async () => {
    const logger = new JsonlDecisionLogger(tempDir);
    await logger.logDecision(sampleDecision());
    const { decisionLogPath } = logger.getPaths();

    const fs = await import("node:fs/promises");
    await fs.appendFile(decisionLogPath, "not valid json\n", "utf-8");
    await logger.logDecision(sampleDecision({ decisionId: "d2" }));

    const decisions = await readJsonl<RuleDecision>(decisionLogPath);
    expect(decisions).toHaveLength(2); // the corrupt line is skipped, not counted, not fatal
  });
});
