const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const tradeRisk = require('./tradeRisk');
const mongoStore = require('./mongoStore');
const continuationRules = require('./continuationRules');
const { strategyProfile } = require('./strategyProfile');

const storePath = path.join(__dirname, '..', 'data', 'paper-backtests.json');
let runs = [];
try { runs = JSON.parse(fs.readFileSync(storePath, 'utf8')); if (!Array.isArray(runs)) runs = []; } catch {}
function save() {
  if (mongoStore.status().connected) return;
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(storePath, JSON.stringify(runs.slice(0, 100), null, 2));
}

const istTimestamp = (date, time) => new Date(`${date}T${time}+05:30`).getTime();
const entryCutoffTime = underlying => strategyProfile(underlying).entryCutoff;
const entryCutoffLabel = underlying => strategyProfile(underlying).cutoffLabel;
const deepBreakThreshold = underlying => strategyProfile(underlying).deepBreak;
function isEntryCutoffReached(underlying, timestamp = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(timestamp)).split(':').map(Number);
  const currentMinute = parts[0] * 60 + parts[1];
  const [hour, minute] = entryCutoffTime(underlying).split(':').map(Number);
  return currentMinute >= hour * 60 + minute;
}
const parse = candle => ({ timestamp: candle[0], open: candle[1] / 100, high: candle[2] / 100, low: candle[3] / 100, close: candle[4] / 100, volume: candle[5] || 0, openInterest: Number(candle[6]) > 0 ? Number(candle[6]) : null });
const money = value => Math.round(value * 100) / 100;

function crossMarketRiskSignal(indexCandles, timestamp, optionType, minMoveBps, heldOptionCandles, breakoutLevel, peersRequired = 2) {
  const indexes = Object.fromEntries(Object.entries(indexCandles || {}).map(([name, series]) => [name, new Map((series || []).map(raw => {
    const candle = parse(raw);
    return [candle.timestamp, candle];
  }))]));
  const t0 = timestamp - 10 * 60_000;
  const t1 = timestamp - 5 * 60_000;
  const t2 = timestamp;
  const heldOption = new Map((heldOptionCandles || []).map(raw => {
    const candle = parse(raw);
    return [candle.timestamp, candle];
  }));
  const optionBefore = heldOption.get(t1);
  const optionNow = heldOption.get(t2);
  const breakoutFailed = Boolean(optionBefore && optionNow && optionBefore.close < breakoutLevel && optionNow.close < breakoutLevel);
  const nifty = [indexes.NIFTY?.get(t0), indexes.NIFTY?.get(t1), indexes.NIFTY?.get(t2)];
  if (nifty.some(item => !item)) return { confirmed: false, reason: 'NIFTY index candle alignment is incomplete.' };
  const bullishPosition = optionType === 'CE';
  const adverseCandle = candle => bullishPosition ? candle.close < candle.open : candle.close > candle.open;
  const structureFailed = bullishPosition
    ? nifty[1].close < nifty[0].low && nifty[2].close < nifty[0].low
    : nifty[1].close > nifty[0].high && nifty[2].close > nifty[0].high;
  const niftyMoveBps = Math.abs((nifty[2].close - nifty[0].close) / nifty[0].close) * 10000;
  const niftyMoveAdverse = bullishPosition ? nifty[2].close < nifty[0].close : nifty[2].close > nifty[0].close;
  const peerNames = ['BANKNIFTY', 'SENSEX', 'FINNIFTY'];
  const adversePeers = peerNames.filter(name => {
    const bars = [indexes[name]?.get(t0), indexes[name]?.get(t1), indexes[name]?.get(t2)];
    if (bars.some(item => !item)) return false;
    const netAdverse = bullishPosition ? bars[2].close < bars[0].close : bars[2].close > bars[0].close;
    return adverseCandle(bars[1]) && adverseCandle(bars[2]) && netAdverse;
  });
  return {
    confirmed: breakoutFailed && structureFailed && niftyMoveAdverse && niftyMoveBps >= minMoveBps && adversePeers.length >= peersRequired,
    breakoutFailed,
    structureFailed,
    niftyMoveBps: money(niftyMoveBps),
    adversePeers,
    peersRequired,
    reason: !breakoutFailed ? 'The held option has not closed below its breakout level twice; the setup has not confirmed a failed reclaim.'
      : !structureFailed ? 'NIFTY has not closed twice beyond its prior two-bar swing level.'
      : !niftyMoveAdverse || niftyMoveBps < minMoveBps ? `NIFTY adverse move ${niftyMoveBps.toFixed(1)} bps is below the ${minMoveBps} bps study threshold.`
        : `${adversePeers.length}/${peerNames.length} peer indices confirm; ${peersRequired} are required.`
  };
}

function pnlSummary(run) {
  let cumulative = 0;
  let peak = 0;
  let maxDrawdown = 0;
  for (const trade of run.trades || []) {
    cumulative = money(cumulative + Number(trade.grossPnl || 0));
    peak = Math.max(peak, cumulative);
    maxDrawdown = Math.max(maxDrawdown, peak - cumulative);
  }
  return { grossPnl: Number(run.grossPnl || 0), trades: (run.trades || []).length, maxDrawdown: money(maxDrawdown), earlyExits: (run.events || []).filter(event => event.type === 'CROSS_MARKET_EARLY_EXIT').length };
}

function validate(input) {
  const date = String(input.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) throw new Error('Choose a valid backtest date.');
  const underlying = String(input.underlying || 'NIFTY').toUpperCase();
  if (!['NIFTY', 'GOLDM'].includes(underlying)) throw new Error('Choose NIFTY or GOLDM.');
  const expiry = String(input.expiry || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry) || Number.isNaN(Date.parse(`${expiry}T00:00:00Z`))) throw new Error('Choose the option contract expiry.');
  const strike = Number(input.strike);
  const lots = Number(input.lots);
  const lotSize = Number(input.lotSize);
  const high = Number(input.high);
  const low = Number(input.low);
  const takeProfit = input.takeProfit == null || input.takeProfit === '' ? null : Number(input.takeProfit);
  const targets = Array.isArray(input.targets) ? input.targets.map(value => value === '' || value == null ? Number.NaN : Number(value)) : [];
  if (targets.length === 7 && !Number.isFinite(targets[6])) targets.pop();
  const enteredPrices = [high, low, ...targets, takeProfit].filter(value => Number.isFinite(value));
  if (enteredPrices.some(value => Math.abs(value * 100 - Math.round(value * 100)) > 1e-6)) throw new Error('Option prices may have up to 2 decimal places.');
  if (!(strike > 0 && Number.isInteger(lots) && lots > 0 && Number.isInteger(lotSize) && lotSize > 0 && high > 0 && low > 0 && low < high)) throw new Error('Strike, lots, lot size, High and Low must be positive; lot values must be whole numbers and Low must be below High.');
  if (takeProfit != null && (!Number.isFinite(takeProfit) || takeProfit <= high)) throw new Error('Separate take-profit price must be greater than High.');
  if (targets.length < 6 || targets.length > 7 || targets.some((value, index) => !Number.isFinite(value) || value <= high || (index > 0 && value <= targets[index - 1]))) throw new Error('Enter six rising targets T1–T6 above High; T7 is optional and must be above T6.');
  if (input.expiry && !/^\d{4}-\d{2}-\d{2}$/.test(input.expiry)) throw new Error('Choose a valid expiry.');
  return { date, underlying, expiry, strike, lots, lotSize, high, low, targets, takeProfit, lateEntryOffset: strategyProfile(underlying).entryOffset, checkpointOnly: true };
}

function volatilityBuffer(candles, index, tickSize = 0.05) {
  if (!Array.isArray(candles) || index < 0 || !candles[index]) return Math.max(Number(tickSize) * 2, 0.01);
  const lookback = Math.max(0, index - 14);
  let trTotal = 0; let trCount = 0;
  for (let j = lookback; j <= index; j += 1) {
    const sample = candles[j]; const previous = j > 0 ? candles[j - 1] : null;
    if (!sample || sample.volume <= 0) continue;
    trTotal += Math.max(sample.high - sample.low, previous ? Math.abs(sample.high - previous.close) : 0, previous ? Math.abs(sample.low - previous.close) : 0);
    trCount += 1;
  }
  const atr = trCount ? trTotal / trCount : 0;
  return Math.max(Number(tickSize) * 2, atr * 0.2);
}

