'use strict';

const riskManager = require('./riskManager');
const STRATEGY_VERSION = 'rebuild-v1';
const DEFAULTS = Object.freeze({ candleSize: '5m', stopLimitOffsetPaise: 50, alreadyAboveHighOffsetPaise: 500, oppositeRecoveryPaise: 200, preTargetReversalBufferPaise: 1000, firstTargetProtectPct: 25 });

function validateLevels(config, risk) {
  const highPaise = Number(config.highPaise);
  const lowPaise = Number(config.lowPaise);
  // Strategy levels are user-defined to paise precision; the exchange tick
  // must not reject backtest inputs or silently alter the selected levels.
  if (highPaise <= lowPaise) throw new Error('High must be above Low.');
  const targetsPaise = config.targetsPaise;
  if (!Array.isArray(targetsPaise) || targetsPaise.length < 6 || targetsPaise.length > 7) throw new Error('Provide six targets and optionally a seventh target.');
  let previous = highPaise;
  const targets = targetsPaise.map((value, index) => {
    if (value == null && index === 6) return null;
    const target = Number(value);
    if (target <= previous) throw new Error('Targets must increase strictly above High.');
    previous = target;
    return target;
  }).filter(value => value != null);
  return { highPaise, lowPaise, targetsPaise: targets };
}

function normalizeCandle(candle) {
  if (candle && !Array.isArray(candle) && typeof candle === 'object') {
    candle = [candle.timestamp, candle.open, candle.high, candle.low, candle.close, candle.volume, candle.openInterest];
  }
  if (!Array.isArray(candle) || candle.length < 6) throw new Error('Each candle must contain timestamp, OHLC and volume.');
  const [timestamp, open, high, low, close, volume, openInterest = null] = candle.map((value, index) => index === 6 && value == null ? null : Number(value));
  if (![timestamp, open, high, low, close, volume].every(Number.isFinite) || !Number.isSafeInteger(timestamp)) throw new Error('Candle contains invalid numeric fields.');
  if (open <= 0 || low <= 0 || high < low || high < open || high < close || low > open || low > close || volume < 0) throw new Error('Candle OHLC values are inconsistent.');
  return { timestamp, open, high, low, close, volume, openInterest: Number.isFinite(openInterest) ? openInterest : null };
}

function roundedSellFill(referencePaise, candle, risk) {
  const fill = candle && candle.open <= referencePaise ? candle.open : referencePaise;
  return Math.max(1, fill - risk.slippagePaisePerUnit);
}

function createSession(config) {
  const risk = riskManager.validateRiskConfig(config);
  const levels = validateLevels(config, risk);
  const candleSize = String(config.candleSize || DEFAULTS.candleSize);
  if (!['1m', '3m', '5m', '15m', '30m', '1h'].includes(candleSize)) throw new Error('Unsupported candle interval.');
  return {
    version: STRATEGY_VERSION,
    market: risk.market,
    candleSize,
    risk,
    levels,
    state: 'WAITING_FOR_BREAK',
    pending: null,
    position: null,
    trades: [],
    events: [],
    dayRealizedPnlInr: 0,
    tradesStarted: 0,
    maxTradesPerDay: Math.max(1, Math.min(20, Number(config.maxTradesPerDay) || 20)),
    firstTargetProtectPct: Math.max(0, Math.min(100, Number(config.firstTargetProtectPct ?? DEFAULTS.firstTargetProtectPct))),
    stopLimitOffsetPaise: Number(config.stopLimitOffsetPaise ?? DEFAULTS.stopLimitOffsetPaise),
    alreadyAboveHighOffsetPaise: Number(config.alreadyAboveHighOffsetPaise ?? DEFAULTS.alreadyAboveHighOffsetPaise),
    oppositeRecoveryPaise: Number(config.oppositeRecoveryPaise ?? DEFAULTS.oppositeRecoveryPaise),
    preTargetReversalBufferPaise: Number(config.preTargetReversalBufferPaise ?? DEFAULTS.preTargetReversalBufferPaise)
  };
}

function addEvent(session, timestamp, type, message, extra = {}) {
  session.events.push({ timestamp, type, message, ...extra });
}

function opposite(side) { return side === 'CE' ? 'PE' : 'CE'; }

