> 📊 **free trading signals — daily picks** · [daily picks](https://194-242-56-10.sslip.io/m/gh)

# XAUUSDT Paper Trading Bot

> **Status: first attempt, not a finished or live product.** This is an early
> work in progress, shared for learning and feedback. See
> [Project status](#project-status) below for what works today, what does not,
> and the real constraints encountered along the way. No live-trading code path
> exists; everything runs against Binance Futures **testnet**.

A paper-trading bot for gold (XAUUSDT on Binance Futures **testnet**) that:

1. Gets a probabilistic long/short signal from TypeSafe AI's **Jev** model — the only AI call in the system.
2. Passes that signal through a deterministic **rule/risk layer** written in plain code, with no AI, to decide whether to act.
3. Places and manages orders via **Binance Futures Testnet**; this code contains no live-trading path.
4. Logs every decision (including rejected ones) and every trade for backtesting and review.

## Safety invariants (do not remove)

- `TRADING_MODE` accepts only `"paper"`. No live execution code path exists.
- At startup, Binance URLs must contain `testnet`; otherwise the app refuses to start.
- If Jev's API returns an error or is unavailable, the bot **holds** — it does not guess and does not fall back to another model.
- Every signal-layer call/response and every rule-layer decision (accepted or rejected) is logged.
- The max drawdown circuit breaker halts new trading and sends alerts; it does not auto-resume.

## Project layout

```
src/
  config.ts            # env loading + validation (zod), safety gates
  types.ts             # shared domain types (signals, decisions, orders, trades)
  marketdata/          # Binance testnet OHLCV/price feed for XAUUSDT
  signal/              # Jev typed-question wrapper (signal layer)
  risk/                # deterministic rule/risk engine (threshold, sizing, stop/target, drawdown)
  execution/           # Binance testnet order placement (maker entry / taker exit)
  logging/             # decision/trade logging (JSONL) + paper P&L ledger
  backtest/            # replay harness using logged Jev decisions
  index.ts             # wiring: signal -> rule -> execution, paper mode
data/
  logs/                # decision logs, trade logs, P&L ledger (gitignored)
```

## Setup

1. `npm install`
2. `cp .env.example .env` and fill in:
   - `TYPESAFE_API_KEY` — from https://console.typesafe.ai/settings/keys (your own account only)
   - `BINANCE_TESTNET_API_KEY` / `BINANCE_TESTNET_API_SECRET` — from https://testnet.binancefuture.com (separate registration from live Binance and from spot testnet)
3. `npm run dev` — runs paper trading cycles on an interval
4. `npm run dashboard` — view logged decisions, trades, and running paper P&L (plain text)
5. `npm run dashboard:web` — same data as a local web page at http://localhost:4173 (for visual review/design polish)
6. `npm run backtest` — replay logged decisions against a what-if rule/risk config (see limitation note below)

## Backtesting limitation (read before trusting backtest numbers)

Jev's probabilities come from a live model call. There is no way to ask it, "What would you have said last week?" The backtest harness (`src/backtest/`) replays only decisions that were **actually logged** during real paper-trading runs; it never fabricates historical Jev output. Therefore:
- To get meaningful backtest results, you must first run the bot for a while so real logged data exists.
- What-if P&L comparisons only apply to trades that actually closed (using their real entry/exit prices), not to decisions that were rejected historically.
- The harness prints an explicit small-sample warning below 20 closed trades so early results aren't mistaken for a solid conclusion.

Override what-if parameters via env vars without touching your live `.env`:
```
BACKTEST_CONFIDENCE_THRESHOLD=0.6 npm run backtest
```

## Config (all adjustable via `.env`, no code changes needed)

| Variable | Meaning | Default |
|---|---|---|
| `CONFIDENCE_THRESHOLD` | Minimum Jev probability to act on a signal | 0.75 |
| `RISK_PER_TRADE_PCT` | Fraction of paper capital risked per trade | 0.01 (1%) |
| `STOP_LOSS_PCT` | Stop-loss distance from entry | 0.0035 (0.35%) |
| `RISK_REWARD_RATIO` | Target distance = stop distance × this | 3 |
| `MAX_DRAWDOWN_PCT` | Account-wide drawdown that halts trading | 0.15 (15%) |

## Project status

This is a **first attempt** at building an automated trading bot end-to-end —
signal generation, a deterministic risk layer, and exchange execution wired
together and exercised against a real (testnet) account, not just a design on
paper. It is not a finished product and there is no live-trading path in this
code. Treat it as a learning project / portfolio piece at this stage.

### What's actually working

- **Signal layer** — a single typed call per cycle to TypeSafe AI's Jev model
  (`src/signal/jevSignal.ts`), asking a calibrated long/short "choice"
  question over recent OHLCV state. Every call and response is logged
  (`data/logs/signals.jsonl`), and any API error or timeout causes the bot to
  **hold** rather than guess or fall back to another model.
- **Deterministic rule/risk engine** (`src/risk/riskEngine.ts`) — confidence
  threshold gating, position sizing off risked capital, stop-loss / take-profit
  distance from `RISK_REWARD_RATIO`, and a max-drawdown circuit breaker that
  halts new trading (does not auto-resume). 30 unit tests cover this module.
- **Binance Futures testnet execution** (`src/execution/`) — maker entry /
  taker exit order placement, HMAC-signed requests, and quantity/price
  precision handling per exchange filters.
- **Margin/leverage-aware sizing** — the risk engine checks the account's real
  `maxNotionalValue` for the symbol's current leverage tier before sizing a
  trade, and rejects (rather than silently shrinking into a token position)
  when the risk-based size overshoots that cap by too much. See
  [Real account constraints hit](#real-account-constraints-hit) below.
- **Full decision/trade logging** — every signal-layer call and every
  rule-layer decision (accepted *and* rejected, with reason) is written to
  JSONL for later review or backtesting.
- **Dashboards** — a plain-text dashboard (`npm run dashboard`) and a local
  web dashboard (`npm run dashboard:web`) over the logged decisions, trades,
  and running paper P&L.
- **Backtest harness** (`src/backtest/`) — replays *actually logged* Jev
  decisions against what-if risk parameters. It does not fabricate historical
  model output (Jev has no historical replay API), so results are only as
  good as the real logged data behind them — see the harness's own
  small-sample warning below 20 closed trades.
- **87 automated tests passing** (`npm test`) across signal, risk, execution,
  logging, and backtest modules.

### What's still open / unfinished

- No live-trading path exists, by design — this has only run in paper mode
  against Binance Futures testnet.
- Not run for a long/varied enough stretch yet to draw any real conclusions
  about signal quality or risk-parameter choices; backtest numbers so far are
  small-sample.
- Jev is a general-purpose "System One" judgment model, not a model trained
  on quantitative time-series forecasting — see the limitation note in
  `src/signal/jevSignal.ts`. Whether this signal source is worth keeping is
  an open question, not a settled design decision.
- No automated CI pipeline yet (tests are run locally).
- No monitoring/alerting beyond the drawdown circuit breaker's log entry —
  there's no external notification (email/Slack/etc.) when it trips.
- Single-symbol (XAUUSDT) only; nothing here has been generalized to other
  instruments.

### Real account constraints hit

Testing against a real Binance Futures **testnet** account surfaced a
concrete sizing bug, which is documented rather than hidden: the account's
leverage tier for XAUUSDT capped allowable notional at **$5,000** (at 50x
leverage), while the risk engine's pure risk-based sizing (capital ×
`RISK_PER_TRADE_PCT` ÷ stop distance) wanted roughly **$14,285** notional for
the same trade — over a 2x overshoot. The original implementation would have
silently clamped this down to fit, taking a much smaller "token" position
than the risk model intended without flagging that anything had changed.

The fix: the execution layer now fetches the account's real `maxNotionalValue`
for the symbol before sizing, and the risk engine **rejects the trade outright**
(`rejected_other`, logged with the reason) instead of silently shrinking past
a configured tolerance. This is captured as a permanent regression test in
`src/tradingCycle.test.ts` ("reproduces the real 50x-leverage bug found in
live testing") so it can't silently regress.


---

### 📡 Daily signals

- free trading signals — daily picks → https://194-242-56-10.sslip.io/m/gh
- [Get the picks →](https://194-242-56-10.sslip.io/m/gh)
