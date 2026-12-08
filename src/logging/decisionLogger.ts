// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
/**
 * Durable JSONL logging for every signal call, every rule-layer decision
 * (accepted or rejected), and every trade. Append-only, one JSON object
 * per line, so it can be tailed, greppped, or replayed (task 9's
 * backtest harness reads decision logs from here).
 *
 * Why JSONL and not a database: this is a single-process paper-trading
 * bot: append-only writes are simple, crash-safe (a partial last line is
 * the only possible corruption, and readers skip unparsable lines), and
 * trivially replayable by any language/tool without a DB dependency.
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SignalCallLogEntry } from "../signal/jevSignal.js";
import type { RuleDecision, TradeRecord } from "../types.js";

export interface DecisionLogger {
  logSignalCall(entry: SignalCallLogEntry): Promise<void>;
  logDecision(decision: RuleDecision): Promise<void>;
  logTrade(trade: TradeRecord): Promise<void>;
}

async function appendJsonLine(filePath: string, obj: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await appendFile(filePath, JSON.stringify(obj) + "\n", "utf-8");
}

export class JsonlDecisionLogger implements DecisionLogger {
  private readonly signalLogPath: string;
  private readonly decisionLogPath: string;
  private readonly tradeLogPath: string;

  constructor(logDir: string) {
    this.signalLogPath = join(logDir, "signals.jsonl");
    this.decisionLogPath = join(logDir, "decisions.jsonl");
    this.tradeLogPath = join(logDir, "trades.jsonl");
  }

  async logSignalCall(entry: SignalCallLogEntry): Promise<void> {
    await appendJsonLine(this.signalLogPath, entry);
  }

  async logDecision(decision: RuleDecision): Promise<void> {
    await appendJsonLine(this.decisionLogPath, decision);
  }

  async logTrade(trade: TradeRecord): Promise<void> {
    await appendJsonLine(this.tradeLogPath, trade);
  }

  getPaths(): { signalLogPath: string; decisionLogPath: string; tradeLogPath: string } {
    return {
      signalLogPath: this.signalLogPath,
      decisionLogPath: this.decisionLogPath,
      tradeLogPath: this.tradeLogPath,
    };
  }
}

/**
 * Read all JSON objects from a JSONL file. Skips (and reports) any line
 * that fails to parse rather than throwing - a partially-written last
 * line from a crash should not make the whole log unreadable.
 */
export async function readJsonl<T>(filePath: string): Promise<T[]> {
  let content: string;
  try {
    content = await readFile(filePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw err;
  }

  const results: T[] = [];
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      results.push(JSON.parse(trimmed) as T);
    } catch {
      // Skip unparsable lines (e.g. a truncated write from a crash).
      continue;
    }
  }
  return results;
}
