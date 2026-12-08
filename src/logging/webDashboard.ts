// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
/**
 * Minimal local web dashboard: same data as dashboard.ts (plain-text
 * console version), rendered as a single HTML page instead of stdout.
 * No framework, no build step, no client-side JS - a static server-
 * rendered page refreshed on each request. This exists specifically so
 * there is an actual rendered UI for the Impeccable design skill (task
 * 10) to audit/polish; the underlying data logic is unchanged from the
 * plain-text dashboard (reuses the same readJsonl/summarize* functions).
 *
 * Run with: npx tsx src/logging/webDashboard.ts
 * Then open http://localhost:4173 in a browser.
 */
import { createServer } from "node:http";
import { getConfig } from "../config.js";
import { JsonlDecisionLogger, readJsonl } from "./decisionLogger.js";
import { summarizeDecisions, summarizePnl } from "./pnlLedger.js";
import type { RuleDecision, TradeRecord } from "../types.js";

const PORT = Number(process.env.DASHBOARD_PORT ?? 4173);

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtUsdt(value: number): string {
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(2)} USDT`;
}

async function renderPage(): Promise<string> {
  const config = getConfig();
  const logger = new JsonlDecisionLogger(config.logging.dir);
  const { decisionLogPath, tradeLogPath } = logger.getPaths();

  const decisions = await readJsonl<RuleDecision>(decisionLogPath);
  const trades = await readJsonl<TradeRecord>(tradeLogPath);
  const decisionSummary = summarizeDecisions(decisions);
  const pnl = summarizePnl(trades);

  const recentDecisions = decisions.slice(-10).reverse();
  const recentTrades = trades.slice(-10).reverse();

  const outcomeRows = Object.entries(decisionSummary.byOutcome)
    .map(
      ([outcome, count]) =>
        `<tr><td>${escapeHtml(outcome)}</td><td>${count}</td></tr>`
    )
    .join("");

  const decisionRows = recentDecisions
    .map((d) => {
      const ts = new Date(d.timestamp).toISOString();
      return `<tr>
        <td>${escapeHtml(ts)}</td>
        <td><span class="badge badge-${d.outcome === "accepted" ? "accept" : "reject"}">${escapeHtml(d.outcome)}</span></td>
        <td class="reason">${escapeHtml(d.reason)}</td>
      </tr>`;
    })
    .join("");

  const tradeRows = recentTrades
    .map((t) => {
      const ts = new Date(t.openedAt).toISOString();
      const pnlText = t.realizedPnlUsdt !== undefined ? fmtUsdt(t.realizedPnlUsdt) : "open";
      const pnlClass =
        t.realizedPnlUsdt === undefined ? "" : t.realizedPnlUsdt >= 0 ? "positive" : "negative";
      return `<tr>
        <td>${escapeHtml(ts)}</td>
        <td>${escapeHtml(t.side)} ${escapeHtml(t.symbol)}</td>
        <td>${t.quantity}</td>
        <td>${escapeHtml(t.status)}</td>
        <td class="${pnlClass}">${escapeHtml(pnlText)}</td>
      </tr>`;
    })
    .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>XAUUSDT Paper Trading Dashboard</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #0e1117;
    --surface: #161b22;
    --border: #262c36;
    --text: #e6e6e6;
    --text-muted: #9099a8;
    --positive: #3fb950;
    --negative: #f85149;
  }
  * { box-sizing: border-box; }
  body { font-family: system-ui, sans-serif; background: var(--bg); color: var(--text); margin: 0; padding: 1.5rem; }
  main { max-width: 75rem; margin: 0 auto; }
  h1 { font-size: 1.4rem; margin-bottom: 0.25rem; }
  .subtitle { color: var(--text-muted); margin-bottom: 2rem; font-size: 0.9rem; overflow-wrap: break-word; }
  .cards { display: flex; gap: 1rem; flex-wrap: wrap; margin-bottom: 2rem; }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 1rem 1.25rem; min-width: 160px; flex: 1 1 160px; }
  .card .label { font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.03em; }
  .card .value { font-size: 1.5rem; font-weight: 600; margin-top: 0.25rem; }
  .positive { color: var(--positive); }
  .negative { color: var(--negative); }
  .positive::before { content: "▲ "; }
  .negative::before { content: "▼ "; }
  .table-scroll { overflow-x: auto; margin-bottom: 2rem; }
  table { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
  caption { text-align: left; font-size: 1rem; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.03em; margin-bottom: 0.75rem; caption-side: top; }
  th, td { text-align: left; padding: 0.5rem 0.75rem; border-bottom: 1px solid var(--border); }
  td.reason { overflow-wrap: break-word; word-break: break-word; }
  th { color: var(--text-muted); font-weight: 500; text-transform: uppercase; font-size: 0.7rem; letter-spacing: 0.03em; }
  .badge { padding: 0.15rem 0.5rem; border-radius: 4px; font-size: 0.75rem; white-space: nowrap; }
  .badge-accept { background: #1a3a25; color: var(--positive); }
  .badge-reject { background: #3a1a1a; color: var(--negative); }
  section { margin-bottom: 2rem; }
  @media (max-width: 40rem) {
    body { padding: 1rem; }
    .card { min-width: 45%; }
  }
</style>
</head>
<body>
  <main>
    <h1>XAUUSDT Paper Trading Dashboard</h1>
    <p class="subtitle">Reads ${escapeHtml(decisionLogPath)} and ${escapeHtml(tradeLogPath)}. Refresh this page to update.</p>

    <section aria-label="Summary">
      <div class="cards">
        <div class="card">
          <div class="label">Decisions</div>
          <div class="value">${decisionSummary.totalDecisions}</div>
        </div>
        <div class="card">
          <div class="label">Accept rate</div>
          <div class="value">${decisionSummary.acceptRate !== null ? (decisionSummary.acceptRate * 100).toFixed(1) + "%" : "n/a"}</div>
        </div>
        <div class="card">
          <div class="label">Trades (open / closed)</div>
          <div class="value">${pnl.openTrades} / ${pnl.closedTrades}</div>
        </div>
        <div class="card">
          <div class="label">Realized P&amp;L</div>
          <div class="value ${pnl.totalRealizedPnlUsdt >= 0 ? "positive" : "negative"}">${fmtUsdt(pnl.totalRealizedPnlUsdt)}</div>
        </div>
        <div class="card">
          <div class="label">Win rate</div>
          <div class="value">${pnl.winRate !== null ? (pnl.winRate * 100).toFixed(1) + "%" : "n/a"}</div>
        </div>
      </div>
    </section>

    <section aria-label="Decisions by outcome">
      <div class="table-scroll">
        <table>
          <caption>Decisions by outcome</caption>
          <thead><tr><th scope="col">Outcome</th><th scope="col">Count</th></tr></thead>
          <tbody>${outcomeRows}</tbody>
        </table>
      </div>
    </section>

    <section aria-label="Recent decisions">
      <div class="table-scroll">
        <table class="table-decisions">
          <caption>Recent decisions</caption>
          <thead><tr><th scope="col">Time</th><th scope="col">Outcome</th><th scope="col">Reason</th></tr></thead>
          <tbody>${decisionRows || '<tr><td colspan="3">No decisions logged yet.</td></tr>'}</tbody>
        </table>
      </div>
    </section>

    <section aria-label="Recent trades">
      <div class="table-scroll">
        <table>
          <caption>Recent trades</caption>
          <thead><tr><th scope="col">Time</th><th scope="col">Side/Symbol</th><th scope="col">Qty</th><th scope="col">Status</th><th scope="col">PnL</th></tr></thead>
          <tbody>${tradeRows || '<tr><td colspan="5">No trades logged yet.</td></tr>'}</tbody>
        </table>
      </div>
    </section>
  </main>
</body>
</html>`;
}

const server = createServer((req, res) => {
  if (req.url !== "/" && req.url !== "/index.html") {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
    return;
  }
  renderPage()
    .then((html) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    })
    .catch((err) => {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(`Error rendering dashboard: ${err instanceof Error ? err.message : String(err)}`);
    });
});

server.listen(PORT, () => {
  console.log(`Dashboard running at http://localhost:${PORT}`);
});
