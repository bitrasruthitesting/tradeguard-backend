'use strict';

const riskManager = require('./riskManager');
const STRATEGY_VERSION = 'shared-engine-v2';
const DEFAULTS = Object.freeze({ candleSize: '5m', stopLimitOffsetPaise: 50, niftyAlreadyAboveHighOffsetPaise: 500, goldmAlreadyAboveHighOffsetPaise: 2000, minimumBreakBelowLowPaise: 1000, oppositeRecoveryPaise: 200, preTargetReversalBufferPaise: 1000, firstTargetProtectPct: 25, minNetRewardRisk: 1.5, cooldownBarsAfterLoss: 2, maxExecutedOrdersPerDay: 30, orderWarningThreshold: 15, reentryCandleFilter: false });

function normalizeCandle(candle) {
if (candle && !Array.isArray(candle) && typeof candle === 'object') candle = [candle.timestamp, candle.openPaise ?? candle.open, candle.highPaise ?? candle.high, candle.lowPaise ?? candle.low, candle.closePaise ?? candle.close, candle.volume, candle.openInterest];
if (!Array.isArray(candle) || candle.length < 6) throw new Error('Each candle must contain timestamp, OHLC and volume.');
const [timestamp, open, high, low, close, volume, openInterest = null] = candle.map((value, index) => index === 6 && value == null ? null : Number(value));
if (![timestamp, open, high, low, close, volume].every(Number.isFinite) || !Number.isSafeInteger(timestamp)) throw new Error('Candle contains invalid numeric fields.');
if (open <= 0 || low <= 0 || high < low || high < open || high < close || low > open || low > close || volume < 0) throw new Error('Candle OHLC values are inconsistent.');
return { timestamp, open, high, low, close, volume, openInterest: Number.isFinite(openInterest) ? openInterest : null };
}

function normalizeLeg(raw, fallback) {
const input = raw || fallback;
const highPaise = Number(input?.highPaise);
const lowPaise = Number(input?.lowPaise);
const targetsPaise = input?.targetsPaise;
if (!Number.isSafeInteger(highPaise) || !Number.isSafeInteger(lowPaise) || highPaise <= lowPaise) throw new Error('Each CE/PE High must be above its Low.');
if (!Array.isArray(targetsPaise) || targetsPaise.length < 6 || targetsPaise.length > 7) throw new Error('Provide six targets and optionally a seventh target for each leg.');
let previous = highPaise;
const targets = targetsPaise.map((value, index) => {
if (value == null && index === 6) return null;
const target = Number(value);
if (!Number.isSafeInteger(target) || target <= previous) throw new Error('Each leg’s targets must increase strictly above High.');
previous = target;
return target;
}).filter(value => value != null);
return { highPaise, lowPaise, targetsPaise: targets };
}

function validateLevels(config) {
const legacy = { highPaise: config.highPaise, lowPaise: config.lowPaise, targetsPaise: config.targetsPaise };
return { CE: normalizeLeg(config.legs?.CE, legacy), PE: normalizeLeg(config.legs?.PE, legacy) };
}

function createSession(config = {}) {
const risk = riskManager.validateRiskConfig(config);
const levels = validateLevels(config);
const candleSize = String(config.candleSize || DEFAULTS.candleSize);
if (!['1m', '3m', '5m', '15m', '30m', '1h'].includes(candleSize)) throw new Error('Unsupported candle interval.');
return { version: STRATEGY_VERSION, market: risk.market, candleSize, risk, levels, state: 'WAITING_FOR_BREAK', pending: null, position: null,
trades: [], events: [], dayRealizedPnlInr: 0, dayPeakRealizedPnlInr: 0, consecutiveLosses: 0, dailyLossSoFarInr: risk.dailyLossSoFarInr, tradesStarted: 0, executedOrders: risk.executedOrdersToday,
capitalProtection: config.capitalProtection && config.capitalProtection.enabled ? { enabled: true, maxDailyLossInr: Math.max(100, Number(config.capitalProtection.maxDailyLossInr || 0)), profitFloorActivationInr: Math.max(100, Number(config.capitalProtection.profitFloorActivationInr || 0)), profitFloorPct: Math.max(0.1, Math.min(0.95, Number(config.capitalProtection.profitFloorPct || 0.5))), maxConsecutiveLosses: Math.max(0, Math.round(Number(config.capitalProtection.maxConsecutiveLosses ?? 3))), maxTradesPerDay: Math.max(0, Math.round(Number(config.capitalProtection.maxTradesPerDay ?? 0))) } : null,
capitalLockReason: null,
maxTradesPerDay: Math.max(1, Math.min(100, Math.floor(Number(config.maxTradesPerDay || 20)))),
minNetRewardRisk: Math.max(0.5, Number(config.minNetRewardRisk ?? DEFAULTS.minNetRewardRisk)),
cooldownBarsAfterLoss: Math.max(0, Math.min(100, Math.floor(Number(config.cooldownBarsAfterLoss ?? DEFAULTS.cooldownBarsAfterLoss)))),
cooldownUntilTimestamp: 0, lastProcessedTimestamp: 0, reentryEligible: false, orderWarningThreshold: Math.max(1, Math.floor(Number(config.orderWarningThreshold || DEFAULTS.orderWarningThreshold))),
firstTargetProtectPct: Math.max(0, Math.min(100, Number(config.firstTargetProtectPct ?? DEFAULTS.firstTargetProtectPct))),
stopLimitOffsetPaise: Number(config.stopLimitOffsetPaise ?? DEFAULTS.stopLimitOffsetPaise),
alreadyAboveHighOffsetPaise: Number(config.alreadyAboveHighOffsetPaise ?? (risk.market === 'GOLDM' ? DEFAULTS.goldmAlreadyAboveHighOffsetPaise : DEFAULTS.niftyAlreadyAboveHighOffsetPaise)),
minimumBreakBelowLowPaise: DEFAULTS.minimumBreakBelowLowPaise,
oppositeRecoveryPaise: Number(config.oppositeRecoveryPaise ?? DEFAULTS.oppositeRecoveryPaise),
preTargetReversalBufferPaise: Number(config.preTargetReversalBufferPaise ?? DEFAULTS.preTargetReversalBufferPaise),
consumedBreaks: { CE: false, PE: false }, reentryCandleFilter: Boolean(config.reentryCandleFilter ?? DEFAULTS.reentryCandleFilter), maxDailyOrderCount: risk.maxExecutedOrdersPerDay };
}

