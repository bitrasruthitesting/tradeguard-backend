'use strict';

const strategy = require('./strategyEngine');

function cleanBars(series, label, candleSizeMs) {
  if (!Array.isArray(series) || !series.length || series.length > 10000) throw new Error(`${label} candles must contain 1–10,000 rows.`);
  const normalized = series.filter(row => row?.complete !== false).map(row => strategy.normalizeCandle(Array.isArray(row) ? row : [row.timestamp, row.openPaise, row.highPaise, row.lowPaise, row.closePaise, row.volume, row.openInterest]));
  for (let index = 0; index < normalized.length; index += 1) {
    if (normalized[index].timestamp % candleSizeMs !== 0) throw new Error(`${label} candle timestamps must align to ${candleSizeMs / 60000}-minute boundaries.`);
    if (index && normalized[index].timestamp <= normalized[index - 1].timestamp) throw new Error(`${label} candle timestamps must be unique and ascending.`);
  }
  return normalized;
}

function stats(trades, equityCurve) {
  const grossPnlInr = trades.reduce((sum, item) => sum + Number(item.grossPnlInr || 0), 0);
  const netPnlInr = trades.reduce((sum, item) => sum + Number(item.netPnlInr || 0), 0);
  const totalChargesInr = trades.reduce((sum, item) => sum + Number(item.estimatedCostsInr || 0), 0);
  const wins = trades.filter(item => item.netPnlInr > 0);
  const losses = trades.filter(item => item.netPnlInr < 0);
  const grossWins = wins.reduce((sum, item) => sum + Math.max(0, item.grossPnlInr), 0);
  const grossLosses = Math.abs(losses.reduce((sum, item) => sum + Math.min(0, item.grossPnlInr), 0));
  let peak = 0;
  let maxDrawdownInr = 0;
  for (const point of equityCurve) {
    peak = Math.max(peak, point.equityInr);
    maxDrawdownInr = Math.max(maxDrawdownInr, peak - point.equityInr);
  }
  let maxConsecutiveLosses = 0;
  let currentLosses = 0;
  for (const trade of trades) {
    currentLosses = trade.netPnlInr < 0 ? currentLosses + 1 : 0;
    maxConsecutiveLosses = Math.max(maxConsecutiveLosses, currentLosses);
  }
  const avgWin = wins.length ? grossWins / wins.length : 0;
  const avgLoss = losses.length ? grossLosses / losses.length : 0;
  return {
    trades: trades.length,
    entries: trades.length,
    simulatedOrders: trades.length * 2,
    estimatedChargesInr: totalChargesInr,
    grossPnlInr,
    wins: wins.length,
    losses: losses.length,
    winRatePct: trades.length ? (wins.length / trades.length) * 100 : 0,
    netPnlInr,
    averageNetPerTradeInr: trades.length ? netPnlInr / trades.length : 0,
    riskAdjustedReturn: maxDrawdownInr > 0 ? netPnlInr / maxDrawdownInr : (netPnlInr > 0 ? null : 0),
    grossWinsInr: grossWins,
    grossLossesInr: grossLosses,
    profitFactor: grossLosses ? grossWins / grossLosses : (grossWins ? null : 0),
    maxDrawdownInr,
    riskRewardRatio: avgLoss ? avgWin / avgLoss : (avgWin ? null : 0),
    maxConsecutiveLosses
  };
}

