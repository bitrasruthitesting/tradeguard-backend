# Trade Guardian API

The previous broker and market-data modules have been removed. This API currently provides private workspace authentication, paper input storage, and saved paper-run records only. It has no broker integration, live monitoring, historical market-data fetch, or backtest execution route.

Configure the service from `.env.example`. `GET /api/health` reports database status and confirms live trading and backtesting are disabled. Existing MongoDB records are left untouched; the removed integrations no longer read or update them.