function addEvent(session, timestamp, type, message, extra = {}) { session.events.push({ timestamp, type, message, ...extra }); }
function opposite(side) { return side === 'CE' ? 'PE' : 'CE'; }
function priceText(paise) { return `₹${(paise / 100).toFixed(2)}`; }
function isReentryCutoffReached(market, timestamp) {
if (String(market || '').toUpperCase() !== 'NIFTY' || !Number.isFinite(Number(timestamp))) return false;
const ist = new Date(Number(timestamp) + 330 * 60 * 1000);
return ist.getUTCHours() * 60 + ist.getUTCMinutes() >= 15 * 60 + 15;
}
// The opposite-leg breakout must be fully below Low, including its wick, and
// clear the configured level by more than ₹10. Opening candles and startup
// replay qualify under the same rule.
function isFullyBelowLow(candle, lowPaise, minimumClearancePaise = DEFAULTS.minimumBreakBelowLowPaise) {
return candle.high < Number(lowPaise) - Number(minimumClearancePaise);
}
function isStrongGreen(candle) {
const range = candle.high - candle.low;
const body = candle.close - candle.open;
return range > 0 && body > 0 && body >= range * 0.5 && candle.close >= candle.low + range * 0.75;
}
// A long upper wick is treated as a failed upside auction only when the
// candle also closes back below a target it swept. This is a measurable
// rejection pattern, not a claim about the intent behind the orders.
function isTargetWickRejection(candle, sweptTargetPaise) {
  const range = candle.high - candle.low;
  if (range <= 0 || !Number.isFinite(sweptTargetPaise) || candle.high < sweptTargetPaise) return false;
  const body = Math.abs(candle.close - candle.open);
  const upperWick = candle.high - Math.max(candle.open, candle.close);
  return upperWick >= range * 0.4
    && upperWick >= Math.max(body * 1.5, 1)
    && candle.close < sweptTargetPaise
    && candle.close <= candle.low + range * 0.6;
}
function hasVolumeExpansion(candle, history, side) {
const recent = (history?.[side] || []).slice(-5).map(row => row.volume).filter(value => Number.isFinite(value) && value > 0);
if (recent.length < 3) return false;
const average = recent.reduce((sum, value) => sum + value, 0) / recent.length;
return candle.volume >= average * 1.2;
}
function atrPaise(history, side) {
const rows = history[side].slice(-15);
if (rows.length < 2) return 0;
const ranges = rows.slice(1).map((bar, index) => Math.max(bar.high - bar.low, Math.abs(bar.high - rows[index].close), Math.abs(bar.low - rows[index].close)));
return ranges.reduce((sum, value) => sum + value, 0) / ranges.length;
}
function structureStop(session, history, side, entryPaise) {
const level = session.levels[side];
const recent = history[side].slice(-3);
const swingLow = recent.length ? Math.min(...recent.map(bar => bar.low)) : level.lowPaise;
const volatilityStop = entryPaise - 2 * atrPaise(history, side);
const priorLevels = [level.highPaise, ...level.targetsPaise].filter(value => value < entryPaise);
if (priorLevels.length) {
const nearestRung = priorLevels[priorLevels.length - 1];
const supports = [nearestRung, swingLow].filter(value => value > 0 && value < entryPaise);
const support = Math.min(...supports);
const atrBuffer = Math.max(session.risk.tickSizePaise * 3, Math.round(atrPaise(history, side)));
return Math.min(entryPaise - session.risk.tickSizePaise, riskManager.floorTick(support - atrBuffer, session.risk.tickSizePaise));
}
// Give the position room below the lowest relevant support/volatility level.
// Taking the maximum of these levels was often too tight for option premiums.
const stop = Math.min(level.lowPaise, swingLow, volatilityStop);
return Math.min(entryPaise - session.risk.tickSizePaise, riskManager.floorTick(stop, session.risk.tickSizePaise));
}
// Entry and stop distance are independent of the monetary risk caps. The stop
// uses price structure and volatility, and can therefore imply more than the
// configured ₹3,000/₹1,000 trade cap. Targets can tighten it later.
function protectiveStop(session, history, side, entryPaise, quantity = session.risk.quantity) {
const risk = session.risk;
const stopPaise = structureStop(session, history, side, entryPaise);
const costs = riskManager.estimatedCostsInr(risk, quantity);
return { stopPaise, estimatedRiskInr: ((entryPaise - stopPaise) * quantity * risk.priceMultiplier) / 100 + costs };
}
function targetPlan(session, side, entryPaise) {
const originals = session.levels[side].targetsPaise;
const remaining = originals.filter(value => value > entryPaise);
return { originalTargetsPaise: originals.slice(), effectiveTargetsPaise: remaining, skippedTargetsPaise: originals.filter(value => value <= entryPaise) };
}
function reentryLevelForCandle(levels, candle, candleFilter = DEFAULTS.reentryCandleFilter) {
const targetsAboveHigh = levels.targetsPaise.filter(value => value > levels.highPaise);
// Use the earliest configured target touched by this candle. A candle that
// spans T1 and T2 must not skip T1 and move the re-entry trigger to T2.
if (!targetsAboveHigh.length) return null;
if (!candleFilter) return targetsAboveHigh.find(value => value > Math.max(candle.high, candle.close)) ?? null;
const touched = targetsAboveHigh.find(value => candle.low <= value && candle.high >= value);
if (touched != null) return touched;
return targetsAboveHigh.find(value => value > candle.high) ?? null;
}
function rewardRisk(session, side, entryPaise, stopPaise, quantity, effectiveTargetsPaise) {
if (!effectiveTargetsPaise.length) return { ratio: 0, netRewardInr: 0, netRiskInr: 0 };
const risk = session.risk;
const costs = riskManager.estimatedCostsInr(risk, quantity);
const netRewardInr = (effectiveTargetsPaise[0] - entryPaise) * quantity * risk.priceMultiplier / 100 - costs;
const netRiskInr = (entryPaise - stopPaise) * quantity * risk.priceMultiplier / 100 + costs;
return { ratio: netRiskInr > 0 ? netRewardInr / netRiskInr : 0, netRewardInr, netRiskInr };
}
function roundedSellFill(referencePaise, candle, risk) {
const fill = candle && candle.open <= referencePaise ? candle.open : referencePaise;
return Math.max(risk.tickSizePaise, riskManager.floorTick(fill - risk.slippagePaisePerUnit, risk.tickSizePaise));
}

