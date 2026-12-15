# GOLDM live through FYERS

The FYERS GOLDM plan is separate from the SAHI NIFTY plan. The backend checks
the selected MCX GOLDM CE/PE pair against the FYERS symbol master, evaluates
the shared strategy profile and continuation filters, and submits a sync
limit order with SL and TP offsets when an armed plan qualifies. The monitor
checks the order book and position before managing exits. An order acknowledgement
does not establish a fill or guarantee protection.

## VPS configuration

Set the following in the environment file used by the backend service. Keep all
credentials and the arm key on the VPS. The FYERS app must have order placement
and market data permissions, MCX commodity derivatives access, and any required
registered static IP. Sign in from the app to establish a current token.

```dotenv
FYERS_APP_ID=...
FYERS_SECRET_KEY=...
FYERS_REDIRECT_URI=https://api.nifty-dashboard.in/api/fyers/callback
FYERS_LIVE_ORDERS_ENABLED=false
FYERS_LIVE_CONFIRMATION=false
FYERS_LIVE_ARM_KEY=replace-with-a-long-random-secret
FYERS_GOLDM_PRICE_MULTIPLIER=...
FYERS_GOLDM_MAX_LOTS=1
FYERS_MONITOR_INTERVAL_MS=30000
```

Confirm the rupee P&L per premium point per FYERS order quantity for the
selected GOLDM contract with FYERS before setting the multiplier. The broker
position's `qtyMulti_com` is checked when available. Review
`MAX_TRADE_RISK_GOLDM_INR` and `MAX_DAILY_LOSS_INR` as well. Once the account,
contract units, risk limits and broker protection behavior have been verified,
set both live flags to `true` and restart the backend. The app still requires
the arm key and explicit authorization for the plan.

New entries stop at 11:15 pm IST. The monitor requests a session exit at
11:25 pm IST and stops polling at 11:30 pm IST. Check exchange holidays and
special sessions with MCX. Live quote entry requires recent trades in both
legs (within two minutes). The broker SL/TP is initially sent with the entry
and adjusted after a confirmed fill. Above-entry trails are monitored on
completed candles by the VPS while the initial broker SL remains in place.
Monitor the broker directly if the app reports a pause, partial fill or
unconfirmed protection. A stop can slip and an API outage can interrupt
strategy exits.

The implementation has been exercised with a mocked broker and the public
symbol master. Actual account permissions, MCX order acceptance, fill behavior
and linked SL/TP must be verified in the user's FYERS account. No real order
was placed during development. On restart, an existing plan is paused for
reconciliation. Review FYERS before resuming or clearing it.

Official references

- https://fyers.in/api-docs/v3/getting-started/guides/order-placement-guide/
- https://fyers.in/api-docs/v3/api/trading/order-placement/sync/single-order/
- https://fyers.in/api-docs/v3/api/trading/positions/set-stop-loss-and-target/
