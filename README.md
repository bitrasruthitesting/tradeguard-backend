# SAHI Trade Guardian backend

Node.js API for SAHI positions, orders, quotes, paper replay, and an opt-in NIFTY live strategy. Live order writes are locked unless enabled on the VPS and a user arms a daily plan in the app.

## Local setup

1. Copy `.env.example` to `.env` and add a SAHI key and secret. Rotate any credentials shared in a chat. The key must grant `orders.read`, `positions.read`, `marketdata.read`, and `orders.write` for live execution. Read calls still use a separate read-only token; write calls request the `orders.write` scope.
2. Set `MAX_DAILY_LOSS_INR` and `MAX_TRADE_RISK_INR` to your own written limits. For lot warnings, add exact symbol sizes from the daily SAHI scrip master in `LOT_SIZE_MAP_JSON`.
3. Run `npm install`, then `npm run dev`.

The documented hosts are prefilled in `.env.example`. The default bind is localhost. Set `SAHI_KEY_TYPE=totp` for a TOTP key and put the Base32 setup seed (the key shown with the QR code) in `SAHI_TOTP_SECRET`; the backend generates and sends the six-digit `totp` value when minting the daily token. Do not paste the rotating six-digit code into `SAHI_TOTP_SECRET`. Regular keys use `SAHI_KEY_TYPE=regular` and need daily approval in SAHI. `GET /api/health` reports key type and whether the seed is configured without returning secrets.

Live trading is NIFTY/NFO only. Keep `LIVE_ORDERS_ENABLED=false` during setup. To unlock app arming on the VPS, set `LIVE_ORDERS_ENABLED=true`, set a long random `LIVE_ORDER_ARM_KEY`, confirm SAHI's key grants `orders.write`, and confirm the VPS public egress IP is registered with SAHI. The app requires this private arm key and a separate daily confirmation before it arms. Never put the SAHI secret or TOTP seed in the frontend. Default product is `I` (intraday); set `SAHI_NIFTY_PRODUCT=M` only if you want carry-forward F&O. Entry size is limited by `MAX_LOTS_NIFTY`; account daily loss and estimated stop risk are checked before entry.

An armed plan watches full-range 5-minute CE/PE breaks (candle high below Low), buys the opposite option when the live quote reaches High, and uses a marketable limit at live LTP + ₹5 when High has already been crossed. It uses the daily SAHI scrip master symbol and tick size, sends an IOC entry, places an `SL-MKT` protective stop after fill confirmation, and moves that stop only after a completed candle closes at/above a target. A target wick that fails to close above its level triggers a market exit attempt. The plan exits before the intraday stop expires. Monitoring uses REST polling every 10 seconds; this is not a tick-by-tick websocket strategy. If the process encounters an order/API ambiguity it pauses rather than retrying; reconcile manually in SAHI. Plans are held in memory and do not survive a backend restart. Disarming cancels a still-open entry order where possible but does not close a filled position or cancel its protective stop. Always verify actual fills, stop status, and P&L in SAHI.

## API

- `GET /api/health`
- `GET /api/dashboard`
- `GET /api/orders`
- `GET /api/engines`
- `GET /api/paper/contracts?underlying=NIFTY|GOLD|GOLDM&date=YYYY-MM-DD` — option pairs from the selected date's SAHI scrip master; NIFTY is the default.
- `PUT /api/paper/contracts/archive/:date` — imports a saved SAHI instruments CSV for an older date (content type `text/csv`).
- `POST /api/paper/backtest` — fetches 5-minute candles and stores a local paper backtest; never sends orders.
- `POST /api/nifty/live-monitor` — reads today's CE/PE quotes and completed candles, returns rule-based entry/exit guidance; never sends orders.
- `GET /api/nifty/live-plan` — returns live-execution lock/plan status.
- `POST /api/nifty/live-plan/arm` — arms the confirmed daily NIFTY strategy plan; requires `X-Live-Order-Key`.
- `POST /api/nifty/live-plan/disarm` — stops new automation; requires `X-Live-Order-Key`.
- `GET /api/paper/runs` — recent saved local backtests.
- `PUT /api/protections/:key` — saves alert thresholds locally; does not create broker orders.
- `POST /api/alerts/:id/acknowledge`
- `POST /api/discipline/event`

Positions and orders snapshots are polled no faster than every 15 seconds, even if the VPS `.env` requests a shorter interval. This keeps the always-on process below SAHI's 10,000-call daily ceiling per endpoint. A 429 honors SAHI's `Retry-After` header and pauses that endpoint instead of retrying rapidly. Quotes are batched and rate-limited separately. SAHI's order-update and market-data WebSocket streams are documented but are not implemented here; the current live strategy continues to use REST for its own order reconciliation. Advanced option Greeks, underlying structure, and automatic FOMO/revenge detection are marked as limited until instrument mapping and streaming support are added. See [SAHI API docs](https://docs.sahi.com/api/v1/reference/).

The paper backtest supports NIFTY index options and MCX GOLD/GOLDM options. It resolves each selected date, expiry and strike from that date's SAHI scrip master, then reads the selected CE/PE legs' completed 5-minute candles. NIFTY offers five strikes centered around that date's first completed 09:20 IST spot candle; GOLD/GOLDM list all strikes for the selected expiry. Gold replays span 09:00–23:59 IST and use the SAHI contract price multiplier for P&L; late-entry offsets follow the saved strategy rules (+₹5 NIFTY, +₹20 GOLD/GOLDM). SAHI's candle endpoint retrieves prices by `instrument_id`; it does not provide the historical contract catalog needed to discover a removed expiry. The backend archives each daily master it downloads under `data/scrip-master-archive/`. For a date before this archive was started, import the SAHI instruments CSV saved for that date; the current master cannot identify contracts that were removed after expiry. Set a strong `PAPER_ARCHIVE_IMPORT_KEY` in the backend environment before importing; the browser asks for this key and does not persist it. A signal requires the full candle range, including its wick, to be below Low (candle high < Low). It applies one trade per session: the first confirmed CE or PE break arms a buy of the opposite leg. If the opposite leg's signal-time close is above High, simulated entry is that close plus the market-specific offset; otherwise it waits to fill at High (or open plus the offset after a later gap above High). Initial stop is Low and remains intrabar. After a target is touched, the completed candle must close at or above it before the target is confirmed. After each target is touched, the completed candle must close at or above it before the stop moves to that same target for the next candle (T1 locks T1, T2 locks T2, and so on). The moved stop cannot trigger inside the candle that confirmed the target; on later candles it can trigger intrabar. If price tags a target but closes below it, remaining lots exit at that candle close. T1–T4 book one lot after close confirmation when multiple lots remain, and T5 closes the remainder. Ambiguous same-candle stop/target sequences use stop-first handling. P&L is gross, before charges and slippage. Runs are saved under `data/paper-backtests.json`.

Unrealized P&L uses each instrument's `price_multiplier` from SAHI's daily scrip master (including commodity multipliers such as GOLDM). Active SAHI stop orders are matched by instrument identity or normalized symbol, exit side, segment and product; the dashboard shows detected broker stops separately from local reminder levels. If the master is unavailable and a multiplier is unknown, the app withholds P&L and raises a critical alert rather than displaying an unscaled value.

SAHI's current positions and orders schemas list NSE, NFO, BSE and BFO; the scrip master includes MCX instruments for quotes. Confirm API availability before relying on live Gold position tracking.