function closeTrade(session, timestamp, exitPaise, reason) {
const pos = session.position;
const risk = session.risk;
const grossPnlInr = ((exitPaise - pos.entryPaise) * pos.quantity * risk.priceMultiplier) / 100;
const estimatedTradeCostsInr = pos.estimatedCostsInr;
const netPnlInr = grossPnlInr - estimatedTradeCostsInr;
const trade = { side: pos.side, breakSide: pos.breakSide, entryTimestamp: pos.entryTimestamp, entryPaise: pos.entryPaise, exitTimestamp: timestamp, exitPaise, quantity: pos.quantity, lots: pos.lots, grossPnlInr, estimatedCostsInr: estimatedTradeCostsInr, netPnlInr, exitReason: reason, targetHits: pos.targetHits, originalTargetsPaise: pos.originalTargetsPaise, effectiveTargetsPaise: pos.effectiveTargetsPaise, skippedTargetsPaise: pos.skippedTargetsPaise, estimatedRiskInr: pos.estimatedRiskInr, maxFavorableExcursionPaise: pos.maxFavorableExcursionPaise, maxAdverseExcursionPaise: pos.maxAdverseExcursionPaise };
session.trades.push(trade);
session.dayRealizedPnlInr += netPnlInr;
session.dayPeakRealizedPnlInr = Math.max(Number(session.dayPeakRealizedPnlInr || 0), session.dayRealizedPnlInr);
if (netPnlInr < 0) session.consecutiveLosses = Number(session.consecutiveLosses || 0) + 1;
else if (netPnlInr > 0) session.consecutiveLosses = 0;
session.executedOrders += 1;
addEvent(session, timestamp, 'EXIT', `${reason}; estimated net P&L ₹${netPnlInr.toFixed(2)}.`, { tradeIndex: session.trades.length - 1, exitPaise });
if (session.executedOrders >= session.orderWarningThreshold) addEvent(session, timestamp, 'ORDER_COUNT_WARNING', `${session.executedOrders} simulated executed orders reached the warning threshold of ${session.orderWarningThreshold}. This is a warning, not a daily target.`);
if (netPnlInr < 0) session.cooldownUntilTimestamp = timestamp + session.cooldownBarsAfterLoss * 5 * 60 * 1000;
const cp = session.capitalProtection;
let cpLock = null;
if (cp?.enabled) {
  const floor = session.dayPeakRealizedPnlInr >= cp.profitFloorActivationInr ? Math.round(session.dayPeakRealizedPnlInr * cp.profitFloorPct) : null;
  if (session.dayRealizedPnlInr <= -cp.maxDailyLossInr) cpLock = { code: 'DAILY_LOSS_LOCK', msg: `Daily max loss reached (₹${session.dayRealizedPnlInr.toFixed(0)} ≤ −₹${cp.maxDailyLossInr.toFixed(0)}). Locked for today.` };
  else if (floor !== null && session.dayRealizedPnlInr <= floor) cpLock = { code: 'PROFIT_FLOOR_LOCK', msg: `Profit floor hit (peak +₹${session.dayPeakRealizedPnlInr.toFixed(0)} → net ₹${session.dayRealizedPnlInr.toFixed(0)} ≤ floor +₹${floor.toFixed(0)}). Green day protected.` };
  else if (cp.maxConsecutiveLosses > 0 && session.consecutiveLosses >= cp.maxConsecutiveLosses) cpLock = { code: 'CONSECUTIVE_LOSS_LOCK', msg: `Consecutive-loss lock (${session.consecutiveLosses}/${cp.maxConsecutiveLosses}). Locked for today.` };
  else if (cp.maxTradesPerDay > 0 && session.tradesStarted >= cp.maxTradesPerDay) cpLock = { code: 'MAX_TRADES_LOCK', msg: `V1 max trades/day reached (${session.tradesStarted}/${cp.maxTradesPerDay}). Locked for today.` };
}
// A trade exit does not consume future valid breaks in the same direction.
// Re-entry still needs a completed candle fully below Low and the opposing
// leg's configured High trigger; loss cooldown remains in force if enabled.
session.consumedBreaks[pos.breakSide] = false;
session.position = null;
if (cpLock) {
  session.capitalLockReason = cpLock.code;
  session.state = 'LOCKED';
  session.reentryEligible = false;
  addEvent(session, timestamp, 'CAPITAL_LOCK', cpLock.msg, { lockCode: cpLock.code });
} else {
  session.state = session.tradesStarted >= session.maxTradesPerDay ? 'LOCKED' : 'WAITING_FOR_BREAK';
  session.reentryEligible = session.state === 'WAITING_FOR_BREAK';
}
if (session.state === 'WAITING_FOR_BREAK') {
const cooldownBars = netPnlInr < 0 ? session.cooldownBarsAfterLoss : 0;
addEvent(session, timestamp, 'REENTRY_WATCH', cooldownBars
? `Exit complete. Re-entry scan resumes under the same break/High rules after ${cooldownBars} completed 5-minute cooldown candle(s).`
: 'Exit complete. Re-entry scan resumes immediately under the same break/High rules.');
}
}

