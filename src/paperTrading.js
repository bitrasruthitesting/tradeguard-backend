const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const storePath = path.join(__dirname, '..', 'data', 'paper-backtests.json');
let runs = [];
try { runs = JSON.parse(fs.readFileSync(storePath, 'utf8')); if (!Array.isArray(runs)) runs = []; } catch {}
function save() {
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(storePath, JSON.stringify(runs.slice(0, 100), null, 2));
}

const istTimestamp = (date, time) => new Date(`${date}T${time}+05:30`).getTime();
const parse = candle => ({ timestamp: candle[0], open: candle[1] / 100, high: candle[2] / 100, low: candle[3] / 100, close: candle[4] / 100, volume: candle[5] || 0 });
const money = value => Math.round(value * 100) / 100;

function validate(input) {
  const date = String(input.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) throw new Error('Choose a valid backtest date.');
  const underlying = String(input.underlying || 'NIFTY').toUpperCase();
  if (!['NIFTY', 'GOLD', 'GOLDM'].includes(underlying)) throw new Error('Choose NIFTY, GOLD, or GOLDM.');
  const expiry = String(input.expiry || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry) || Number.isNaN(Date.parse(`${expiry}T00:00:00Z`))) throw new Error('Choose the option contract expiry.');
  const strike = Number(input.strike);
  const lots = Number(input.lots);
  const lotSize = Number(input.lotSize);
  const high = Number(input.high);
  const low = Number(input.low);
  const targets = Array.isArray(input.targets) ? input.targets.map(Number) : [];
  if (!(strike > 0 && Number.isInteger(lots) && lots > 0 && Number.isInteger(lotSize) && lotSize > 0 && high > 0 && low > 0 && low < high)) throw new Error('Strike, lots, lot size, High and Low must be positive; lot values must be whole numbers and Low must be below High.');
  if (targets.length !== 5 || targets.some((value, index) => !Number.isFinite(value) || value <= high || (index > 0 && value <= targets[index - 1]))) throw new Error('Enter five rising target premiums, each above High.');
  if (input.expiry && !/^\d{4}-\d{2}-\d{2}$/.test(input.expiry)) throw new Error('Choose a valid expiry.');
  return { date, underlying, expiry, strike, lots, lotSize, high, low, targets, lateEntryOffset: underlying === 'NIFTY' ? 5 : 20 };
}

