# Trade Guard exit engines · shadow rollout

Enable Compare exit engines in an option replay or a read-only monitor. Select a matched contract, confirm its tick, lot and costs, enter both rupee caps and use one lot. Review the four rows after a qualifying entry. Each row expands into an evidence log. The setting is local to the screen. Saved paper runs include the comparison when MongoDB is connected.

## Integration

- 01. strategyEngine.js generates signals, simulated fills and the baseline exit. backtestEngine.js pairs the premium candles. server.js serves authenticated paper routes. liveExecution.js manages armed plans and SAHI writes. The shadow comparison runs outside strategy events, with runtime requests excluded.
- 02–05. exitEvidence.js computes traded premium indicators, confirmed swings, sweeps, candle evidence and chart context. The app supplies paired option bars. Executable bid/ask validation is available in exitEngines.js. Ordered live depth, underlying feeds, IV and synchronized multi-timeframe snapshots still need integration.
- 06–11. exitEngines.js implements the entry risk calculation, capital, stop and profit proposals, instrument profiles and priority. exitShadow.js evaluates one long premium position in paise with one full exit. The risk comparison uses the simulated entry, prior history and the other market loss provided by the paper route. It needs account-level broker P&L for production. Profile values and score cutoffs are experimental.
- 12–13. ExitShadow.tsx displays the comparison in replay and monitoring. Durable broker position versions, authenticated settings history, exit intent recovery and emergency controls remain open. No broker capability is assumed.
- 14. A uses the first existing strategy trade. B adds capital protection, C adds adaptive stops and D includes booking. Same-bar collisions prioritize the existing stop. Evaluation begins after the fill bar. Input timeframe applies to signals, the minute timeout requires 1m data. OHLC extrema and closes approximate executable prices. Charges include configured spread and slippage reserves. Historical quote fills, session-wide statistics, walk-forward and independent paper validation remain open.
- 15. Live activation requires broker capability confirmation, reconciliation scenarios, reviewed paper evidence and explicit approval per instrument.

## Focused regression

Run node --test test/exitShadow.test.js in the backend. Run npm run build in the frontend. The comparison defaults off. No broker credentials are required for these checks.
