# GOLDM live through Dhan

NIFTY live remains on SAHI. The GOLDM page uses Dhan MCX_COMM option contracts and the shared strategy replay and continuation rules. New GOLDM entries stop at 23:15 IST. The configured monitoring window ends at 23:30 IST. Exchange holidays and broker permissions can also prevent trading.

## VPS setup

Before switching, check FYERS and Dhan for existing GOLDM positions and orders. The application never transfers an order between brokers. A saved FYERS plan blocks Dhan arming until it is reconciled and cleared using the notice on the GOLDM page. Keep the previous FYERS credentials and arm key available until that process finishes.

Set these values in the backend service environment file. Keep secrets on the VPS.

```dotenv
DHAN_CLIENT_ID=
DHAN_ACCESS_TOKEN=
DHAN_LIVE_ARM_KEY=
DHAN_LIVE_ORDERS_ENABLED=true
DHAN_LIVE_CONFIRMATION=true
DHAN_MAX_LOTS_GOLDM=1
DHAN_MAX_DAILY_LOSS_INR=2000
MAX_TRADE_RISK_GOLDM_INR=1000
DHAN_LIVE_MONITOR_INTERVAL_MS=30000
DHAN_REST_SPACING_MS=1300
```

Generate a separate random arm key with `openssl rand -hex 32`. Set the actual risk limits to your own approved amounts. The Dhan access token must be valid, the VPS public egress IP registered with Dhan, and MCX trading and API permissions active. Alternatively configure Dhan's supported PIN/TOTP automatic authentication on the VPS using `DHAN_AUTO_AUTH_ENABLED`, `DHAN_PIN` and `DHAN_TOTP_SECRET`. The TOTP secret is the setup seed.

Restart the service after updating its environment. Check `curl -i http://127.0.0.1:4000/api/health` and sign into the app. Open **GOLDM Live · Dhan**, verify connection, expiry, strike, units and the fixed TP, then explicitly arm the plan during the entry window. Arming authorizes future live orders. The monitor submits a Dhan Super Order with entry, target and stop after a qualifying signal. T1–T6 are strategy checkpoints used for stop changes. Risk limits are estimates and gaps, slippage, rejections and connectivity failures can exceed them.

The GOLDM multiplier is ₹10 per quoted premium point per lot for the 100 g contract quoted per 10 g. Dhan's current master reports quantity 1 per lot and the contract tick is read from the master. Older saved plans using a different multiplier must be reconciled and disarmed before a new plan can be armed.

The monitor pauses on ambiguous writes and does not automatically resubmit them. Check positions, orders and protection directly in Dhan before resuming. A backend restart also pauses saved plans for reconciliation. No real order has been used to validate broker acceptance in automated tests.