function simulate({ ceCandles, peCandles, levels, instruments, finalize = true }) {
  const ce = new Map(ceCandles.map(item => { const row = parse(item); return [row.timestamp, row]; }));
  const pe = new Map(peCandles.map(item => { const row = parse(item); return [row.timestamp, row]; }));
  const times = [...ce.keys()].filter(timestamp => pe.has(timestamp)).sort((a, b) => a - b);
  if (!times.length) throw new Error('SAHI returned no matching 5-minute candles for both option legs on that date.');
  const events = [];
  const multiplier = Number(levels.priceMultiplier ?? instruments.priceMultiplier ?? 1);
  if (!Number.isFinite(multiplier) || multiplier <= 0) throw new Error('The selected SAHI contract has no valid price multiplier; P&L cannot be calculated safely.');
  const result = { id: crypto.randomUUID(), mode: 'PAPER_BACKTEST', date: levels.date, underlying: levels.underlying || 'NIFTY', strike: levels.strike, expiry: levels.expiry, candleSize: '5m', levels: { high: levels.high, low: levels.low, targets: levels.targets }, lotSize: levels.lotSize, priceMultiplier: multiplier, lateEntryOffset: levels.lateEntryOffset ?? ((levels.underlying || 'NIFTY') === 'NIFTY' ? 5 : 20), requestedLots: levels.lots, requestedQty: levels.lotSize * levels.lots, ce: instruments.ce.symbol, pe: instruments.pe.symbol, status: 'NO_TRADE', entry: null, exit: null, grossPnl: 0, events, candleCount: times.length, createdAt: Date.now(), fillModel: 'OHLC candles; conservative stop-first handling when stop and target share a candle; contract price multiplier applied; no brokerage or taxes.' };

  let breakSide = null;
  let signalIndex = -1;
  for (let i = 0; i < times.length; i += 1) {
    const t = times[i];
    const ceBar = ce.get(t); const peBar = pe.get(t);
    // Require the entire candle range, including its wick, to sit below Low.
    const ceBreak = ceBar.volume > 0 && ceBar.high < levels.low;
    const peBreak = peBar.volume > 0 && peBar.high < levels.low;
    if (ceBreak && peBreak) {
      result.status = 'AMBIGUOUS_SIGNAL';
      events.push({ timestamp: t, type: 'SKIP', message: 'Both CE and PE full candle ranges were below Low in the same 5-minute candle; direction is ambiguous.' });
      return result;
    }
    if (ceBreak || peBreak) { breakSide = ceBreak ? 'CE' : 'PE'; signalIndex = i; break; }
  }
  if (!breakSide) {
    events.push({ type: 'INFO', message: 'No completed CE or PE candle had its entire high-to-low range below Low.' });
    return result;
  }

  const entrySide = breakSide === 'CE' ? 'PE' : 'CE';
  const entrySeries = entrySide === 'CE' ? ce : pe;
  const instrument = entrySide === 'CE' ? instruments.ce : instruments.pe;
  const signalTime = times[signalIndex];
  const signalClose = entrySeries.get(signalTime);
  const alreadyAboveHigh = signalClose.close > levels.high;
  let entryIndex = signalIndex;
  let manageFromIndex = signalIndex + 1;
  let entryPrice = null;
  let lateEntry = false;
  if (alreadyAboveHigh) {
    entryPrice = money(signalClose.close + result.lateEntryOffset);
    lateEntry = true;
    events.push({ timestamp: signalTime, type: 'SIGNAL', message: `${breakSide} full candle range closed below Low. ${entrySide} was above High at confirmation; simulated entry at confirmation LTP + ${result.lateEntryOffset}.` });
  } else {
    events.push({ timestamp: signalTime, type: 'SIGNAL', message: `${breakSide} full candle range closed below Low. ${entrySide} was not above High at confirmation; waiting to enter exactly at High.` });
    for (let i = signalIndex + 1; i < times.length; i += 1) {
      const bar = entrySeries.get(times[i]);
      if (bar.volume <= 0 || bar.high < levels.high) continue;
      entryIndex = i;
      manageFromIndex = i;
      entryPrice = money(bar.open > levels.high ? bar.open + result.lateEntryOffset : levels.high);
      lateEntry = bar.open > levels.high;
      break;
    }
    if (entryPrice == null) {
      result.status = 'SIGNAL_NO_ENTRY';
      events.push({ type: 'INFO', message: `${entrySide} did not cross High after the confirmed signal.` });
      return result;
    }
  }
  if (entryPrice >= levels.targets[0]) {
    result.status = 'SKIPPED_LATE_ENTRY';
    events.push({ timestamp: times[entryIndex], type: 'SKIP', message: 'Late-entry price was at or above T1; skipped to avoid buying after the first target.' });
    return result;
  }

  let remainingLots = levels.lots;
  let stop = levels.low;
  let realized = 0;
  let highestTarget = 0;
  let closed = false;
  const qty = levels.lotSize;
  const pnlScale = qty * multiplier;
  result.entry = { timestamp: times[entryIndex], side: 'BUY', optionType: entrySide, symbol: instrument.symbol, price: entryPrice, lots: levels.lots, quantity: levels.lotSize * levels.lots, lateEntry, initialStop: stop };
  result.status = 'OPEN';
  events.push({ timestamp: times[entryIndex], type: 'ENTRY', price: entryPrice, lots: levels.lots, quantity: levels.lotSize * levels.lots, message: `Paper BUY ${entrySide} at ₹${entryPrice.toFixed(2)}; stop ₹${stop.toFixed(2)}.` });

  for (let i = manageFromIndex; i < times.length && !closed; i += 1) {
    const timestamp = times[i]; const bar = entrySeries.get(timestamp);
    if (bar.volume <= 0) continue;
    // A newly reached target only moves the stop after this candle closes above it.
    // That stop is active from the next candle, where a real resting stop could trigger intrabar.
    const stopHit = bar.open <= stop || bar.low <= stop;
    if (stopHit) {
      const fill = money(bar.open < stop ? bar.open : stop);
      const pnl = money((fill - entryPrice) * remainingLots * pnlScale);
      realized += pnl;
      events.push({ timestamp, type: highestTarget === 0 ? 'STOP_EXIT' : 'TRAIL_EXIT', price: fill, lots: remainingLots, quantity: remainingLots * qty, pnl, message: highestTarget === 0 ? `Initial stop hit at ₹${fill.toFixed(2)}.` : `Previously confirmed trailing stop ₹${stop.toFixed(2)} was hit; simulated exit at ₹${fill.toFixed(2)}.` });
      remainingLots = 0; result.exit = { timestamp, price: fill, reason: highestTarget === 0 ? 'INITIAL_STOP' : 'TRAILING_STOP' }; closed = true; break;
    }
    for (let targetIndex = highestTarget; targetIndex < levels.targets.length && bar.high >= levels.targets[targetIndex]; targetIndex += 1) {
      const target = levels.targets[targetIndex];
      if (bar.close < target) {
        const fill = money(bar.close);
        const pnl = money((fill - entryPrice) * remainingLots * pnlScale);
        realized += pnl;
        events.push({ timestamp, type: 'TARGET_REJECTION_EXIT', target: targetIndex + 1, price: fill, lots: remainingLots, quantity: remainingLots * qty, pnl, message: `Price touched T${targetIndex + 1} but the completed candle closed below it; exited remaining position at the close ₹${fill.toFixed(2)} instead of moving the stop on a wick.` });
        remainingLots = 0; result.exit = { timestamp, price: fill, reason: 'TARGET_REJECTION' }; closed = true; break;
      }
      highestTarget = targetIndex + 1;
      const canBook = targetIndex < 4 && remainingLots > 1;
      if (canBook) {
        const pnl = money((target - entryPrice) * pnlScale);
        realized += pnl; remainingLots -= 1;
        events.push({ timestamp, type: 'TARGET_BOOK', target: targetIndex + 1, price: target, lots: 1, quantity: qty, pnl, message: `T${targetIndex + 1} reached; booked one lot at ₹${target.toFixed(2)}.` });
      } else {
        events.push({ timestamp, type: 'TARGET_TRAIL', target: targetIndex + 1, price: target, lots: remainingLots, quantity: remainingLots * qty, message: `T${targetIndex + 1} reached; remaining position stop is being trailed.` });
      }
      if (targetIndex === 4) {
        const pnl = money((target - entryPrice) * remainingLots * pnlScale);
        realized += pnl; events.push({ timestamp, type: 'TARGET_EXIT', target: 5, price: target, lots: remainingLots, quantity: remainingLots * qty, pnl, message: `Completed candle confirmed T5; closed all remaining lots at ₹${target.toFixed(2)}.` });
        remainingLots = 0; result.exit = { timestamp, price: target, reason: 'T5' }; closed = true; break;
      }
      // Lock the target just confirmed. This stop becomes active only on the next candle,
      // never retroactively inside the candle that confirmed the target.
      stop = target;
      events.push({ timestamp, type: 'STOP_MOVE', stop, message: `Completed candle confirmed T${targetIndex + 1}; trailing stop moved to T${targetIndex + 1} ₹${stop.toFixed(2)} for subsequent candles.` });
    }
  }
  if (finalize && !closed && remainingLots > 0) {
    const lastTime = times[times.length - 1]; const lastBar = entrySeries.get(lastTime);
    const fill = lastBar.close;
    const pnl = money((fill - entryPrice) * remainingLots * pnlScale);
    realized += pnl; events.push({ timestamp: lastTime, type: 'SESSION_EXIT', price: fill, lots: remainingLots, quantity: remainingLots * qty, pnl, message: `Session ended; closed remaining paper position at last candle close ₹${fill.toFixed(2)}.` });
    result.exit = { timestamp: lastTime, price: fill, reason: 'SESSION_END' };
  }
  result.grossPnl = money(realized);
  result.status = result.exit?.reason === 'T5' ? 'TARGET_5' : result.exit?.reason === 'SESSION_END' ? 'SESSION_CLOSED' : result.exit?.reason === 'TARGET_REJECTION' ? 'CLOSED_ON_REVERSAL' : result.exit ? 'STOPPED' : 'OPEN';
  result.remainingLots = remainingLots;
  return result;
}

function saveRun(run) { runs.unshift(run); runs = runs.slice(0, 100); save(); return run; }
function recentRuns() { return runs.slice(0, 25); }

module.exports = { validate, simulate, istTimestamp, saveRun, recentRuns };