function closeTrade(session, timestamp, exitPaise, reason) {
  const pos = session.position;
  const risk = session.risk;
  const grossPnlInr = ((exitPaise - pos.entryPaise) * pos.quantity * risk.priceMultiplier) / 100;
  const netPnlInr = grossPnlInr - risk.estimatedRoundTripCostsInr;
  const trade = { side: pos.side, entryTimestamp: pos.entryTimestamp, entryPaise: pos.entryPaise, exitTimestamp: timestamp, exitPaise, quantity: pos.quantity, grossPnlInr, estimatedCostsInr: risk.estimatedRoundTripCostsInr, netPnlInr, exitReason: reason, targetHits: pos.targetHits, maxFavorableExcursionPaise: pos.maxFavorableExcursionPaise, maxAdverseExcursionPaise: pos.maxAdverseExcursionPaise };
  session.trades.push(trade);
  session.dayRealizedPnlInr += netPnlInr;
  addEvent(session, timestamp, 'EXIT', `${reason}; estimated net P&L ₹${netPnlInr.toFixed(2)}.`, { tradeIndex: session.trades.length - 1, exitPaise });
  session.position = null;
  session.state = session.tradesStarted >= session.maxTradesPerDay ? 'LOCKED' : 'WAITING_FOR_BREAK';
}

