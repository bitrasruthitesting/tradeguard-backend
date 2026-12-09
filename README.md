# SAHI Trade Guardian backend

Read-only Node.js API for SAHI positions, orders and batched market quotes. It evaluates configured risk boundaries and serves alerts to the React client. It contains no order placement, modification or cancellation routes.

## Local setup

1. Copy `.env.example` to `.env` and add a fresh SAHI API key and secret. Rotate any credentials shared in a chat. The key must grant `orders.read`, `positions.read` and `marketdata.read`; the backend narrows its token to those scopes.
2. Set `MAX_DAILY_LOSS_INR` and `MAX_TRADE_RISK_INR` to your own written limits. For lot warnings, add exact symbol sizes from the daily SAHI scrip master in `LOT_SIZE_MAP_JSON`.
3. Run `npm install`, then `npm run dev`.

The documented hosts are prefilled in `.env.example`. The default bind is localhost. A TOTP setup secret is read only by this backend and used to generate codes when a new daily token is minted. Regular API keys need daily approval in SAHI.

## API

- `GET /api/health`
- `GET /api/dashboard`
- `GET /api/orders`
- `GET /api/engines`
- `PUT /api/protections/:key` — saves alert thresholds locally; does not create broker orders.
- `POST /api/alerts/:id/acknowledge`
- `POST /api/discipline/event`

Current market quotes use batched REST polling within the documented SAHI rate limit. SAHI's tick stream is protobuf and is not implemented here. Advanced option Greeks, underlying structure, and automatic FOMO/revenge detection are marked as limited until instrument mapping and streaming support are added. See [SAHI API docs](https://docs.sahi.com/api/v1/reference/).

Unrealized P&L uses each instrument's `price_multiplier` from SAHI's daily scrip master (including commodity multipliers such as GOLDM). If the master is unavailable and a multiplier is unknown, the app withholds P&L and raises a critical alert rather than displaying an unscaled value.

SAHI's current positions and orders schemas list NSE, NFO, BSE and BFO; the scrip master includes MCX instruments for quotes. Confirm API availability before relying on live Gold position tracking.