function canStartNewEntry(session, ts) {
if (session.capitalProtection?.enabled && session.capitalLockReason) return { ok: false, reason: session.capitalLockReason };
const ordersRemaining = session.executedOrders + 1 < session.maxDailyOrderCount;
return { ok: ordersRemaining && session.tradesStarted < session.maxTradesPerDay && ts >= session.cooldownUntilTimestamp,
reason: !ordersRemaining ? 'DAILY_ORDER_LIMIT' : session.tradesStarted >= session.maxTradesPerDay ? 'ENTRY_LIMIT' : ts < session.cooldownUntilTimestamp ? 'LOSS_COOLDOWN' : null };
}

function advance(session, rawBars, context = {}) {
const bars = { CE: normalizeCandle(rawBars.CE), PE: normalizeCandle(rawBars.PE) };
if (bars.CE.timestamp !== bars.PE.timestamp) throw new Error('Call and put candles must have matching timestamps.');
const ts = bars.CE.timestamp;
if (ts <= session.lastProcessedTimestamp) return session;
session.lastProcessedTimestamp = ts;
if (session.state === 'LOCKED' && !session.position) return session;

const barDurationMs = ({ '1m': 60_000, '3m': 180_000, '5m': 300_000, '15m': 900_000, '30m': 1_800_000, '1h': 3_600_000 })[session.candleSize] || 300_000;
if (isReentryCutoffReached(session.market, ts + barDurationMs) && (session.reentryEligible || session.pending?.isReentry)) {
if (session.pending?.isReentry) {
addEvent(session, ts, 'REENTRY_CUTOFF', 'NIFTY re-entry setup expired at 3:15 pm IST; no re-entry order will be opened after the cutoff.');
session.pending = null;
session.state = 'WAITING_FOR_BREAK';
} else addEvent(session, ts, 'REENTRY_CUTOFF', 'NIFTY re-entry watch stopped at 3:15 pm IST; existing positions remain under normal stop and target management.');
session.reentryEligible = false;
session.reentryWatchStopped = true;
}
if (session.reentryWatchStopped && session.tradesStarted > 0 && !session.position) return session;

if (session.position) {
const pos = session.position;
const breakLevel = session.levels[pos.breakSide];
const other = bars[pos.breakSide];
if (other.high >= breakLevel.lowPaise + session.oppositeRecoveryPaise) {
closeTrade(session, ts, roundedSellFill(pos.stopPaise, bars[pos.side], session.risk), 'OPPOSITE_LEG_RECOVERY');
return session;
}
const held = bars[pos.side];
pos.maxFavorableExcursionPaise = Math.max(pos.maxFavorableExcursionPaise, held.high - pos.entryPaise);
pos.maxAdverseExcursionPaise = Math.max(pos.maxAdverseExcursionPaise, pos.entryPaise - held.low);
if (held.low <= pos.stopPaise) { closeTrade(session, ts, roundedSellFill(pos.stopPaise, held, session.risk), pos.stopPaise > pos.entryPaise ? 'TRAILING_STOP' : 'PROTECTIVE_STOP'); return session; }
const targets = pos.effectiveTargetsPaise;
const volumeReversal = held.close < held.open && hasVolumeExpansion(held, context.history || {}, pos.side);
const reversalLevel = Math.max(pos.stopPaise, pos.entryReferencePaise - session.preTargetReversalBufferPaise);
const reversalTouched = held.low <= reversalLevel;
if (!pos.reentryAtHigh && pos.targetHits === 0 && targets.length && held.high < targets[0]
&& (reversalTouched || (volumeReversal && held.close < pos.entryPaise))) {
const exitReference = reversalTouched ? reversalLevel : held.close;
closeTrade(session, ts, roundedSellFill(exitReference, held, session.risk), reversalTouched ? 'PRE_T1_REVERSAL_LEVEL_TOUCHED' : 'PRE_T1_HIGH_VOLUME_REVERSAL'); return session;
}
    const firstUnreachedTarget = pos.targetHits;
for (let index = pos.targetHits; index < targets.length; index += 1) {
const target = targets[index];
if (held.high < target) break;
pos.targetHits = index + 1;
addEvent(session, ts, 'TARGET', `Effective T${index + 1} reached at ${priceText(target)} (original ${priceText(target)}).`, { target: index + 1, pricePaise: target });
const nextStop = targetTrailStop(pos.stopPaise, pos.entryPaise, targets, index+1, session.firstTargetProtectPct, session.risk.tickSizePaise);
if (nextStop > pos.stopPaise) { pos.stopPaise = nextStop; addEvent(session, ts, 'TRAIL', `Protective stop advanced to ${priceText(nextStop)} after Effective T${index + 1}.`, { stopPaise: nextStop }); }
}
    // A target swept and rejected by a large upper wick can give back the
    // move before a candle-based trailing stop would otherwise react. After
    // recording all milestones reached by the candle, exit at its close when
    // it closes back below the highest newly swept target. This keeps the
    // same completed-candle behavior in replay and live execution.
    if (pos.targetHits > firstUnreachedTarget) {
      const sweptTarget = targets[pos.targetHits - 1];
      if (isTargetWickRejection(held, sweptTarget)) {
        addEvent(session, ts, 'TARGET_WICK_REJECTION', `Large upper rejection wick swept Effective T${pos.targetHits} at ${priceText(sweptTarget)} and closed back below it; exiting to protect the achieved move.`, { target: pos.targetHits, targetPaise: sweptTarget, closePaise: held.close, upperWickPaise: held.high - Math.max(held.open, held.close), candleRangePaise: held.high - held.low });
        closeTrade(session, ts, roundedSellFill(held.close, held, session.risk), 'TARGET_WICK_REJECTION');
        return session;
      }
    }
return session;
}

// A recovered leg can invalidate the pending setup on the same bar that
// qualifies the other direction. Re-scan without advancing the clock twice.
if (session.market === 'NIFTY' && session.pending?.isReentry && ts > session.pending.timestamp) {
  const side = session.pending.breakSide;
  if (bars[side].high >= session.levels[side].lowPaise + session.oppositeRecoveryPaise) {
    addEvent(session, ts, 'SIGNAL_INVALIDATED', `${side} recovered to its Low + ₹2.00 before entry. Setup cancelled. Checking both legs again.`);
    session.consumedBreaks[side] = false;
    session.pending = null;
    session.state = 'WAITING_FOR_BREAK';
  }
}
if (session.pending) {
const setup = session.pending;
const signalBar = bars[setup.breakSide];
const entryBar = bars[setup.entrySide];
const breakLevels = session.levels[setup.breakSide];
if (ts <= setup.timestamp) return session;
if (signalBar.high >= breakLevels.lowPaise + session.oppositeRecoveryPaise) {
addEvent(session, ts, 'SIGNAL_INVALIDATED', `${setup.breakSide} recovered to its Low + ₹2.00 before entry; setup cancelled.`);
session.pending = null; session.state = 'WAITING_FOR_BREAK'; return session;
}
if (setup.isReentry && setup.triggerPaise > session.levels[setup.entrySide].highPaise) {
const entryHigh = session.levels[setup.entrySide].highPaise;
if (entryBar.close < entryHigh) {
setup.triggerPaise = entryHigh;
setup.limitPaise = riskManager.ceilTick(entryHigh + session.stopLimitOffsetPaise, session.risk.tickSizePaise);
setup.waitingForHighRetest = true;
setup.highRetestObserved = true;
addEvent(session, ts, 'REENTRY_LEVEL_RESET', `${setup.entrySide} closed below High before the next target-level entry. Re-entry now waits for a fresh reclaim of High.`);
return session;
}
}
if (setup.waitingForHighRetest && setup.highRetestObserved) {
const entryHigh = session.levels[setup.entrySide].highPaise;
setup.triggerPaise = entryHigh;
setup.limitPaise = riskManager.ceilTick(entryHigh + session.stopLimitOffsetPaise, session.risk.tickSizePaise);
if (entryBar.high < entryHigh) return session;
setup.waitingForHighRetest = false;
addEvent(session, ts, 'ENTRY_ORDER_READY', `${setup.entrySide} reclaimed its configured High while ${setup.breakSide} remains below Low. A new ₹0.50 stop-limit trigger is ready at High.`, { breakSide: setup.breakSide, entrySide: setup.entrySide, triggerPaise: setup.triggerPaise, limitPaise: setup.limitPaise, stopPaise: setup.stopPaise, quantity: session.risk.quantity, lots: session.risk.requestedLots, isReentry: true, entryReason: 'Fresh High reclaim after close below High' });
} else if (setup.waitingForHighRetest && !setup.highRetestObserved) {
const entryHigh = session.levels[setup.entrySide].highPaise;
if (entryBar.close < entryHigh) {
setup.highRetestObserved = true;
setup.waitingForHighRetest = false;
setup.triggerPaise = entryHigh;
setup.limitPaise = riskManager.ceilTick(entryHigh + session.stopLimitOffsetPaise, session.risk.tickSizePaise);
addEvent(session, ts, 'REENTRY_RETEST_CONFIRMED', `${setup.entrySide} completed a close below its configured High while ${setup.breakSide} remains below Low. Waiting for a fresh move back to High before re-entry.`);
addEvent(session, ts, 'ENTRY_ORDER_READY', `${setup.entrySide} completed the High retest while ${setup.breakSide} remains below Low. A new ₹0.50 stop-limit trigger is ready at High.`, { breakSide: setup.breakSide, entrySide: setup.entrySide, triggerPaise: setup.triggerPaise, limitPaise: setup.limitPaise, stopPaise: setup.stopPaise, quantity: session.risk.quantity, lots: session.risk.requestedLots, isReentry: true, entryReason: 'Fresh High reclaim after completed close below High' });
return session;
}
const requireCandleFilter = Boolean(session.reentryCandleFilter);
const strongContinuation = !requireCandleFilter || isStrongGreen(entryBar);
if (!strongContinuation) return session;
const nextLevel = reentryLevelForCandle(session.levels[setup.entrySide], entryBar, requireCandleFilter);
if (!nextLevel) return session;
const needsVolumeAtNext = requireCandleFilter && nextLevel >= session.levels[setup.entrySide].targetsPaise[0];
if (needsVolumeAtNext && !hasVolumeExpansion(entryBar, context.history || setup.history, setup.entrySide)) return session;
setup.waitingForHighRetest = false;
setup.triggerPaise = nextLevel;
setup.limitPaise = riskManager.ceilTick(setup.triggerPaise + session.stopLimitOffsetPaise, session.risk.tickSizePaise);
setup.entryReason = `Strong green re-entry continuation; wait for configured level ${priceText(nextLevel)}`;
addEvent(session, ts, 'REENTRY_MOMENTUM_CONFIRMED', `${setup.breakSide} remains below Low. Strong green continuation confirmed; waiting for configured level ${priceText(nextLevel)}. Re-entry is not triggered between levels.`);
addEvent(session, ts, 'ENTRY_ORDER_READY', `${setup.entrySide} passed the shared re-entry candle confirmation; the broker trigger is ready at configured level ${priceText(nextLevel)}.`, { breakSide: setup.breakSide, entrySide: setup.entrySide, triggerPaise: setup.triggerPaise, limitPaise: setup.limitPaise, stopPaise: setup.stopPaise, quantity: session.risk.quantity, lots: session.risk.requestedLots, isReentry: true, entryReason: setup.entryReason });
}
if (setup.isReentry && entryBar.high >= setup.triggerPaise) {
const isTargetLevel = setup.triggerPaise > session.levels[setup.entrySide].highPaise;
const needsVolume = Boolean(session.reentryCandleFilter) && setup.triggerPaise >= session.levels[setup.entrySide].targetsPaise[0];
const confirmsTouch = !session.reentryCandleFilter || (isStrongGreen(entryBar) && (!needsVolume || hasVolumeExpansion(entryBar, context.history || setup.history, setup.entrySide)));
if (isTargetLevel && !confirmsTouch) {
addEvent(session, ts, 'REENTRY_LEVEL_WAIT', `Price touched configured level ${priceText(setup.triggerPaise)}, but the completed candle did not confirm with strong green momentum${needsVolume ? ' and volume expansion' : ''}. Continue watching; no entry between levels.`);
return session;
}
if (isTargetLevel) addEvent(session, ts, 'ENTRY_ORDER_READY', `${setup.entrySide} completed the required strong-green target-level re-entry confirmation.`, { breakSide: setup.breakSide, entrySide: setup.entrySide, triggerPaise: setup.triggerPaise, limitPaise: setup.limitPaise, stopPaise: setup.stopPaise, quantity: session.risk.quantity, lots: session.risk.requestedLots, isReentry: true, entryReason: setup.entryReason });
else addEvent(session, ts, 'ENTRY_ORDER_READY', `${setup.entrySide} reached the configured High re-entry trigger while ${setup.breakSide} remains below Low.`, { breakSide: setup.breakSide, entrySide: setup.entrySide, triggerPaise: setup.triggerPaise, limitPaise: setup.limitPaise, stopPaise: setup.stopPaise, quantity: session.risk.quantity, lots: session.risk.requestedLots, isReentry: true, entryReason: setup.entryReason });
}
if (entryBar.high < setup.triggerPaise) return session;
const fillPaise = riskManager.ceilTick(Math.max(entryBar.open, setup.triggerPaise) + session.risk.slippagePaisePerUnit, session.risk.tickSizePaise);
if (entryBar.open > setup.limitPaise || fillPaise > setup.limitPaise) {
addEvent(session, ts, 'ENTRY_SKIPPED', 'Price gapped or moved beyond the trigger + ₹0.50 limit; no fill was assumed.');
session.pending = null; session.state = 'WAITING_FOR_BREAK'; return session;
}
const entryHistory = context.history || setup.history;
const quantity = session.risk.quantity;
const lots = session.risk.requestedLots;
const protection = protectiveStop(session, entryHistory, setup.entrySide, fillPaise, quantity);
const stopPaise = protection.stopPaise;
const plan = targetPlan(session, setup.entrySide, fillPaise);
const allowed = canStartNewEntry(session, ts);
if (!allowed.ok) { addEvent(session, ts, 'ENTRY_BLOCKED', `Entry blocked: ${allowed.reason}.`); session.pending = null; session.state = 'WAITING_FOR_BREAK'; return session; }
const rr = rewardRisk(session, setup.entrySide, fillPaise, stopPaise, quantity, plan.effectiveTargetsPaise);
const reentryAtHigh = Boolean(setup.isReentry && setup.triggerPaise <= session.levels[setup.entrySide].highPaise);
session.position = { side: setup.entrySide, breakSide: setup.breakSide, entryTimestamp: ts, entryPaise: fillPaise, entryReferencePaise: setup.entryReferencePaise, quantity, lots, stopPaise, targetHits: 0, estimatedCostsInr: riskManager.estimatedCostsInr(session.risk, quantity),
reentryAtHigh,
originalTargetsPaise: plan.originalTargetsPaise, effectiveTargetsPaise: plan.effectiveTargetsPaise, skippedTargetsPaise: plan.skippedTargetsPaise, estimatedRiskInr: protection.estimatedRiskInr,
maxFavorableExcursionPaise: 0, maxAdverseExcursionPaise: 0 };
session.pending = null; session.tradesStarted += 1; session.executedOrders += 1; session.state = 'IN_POSITION';
if (setup.isReentry) session.reentryEligible = false;
const skippedText = plan.skippedTargetsPaise.length ? `; skipped original targets ${plan.skippedTargetsPaise.map(priceText).join(', ')}` : '';
addEvent(session, ts, 'ENTRY', `Paper ${setup.entrySide} entry at ${priceText(fillPaise)}; post-entry protective stop ${priceText(stopPaise)}; ${lots} lot(s). Original target ladder: ${plan.originalTargetsPaise.map(priceText).join(', ') || 'none'}. Effective ladder from this fill: ${plan.effectiveTargetsPaise.map(priceText).join(', ') || 'none'}${skippedText}.`, { side: setup.entrySide, entryPaise: fillPaise, stopPaise, originalTargetsPaise: plan.originalTargetsPaise, effectiveTargetsPaise: plan.effectiveTargetsPaise, skippedTargetsPaise: plan.skippedTargetsPaise, reason: setup.entryReason, lots, quantity, estimatedRiskInr: protection.estimatedRiskInr, protectionBudgetInr: protection.budgetInr, netRewardRisk: rr.ratio });
addEvent(session, ts, 'PROTECTIVE_STOP_SET', `Entry was allowed; initial stop set to ${priceText(stopPaise)} below structural/volatility support. Estimated trade risk is ₹${protection.estimatedRiskInr.toFixed(2)} and may exceed the configured per-trade cap; the stop trails upward after targets. Gaps and slippage can exceed the estimate.`, { stopPaise, estimatedRiskInr: protection.estimatedRiskInr });
if (session.executedOrders >= session.orderWarningThreshold) addEvent(session, ts, 'ORDER_COUNT_WARNING', `${session.executedOrders} simulated executed orders reached the warning threshold of ${session.orderWarningThreshold}. This is a warning, not a daily target.`);
if (bars[setup.breakSide].high >= breakLevels.lowPaise + session.oppositeRecoveryPaise) closeTrade(session, ts, roundedSellFill(stopPaise, entryBar, session.risk), 'OPPOSITE_LEG_RECOVERY_SAME_BAR');
else if (entryBar.low <= stopPaise) closeTrade(session, ts, roundedSellFill(stopPaise, entryBar, session.risk), 'PROTECTIVE_STOP_SAME_BAR');
return session;
}

const newBreaks = ['CE', 'PE'].filter(side => isFullyBelowLow(bars[side], session.levels[side].lowPaise, session.minimumBreakBelowLowPaise) && !session.consumedBreaks[side]);
if (newBreaks.length > 1) { addEvent(session, ts, 'AMBIGUOUS_SIGNAL', 'Both option legs are fully below their configured Low; no direction selected.'); return session; }
if (!newBreaks.length) {
for (const side of ['CE', 'PE']) if (bars[side].close >= session.levels[side].lowPaise + session.oppositeRecoveryPaise) session.consumedBreaks[side] = false;
return session;
}
const breakSide = newBreaks[0];
const entrySide = opposite(breakSide);
const gate = canStartNewEntry(session, ts);
if (!gate.ok) {
// Keep a valid breakout available while a configured loss cooldown passes.
// Other hard count limits remain terminal for this breakout.
if (gate.reason !== 'LOSS_COOLDOWN') session.consumedBreaks[breakSide] = true;
addEvent(session, ts, gate.reason === 'LOSS_COOLDOWN' ? 'REENTRY_COOLDOWN' : 'ENTRY_BLOCKED', gate.reason === 'LOSS_COOLDOWN'
? `Valid ${breakSide} break remains under watch; configured loss cooldown has not elapsed.`
: `Valid ${breakSide} break found, but the configured ${gate.reason} limit has been reached.`);
return session;
}
session.consumedBreaks[breakSide] = true;
const entryLevels = session.levels[entrySide];
const reference = bars[entrySide].close;
const isReentry = session.reentryEligible;
const alreadyAboveHigh = reference >= entryLevels.highPaise;
const offset = session.market === 'GOLDM' ? DEFAULTS.goldmAlreadyAboveHighOffsetPaise : DEFAULTS.niftyAlreadyAboveHighOffsetPaise;
const strongGreen = isStrongGreen(bars[entrySide]);
const isLateReentry = isReentry && reference >= entryLevels.targetsPaise[0];
const volumeExpansion = hasVolumeExpansion(bars[entrySide], context.history || {}, entrySide);
const continuationConfirmed = !isReentry || !session.reentryCandleFilter || (strongGreen && (!isLateReentry || volumeExpansion));
const nextReentryLevel = alreadyAboveHigh ? reentryLevelForCandle(entryLevels, bars[entrySide], Boolean(session.reentryCandleFilter)) : entryLevels.highPaise;
const waitForHighRetest = isReentry && alreadyAboveHigh && (!continuationConfirmed || !nextReentryLevel);
const rawTrigger = isReentry ? (alreadyAboveHigh && nextReentryLevel ? nextReentryLevel : entryLevels.highPaise) : (alreadyAboveHigh ? reference + offset : entryLevels.highPaise);
const triggerPaise = riskManager.ceilTick(rawTrigger, session.risk.tickSizePaise);
const limitPaise = riskManager.ceilTick(triggerPaise + session.stopLimitOffsetPaise, session.risk.tickSizePaise);
const history = context.history || { CE: [], PE: [] };
const protection = protectiveStop(session, history, entrySide, triggerPaise, session.risk.quantity);
const stopPaise = protection.stopPaise;
const plan = targetPlan(session, entrySide, triggerPaise);
const rr = rewardRisk(session, entrySide, triggerPaise, stopPaise, session.risk.quantity, plan.effectiveTargetsPaise);
const entryReason = waitForHighRetest
? `Re-entry is above ${entrySide} High without ${isLateReentry ? 'strong-candle and volume' : 'strong-green-candle'} confirmation; wait for a completed close below High, then a fresh High reclaim`
: alreadyAboveHigh && continuationConfirmed
? (isReentry ? `${session.reentryCandleFilter ? 'Strong green re-entry continuation' : 'Breakout re-entry pre-armed'}; wait for configured level ${priceText(nextReentryLevel)}` : `Already above High; wait for current premium + ${session.market === 'GOLDM' ? '₹20.00' : '₹5.00'}`)
: `${entrySide} configured High retest/continuation`;
session.pending = { timestamp: ts, breakSide, entrySide, triggerPaise, limitPaise, stopPaise, entryReferencePaise: reference, entryReason, isReentry, waitingForHighRetest: waitForHighRetest, highRetestObserved: false, history: { CE: [...(history.CE || [])], PE: [...(history.PE || [])] } };
session.state = 'WAITING_FOR_TRIGGER';
const breakDistancePaise = session.levels[breakSide].lowPaise - bars[breakSide].high;
const eventType = isReentry ? 'REENTRY_SIGNAL' : 'SIGNAL';
const reentryRule = isReentry ? ` Re-entry check: ${breakSide} is still fully below its configured Low. ${entryReason}.` : '';
addEvent(session, ts, eventType, `${breakSide} candle (including its wick) is fully below its configured Low by more than ₹${(session.minimumBreakBelowLowPaise / 100).toFixed(2)}; this confirms the opposite-leg setup. Opening candles and deeper breaks qualify without another breakdown. ${entrySide} trigger ${priceText(triggerPaise)}, limit ${priceText(limitPaise)}; awaiting further movement.${reentryRule} Entry is not rejected for estimated trade/day risk, low reward/risk or exhausted targets; a wider structural/volatility stop is set after fill.`, { breakSide, entrySide, triggerPaise, limitPaise, breakDistancePaise, entryReason: session.pending.entryReason, isReentry, orderReady: !waitForHighRetest, waitingForHighRetest: waitForHighRetest, stopPaise, originalTargetsPaise: plan.originalTargetsPaise, effectiveTargetsPaise: plan.effectiveTargetsPaise, lots: session.risk.requestedLots, quantity: session.risk.quantity, estimatedRiskInr: protection.estimatedRiskInr, netRewardRisk: rr.ratio });
return session;
}