function advance(session, rawBars) {
  const call = normalizeCandle(rawBars.CE);
  const put = normalizeCandle(rawBars.PE);
  if (call.timestamp !== put.timestamp) throw new Error('Call and put candles must have matching timestamps.');
  const bars = { CE: call, PE: put };
  const ts = call.timestamp;
  const { lowPaise, highPaise, targetsPaise } = session.levels;

  if (session.state === 'LOCKED') return session;
  if (session.position) {
    const pos = session.position;
    const other = bars[opposite(pos.side)];
    if (other.high >= lowPaise + session.oppositeRecoveryPaise) {
      closeTrade(session, ts, roundedSellFill(lowPaise + session.oppositeRecoveryPaise, bars[pos.side], session.risk), 'OPPOSITE_LEG_RECOVERY');
      return session;
    }
    const held = bars[pos.side];
    pos.maxFavorableExcursionPaise = Math.max(pos.maxFavorableExcursionPaise, held.high - pos.entryPaise);
    pos.maxAdverseExcursionPaise = Math.max(pos.maxAdverseExcursionPaise, pos.entryPaise - held.low);
    if (held.low <= pos.stopPaise) {
      closeTrade(session, ts, roundedSellFill(pos.stopPaise, held, session.risk), pos.stopPaise <= pos.entryPaise ? 'PROTECTIVE_STOP' : 'TRAILING_STOP');
      return session;
    }
    const firstTargetTouched = held.high >= targetsPaise[0];
    if (pos.targetHits === 0 && !firstTargetTouched && held.close <= highPaise - session.preTargetReversalBufferPaise) {
      closeTrade(session, ts, roundedSellFill(highPaise - session.preTargetReversalBufferPaise, held, session.risk), 'PRE_T1_REVERSAL');
      return session;
    }
    for (let i = pos.targetHits; i < targetsPaise.length; i += 1) {
      const target = targetsPaise[i];
      if (held.high < target) break;
      pos.targetHits = i + 1;
      addEvent(session, ts, 'TARGET', `T${i + 1} reached at ₹${(target / 100).toFixed(2)}.`, { target: i + 1, pricePaise: target });
      let nextStop = pos.stopPaise;
      if (i === 0) nextStop = Math.max(nextStop, Math.round(pos.entryPaise + (target - pos.entryPaise) * session.firstTargetProtectPct / 100));
      else if (i === 1) nextStop = Math.max(nextStop, pos.entryPaise + Math.ceil(session.risk.estimatedRoundTripCostsInr * 100 / (pos.quantity * session.risk.priceMultiplier)));
      else nextStop = Math.max(nextStop, targetsPaise[i - 1]);
      if (nextStop > pos.stopPaise) {
        pos.stopPaise = nextStop;
        addEvent(session, ts, 'TRAIL', `Protective stop advanced to ₹${(nextStop / 100).toFixed(2)} after T${i + 1}.`, { stopPaise: nextStop });
      }
    }
    return session;
  }

  if (session.pending) {
    const setup = session.pending;
    const signalBar = bars[setup.breakSide];
    const entryBar = bars[setup.entrySide];
    if (ts <= setup.timestamp) return session;
    if (signalBar.high >= lowPaise + session.oppositeRecoveryPaise) {
      addEvent(session, ts, 'SIGNAL_INVALIDATED', `${setup.breakSide} recovered to Low + ₹${(session.oppositeRecoveryPaise / 100).toFixed(2)} before the entry trigger; setup cancelled.`);
      session.pending = null;
      session.state = 'WAITING_FOR_BREAK';
      return session;
    }
    if (entryBar.high < highPaise) return session;

    const triggerPaise = setup.triggerPaise;
    const limitPaise = setup.limitPaise;
    if (entryBar.open > limitPaise) {
      addEvent(session, ts, 'ENTRY_SKIPPED', 'Price gapped beyond the configured stop-limit range; no fill was assumed.');
      session.pending = null;
      session.state = 'WAITING_FOR_BREAK';
      return session;
    }
    if (entryBar.high < triggerPaise) return session;
    const fillPaise = Math.max(entryBar.open, triggerPaise) + session.risk.slippagePaisePerUnit;
    if (fillPaise > limitPaise) {
      addEvent(session, ts, 'ENTRY_SKIPPED', 'Price moved beyond the configured stop-limit price; no fill was assumed.');
      session.pending = null;
      session.state = 'WAITING_FOR_BREAK';
      return session;
    }
    session.position = { side: setup.entrySide, entryTimestamp: ts, entryPaise: fillPaise, quantity: session.risk.quantity, stopPaise: lowPaise, targetHits: 0, maxFavorableExcursionPaise: 0, maxAdverseExcursionPaise: 0 };
    session.pending = null;
    session.tradesStarted += 1;
    session.state = 'IN_POSITION';
    addEvent(session, ts, 'ENTRY', `Paper ${setup.entrySide} entry at ₹${(fillPaise / 100).toFixed(2)}; initial stop ₹${(lowPaise / 100).toFixed(2)}.`, { side: setup.entrySide, entryPaise: fillPaise, stopPaise: lowPaise });
    // Treat a stop touched in the same OHLC bar as a conservative immediate loss.
    const oppositeBar = bars[setup.breakSide];
    if (oppositeBar.high >= lowPaise + session.oppositeRecoveryPaise) closeTrade(session, ts, roundedSellFill(lowPaise + session.oppositeRecoveryPaise, entryBar, session.risk), 'OPPOSITE_LEG_RECOVERY');
    else if (entryBar.low <= lowPaise) closeTrade(session, ts, roundedSellFill(lowPaise, entryBar, session.risk), 'PROTECTIVE_STOP_SAME_BAR');
    else if (entryBar.high < targetsPaise[0] && entryBar.close <= highPaise - session.preTargetReversalBufferPaise) closeTrade(session, ts, roundedSellFill(highPaise - session.preTargetReversalBufferPaise, entryBar, session.risk), 'PRE_T1_REVERSAL');
    return session;
  }

  const ceBreak = call.high < lowPaise;
  const peBreak = put.high < lowPaise;
  if (ceBreak && peBreak) {
    addEvent(session, ts, 'AMBIGUOUS_SIGNAL', 'Both option legs closed fully below Low in the same interval; no entry setup was selected.');
    return session;
  }
  if (ceBreak || peBreak) {
    const breakSide = ceBreak ? 'CE' : 'PE';
    const entrySide = opposite(breakSide);
    const entryReferencePaise = bars[entrySide].close;
    const alreadyAboveHigh = entryReferencePaise > highPaise;
    const triggerPaise = alreadyAboveHigh ? entryReferencePaise + session.alreadyAboveHighOffsetPaise : highPaise;
    const limitPaise = triggerPaise + session.stopLimitOffsetPaise;
    session.pending = { timestamp: ts, breakSide, entrySide, triggerPaise, limitPaise, alreadyAboveHigh };
    session.state = 'WAITING_FOR_TRIGGER';
    addEvent(session, ts, 'SIGNAL', `${breakSide} candle range closed fully below Low. ${entrySide} entry trigger is ₹${(triggerPaise / 100).toFixed(2)}${alreadyAboveHigh ? ' (current completed-candle close + ₹5.00)' : ' (configured High)'}.`, { breakSide, entrySide, triggerPaise, limitPaise });
  }
  return session;
}

function evaluateOppositeLegTick({ positionSide, oppositeLastPaise, lowPaise, thresholdPaise = DEFAULTS.oppositeRecoveryPaise }) {
  if (!['CE', 'PE'].includes(positionSide) || !Number.isSafeInteger(oppositeLastPaise) || !Number.isSafeInteger(lowPaise)) return { exit: false, reason: 'INSUFFICIENT_DATA' };
  const exitThresholdPaise = lowPaise + thresholdPaise;
  return oppositeLastPaise >= exitThresholdPaise
    ? { exit: true, reason: 'OPPOSITE_LEG_RECOVERY', thresholdPaise: exitThresholdPaise }
    : { exit: false, reason: 'OPPOSITE_LEG_WITHIN_RULE', thresholdPaise: exitThresholdPaise };
}

module.exports = { STRATEGY_VERSION, DEFAULTS, validateLevels, normalizeCandle, createSession, advance, evaluateOppositeLegTick };