// Shared by paper replay and live managers so a swing trail has identical
// candle confirmation, pivot, and volatility-buffer rules in every market.
function structureTrailCandidate(candles, index, { afterCandleTime = -1, entryPrice = 0, existingStop = 0, tickSize = 0.05 } = {}) {
  if (!Array.isArray(candles) || index < 2) return null;
  const older = candles[index - 2];
  const pivot = candles[index - 1];
  const current = candles[index];
  if (!older || !pivot || !current || pivot.time <= afterCandleTime || pivot.low > older.low || pivot.low > current.low) return null;
  const buffer = volatilityBuffer(candles, index, tickSize);
  const stop = money(pivot.low - buffer);
  const nextStop = Math.max(Number(existingStop) || 0, Number(entryPrice) || 0, stop);
  return nextStop > Number(existingStop) ? { stop: nextStop, pivotLow: pivot.low, buffer } : null;
}

function simulateSingleCycle({ ceCandles, peCandles, levels, instruments, finalize = true, realizedDailyPnl = 0, vwapCeCandles = ceCandles, vwapPeCandles = peCandles, initializeOnly = false, indexCandles = {}, riskOverlay = null }) {
  const ce = new Map(ceCandles.map(item => { const row = parse(item); return [row.timestamp, row]; }));
  const pe = new Map(peCandles.map(item => { const row = parse(item); return [row.timestamp, row]; }));
  const times = [...ce.keys()].filter(timestamp => pe.has(timestamp)).sort((a, b) => a - b);
  if (!times.length) throw new Error('SAHI returned no matching 5-minute candles for both option legs on that date.');
  const entryCutoff = istTimestamp(levels.date, entryCutoffTime(levels.underlying));
  const mayConfirmEntry = timestamp => entryCutoff == null || timestamp + 5 * 60_000 < entryCutoff;
  const mayTriggerEntry = timestamp => entryCutoff == null || timestamp < entryCutoff;
  const fullCe = new Map(vwapCeCandles.map(item => { const row = parse(item); return [row.timestamp, row]; }));
  const fullPe = new Map(vwapPeCandles.map(item => { const row = parse(item); return [row.timestamp, row]; }));
  const sessionTimes = [...fullCe.keys()].filter(timestamp => fullPe.has(timestamp)).sort((a, b) => a - b);
  const events = [];
  const multiplier = Number(levels.priceMultiplier ?? instruments.priceMultiplier ?? 1);
  if (!Number.isFinite(multiplier) || multiplier <= 0) throw new Error('The selected SAHI contract has no valid price multiplier; P&L cannot be calculated safely.');
  const result = { id: crypto.randomUUID(), mode: 'PAPER_BACKTEST', date: levels.date, underlying: levels.underlying || 'NIFTY', strike: levels.strike, expiry: levels.expiry, candleSize: '5m', levels: { high: levels.high, low: levels.low, targets: levels.targets, takeProfit: levels.takeProfit ?? null }, lotSize: levels.lotSize, priceMultiplier: multiplier, lateEntryOffset: levels.lateEntryOffset ?? strategyProfile(levels.underlying).entryOffset, requestedLots: levels.lots, requestedQty: levels.lotSize * levels.lots, ce: instruments.ce.symbol, pe: instruments.pe.symbol, status: 'NO_TRADE', entry: null, exit: null, trades: [], grossPnl: 0, events, candleCount: times.length, createdAt: Date.now(), fillModel: 'OHLC candles; per-trade loss stop is intrabar and stop-first on ambiguous candles; stop fills reserve the ₹0.50 SL-LMT gap; a target rejection exits at the completed 5-minute close; accepted target protection applies to later candles; accepted T2+ trails below confirmed 5-minute swing lows and exits on candle close; separate fixed take-profit exits when reached; contract price multiplier applied; no brokerage or taxes.' };
  const isGoldm = String(levels.underlying || 'NIFTY').toUpperCase() === 'GOLDM';
  const goldmT5EntryBlocked = price => isGoldm && Number(price) >= Number(levels.targets[4]);
  if (initializeOnly) return result;

  let breakSide = null;
  let signalIndex = -1;
  let earlyDeepBreak = false;
  const deepThreshold = deepBreakThreshold(levels.underlying);
  for (let i = 0; i < times.length; i += 1) {
    const t = times[i];
    if (!mayConfirmEntry(t)) break;
    const ceBar = ce.get(t); const peBar = pe.get(t);
    const ceDeepBreak = ceBar.volume > 0 && ceBar.close <= levels.low - deepThreshold;
    const peDeepBreak = peBar.volume > 0 && peBar.close <= levels.low - deepThreshold;
    const ceBreak = ceBar.volume > 0 && ceBar.high < levels.low;
    const peBreak = peBar.volume > 0 && peBar.high < levels.low;
    if ((ceDeepBreak || ceBreak) && (peDeepBreak || peBreak)) {
      result.status = 'AMBIGUOUS_SIGNAL';
      const bothDeep = ceDeepBreak && peDeepBreak;
      events.push({ timestamp: t, type: 'SKIP', message: bothDeep ? `Both ${levels.underlying || 'NIFTY'} option candles closed at least ₹${deepThreshold.toFixed(2)} below Low ₹${levels.low.toFixed(2)} in the same 5-minute bar; direction is ambiguous.` : 'Both CE and PE produced a qualifying full-range or deep-close break in the same 5-minute bar; direction is ambiguous.' });
      return result;
    }
    if (ceDeepBreak || peDeepBreak) {
      breakSide = ceDeepBreak ? 'CE' : 'PE'; signalIndex = i; earlyDeepBreak = true; break;
    }
    // Require the entire candle range, including its wick, to sit below Low.
    if (ceBreak || peBreak) { breakSide = ceBreak ? 'CE' : 'PE'; signalIndex = i; break; }
  }
  if (!breakSide) {
    events.push({ type: 'INFO', message: 'No completed CE or PE candle had its entire high-to-low range below Low.' });
    return result;
  }

  const entrySide = breakSide === 'CE' ? 'PE' : 'CE';
  const entrySeries = entrySide === 'CE' ? ce : pe;
  const reversalSeries = breakSide === 'CE' ? ce : pe;
  const instrument = entrySide === 'CE' ? instruments.ce : instruments.pe;
  const signalTime = times[signalIndex];
  const signalClose = entrySeries.get(signalTime);
  const alreadyAboveHigh = signalClose.close > levels.high;
  let entryIndex = signalIndex;
  let manageFromIndex = signalIndex + 1;
  let entryPrice = null;
  let lateEntry = false;
  let startingStop = levels.low;
  let startingTargetIndex = 0;
  let invalidationIndex = -1;
  if (alreadyAboveHigh) {
    const signalBreakBar = reversalSeries.get(signalTime);
    if (!signalBreakBar || signalBreakBar.volume <= 0 || signalBreakBar.close >= levels.low) {
      result.status = 'SIGNAL_INVALIDATED';
      events.push({ timestamp: signalTime, type: 'SIGNAL_INVALIDATED', message: `The completed ${breakSide} candle closed at or above Low ₹${levels.low.toFixed(2)} through the confirmation candle. The already-above-High ${entrySide} entry was rejected.` });
      return result;
    }
    entryPrice = money(signalClose.close + result.lateEntryOffset);
    lateEntry = true;
    events.push({ timestamp: signalTime, type: earlyDeepBreak ? 'EARLY_DEEP_BREAK_SIGNAL' : 'SIGNAL', breakSide, entrySide, message: earlyDeepBreak ? `${breakSide} completed 5-minute candle closed at least ₹${deepThreshold.toFixed(2)} below Low ₹${levels.low.toFixed(2)} (close ₹${reversalSeries.get(signalTime).close.toFixed(2)}). The ${entrySide} close was above High; OHLC proxy entry is signal-bar close + ₹${result.lateEntryOffset}.` : `${breakSide} full candle range closed below Low. ${entrySide} was above High at confirmation; simulated entry at confirmation LTP + ${result.lateEntryOffset}.` });
  } else {
    events.push({ timestamp: signalTime, type: earlyDeepBreak ? 'EARLY_DEEP_BREAK_SIGNAL' : 'SIGNAL', breakSide, entrySide, message: earlyDeepBreak
      ? `${breakSide} completed 5-minute candle closed at least ₹${deepThreshold.toFixed(2)} below Low ₹${levels.low.toFixed(2)} (close ₹${reversalSeries.get(signalTime).close.toFixed(2)}). The ${entrySide} close was not above High; waiting for a later candle to trigger at High (or open +₹${result.lateEntryOffset} if it gaps above).`
      : `${breakSide} full candle range closed below Low. ${entrySide} was not above High at confirmation; waiting to enter exactly at High.` });
    for (let i = signalIndex + 1; i < times.length && mayTriggerEntry(times[i]); i += 1) {
      const oppositeBar = reversalSeries.get(times[i]);
      if (oppositeBar?.volume > 0 && oppositeBar.close >= levels.low) { invalidationIndex = i; break; }
      const bar = entrySeries.get(times[i]);
      if (bar.volume <= 0 || bar.high < levels.high) continue;
      entryIndex = i;
      manageFromIndex = i;
      entryPrice = money(bar.open > levels.high ? bar.open + result.lateEntryOffset : levels.high);
      lateEntry = bar.open > levels.high;
      break;
    }
    if (invalidationIndex >= 0) {
      result.status = 'SIGNAL_INVALIDATED';
      events.push({ timestamp: times[invalidationIndex], type: 'SIGNAL_INVALIDATED', message: `The opposite signal leg's completed candle closed at or above Low ₹${levels.low.toFixed(2)} before the entry trigger. Intrabar wicks alone do not invalidate the setup.` });
      return result;
    }
    if (entryPrice == null) {
      result.status = 'SIGNAL_NO_ENTRY';
      if (times.some(timestamp => timestamp + 5 * 60_000 >= entryCutoff)) {
        events.push({ timestamp: entryCutoff, type: 'ENTRY_CUTOFF', message: `${levels.underlying || 'NIFTY'} entry trigger was not reached before the ${entryCutoffLabel(levels.underlying)} IST order cutoff. No order was opened.` });
      } else {
        events.push({ type: 'INFO', message: `${entrySide} did not cross High after the confirmed signal.` });
      }
      return result;
    }
  }
  if (goldmT5EntryBlocked(entryPrice)) {
    result.status = 'ENTRY_SKIPPED_T5';
    events.push({ timestamp: times[entryIndex], type: 'GOLDM_ENTRY_BLOCKED_T5', price: entryPrice, target: 5, message: `Proposed GOLDM entry ₹${entryPrice.toFixed(2)} is at/above T5 ₹${Number(levels.targets[4]).toFixed(2)}. No trade was opened; GOLDM entries are skipped once T5 has already been reached.` });
    return result;
  }
  const qty = levels.lotSize;
  const pnlScale = qty * multiplier;
  let continuationSearchReason = 'No later completed candle reclaimed the rejected target.';
  const sessionEntryBars = sessionTimes.map(timestamp => (entrySide === 'CE' ? fullCe : fullPe).get(timestamp));
  const sessionOppositeBars = sessionTimes.map(timestamp => (entrySide === 'CE' ? fullPe : fullCe).get(timestamp));
  const sessionIndexByTime = new Map(sessionTimes.map((timestamp, index) => [timestamp, index]));
  const findContinuation = (fromIndex, minTargetIndex, stopOverride = null, targetReclaim = false) => {
    for (let i = fromIndex; i < times.length; i += 1) {
      if (!mayConfirmEntry(times[i])) break;
      const oppositeBar = reversalSeries.get(times[i]);
      if (oppositeBar?.volume > 0 && oppositeBar.close >= levels.low) {
        continuationSearchReason = `The opposite leg's completed candle closed at or above Low ₹${levels.low.toFixed(2)} before a valid reclaim.`;
        return null;
      }
      const bar = entrySeries.get(times[i]);
      if (!bar || bar.volume <= 0) continue;
      const confirmation = continuationRules.assessContinuation({
        candles: sessionEntryBars, oppositeCandles: sessionOppositeBars, entrySide, index: sessionIndexByTime.get(times[i]), oppositeBar, low: levels.low,
        reference: levels.targets[minTargetIndex], targets: levels.targets,
        entryOffset: result.lateEntryOffset, tickSize: instruments.tickSize || 0.05,
        fixedStop: stopOverride, targetReclaim,
        maxRiskInr: tradeRisk.marketRiskLimits()[String(levels.underlying || 'NIFTY').toUpperCase() === 'GOLDM' ? 'GOLDM' : 'NIFTY'],
        quantity: levels.lotSize * levels.lots, multiplier
      });
      if (!confirmation.ok) { continuationSearchReason = confirmation.reason; continue; }
      if (goldmT5EntryBlocked(confirmation.price)) {
        continuationSearchReason = `The proposed GOLDM entry ₹${confirmation.price.toFixed(2)} is at/above T5 ₹${Number(levels.targets[4]).toFixed(2)}; GOLDM entries are skipped once T5 is reached.`;
        return null;
      }
      const crossedTargetIndex = confirmation.targetIndex - 1;
      return { index: i, price: confirmation.price, stop: confirmation.stop, targetIndex: confirmation.targetIndex, crossedTargetIndex, candleConfirmedTargetIndex: crossedTargetIndex, indicators: confirmation };
    }
    return null;
  };

  // A closed trade does not invalidate a still-active breakout. If the
  // original signal leg remains entirely below Low and the buy leg reaches
  // High again, allow another independently risk-checked entry. This may
  // repeat without a fixed count until the signal leg recovers to Low.
  const findBreakReentry = fromIndex => {
    let signalStillValid = false;
    let signalReason = 'The entry option has not made another confirmed High breakout.';
    for (let i = fromIndex; i < times.length; i += 1) {
      const timestamp = times[i];
      if (!mayTriggerEntry(timestamp)) break;
      const breakBar = reversalSeries.get(timestamp);
      const entryBar = entrySeries.get(timestamp);
      if (!breakBar || !entryBar || breakBar.volume <= 0 || entryBar.volume <= 0) continue;
      if (breakBar.close >= levels.low) {
        return { candidate: null, signalStillValid: false, reason: 'The original signal leg closed a completed candle at or above Low.' };
      }
      signalStillValid = true;
      if (entryBar.high < levels.high) continue;
      const price = money(entryBar.close > levels.high
        ? entryBar.close + result.lateEntryOffset
        : entryBar.open > levels.high
          ? entryBar.open + result.lateEntryOffset
          : levels.high);
      if (goldmT5EntryBlocked(price)) {
        return { candidate: null, signalStillValid: true, reason: `The proposed GOLDM re-entry ₹${price.toFixed(2)} is at/above T5 ₹${Number(levels.targets[4]).toFixed(2)}; no GOLDM entry is taken after T5 is reached.` };
      }
      const targetIndex = levels.targets.findIndex(target => target > price);
      if (targetIndex < 0) {
        return { candidate: null, signalStillValid: true, reason: 'The entry price left no configured target ahead.' };
      }
      const confirmation = continuationRules.assessContinuation({ candles: sessionEntryBars, oppositeCandles: sessionOppositeBars, entrySide, index: sessionIndexByTime.get(timestamp), oppositeBar: breakBar, low: levels.low, reference: levels.high, targets: levels.targets, entryOffset: Math.max(0, price - entryBar.close), tickSize: instruments.tickSize || 0.05, fixedStop: levels.low });
      if (!confirmation.ok) { signalReason = confirmation.reason; continue; }
      if (goldmT5EntryBlocked(confirmation.price)) {
        return { candidate: null, signalStillValid: true, reason: `The confirmed GOLDM re-entry ₹${confirmation.price.toFixed(2)} is at/above T5 ₹${Number(levels.targets[4]).toFixed(2)}; no GOLDM entry is taken after T5 is reached.` };
      }
      return { candidate: { index: i, price: confirmation.price, stop: confirmation.stop, targetIndex: confirmation.targetIndex, indicators: confirmation }, signalStillValid: true, reason: null };
    }
    return { candidate: null, signalStillValid, reason: signalStillValid ? signalReason : 'No active breakout remains.' };
  };

  let continuationEntries = 0;
  if (entryPrice >= levels.targets[0]) {
    const nextTargetIndex = levels.targets.findIndex(target => Number(target) > entryPrice);
    const takeProfitAhead = Number(levels.takeProfit) > entryPrice;
    if (Number(levels.takeProfit) > 0 && entryPrice >= Number(levels.takeProfit)) {
      result.status = 'ENTRY_SKIPPED_TP_PASSED';
      events.push({ timestamp: times[entryIndex], type: 'ENTRY_SKIPPED_TP_PASSED', price: entryPrice, message: `The projected entry ₹${entryPrice.toFixed(2)} has already reached the separate fixed TP ₹${Number(levels.takeProfit).toFixed(2)}. No order was opened above its planned exit.` });
      return result;
    }
    if (nextTargetIndex < 0 && !takeProfitAhead) {
      result.status = 'ENTRY_SKIPPED_NO_TARGET_ROOM';
      events.push({ timestamp: times[entryIndex], type: 'ENTRY_SKIPPED_NO_TARGET_ROOM', price: entryPrice, message: `The qualifying entry ₹${entryPrice.toFixed(2)} is already at or above every configured target, with no separate fixed take-profit above it. No trade was opened because the plan has no profit objective remaining.` });
      return result;
    }
    startingTargetIndex = nextTargetIndex < 0 ? levels.targets.length : nextTargetIndex;
    const tickSize = Number(instruments.tickSize) > 0 ? Number(instruments.tickSize) : 0.05;
    startingStop = Math.max(startingStop, money(entryPrice - tickSize));
    const nextObjective = startingTargetIndex < levels.targets.length ? `T${startingTargetIndex + 1} ₹${Number(levels.targets[startingTargetIndex]).toFixed(2)}` : `fixed TP ₹${Number(levels.takeProfit).toFixed(2)}`;
    events.push({ timestamp: times[entryIndex], type: 'LATE_ENTRY_ACCEPTED', price: entryPrice, target: startingTargetIndex + 1, stop: startingStop, message: `Entry accepted at ₹${entryPrice.toFixed(2)}: the signal candle closed above High and the ${breakSide} break leg remained fully below Low ₹${levels.low.toFixed(2)}. Targets already at/below entry are treated as consumed; next objective ${nextObjective}. Initial protection is set one tick below entry, then normal risk, target, trail, reversal, and daily-loss rules apply.` });
  }
  if (Number(levels.takeProfit) > 0 && entryPrice >= Number(levels.takeProfit)) {
    result.status = 'ENTRY_SKIPPED_TP_PASSED';
    events.push({ timestamp: times[entryIndex], type: 'ENTRY_SKIPPED_TP_PASSED', price: entryPrice, message: `The projected entry ₹${entryPrice.toFixed(2)} has already reached the separate fixed TP ₹${Number(levels.takeProfit).toFixed(2)}. No order was opened above its planned exit.` });
    return result;
  }

  let cumulativePnl = 0;
  let current = { entryIndex, manageFromIndex, entryPrice, stop: startingStop, targetIndex: startingTargetIndex, lateEntry, continuation: continuationEntries > 0 };
  let lastLeg = null;
  result.trades = [];
  while (current) {
    const dailyLossLimit = Number(process.env.MAX_DAILY_LOSS_INR || 2000);
    const dailyRiskBudget = dailyLossLimit + Number(realizedDailyPnl || 0) + cumulativePnl;
    if (dailyRiskBudget <= 0) {
      events.push({ timestamp: times[current.entryIndex], type: 'FRESH_SIGNAL_BLOCKED_DAILY_RISK', message: `Signal remains valid, but new entry paused: realized replay P&L ₹${money(Number(realizedDailyPnl || 0) + cumulativePnl).toFixed(2)} has used the ₹${dailyLossLimit.toFixed(2)} daily-loss threshold.` });
      break;
    }
    let remainingLots = levels.lots;
    const perTradeLimit = tradeRisk.marketRiskLimits()[String(levels.underlying || 'NIFTY').toUpperCase() === 'GOLDM' ? 'GOLDM' : 'NIFTY'];
    const requestedStop = current.stop;
    const strategyRiskPlan = tradeRisk.estimateStopRisk({ entryPrice: current.entryPrice, referenceStop: requestedStop, quantity: levels.lotSize * levels.lots, multiplier, tickSize: instruments.tickSize || 0.05, exitBufferPrice: 0.5 });
    if (!strategyRiskPlan) {
      events.push({ timestamp: times[current.entryIndex], type: 'ENTRY_PROTECTION_INVALID', message: `Entry at ₹${current.entryPrice.toFixed(2)} has no valid initial stop below it (planned stop ₹${requestedStop.toFixed(2)}). No simulated entry was opened.` });
      break;
    }
    const availableTradeRisk = Math.min(perTradeLimit, dailyRiskBudget);
    const riskPlan = tradeRisk.limitStopAtRisk({ entryPrice: current.entryPrice, referenceStop: requestedStop, quantity: levels.lotSize * levels.lots, multiplier, maxLoss: availableTradeRisk, tickSize: instruments.tickSize || 0.05, exitBufferPrice: 0.5 });
    if (!riskPlan) {
      events.push({ timestamp: times[current.entryIndex], type: 'ENTRY_PROTECTION_INVALID', message: `Entry at ₹${current.entryPrice.toFixed(2)} has no valid protective stop below it. No simulated entry was opened.` });
      break;
    }
    if (!riskPlan.thresholdMet) {
      events.push({ timestamp: times[current.entryIndex], type: 'FRESH_SIGNAL_BLOCKED_DAILY_RISK', message: `No new simulated entry: only ₹${dailyRiskBudget.toFixed(2)} of the daily risk budget remains, below the minimum protected risk of ₹${riskPlan.estimatedRisk.toFixed(2)} for ${levels.lots} lot(s). Existing per-trade stop protection remains unchanged.` });
      break;
    }
    current = { ...current, stop: riskPlan.stop };
    let stop = current.stop;
    let highestTarget = current.targetIndex - 1;
    let highestConfirmedTarget = current.targetIndex - 1;
    let highestTouchedTarget = current.targetIndex - 1;
    let breakevenArmed = current.entryPrice >= levels.targets[0];
    let structureTrail = false;
    let t2ConfirmedAt = current.targetIndex >= 2 ? current.entryIndex : -1;
    let lastBookedTarget = -1;
    let realized = 0;
    let closed = false;
    const trade = { entry: { timestamp: times[current.entryIndex], price: current.entryPrice, stop, targetStart: highestTarget + 1, continuation: current.continuation }, exit: null, grossPnl: 0 };
    result.trades.push(trade);
    if (!result.entry) {
      result.entry = { timestamp: times[current.entryIndex], side: 'BUY', optionType: entrySide, symbol: instrument.symbol, price: current.entryPrice, lots: levels.lots, quantity: levels.lotSize * levels.lots, lateEntry: current.lateEntry, initialStop: stop };
    }
    const entryType = current.sameSignalReentry ? 'BREAK_REENTRY_ENTRY' : current.continuation ? 'CONTINUATION_ENTRY' : 'ENTRY';
    const entryLabel = current.sameSignalReentry ? 'Same-signal re-entry paper BUY' : current.continuation ? 'Continuation paper BUY' : 'Paper BUY';
    events.push({ timestamp: times[current.entryIndex], type: entryType, price: current.entryPrice, lots: levels.lots, quantity: levels.lotSize * levels.lots, message: `${entryLabel} ${entrySide} at ₹${current.entryPrice.toFixed(2)}; stop ₹${stop.toFixed(2)}.` });
    const initialRisk = money(riskPlan.estimatedRisk);
    const riskSettingName = String(levels.underlying || 'NIFTY').toUpperCase() === 'GOLDM' ? 'MAX_TRADE_RISK_GOLDM_INR' : 'MAX_TRADE_RISK_NIFTY_INR';
    const capAdjusted = riskPlan.adjusted;
    events.push({ timestamp: times[current.entryIndex], type: 'TRADE_RISK_ESTIMATE', price: current.entryPrice, stop, strategyStop: strategyRiskPlan.stop, risk: initialRisk, strategyRisk: money(strategyRiskPlan.estimatedRisk), threshold: perTradeLimit, message: !riskPlan.thresholdMet
      ? `Entry is open. The strategy stop ₹${strategyRiskPlan.stop.toFixed(2)} exceeded the configured ₹${perTradeLimit.toFixed(2)} ${riskSettingName} cap. The nearest valid active stop is ₹${stop.toFixed(2)}, but its estimated loss including the ₹0.50 stop-limit gap is still ₹${initialRisk.toFixed(2)}; this lot size cannot meet the configured cap. Gaps or slippage can increase realized loss further.`
      : capAdjusted
        ? `Entry is open. The strategy stop is ₹${strategyRiskPlan.stop.toFixed(2)}, with estimated loss ₹${money(strategyRiskPlan.estimatedRisk).toFixed(2)}. After entry, the ₹${perTradeLimit.toFixed(2)} ${riskSettingName} loss cap sets the active protective stop at ₹${stop.toFixed(2)} (estimated loss ₹${initialRisk.toFixed(2)}, including the ₹0.50 stop-limit gap).`
        : `Entry is open. The strategy stop ₹${strategyRiskPlan.stop.toFixed(2)} fits within the ₹${perTradeLimit.toFixed(2)} ${riskSettingName} loss cap. The active protective stop remains at ₹${stop.toFixed(2)}; estimated loss including the ₹0.50 stop-limit gap is ₹${initialRisk.toFixed(2)}.` });
    let exitIndex = -1;
    for (let i = current.manageFromIndex; i < times.length && !closed; i += 1) {
      const timestamp = times[i]; const bar = entrySeries.get(timestamp);
      if (bar.volume <= 0) continue;
      const stopHit = structureTrail ? bar.close <= stop : bar.open <= stop || bar.low <= stop;
      if (stopHit) {
        const fill = structureTrail ? money(bar.close) : money(bar.open < stop ? bar.open : Math.max(0.01, stop - 0.5));
        const pnl = money((fill - current.entryPrice) * remainingLots * pnlScale);
        realized += pnl;
        const riskCapExit = riskPlan.adjusted && !breakevenArmed && !structureTrail;
        const reason = structureTrail ? 'STRUCTURE_TRAIL' : breakevenArmed ? 'BREAKEVEN_STOP' : riskCapExit ? 'PER_TRADE_RISK_CAP' : 'INITIAL_STOP';
        events.push({ timestamp, type: riskCapExit ? 'PER_TRADE_RISK_EXIT' : reason === 'INITIAL_STOP' ? 'STOP_EXIT' : 'TRAIL_EXIT', price: fill, lots: remainingLots, quantity: remainingLots * qty, pnl, message: riskCapExit ? `The post-entry ${riskSettingName} protective stop was hit at ₹${fill.toFixed(2)} (configured cap ₹${perTradeLimit.toFixed(2)}; gaps or slippage can change the realized loss).` : reason === 'INITIAL_STOP' ? `Initial hard stop hit at ₹${fill.toFixed(2)}.` : reason === 'BREAKEVEN_STOP' ? `Breakeven protection at ₹${stop.toFixed(2)} was hit after a target touch.` : `Completed candle closed at ₹${fill.toFixed(2)} below the confirmed swing trail ₹${stop.toFixed(2)}; exited at candle close.` });
        remainingLots = 0; trade.exit = { timestamp, price: fill, reason }; exitIndex = i; closed = true; break;
      }
      const reversalBar = reversalSeries.get(timestamp);
      if (reversalBar?.volume > 0 && reversalBar.high >= levels.low) {
        const fill = money(bar.close);
        const pnl = money((fill - current.entryPrice) * remainingLots * pnlScale);
        realized += pnl;
        events.push({ timestamp, type: 'OPPOSITE_LEG_REVERSAL_EXIT', price: fill, lots: remainingLots, quantity: remainingLots * qty, pnl, message: `The opposite signal leg recovered to Low ₹${levels.low.toFixed(2)}; exited the remaining position at the held option's 5-minute close ₹${fill.toFixed(2)} (bar-close estimate; intrabar execution order is unavailable in historical OHLC data).` });
        remainingLots = 0; trade.exit = { timestamp, price: fill, reason: 'OPPOSITE_LEG_REVERSAL' }; exitIndex = i; closed = true; break;
      }
      if (riskOverlay && levels.underlying === 'NIFTY') {
        const signal = crossMarketRiskSignal(indexCandles, timestamp, entrySide, Number(riskOverlay.minMoveBps), entrySide === 'CE' ? ceCandles : peCandles, Number(levels.high), Number(riskOverlay.peersRequired) || 2);
        const markedLoss = Math.max(0, -((bar.close - current.entryPrice) * remainingLots * pnlScale));
        const lossTrigger = Number(riskOverlay.lossThresholdInr);
        if (signal.confirmed && markedLoss >= lossTrigger) {
          const fill = money(bar.close);
          const pnl = money((fill - current.entryPrice) * remainingLots * pnlScale);
          realized += pnl;
          events.push({ timestamp, type: 'CROSS_MARKET_EARLY_EXIT', price: fill, lots: remainingLots, quantity: remainingLots * qty, pnl, niftyMoveBps: signal.niftyMoveBps, confirmingPeers: signal.adversePeers, markedLoss, lossThresholdInr: lossTrigger, message: `Paper-only early exit: the held ${entrySide} option closed below High ₹${Number(levels.high).toFixed(2)} twice without reclaiming it; NIFTY also closed twice beyond its prior two-bar swing level and moved ${signal.niftyMoveBps.toFixed(1)} bps against the position. ${signal.adversePeers.join(', ')} confirmed, and marked loss ₹${markedLoss.toFixed(2)} reached the ₹${lossTrigger.toFixed(2)} study threshold. Estimated exit at option candle close ₹${fill.toFixed(2)}. The original hard stop remains the last-resort protection.` });
          remainingLots = 0; trade.exit = { timestamp, price: fill, reason: 'CROSS_MARKET_EARLY_EXIT' }; exitIndex = i; closed = true; break;
        }
      }
      if (Number(levels.takeProfit) > 0 && bar.high >= Number(levels.takeProfit)) {
        const fill = money(Number(levels.takeProfit));
        const pnl = money((fill - current.entryPrice) * remainingLots * pnlScale);
        realized += pnl;
        events.push({ timestamp, type: 'FIXED_TAKE_PROFIT_EXIT', price: fill, lots: remainingLots, quantity: remainingLots * qty, pnl, message: `Separate fixed take-profit at ₹${fill.toFixed(2)} was reached; the remaining position was closed. T1–T${levels.targets.length} remain trail checkpoints.` });
        remainingLots = 0; trade.exit = { timestamp, price: fill, reason: 'FIXED_TAKE_PROFIT' }; exitIndex = i; closed = true; break;
      }
      let targetTouchedThisBar = false;
      let rejectedTargetIndex = -1;
      // Once a target has been candle-close confirmed, it is consumed for this
      // trade. Only the next unconfirmed target can produce a rejection exit;
      // retesting a prior target must not close a still-protected position.
      for (let targetIndex = Math.max(0, current.targetIndex, highestConfirmedTarget + 1); targetIndex < levels.targets.length && bar.high >= levels.targets[targetIndex]; targetIndex += 1) {
        const target = levels.targets[targetIndex];
        targetTouchedThisBar = true;
        highestTouchedTarget = Math.max(highestTouchedTarget, targetIndex);
        if (!levels.checkpointOnly && targetIndex > lastBookedTarget && remainingLots > 1) {
          const pnl = money((target - current.entryPrice) * pnlScale);
          realized += pnl; remainingLots -= 1;
          events.push({ timestamp, type: 'TARGET_BOOK', target: targetIndex + 1, price: target, lots: 1, quantity: qty, pnl, message: `T${targetIndex + 1} limit touched; booked one lot at ₹${target.toFixed(2)} and kept the remaining lots running.` });
        }
        lastBookedTarget = Math.max(lastBookedTarget, targetIndex);
        if (bar.close >= target && targetIndex > highestConfirmedTarget) {
          highestConfirmedTarget = targetIndex;
          highestTarget = Math.max(highestTarget, targetIndex);
          events.push({ timestamp, type: 'TARGET_CONFIRMED', target: targetIndex + 1, price: target, message: `Completed 5-minute candle accepted above T${targetIndex + 1} at ₹${bar.close.toFixed(2)}.` });
          if (targetIndex === 1) t2ConfirmedAt = i;
          if (targetIndex >= 5 && target > stop) {
            stop = target;
            structureTrail = true;
            events.push({ timestamp, type: 'TARGET_TRAIL_ARMED', target: targetIndex + 1, stop, message: `Completed 5-minute candle closed above T${targetIndex + 1} ₹${target.toFixed(2)}. The remaining position stays open; protection is raised to T${targetIndex + 1} and can continue trailing higher.` });
          }
        } else if (bar.close < target && targetIndex === highestTouchedTarget) {
          rejectedTargetIndex = targetIndex;
        }
      }
      if (!closed && rejectedTargetIndex >= 0 && remainingLots > 0) {
        const fill = money(bar.close);
        const pnl = money((fill - current.entryPrice) * remainingLots * pnlScale);
        realized += pnl;
        const rejectedStop = money(bar.low - volatilityBuffer(times.map(time => entrySeries.get(time)), i, instruments.tickSize || 0.05));
        events.push({ timestamp, type: 'TARGET_REJECTION_EXIT', target: rejectedTargetIndex + 1, price: fill, lots: remainingLots, quantity: remainingLots * qty, pnl, message: `Price touched T${rejectedTargetIndex + 1} but the completed 5-minute candle closed below it; exited the remaining position at the candle close ₹${fill.toFixed(2)} instead of trailing on the wick.` });
        remainingLots = 0; trade.exit = { timestamp, price: fill, reason: 'TARGET_REJECTION', targetIndex: rejectedTargetIndex, reentryStop: rejectedStop }; exitIndex = i; closed = true;
      }
      if (targetTouchedThisBar && !breakevenArmed && remainingLots > 0) {
        stop = Math.max(stop, current.entryPrice);
        breakevenArmed = true;
        events.push({ timestamp, type: 'STOP_MOVE', stop, message: `First target touched. Breakeven protection set at ₹${stop.toFixed(2)} for subsequent candles; target wicks do not tighten it further.` });
      }
      if (!closed && remainingLots > 0 && t2ConfirmedAt >= 0) {
        const candles = times.map(time => entrySeries.get(time));
        const candidate = structureTrailCandidate(candles, i, { afterCandleTime: times[t2ConfirmedAt], entryPrice: current.entryPrice, existingStop: stop, tickSize: Number(instruments.tickSize) > 0 ? Number(instruments.tickSize) : 0.05 });
        if (candidate) {
          stop = candidate.stop;
          structureTrail = true;
          events.push({ timestamp, type: 'STOP_MOVE', stop, message: `T2+ strength was confirmed; a two-candle pullback low formed at ₹${candidate.pivotLow.toFixed(2)}. Trail raised to ₹${stop.toFixed(2)} (swing low less a volatility buffer); it exits only on a completed 5-minute close below the trail.` });
        }
      }
    }
    if (finalize && !closed && remainingLots > 0) {
      const lastTime = times[times.length - 1]; const lastBar = entrySeries.get(lastTime);
      const fill = lastBar.close;
      const pnl = money((fill - current.entryPrice) * remainingLots * pnlScale);
      realized += pnl; events.push({ timestamp: lastTime, type: 'SESSION_EXIT', price: fill, lots: remainingLots, quantity: remainingLots * qty, pnl, message: `Session ended; closed remaining paper position at last candle close ₹${fill.toFixed(2)}.` });
      trade.exit = { timestamp: lastTime, price: fill, reason: 'SESSION_END' }; exitIndex = times.length - 1;
    }
    trade.grossPnl = money(realized);
    cumulativePnl += realized;
    lastLeg = { trade, remainingLots, highestTarget, stop, exitIndex };
    result.exit = trade.exit;
    result.remainingLots = remainingLots;
    // After a profitable target/trail exit, permit repeated momentum-based
    // reclaim entries while the original opposite-leg invalidation has not
    // occurred. Every candidate must pass the shared indicator, room, and risk checks.
    const rejectedIndex = trade.exit?.reason === 'TARGET_REJECTION' ? trade.exit.targetIndex : null;
    const dailyRiskBlocked = Number(realizedDailyPnl || 0) + cumulativePnl <= -dailyLossLimit;
    if (dailyRiskBlocked && trade.exit?.reason === 'TARGET_REJECTION' && trade.grossPnl > 0) {
      events.push({ timestamp: trade.exit.timestamp, type: 'REENTRY_BLOCKED_DAILY_RISK', message: `Target-reclaim entry skipped because replay P&L ₹${money(cumulativePnl).toFixed(2)} has reached the configured daily loss limit ₹${dailyLossLimit.toFixed(2)}.` });
    }
    const breakReentry = !dailyRiskBlocked && exitIndex >= 0 && trade.exit?.reason !== 'OPPOSITE_LEG_REVERSAL'
      ? findBreakReentry(exitIndex + 1)
      : { candidate: null, signalStillValid: false, reason: 'The shared daily-loss lock prevents another entry.' };
    const reentryTargetIndex = rejectedIndex ?? (trade.exit?.reason === 'STRUCTURE_TRAIL' ? lastLeg.highestTarget : -1);
    const trendReentryAllowed = !dailyRiskBlocked && reentryTargetIndex >= 0 && reentryTargetIndex < levels.targets.length - 1
      && trade.grossPnl > 0 && ['TARGET_REJECTION', 'STRUCTURE_TRAIL'].includes(trade.exit?.reason) && exitIndex >= 0;
    const trendReentry = trendReentryAllowed
      ? findContinuation(exitIndex + 1, reentryTargetIndex, rejectedIndex != null ? trade.exit.reentryStop : null, rejectedIndex != null)
      : null;
    const useBreakReentry = breakReentry.candidate && (!trendReentry || breakReentry.candidate.index <= trendReentry.index);
    if (useBreakReentry) {
      const candidate = breakReentry.candidate;
      const ind = candidate.indicators;
      events.push({ timestamp: times[candidate.index], type: 'BREAK_REENTRY_SIGNAL', breakSide, entrySide, price: candidate.price, target: candidate.targetIndex + 1, rsi: ind.rsi, vwap: ind.vwap, volumeRatio: ind.volumeRatio, oi: ind.oi, oiSkew: ind.oiSkew, message: `After the exit, ${breakSide} remained below Low and ${entrySide} reclaimed High. Re-entry confirmed by premium above session VWAP, rising RSI(14) ${ind.rsi}, volume ${ind.volumeRatio}× recent average, and paired OI ${ind.oi}${ind.oiSkew == null ? '' : ` (${ind.oiSkew}pp skew)`}. Entry ₹${candidate.price.toFixed(2)}, structural stop ₹${candidate.stop.toFixed(2)}, next objective T${candidate.targetIndex + 1}; repeat only while the signal and risk checks remain valid.` });
      current = { entryIndex: candidate.index, manageFromIndex: candidate.index + 1, entryPrice: candidate.price, stop: candidate.stop, targetIndex: candidate.targetIndex, lateEntry: candidate.price > levels.high, continuation: false, sameSignalReentry: true };
    } else if (trendReentry) {
      const candidate = trendReentry;
      const ind = candidate.indicators;
      events.push({ timestamp: times[candidate.index], type: 'MOMENTUM_REENTRY_SIGNAL', breakSide, entrySide, price: candidate.price, stop: candidate.stop, riskStop: candidate.indicators.riskStop, reference: levels.targets[reentryTargetIndex], target: candidate.targetIndex + 1, runnerTarget: (candidate.indicators.runnerTargetIndex ?? candidate.targetIndex) + 1, targetReclaim: rejectedIndex != null, rsi: ind.rsi, vwap: ind.vwap, volumeRatio: ind.volumeRatio, oi: ind.oi, oiSkew: ind.oiSkew, message: rejectedIndex != null
        ? `After the profitable T${reentryTargetIndex + 1} rejection exit, a strong completed candle reclaimed T${reentryTargetIndex + 1}: body at least 50%, close in the top 30%, premium above session VWAP, volume ${ind.volumeRatio}× average, RSI(14) ${ind.rsi} (rising or at least 60), and no adverse paired OI; the opposite leg stayed below Low. Re-entry ₹${candidate.price.toFixed(2)}; T${candidate.targetIndex + 1} is the next checkpoint; T${candidate.indicators.runnerTargetIndex + 1} offers 1:1 runway versus the cap-based stop near ₹${candidate.indicators.riskStop.toFixed(2)}. Standard target-close trailing continues toward T3 and beyond.`
        : `After the profitable T${reentryTargetIndex + 1} exit, ${entrySide} reclaimed that level with a positive completed candle, premium above session VWAP, rising RSI(14) ${ind.rsi}, volume ${ind.volumeRatio}× recent average, and paired OI ${ind.oi}${ind.oiSkew == null ? '' : ` (${ind.oiSkew}pp skew)`}; the opposite leg remained below Low. Entry ₹${candidate.price.toFixed(2)}, structural stop ₹${candidate.stop.toFixed(2)}, next objective T${candidate.targetIndex + 1}. Repeat entries are allowed only on a new qualifying candle and after fresh risk checks.` });
      current = { entryIndex: candidate.index, manageFromIndex: candidate.index + 1, entryPrice: candidate.price, stop: candidate.stop, targetIndex: candidate.targetIndex, lateEntry: true, continuation: true, sameSignalReentry: true };
    } else if (breakReentry.signalStillValid) {
      const lastChecked = times.filter(mayConfirmEntry).at(-1) ?? trade.exit.timestamp;
      const roomMessage = breakReentry.reason === 'The entry price left no configured target ahead.'
        ? 'There is no configured target above the current entry price, so no new order is eligible under this target plan.'
        : `Waiting for another valid ${entrySide} entry at High ₹${levels.high.toFixed(2)}.`;
      events.push({ timestamp: lastChecked, type: 'BREAK_REENTRY_WAIT', breakSide, entrySide, message: `${breakSide} has not closed a completed candle at or above Low ₹${levels.low.toFixed(2)} after the exit. ${breakReentry.reason} ${roomMessage} A separate target-continuation entry also needs a completed bullish reclaim above session VWAP with rising RSI(14) and adequate volume; every attempt repeats the per-trade and shared daily-risk checks.` });
      current = null;
    } else if (trendReentryAllowed) {
      const lastChecked = times.filter(mayConfirmEntry).at(-1) ?? trade.exit.timestamp;
      events.push({ timestamp: lastChecked, type: 'MOMENTUM_REENTRY_WAIT', breakSide, entrySide, target: reentryTargetIndex + 1, price: levels.targets[reentryTargetIndex], message: `Still scanning after the profitable T${reentryTargetIndex + 1} exit. ${continuationSearchReason} New entries and re-entries are only considered before the ${entryCutoffLabel(levels.underlying)} IST cutoff; each eligible aligned completed candle is checked against opposite-leg status, session VWAP, RSI(14), relative volume, remaining target room, and fresh risk limits.` });
      current = null;
    } else {
      current = null;
      if (rejectedIndex != null && trade.exit?.reason === 'TARGET_REJECTION') events.push({ timestamp: times.at(-1) ?? trade.exit.timestamp, type: 'TARGET_REENTRY_SKIPPED', target: rejectedIndex + 1, message: `No T${rejectedIndex + 1} re-entry will be taken. ${trade.grossPnl <= 0 ? 'The rejection exit was not profitable.' : 'No higher target or shared daily-risk budget remains, or the opposite-leg signal was invalidated.'}` });
    }
  }
  result.grossPnl = money(cumulativePnl);
  if (result.entry) result.status = result.exit?.reason === 'SESSION_END' ? 'SESSION_CLOSED' : result.exit?.reason === 'FIXED_TAKE_PROFIT' ? 'TAKE_PROFIT' : result.exit?.reason === 'OPPOSITE_LEG_REVERSAL' ? 'CLOSED_ON_REVERSAL' : result.exit?.reason === 'BREAKEVEN_STOP' ? 'BREAKEVEN_EXIT' : result.exit?.reason === 'TARGET_REJECTION' ? 'CLOSED_ON_TARGET_REJECTION' : result.exit?.reason === 'STRUCTURE_TRAIL' ? 'TRAIL_EXIT' : result.exit ? 'STOPPED' : 'OPEN';
  if (!result.entry) result.remainingLots = 0;
  return result;
}