function evaluateOppositeLegTick({ positionSide, oppositeLastPaise, lowPaise, thresholdPaise = DEFAULTS.oppositeRecoveryPaise }) {
if (!['CE', 'PE'].includes(positionSide) || !Number.isSafeInteger(oppositeLastPaise) || !Number.isSafeInteger(lowPaise)) return { exit: false, reason: 'INSUFFICIENT_DATA' };
const exitThresholdPaise = lowPaise + thresholdPaise;
return oppositeLastPaise >= exitThresholdPaise ? { exit: true, reason: 'OPPOSITE_LEG_RECOVERY', thresholdPaise: exitThresholdPaise } : { exit: false, reason: 'OPPOSITE_LEG_WITHIN_RULE', thresholdPaise: exitThresholdPaise };
}

module.exports = { STRATEGY_VERSION, DEFAULTS, validateLevels, normalizeCandle, createSession, advance, evaluateOppositeLegTick, targetPlan, structureStop, protectiveStop, rewardRisk, isFullyBelowLow, isStrongGreen, hasVolumeExpansion, isReentryCutoffReached };

function targetTrailStop(stop, entry, targets, hits, pct, tick) {
  if (!hits || hits > targets.length) return stop;
  const rawPct = pct === '' || pct == null ? DEFAULTS.firstTargetProtectPct : Number(pct);
  const percent = Math.max(0, Math.min(100, Number.isFinite(rawPct) ? rawPct : DEFAULTS.firstTargetProtectPct));
  const level = hits === 1 ? Math.round(entry + (targets[0] - entry) * percent / 100) : targets[hits - 2];
  return Math.max(stop, riskManager.floorTick(level, tick));
}
module.exports.targetTrailStop = targetTrailStop;
module.exports.canStartNewEntry = canStartNewEntry;
