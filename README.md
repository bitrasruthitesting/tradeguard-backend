# Trade Guardian API

The current backend provides private owner authentication, paper input storage, saved replay records, a pure paper replay engine, and read-only market-data routes. It contains no route for order placement, modification, or cancellation; live execution remains disabled.

Configure from `.env.example`. Use a Sahi API key scoped only to `marketdata.read`. Existing MongoDB data is not deleted by this rebuild.

Protected read-only routes:

- `GET /api/market/contracts?market=NIFTY|GOLDM`
- `GET /api/market/candles?instrumentId=…&size=5m&from=…&to=…`
- `POST /api/market/quotes` with `{ "instrumentIds": [ ... ] }`
- `POST /api/paper/backtest` with a versioned strategy configuration and completed CE/PE candles

Sahi credentials stay on the backend. GOLDM live orders are not enabled; verify MCX order support with Sahi before considering them.