// After the original breakout is invalidated, a separate setup requires a
// reset candle. A still-valid breakout can generate repeated re-entries inside
// simulateSingleCycle, each with fresh per-trade and shared daily-risk checks.
function simulateStrategy({ ceCandles, peCandles, levels, instruments, finalize = true, indexCandles = {}, riskOverlay = null }) {
  const ceByTime = new Map(ceCandles.map(item => { const candle = parse(item); return [candle.timestamp, candle]; }));
  const peByTime = new Map(peCandles.map(item => { const candle = parse(item); return [candle.timestamp, candle]; }));
  const times = [...ceByTime.keys()].filter(timestamp => peByTime.has(timestamp)).sort((a, b) => a - b);
  if (!times.length) throw new Error('SAHI returned no matching 5-minute candles for both option legs on that date.');

  const result = simulateSingleCycle({ ceCandles, peCandles, levels, instruments, finalize, initializeOnly: true });
  result.trades = [];
  result.events = [];
  result.grossPnl = 0;
  result.cycleCount = 0;
  result.candleCount = times.length;
  let cursor = 0;
  let requireReset = false;
  let cumulativePnl = 0;
  const dailyLossLimit = Number(process.env.MAX_DAILY_LOSS_INR || 2000);
  const entryCutoff = istTimestamp(levels.date, entryCutoffTime(levels.underlying));
  const deepThreshold = deepBreakThreshold(levels.underlying);

  while (cursor < times.length) {
    let signalIndex = -1;
    let resetSeen = !requireReset;
    for (let index = cursor; index < times.length; index += 1) {
      if (entryCutoff != null && times[index] + 5 * 60_000 >= entryCutoff) break;
      const ce = ceByTime.get(times[index]);
      const pe = peByTime.get(times[index]);
      const ceBreak = ce.volume > 0 && (ce.high < levels.low || ce.close <= levels.low - deepThreshold);
      const peBreak = pe.volume > 0 && (pe.high < levels.low || pe.close <= levels.low - deepThreshold);
      if (!ceBreak && !peBreak) {
        resetSeen = true;
        continue;
      }
      if (ceBreak && peBreak) {
        resetSeen = false;
        continue;
      }
      if (resetSeen) { signalIndex = index; break; }
      resetSeen = false;
    }
    if (signalIndex < 0) {
      if (entryCutoff != null && times.some(timestamp => timestamp + 5 * 60_000 >= entryCutoff)) {
        result.events.push({ timestamp: entryCutoff, type: 'ENTRY_CUTOFF', message: `${levels.underlying || 'NIFTY'} new entries and re-entries stop at the ${entryCutoffLabel(levels.underlying)} IST cutoff; later candles are not used to open trades.` });
      }
      break;
    }

    const signalTime = times[signalIndex];
    const cycleCandles = {
      ceCandles: ceCandles.filter(item => Number(item[0]) >= signalTime),
      peCandles: peCandles.filter(item => Number(item[0]) >= signalTime)
    };
    const cycle = simulateSingleCycle({ ...cycleCandles, levels, instruments, finalize, realizedDailyPnl: cumulativePnl, vwapCeCandles: ceCandles, vwapPeCandles: peCandles, indexCandles, riskOverlay });
    const nextCycleNumber = result.cycleCount + 1;
    for (const event of cycle.events) {
      const copied = { ...event };
      if (nextCycleNumber > 1 && copied.type === 'SIGNAL') {
        copied.type = 'FRESH_SIGNAL';
        copied.message = `Fresh GOLDM setup #${nextCycleNumber}. ${copied.message}`;
      }
      result.events.push(copied);
    }
    if (cycle.trades?.length) {
      result.cycleCount += 1;
      result.trades.push(...cycle.trades.map(trade => ({ ...trade, cycle: nextCycleNumber })));
      if (!result.entry && cycle.entry) result.entry = cycle.entry;
      result.exit = cycle.exit;
      result.remainingLots = cycle.remainingLots;
      cumulativePnl = money(cumulativePnl + Number(cycle.grossPnl || 0));
      result.grossPnl = cumulativePnl;
      result.status = cycle.status;

      const lastTrade = cycle.trades[cycle.trades.length - 1];
      const exitIndex = lastTrade?.exit?.timestamp == null ? -1 : times.indexOf(Number(lastTrade.exit.timestamp));
      if (exitIndex < 0 || ['SESSION_END', 'OPEN'].includes(lastTrade?.exit?.reason)) break;
      if (cumulativePnl <= -dailyLossLimit) {
        result.events.push({ timestamp: lastTrade.exit.timestamp, type: 'FRESH_SIGNAL_BLOCKED_DAILY_RISK', message: `No further GOLDM entry: cumulative replay P&L ₹${cumulativePnl.toFixed(2)} reached the configured daily loss limit ₹${dailyLossLimit.toFixed(2)}.` });
        break;
      }
      cursor = exitIndex + 1;
      requireReset = true;
      continue;
    }

    if (cycle.events?.some(event => ['FRESH_SIGNAL_BLOCKED_DAILY_RISK', 'RISK_BUDGET_TOO_SMALL'].includes(event.type))) break;

    // A signal that never entered or was invalidated can be followed by a
    // later, independent setup, but only after the same reset candle.
    const cycleSignalIndex = times.indexOf(signalTime);
    cursor = Math.max(signalIndex + 1, cycleSignalIndex + 1);
    requireReset = true;
  }

  if (result.cycleCount === 0) {
    result.status = result.events.some(event => event.type === 'GOLDM_ENTRY_BLOCKED_T5')
      ? 'ENTRY_SKIPPED_T5'
      : result.events.some(event => event.type === 'SKIP') ? 'AMBIGUOUS_SIGNAL' : 'NO_TRADE';
    result.remainingLots = 0;
  }
  if (result.status === 'NO_TRADE' && !result.events.some(event => event.type !== 'ENTRY_CUTOFF')) {
    const eligibleTimes = times.filter(timestamp => timestamp + 5 * 60_000 < entryCutoff);
    let ceBreaks = 0;
    let peBreaks = 0;
    let simultaneousBreaks = 0;
    let ceDeepCloses = 0;
    let peDeepCloses = 0;
    for (const timestamp of eligibleTimes) {
      const ce = ceByTime.get(timestamp);
      const pe = peByTime.get(timestamp);
      const ceDeep = ce.volume > 0 && ce.close <= levels.low - deepThreshold;
      const peDeep = pe.volume > 0 && pe.close <= levels.low - deepThreshold;
      const ceBreak = ce.volume > 0 && (ce.high < levels.low || ceDeep);
      const peBreak = pe.volume > 0 && (pe.high < levels.low || peDeep);
      if (ceBreak) ceBreaks += 1;
      if (peBreak) peBreaks += 1;
      if (ceDeep) ceDeepCloses += 1;
      if (peDeep) peDeepCloses += 1;
      if (ceBreak && peBreak) simultaneousBreaks += 1;
    }
    const market = String(levels.underlying || 'NIFTY').toUpperCase();
    const reason = ceBreaks === 0 && peBreaks === 0
      ? `No completed CE or PE candle had its full range below Low ₹${levels.low.toFixed(2)} or closed at least ₹${deepThreshold.toFixed(2)} below Low.`
      : simultaneousBreaks > 0
        ? `${simultaneousBreaks} bar(s) broke below Low in both legs at once, so those signals are ambiguous.`
        : 'No unique full-range break passed the replay reset and entry rules.';
    result.events.push({
      type: 'NO_TRADE_DIAGNOSTIC',
      message: `${market} replay checked ${eligibleTimes.length} eligible aligned 5-minute bars. ${reason} CE qualifying bars: ${ceBreaks} (${ceDeepCloses} deep-close); PE qualifying bars: ${peBreaks} (${peDeepCloses} deep-close). No entry was opened.`
    });
  }
  if (times.some(timestamp => timestamp + 5 * 60_000 >= entryCutoff)
      && !result.events.some(event => event.type === 'ENTRY_CUTOFF')) {
    result.events.push({ timestamp: entryCutoff, type: 'ENTRY_CUTOFF', message: `${levels.underlying || 'NIFTY'} new entries and re-entries stop at the ${entryCutoffLabel(levels.underlying)} IST cutoff; open positions continue through the normal exit rules.` });
  }
  result.events = result.events
    .map((event, index) => ({ event, index }))
    .sort((left, right) => (Number(left.event.timestamp) || Number.POSITIVE_INFINITY) - (Number(right.event.timestamp) || Number.POSITIVE_INFINITY) || left.index - right.index)
    .map(item => item.event);
  return result;
}