function runBacktest(request) {
  const liveMonitoring = String(request?.source || '').startsWith('SAHI_LIVE');
  const candleSize = String(request?.config?.candleSize || strategy.DEFAULTS.candleSize);
  const minutes = Number.parseInt(candleSize, 10);
  const candleSizeMs = (candleSize.endsWith('h') ? Number.parseInt(candleSize, 10) * 60 : minutes) * 60 * 1000;
  if (!Number.isFinite(candleSizeMs) || candleSizeMs <= 0) throw new Error('Invalid candle interval.');
  const ce = cleanBars(request.ceCandles, 'CE', candleSizeMs);
  const pe = cleanBars(request.peCandles, 'PE', candleSizeMs);
  const putByTimestamp = new Map(pe.map(row => [row.timestamp, row]));
  const pairs = ce.flatMap(row => {
    const put = putByTimestamp.get(row.timestamp);
    return put ? [{ timestamp: row.timestamp, CE: row, PE: put }] : [];
  });
  if (!pairs.length) throw new Error('CE and PE data do not share any aligned completed candles.');
  const dates = new Set(pairs.map(row => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(row.timestamp)));
  if (dates.size !== 1) throw new Error('Replay one IST trading date at a time.');
  const replayDate = Array.from(dates)[0];
  if (request.date && request.date !== replayDate) throw new Error(`Selected replay date ${request.date} does not match the candle data date ${replayDate} in IST.`);

  const session = strategy.createSession(request.config || {});
  const equityCurve = [{ timestamp: pairs[0].timestamp, equityInr: 0 }];
  const history = { CE: [], PE: [] };
  for (const pair of pairs) {
    const previousTradeCount = session.trades.length;
    strategy.advance(session, pair, { history });
    history.CE.push(pair.CE);
    history.PE.push(pair.PE);
    if (session.trades.length > previousTradeCount) equityCurve.push({ timestamp: pair.timestamp, equityInr: session.dayRealizedPnlInr });
  }
  if (session.pending && !liveMonitoring) {
    session.events.push({ timestamp: pairs[pairs.length - 1].timestamp, type: 'PENDING_EXPIRED', message: 'Replay ended before the entry trigger; no position was assumed.' });
    session.pending = null;
  }
  // Close an open paper position at the last completed close so the report does
  // not leave an unpriced open trade at the end of its input data.
  if (session.position && !liveMonitoring) {
    const finalBar = pairs[pairs.length - 1][session.position.side];
    const exitPaise = Math.max(1, finalBar.close - session.risk.slippagePaisePerUnit);
    const pos = session.position;
    const grossPnlInr = ((exitPaise - pos.entryPaise) * pos.quantity * session.risk.priceMultiplier) / 100;
    const netPnlInr = grossPnlInr - pos.estimatedCostsInr;
    session.trades.push({ side: pos.side, breakSide: pos.breakSide, entryTimestamp: pos.entryTimestamp, entryPaise: pos.entryPaise, exitTimestamp: finalBar.timestamp, exitPaise, quantity: pos.quantity, lots: pos.lots, grossPnlInr, estimatedCostsInr: pos.estimatedCostsInr, netPnlInr, exitReason: 'REPLAY_END', targetHits: pos.targetHits, originalTargetsPaise: pos.originalTargetsPaise, effectiveTargetsPaise: pos.effectiveTargetsPaise, skippedTargetsPaise: pos.skippedTargetsPaise, estimatedRiskInr: pos.estimatedRiskInr });
    session.dayRealizedPnlInr += netPnlInr;
    session.executedOrders += 1;
    session.events.push({ timestamp: finalBar.timestamp, type: 'EXIT', message: `Replay ended; position valued at the last completed close. Estimated net P&L ₹${netPnlInr.toFixed(2)}.`, exitPaise });
    session.position = null;
    equityCurve.push({ timestamp: finalBar.timestamp, equityInr: session.dayRealizedPnlInr });
  }
  return {
    strategyVersion: strategy.STRATEGY_VERSION,
    market: session.market,
    date: replayDate,
    candleSize,
    data: { source: request.source || 'uploaded', pairedCompletedCandles: pairs.length, unmatchedCe: ce.length - pairs.length, unmatchedPe: pe.length - pairs.length },
    ...(request.exitShadow?.enabled === true && !request.includeRuntime ? {
      exitShadow: require('./exitShadow').compare(pairs, session, request.exitShadow, candleSizeMs, liveMonitoring)
    } : {}),
    events: session.events,
    trades: session.trades,
    equityCurve,
    metrics: stats(session.trades, equityCurve),
    ...(liveMonitoring && request?.includeRuntime === true ? { runtime: { session, history } } : {}),
    assumptions: [
      'Only completed candles with matching timestamps were replayed.',
      'An opposite-leg break qualifies when the whole candle, including its wick, is more than ₹10 below that leg’s Low. Opening candles and deeper breaks qualify without requiring a fresh breakdown.',
      'Stop levels are evaluated before target levels when one candle touches both.',
    `An entry gapping beyond its stop-limit range is skipped; an already-cleared High waits for current premium + ₹${session.market === 'GOLDM' ? '20.00' : '5.00'} and a ₹0.50 stop-limit gap.`,
    'Targets at or below the actual fill are skipped. Remaining targets are renumbered as Effective T1, T2, and so on.',
      session.managed ? 'The three exit engines evaluate completed candles. Protective stops take priority over simultaneous target touches.' : 'For entries above the configured High, the initial stop is below the lower of the nearest prior High/target rung and recent swing Low, with a one-ATR buffer (at least three ticks) to leave room for normal wick sweeps. Before Effective T1, a touch of the pre-target reversal level exits on that bar; an expanded-volume bearish reversal below entry also exits at the completed close. OHLC candles cannot reveal intrabar sequence or liquidity grabs and cannot guarantee fills.',
      'After an exit, re-entry requires the breakout leg to remain fully below Low. Re-entry triggers only at configured levels, never between them. When a candle spans multiple target levels, use the earliest target touched (T1 before T2); if no target is touched yet, wait at T1. At target-level touches require a strong green completed candle (body at least half the range and close in the top quarter); at/above T1, also require volume at least 20% above the mean of up to five prior bars (at least three bars required). If price closes below High first, wait for a fresh move back to High. All other strategy/stop rules still apply.',
      'NIFTY re-entry watch and unfilled re-entry orders stop at 3:15 pm IST. Existing positions continue under their normal stop and target rules.',
      'Live NIFTY re-entry can evaluate the forming 5-minute candle from SAHI ticks before close using the same strong-green, volume, configured-level, opposite-leg and risk checks. A historical 5-minute replay cannot reproduce exact intrabar tick order or fill timing; finer historical data is needed to approximate it.',
      session.managed ? 'The initial volatility and structure stop is bounded by the planned loss budget. Gaps and slippage may exceed it.' : 'A valid setup is not rejected for daily/per-trade risk, low reward/risk or exhausted targets. Requested lots enter. The initial stop is below the lowest of configured Low, recent three-bar swing Low and entry minus 2×ATR; it is not forced inside the monetary trade/day cap. Target trailing may tighten it later. Gaps, slippage and charges can exceed the estimated risk.',
      `Loss re-entry waits ${session.cooldownBarsAfterLoss} completed 5-minute candle(s). Reward/risk is reported for information and does not block entry.`,
      'Charges and slippage use the supplied estimates; actual fills may differ.',
      'Positions open at the end of provided data are valued at the final completed close.'
    ]
  };
}

module.exports = { runBacktest, stats };
