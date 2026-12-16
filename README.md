# Trade Guardian backend

Node.js API for SAHI market data, account snapshots, strategy backtests, and live monitoring for NIFTY and GOLDM. SAHI is the only broker integration.

## Market behavior

- **NIFTY:** SAHI quotes and candles feed the shared strategy. Guarded live order placement is available only when the server flags, SAHI permissions, and VPS credentials are configured and the user explicitly arms the daily plan.
- **GOLDM:** SAHI quotes and candles feed the same strategy for live read-only guidance and backtests. The GOLDM monitor never places, modifies, or cancels broker orders; use its signals to manage orders manually in SAHI.
- **Backtests:** NIFTY and GOLDM replay archived SAHI option candles through the shared strategy. A backtest never submits broker orders.

Do not treat a displayed signal or a simulated fill as a broker acknowledgement. Verify actual orders, fills, positions, and protective stops in SAHI. API access, contract availability, account permissions, market hours, and data freshness can prevent or delay a signal or order.

## Local setup

1. Copy `.env.example` to `.env` and configure the SAHI credentials and application storage values. Keep all secrets on the backend host; never add them to frontend `VITE_*` variables or source control.
2. Set deliberate daily and per-trade risk limits. Confirm the current lot sizes and market-specific settings before enabling live orders.
3. Run `npm install`, then `npm run dev`.

For live NIFTY orders, SAHI credentials must include the required read and write permissions, the VPS egress IP must be registered with SAHI, and `SAHI_POLLING_ENABLED=true`, `LIVE_ORDERS_ENABLED=true`, and a strong private `LIVE_ORDER_ARM_KEY` must be configured on the VPS. The app also requires the daily arm key and explicit authorization. Leave live-order flags disabled until those requirements are confirmed.

GOLDM live monitoring starts from the GOLDM Live page and is stored server-side until stopped or the daily reset. It polls SAHI during the configured session and records strategy guidance; it does not place or manage orders.

## Storage

Set `MONGODB_URI`, `MONGODB_DB`, and the private owner/session keys in the backend environment. If MongoDB is not configured, supported local JSON storage is used as a fallback. Keep database and session credentials private. MongoDB TTL deletion is asynchronous; expired data is excluded by date-scoped reads.

## API overview

- `GET /api/health` — backend, storage, and SAHI worker status without exposing secrets.
- `GET /api/dashboard` — SAHI account snapshot and alerts.
- `GET /api/paper/contracts?underlying=NIFTY|GOLDM&date=YYYY-MM-DD` — contracts from the SAHI instrument master.
- `POST /api/paper/backtest` — replay archived option candles; no broker writes.
- `POST /api/nifty/live-monitor` — NIFTY strategy monitor.
- `POST /api/sahi/goldm/live-monitor/start` — start persistent, read-only GOLDM monitoring.
- `GET /api/sahi/goldm/live-monitor/status` — current GOLDM monitor state and latest poll.
- `POST /api/sahi/goldm/live-monitor/stop` — stop GOLDM monitoring.
- `/api/nifty/live-plan/*` — guarded NIFTY live order management and manual-position reconciliation.
- `/api/storage/*` — private strategy input and timeline storage.

Polling is rate-limited and honors SAHI cooldown responses. A rate-limit or stale-data event should be treated as an unavailable monitor until a successful refresh is recorded. Do not retry order writes automatically when broker acknowledgement is ambiguous; reconcile in SAHI first.