function simulate(payload) {
  const baseline = simulateStrategy(payload);
  if (String(payload.levels?.underlying || 'NIFTY').toUpperCase() !== 'NIFTY') {
    baseline.riskOverlayStudy = { status: 'NOT_APPLICABLE', message: 'This cross-index filter is NIFTY-specific. GOLDM needs gold-market and currency inputs, not equity-index confirmation.' };
    return baseline;
  }
  const indexCandles = payload.indexCandles || {};
  const required = ['NIFTY', 'BANKNIFTY', 'SENSEX', 'FINNIFTY'];
  const missing = required.filter(name => !Array.isArray(indexCandles[name]) || indexCandles[name].length < 3);
  if (missing.length) {
    baseline.riskOverlayStudy = { status: 'UNAVAILABLE', message: `The baseline replay completed, but the early-exit comparison needs aligned historical candles for all four indices. Missing: ${missing.join(', ')}.`, sourceStatus: payload.indexDataStatus || null, giftNifty: 'Not included: no historical GIFT Nifty series was supplied for this replay.' };
    return baseline;
  }
  const baseSummary = pnlSummary(baseline);
  const riskCap = tradeRisk.marketRiskLimits().NIFTY;
  const scenarios = [5, 10, 20].flatMap(minMoveBps => [0.5, 0.75, 1].map(lossFraction => {
    const lossThresholdInr = money(riskCap * lossFraction);
    const candidate = simulateStrategy({ ...payload, riskOverlay: { minMoveBps, peersRequired: 2, lossThresholdInr } });
    const summary = pnlSummary(candidate);
    return {
      minMoveBps,
      lossFraction,
      lossThresholdInr,
      peersRequired: 2,
      ...summary,
      pnlChangeVsBaseline: money(summary.grossPnl - baseSummary.grossPnl),
      exits: (candidate.events || []).filter(event => event.type === 'CROSS_MARKET_EARLY_EXIT').map(event => ({ timestamp: event.timestamp, pnl: event.pnl, price: event.price, message: event.message }))
    };
  }));
  baseline.riskOverlayStudy = {
    status: 'COMPLETE',
    mode: 'PAPER_BACKTEST_ONLY',
    baseline: baseSummary,
    scenarios,
    peerRule: `An exit candidate requires the held option to close below its breakout level twice without reclaiming it, NIFTY to close twice beyond its prior two-bar swing level with at least the scenario's adverse-move threshold, and at least 2 of Bank Nifty, Sensex and Fin Nifty to confirm with two adverse candles. It also requires marked option loss to reach the scenario threshold (50%, 75% or 100% of the current ₹${riskCap.toFixed(2)} per-trade cap). Exit is estimated at the completed option candle close. The existing hard stop remains active and is evaluated first.`,
    source: 'SAHI historical completed 5-minute index candles',
    sourceStatus: payload.indexDataStatus || null,
    giftNifty: 'Not included: the official NSE IX current quote is not a historical series for this replay.'
  };
  return baseline;
}

function saveRun(run) {
  const savedRun = { ...run, createdAt: new Date().toISOString() };
  runs.unshift(savedRun); runs = runs.slice(0, 100);
  if (mongoStore.status().connected) mongoStore.savePaperRun(savedRun).catch(error => console.error(`Could not persist paper run to MongoDB: ${error.message}`));
  else save();
  return run;
}
function recentRuns() { return runs.slice(0, 25); }

async function initializeMongo() {
  if (!mongoStore.status().connected) return;
  const saved = await mongoStore.recentPaperRuns(100);
  if (saved.length) runs = saved;
  else for (const run of runs.slice().reverse()) await mongoStore.savePaperRun(run);
}

module.exports = { validate, simulate, istTimestamp, isEntryCutoffReached, entryCutoffTime, saveRun, recentRuns, initializeMongo, structureTrailCandidate, volatilityBuffer };
