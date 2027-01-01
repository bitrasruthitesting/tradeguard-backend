'use strict';

// All-10 NIFTY Option Scalping Strategy Lab (apples-to-apples backtester).
// Runs all 10 strategies on the EXACT same NIFTY Spot + ATM CE/PE candles,
// same lots, same brokerage/charges, and same risk rules so you can pick the
// real winner objectively before wiring it to live execution.

const {
  normalizeBars,
  istMinutesOfDay,
  estimatedChargesInr,
  computeScalpStopPaise,
} = require('./scalperEngine');
const mongoStore = require('./mongoStore');
const { calcEma } = require('./scalperPatterns');
const { emaSeries } = require('./scalperStrategy1');

// Top 5 kept from live leaderboard + 15 brand-new high-signal strategies = 20 total!
const LAB_STRATEGIES = Object.freeze([
  // --- Kept Top 5 Winners ---
  { id: 'DONCHIAN_20', name: '1. Donchian 20-Bar Breakout', tf: '5m', window: '09:40–14:30', style: 'Breakout' },
  { id: 'FIRST_HR_BREAK', name: '2. First-Hour Range Break', tf: '5m', window: '10:15–14:30', style: 'Breakout' },
  { id: 'MIDDAY_BOX_BREAK', name: '3. Midday Box Breakout', tf: '5m', window: '12:30–15:00', style: 'Breakout' },
  { id: 'OPT_DAY_HIGH', name: '4. Option Day-High Break', tf: '5m', window: '09:35–14:45', style: 'OptionFlow' },
  { id: 'GAP_FILL_FADE', name: '5. Opening Gap-Fill Fade', tf: '5m', window: '09:25–11:15', style: 'Fade' },
  // --- 15 Brand-New Strategies ---
  { id: 'DONCHIAN_10', name: '6. Donchian 10-Bar Fast Break', tf: '5m', window: '09:30–14:45', style: 'Breakout' },
  { id: 'DONCHIAN_30', name: '7. Donchian 30-Bar Swing Break', tf: '5m', window: '09:45–14:30', style: 'Breakout' },
  { id: 'KELTNER_BREAK', name: '8. Keltner (20,1.5) Breakout', tf: '5m', window: '09:35–14:30', style: 'Breakout' },
  { id: 'NR7_BREAK', name: '9. NR7 Compression Breakout', tf: '5m', window: '09:35–14:45', style: 'Breakout' },
  { id: 'ORB_30M_BREAK', name: '10. 30m Range (9:15–9:45) Break', tf: '5m', window: '09:45–14:30', style: 'Breakout' },
  { id: 'PREV_DAY_BREAK', name: '11. PDH / PDL True Breakout', tf: '5m', window: '09:25–14:30', style: 'Breakout' },
  { id: 'OPT_DONCHIAN_12', name: '12. Option 12-Bar High Break', tf: '5m', window: '09:35–14:45', style: 'OptionFlow' },
  { id: 'OPT_1HR_BREAK', name: '13. Option 1st-Hr High Break', tf: '5m', window: '10:15–14:45', style: 'OptionFlow' },
  { id: 'PIVOT_R1_S1', name: '14. Pivot R1 / S1 Breakout', tf: '5m', window: '09:25–14:30', style: 'Levels' },
  { id: 'EMA_5_13_CROSS', name: '15. EMA 5/13 Momentum Cross', tf: '5m', window: '09:30–14:45', style: 'Trend' },
  { id: 'EMA_20_RECLAIM', name: '16. EMA 20 + 3-Bar Reclaim', tf: '5m', window: '09:30–14:45', style: 'Trend' },
  { id: 'ROC_BURST', name: '17. ROC-5 Momentum Surge', tf: '5m', window: '09:30–14:45', style: 'Momentum' },
  { id: 'STOCH_CROSS', name: '18. Stochastic (14,3) Cross', tf: '5m', window: '09:35–14:30', style: 'Reversal' },
  { id: 'VOL_EXPANSION', name: '19. ATR Volatility Expansion', tf: '5m', window: '09:30–14:45', style: 'Momentum' },
  { id: 'POWER_HR_BREAK', name: '20. Power Hour (13:45) Break', tf: '5m', window: '13:45–15:00', style: 'Momentum' },
]);

function normalizeLabConfig(input = {}) {
  const num = (v, fb, min = -Infinity, max = Infinity) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fb;
    return Math.max(min, Math.min(max, n));
  };
  const lots = Math.round(num(input.lots, 1, 1, 100));
  const lotSize = Math.round(num(input.lotSize, 65, 1, 10000));
  const roundTripChargesPerTradeInr =
    num(input.roundTripChargesPerTradeInr, 0, 0, 5000) > 0
      ? num(input.roundTripChargesPerTradeInr, 0, 0, 5000)
      : estimatedChargesInr(lots);
  return {
    lots,
    lotSize,
    quantity: lots * lotSize,
    stopLossPts: num(input.stopLossPts, 7, 1, 100),
    breakevenPts: num(input.breakevenPts, 8, 1, 100),
    targetPts: num(input.targetPts, 0, 0, 200), // 0 = tiered giveback trail
    maxTradesPerDay: Math.round(num(input.maxTradesPerDay, 4, 1, 20)),
    s1TargetPts: num(input.s1TargetPts, 15, 0, 200),
    s1MinSlPts: num(input.s1MinSlPts, 15, 1, 200),
    roundTripChargesPerTradeInr,
    tickSizePaise: 5,
    breakevenOffsetPts: 1,
    givebackMinBufferPts: 3.5,
  };
}

// Same risk-lock normalization as Live Scalper (scalperEngine.js) so Donchian-10
// Backtest & Live match 1-for-1 on Max Loss ₹ and Max Consec Losses.
function normalizeDonchian10Config(input = {}) {
  const base = normalizeLabConfig(input);
  const defaults = mongoStore.getRiskDefaultsSync
    ? mongoStore.getRiskDefaultsSync()
    : { scalperMaxLossPerLotInr: 1200, scalperMinAutoMaxLossInr: 2000, scalperMaxConsecutiveLosses: 3 };
  const perLot = Math.max(100, Math.min(500000, Number(defaults.scalperMaxLossPerLotInr) || 1200));
  const minAuto = Math.max(500, Math.min(500000, Number(defaults.scalperMinAutoMaxLossInr) || 2000));
  const rawMaxLoss = Number(input.maxDailyLossInr);
  const maxDailyLossInr = input.maxDailyLossInr !== '' && input.maxDailyLossInr != null && Number.isFinite(rawMaxLoss) && rawMaxLoss > 0
    ? rawMaxLoss
    : Math.max(minAuto, base.lots * perLot);
  const rawConsec = Number(input.maxConsecutiveLosses);
  const maxConsecutiveLosses = input.maxConsecutiveLosses !== '' && input.maxConsecutiveLosses != null && Number.isFinite(rawConsec) && rawConsec >= 0
    ? Math.round(Math.min(20, rawConsec))
    : Math.round(Math.max(0, Math.min(20, Number(defaults.scalperMaxConsecutiveLosses ?? 3))));
  return {
    ...base,
    maxDailyLossInr,
    maxConsecutiveLosses,
    applyRiskLocks: true,
  };
}

function istDateKey(ts) {
  return new Date(Number(ts) + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function computePriorDayOHLC(allSpot5m, date) {
  let prevDate = null;
  let high = -Infinity;
  let low = Infinity;
  let close = 0;
  for (let i = allSpot5m.length - 1; i >= 0; i -= 1) {
    const dk = istDateKey(allSpot5m[i].timestamp);
    if (dk >= date) continue;
    if (!prevDate) prevDate = dk;
    if (dk !== prevDate) break;
    high = Math.max(high, allSpot5m[i].high);
    low = Math.min(low, allSpot5m[i].low);
    if (!close) close = allSpot5m[i].close;
  }
  if (!prevDate || !(high > low)) return null;
  const pp = (high + low + close) / 3;
  const bc = (high + low) / 2;
  const tc = 2 * pp - bc;
  const cprWidthPct = pp > 0 ? (Math.abs(tc - bc) / pp) * 100 : 1;
  return { date: prevDate, high, low, close, pp, bc, tc, cprWidthPct };
}

function sessionVwaps(bars) {
  let pv = 0;
  let vv = 0;
  return bars.map((b) => {
    const vol = Math.max(1, Number(b.volume || 1)); // Spot index has 0 volume -> equal weight TWAP fallback
    pv += ((b.high + b.low + b.close) / 3) * vol;
    vv += vol;
    return pv / vv;
  });
}

function avgVolume(bars, idx, n = 5) {
  const start = Math.max(0, idx - n);
  let sum = 0;
  let cnt = 0;
  for (let i = start; i < idx; i += 1) {
    const v = Number(bars[i].volume || 0);
    if (v > 0) { sum += v; cnt += 1; }
  }
  return cnt >= 2 ? sum / cnt : 0;
}

function avgRange(bars, idx, n = 6) {
  const start = Math.max(0, idx - n);
  let sum = 0;
  let cnt = 0;
  for (let i = start; i < idx; i += 1) {
    sum += bars[i].high - bars[i].low;
    cnt += 1;
  }
  return cnt > 0 ? sum / cnt : 0;
}

function bodyRatioOf(b) {
  const r = Math.max(1, b.high - b.low);
  return Math.abs(b.close - b.open) / r;
}

function lowerWickRatioOf(b) {
  const r = Math.max(1, b.high - b.low);
  return (Math.min(b.open, b.close) - b.low) / r;
}

function upperWickRatioOf(b) {
  const r = Math.max(1, b.high - b.low);
  return (b.high - Math.max(b.open, b.close)) / r;
}

function rsiSeries(closes, period = 14) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i += 1) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  let avgG = gain / period;
  let avgL = loss / period;
  out[period] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  for (let i = period + 1; i < closes.length; i += 1) {
    const d = closes[i] - closes[i - 1];
    avgG = (avgG * (period - 1) + Math.max(0, d)) / period;
    avgL = (avgL * (period - 1) + Math.max(0, -d)) / period;
    out[i] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  }
  return out;
}

function macdSeries(closes) {
  const e12 = emaSeries(closes, 12);
  const e26 = emaSeries(closes, 26);
  const macd = closes.map((_, i) => (e12[i] != null && e26[i] != null ? e12[i] - e26[i] : null));
  const validStart = macd.findIndex((v) => v != null);
  const sig = new Array(closes.length).fill(null);
  if (validStart >= 0) {
    const sub = emaSeries(macd.slice(validStart), 9);
    for (let i = 0; i < sub.length; i += 1) sig[validStart + i] = sub[i];
  }
  const hist = macd.map((v, i) => (v != null && sig[i] != null ? v - sig[i] : null));
  return { macd, sig, hist };
}

function supertrendSeries(bars, period = 10, mult = 2) {
  const out = new Array(bars.length).fill(null);
  if (bars.length < period + 2) return out;
  const trs = bars.map((b, i) =>
    i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close)),
  );
  let atr = trs.slice(0, period).reduce((s, v) => s + v, 0) / period;
  let upper = 0;
  let lower = 0;
  let dir = 1;
  for (let i = period; i < bars.length; i += 1) {
    atr = (atr * (period - 1) + trs[i]) / period;
    const mid = (bars[i].high + bars[i].low) / 2;
    const basicU = mid + mult * atr;
    const basicL = mid - mult * atr;
    upper = i === period || basicU < upper || bars[i - 1].close > upper ? basicU : upper;
    lower = i === period || basicL > lower || bars[i - 1].close < lower ? basicL : lower;
    if (bars[i].close > upper) dir = 1;
    else if (bars[i].close < lower) dir = -1;
    out[i] = dir;
  }
  return out;
}

function bollingerSeries(closes, period = 20, mult = 2) {
  const out = new Array(closes.length).fill(null);
  for (let i = period - 1; i < closes.length; i += 1) {
    const sl = closes.slice(i - period + 1, i + 1);
    const mean = sl.reduce((s, v) => s + v, 0) / period;
    const variance = sl.reduce((s, v) => s + (v - mean) ** 2, 0) / period;
    const sd = Math.sqrt(variance);
    out[i] = { upper: mean + mult * sd, lower: mean - mult * sd, mean, widthPct: mean > 0 ? ((2 * mult * sd) / mean) * 100 : 0 };
  }
  return out;
}

function vwapBandStats(bars) {
  let pv = 0;
  let p2v = 0;
  let vv = 0;
  return bars.map((b) => {
    const vol = Math.max(1, Number(b.volume || 1));
    const tp = (b.high + b.low + b.close) / 3;
    pv += tp * vol;
    p2v += tp * tp * vol;
    vv += vol;
    const mean = pv / vv;
    const variance = Math.max(0, p2v / vv - mean * mean);
    return { mean, sd: Math.sqrt(variance) };
  });
}

function keltnerSeries(bars, period = 20, mult = 1.5) {
  const closes = bars.map((b) => b.close);
  const ema = emaSeries(closes, period);
  const trs = bars.map((b, i) =>
    i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close)),
  );
  const out = new Array(bars.length).fill(null);
  for (let i = period - 1; i < bars.length; i += 1) {
    const atr = trs.slice(i - period + 1, i + 1).reduce((s, v) => s + v, 0) / period;
    if (ema[i] != null) out[i] = { upper: ema[i] + mult * atr, lower: ema[i] - mult * atr, mid: ema[i] };
  }
  return out;
}

function stochasticSeries(bars, period = 14) {
  const k = new Array(bars.length).fill(null);
  for (let i = period - 1; i < bars.length; i += 1) {
    const sl = bars.slice(i - period + 1, i + 1);
    const hi = Math.max(...sl.map((b) => b.high));
    const lo = Math.min(...sl.map((b) => b.low));
    k[i] = hi > lo ? ((bars[i].close - lo) / (hi - lo)) * 100 : 50;
  }
  const d = new Array(bars.length).fill(null);
  for (let i = period + 1; i < bars.length; i += 1) {
    if (k[i] != null && k[i - 1] != null && k[i - 2] != null) {
      d[i] = (k[i] + k[i - 1] + k[i - 2]) / 3;
    }
  }
  return { k, d };
}

// Generic 5m day runner for any strategy signal callback (apples-to-apples option execution).
function runSingle5mStrategy({ strategy, date, daySpot, dayCe, dayPe, priorDay, cfg }) {
  const ceMap = new Map(dayCe.map((b) => [b.timestamp, b]));
  const peMap = new Map(dayPe.map((b) => [b.timestamp, b]));
  const spotCloses = daySpot.map((b) => b.close);
  const spotVwaps = sessionVwaps(daySpot);
  const spotKC = keltnerSeries(daySpot, 20, 1.5);
  const spotStoch = stochasticSeries(daySpot, 14);
  const spotE5 = emaSeries(spotCloses, 5);
  const spotE13 = emaSeries(spotCloses, 13);
  const spotE20 = emaSeries(spotCloses, 20);

  // Ranges: 30m (09:15–09:45), 1st-Hour (09:15–10:15), Midday (11:00–12:30), Pre-Power-Hr (12:00–13:45)
  const r30Bars = daySpot.filter((b) => { const m = istMinutesOfDay(b.timestamp); return m >= 555 && m < 585; });
  const r30High = r30Bars.length >= 4 ? Math.max(...r30Bars.map((b) => b.high)) : null;
  const r30Low = r30Bars.length >= 4 ? Math.min(...r30Bars.map((b) => b.low)) : null;
  const fhBars = daySpot.filter((b) => { const m = istMinutesOfDay(b.timestamp); return m >= 555 && m < 615; });
  const fhHigh = fhBars.length >= 6 ? Math.max(...fhBars.map((b) => b.high)) : null;
  const fhLow = fhBars.length >= 6 ? Math.min(...fhBars.map((b) => b.low)) : null;
  const mbBars = daySpot.filter((b) => { const m = istMinutesOfDay(b.timestamp); return m >= 660 && m < 750; });
  const mbHigh = mbBars.length >= 6 ? Math.max(...mbBars.map((b) => b.high)) : null;
  const mbLow = mbBars.length >= 6 ? Math.min(...mbBars.map((b) => b.low)) : null;
  const phBars = daySpot.filter((b) => { const m = istMinutesOfDay(b.timestamp); return m >= 720 && m < 825; });
  const phHigh = phBars.length >= 8 ? Math.max(...phBars.map((b) => b.high)) : null;
  const phLow = phBars.length >= 8 ? Math.min(...phBars.map((b) => b.low)) : null;
  const ceFhBars = dayCe.filter((b) => { const m = istMinutesOfDay(b.timestamp); return m >= 555 && m < 615; });
  const peFhBars = dayPe.filter((b) => { const m = istMinutesOfDay(b.timestamp); return m >= 555 && m < 615; });
  const ceFhHigh = ceFhBars.length >= 6 ? Math.max(...ceFhBars.map((b) => b.high)) : null;
  const peFhHigh = peFhBars.length >= 6 ? Math.max(...peFhBars.map((b) => b.high)) : null;

  const pivotR1 = priorDay ? 2 * priorDay.pp - priorDay.low : null;
  const pivotS1 = priorDay ? 2 * priorDay.pp - priorDay.high : null;
  const dayOpenSpot = daySpot.length ? daySpot[0].open : 0;
  const gapPct = priorDay && priorDay.close > 0 ? ((dayOpenSpot - priorDay.close) / priorDay.close) * 100 : 0;

  let runDayHigh = -Infinity;
  let runDayLow = Infinity;
  let ceDayHigh = 0;
  let peDayHigh = 0;
  let pos = null;
  let grossPnlInr = 0;
  let chargesInr = 0;
  let netPnlInr = 0;
  let peakEq = 0;
  let maxDrawdownInr = 0;
  let consecutiveLosses = 0;
  let lockedBy = null;
  let lockedReason = '';
  const trades = [];

  const closeTrade = (exitOptPaise, exitTime, reason) => {
    const pts = (exitOptPaise - pos.entryPaise) / 100;
    const gross = pts * cfg.quantity;
    const charges = cfg.roundTripChargesPerTradeInr;
    const net = gross - charges;
    grossPnlInr = Number((grossPnlInr + gross).toFixed(2));
    chargesInr = Number((chargesInr + charges).toFixed(2));
    netPnlInr = Number((netPnlInr + net).toFixed(2));
    if (net < 0) consecutiveLosses += 1;
    else if (net > 0) consecutiveLosses = 0;
    peakEq = Math.max(peakEq, netPnlInr);
    maxDrawdownInr = Math.max(maxDrawdownInr, peakEq - netPnlInr);
    trades.push({
      index: trades.length + 1,
      side: pos.side,
      entryTime: pos.openedAt,
      exitTime,
      entryPrice: Number((pos.entryPaise / 100).toFixed(2)),
      peakPrice: Number((pos.highWatermarkPaise / 100).toFixed(2)),
      exitPrice: Number((exitOptPaise / 100).toFixed(2)),
      optionPts: Number(pts.toFixed(2)),
      grossPnlInr: Number(gross.toFixed(2)),
      chargesInr: Number(charges.toFixed(2)),
      netPnlInr: Number(net.toFixed(2)),
      note: pos.note,
      exitReason: reason,
    });
    pos = null;
  };

  for (let i = 0; i < daySpot.length; i += 1) {
    const bar = daySpot[i];
    const prev = i > 0 ? daySpot[i - 1] : null;
    const ts = bar.timestamp;
    const barCloseMs = ts + 300000;
    const mins = istMinutesOfDay(ts);
    const ceBar = ceMap.get(ts) || null;
    const peBar = peMap.get(ts) || null;
    const prevDayHigh = runDayHigh;
    const prevDayLow = runDayLow;

    if (pos) {
      const heldOpt = pos.side === 'CE' ? ceBar : peBar;
      if (heldOpt) {
        pos.lastOptClose = heldOpt.close;
        // Stop checked before target (conservative intra-bar rule)
        if (heldOpt.low <= pos.stopPaise) {
          closeTrade(Math.min(pos.stopPaise, heldOpt.open > 0 ? heldOpt.open : pos.stopPaise), barCloseMs, pos.stopPaise > pos.entryPaise ? 'TRAIL_PROFIT_STOP' : 'STOP_LOSS');
        } else if (pos.customExitTargetVwap && heldOpt.high >= pos.entryPaise + 800 && ((pos.side === 'CE' && bar.high >= spotVwaps[i]) || (pos.side === 'PE' && bar.low <= spotVwaps[i]))) {
          closeTrade(heldOpt.close, barCloseMs, 'VWAP_MEAN_EXIT');
        } else if (cfg.targetPts > 0 && heldOpt.high >= pos.entryPaise + Math.round(cfg.targetPts * 100)) {
          closeTrade(pos.entryPaise + Math.round(cfg.targetPts * 100), barCloseMs, 'TARGET_HIT');
        } else {
          pos.highWatermarkPaise = Math.max(pos.highWatermarkPaise, heldOpt.high);
          const nextStop = computeScalpStopPaise(pos.stopPaise, pos.entryPaise, pos.highWatermarkPaise, {
            tickSizePaise: cfg.tickSizePaise,
            stopLossPts: pos.slPts || cfg.stopLossPts,
            breakevenPts: cfg.breakevenPts,
            breakevenOffsetPts: cfg.breakevenOffsetPts,
            givebackMinBufferPts: cfg.givebackMinBufferPts,
          });
          pos.stopPaise = Math.max(pos.stopPaise, nextStop);
          // End-of-day flat cutoff at 15:10 IST
          if (mins >= 15 * 60 + 10) {
            closeTrade(heldOpt.close, barCloseMs, 'EOD_CLOSE');
          }
        }
      }
      runDayHigh = Math.max(runDayHigh, bar.high);
      runDayLow = Math.min(runDayLow, bar.low);
      continue;
    }

    if (trades.length < cfg.maxTradesPerDay && prev && ceBar && peBar && mins < 15 * 60 + 5) {
      let side = null;
      let note = '';
      let customExitTargetVwap = false;
      let slPts = cfg.stopLossPts;

      const optVolAvg = (m, sideStr) => {
        const arr = sideStr === 'CE' ? dayCe : dayPe;
        const idx = arr.findIndex((x) => x.timestamp === ts);
        return idx >= 2 ? avgVolume(arr, idx, 5) : 0;
      };
      const optIdxFor = (sideStr) => (sideStr === 'CE' ? dayCe : dayPe).findIndex((x) => x.timestamp === ts);
      const vw = spotVwaps[i];
      const br = bodyRatioOf(bar);
      const rngAvg = avgRange(daySpot, i, 6);

      // --- KEPT TOP 5 WINNERS ---
      if (strategy.id === 'DONCHIAN_20' && mins >= 9 * 60 + 40 && mins < 14 * 60 + 30 && i >= 20) {
        const ch = daySpot.slice(i - 20, i);
        const hi = Math.max(...ch.map((x) => x.high));
        const lo = Math.min(...ch.map((x) => x.low));
        if (bar.close > hi && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = 'Donchian 20-bar high'; }
        else if (bar.close < lo && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = 'Donchian 20-bar low'; }
      } else if (strategy.id === 'FIRST_HR_BREAK' && fhHigh && fhLow && mins >= 10 * 60 + 15 && mins < 14 * 60 + 30) {
        if (prev.close <= fhHigh && bar.close > fhHigh && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = '1st-hour high break'; }
        else if (prev.close >= fhLow && bar.close < fhLow && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = '1st-hour low break'; }
      } else if (strategy.id === 'MIDDAY_BOX_BREAK' && mbHigh && mbLow && mins >= 12 * 60 + 30 && mins < 15 * 60) {
        if (prev.close <= mbHigh && bar.close > mbHigh && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = 'Midday box break UP'; }
        else if (prev.close >= mbLow && bar.close < mbLow && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = 'Midday box break DN'; }
      } else if (strategy.id === 'OPT_DAY_HIGH' && mins >= 9 * 60 + 35 && mins < 14 * 60 + 45) {
        const ceVAvg = optVolAvg(ts, 'CE');
        const peVAvg = optVolAvg(ts, 'PE');
        const ceHit = ceDayHigh > 0 && ceBar.close > ceDayHigh && ceBar.close > ceBar.open && bodyRatioOf(ceBar) >= 0.45 && (ceVAvg <= 0 || ceBar.volume >= ceVAvg * 1.3);
        const peHit = peDayHigh > 0 && peBar.close > peDayHigh && peBar.close > peBar.open && bodyRatioOf(peBar) >= 0.45 && (peVAvg <= 0 || peBar.volume >= peVAvg * 1.3);
        if (ceHit && !peHit) { side = 'CE'; note = 'CE new day-high break'; }
        else if (peHit && !ceHit) { side = 'PE'; note = 'PE new day-high break'; }
      } else if (strategy.id === 'GAP_FILL_FADE' && priorDay && Math.abs(gapPct) >= 0.25 && mins >= 9 * 60 + 25 && mins < 11 * 60 + 15) {
        if (gapPct >= 0.25 && bar.close < bar.open && bar.close < vw && br >= 0.45) { side = 'PE'; note = `Gap-up ${gapPct.toFixed(2)}% fade`; customExitTargetVwap = true; }
        else if (gapPct <= -0.25 && bar.close > bar.open && bar.close > vw && br >= 0.45) { side = 'CE'; note = `Gap-dn ${gapPct.toFixed(2)}% fill`; customExitTargetVwap = true; }
      // --- 15 BRAND-NEW STRATEGIES ---
      } else if (strategy.id === 'DONCHIAN_10' && mins >= 9 * 60 + 30 && mins < 14 * 60 + 45 && i >= 10) {
        const ch = daySpot.slice(i - 10, i);
        const hi = Math.max(...ch.map((x) => x.high));
        const lo = Math.min(...ch.map((x) => x.low));
        if (bar.close > hi && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = 'Donchian 10-bar high'; }
        else if (bar.close < lo && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = 'Donchian 10-bar low'; }
      } else if (strategy.id === 'DONCHIAN_30' && mins >= 9 * 60 + 45 && mins < 14 * 60 + 30 && i >= 30) {
        const ch = daySpot.slice(i - 30, i);
        const hi = Math.max(...ch.map((x) => x.high));
        const lo = Math.min(...ch.map((x) => x.low));
        if (bar.close > hi && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = 'Donchian 30-bar high'; }
        else if (bar.close < lo && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = 'Donchian 30-bar low'; }
      } else if (strategy.id === 'KELTNER_BREAK' && mins >= 9 * 60 + 35 && mins < 14 * 60 + 30 && spotKC[i] && spotKC[i - 1]) {
        if (prev.close <= spotKC[i - 1].upper && bar.close > spotKC[i].upper && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = 'Keltner upper break'; }
        else if (prev.close >= spotKC[i - 1].lower && bar.close < spotKC[i].lower && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = 'Keltner lower break'; }
      } else if (strategy.id === 'NR7_BREAK' && mins >= 9 * 60 + 35 && mins < 14 * 60 + 45 && i >= 8) {
        const win7 = daySpot.slice(i - 7, i);
        const prevRng = prev.high - prev.low;
        const isNr7 = win7.every((x) => prevRng <= (x.high - x.low));
        if (isNr7 && bar.close > prev.high && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = 'NR7 break UP'; }
        else if (isNr7 && bar.close < prev.low && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = 'NR7 break DN'; }
      } else if (strategy.id === 'ORB_30M_BREAK' && r30High && r30Low && mins >= 9 * 60 + 45 && mins < 14 * 60 + 30) {
        if (prev.close <= r30High && bar.close > r30High && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = '30m range high break'; }
        else if (prev.close >= r30Low && bar.close < r30Low && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = '30m range low break'; }
      } else if (strategy.id === 'PREV_DAY_BREAK' && priorDay && mins >= 9 * 60 + 25 && mins < 14 * 60 + 30) {
        if (prev.close <= priorDay.high && bar.close > priorDay.high && bar.close > bar.open && br >= 0.5) { side = 'CE'; note = `Break PDH ₹${(priorDay.high / 100).toFixed(0)}`; }
        else if (prev.close >= priorDay.low && bar.close < priorDay.low && bar.close < bar.open && br >= 0.5) { side = 'PE'; note = `Break PDL ₹${(priorDay.low / 100).toFixed(0)}`; }
      } else if (strategy.id === 'OPT_DONCHIAN_12' && mins >= 9 * 60 + 35 && mins < 14 * 60 + 45) {
        const ceIdx = optIdxFor('CE');
        const peIdx = optIdxFor('PE');
        const ceHi = ceIdx >= 12 ? Math.max(...dayCe.slice(ceIdx - 12, ceIdx).map((x) => x.high)) : 0;
        const peHi = peIdx >= 12 ? Math.max(...dayPe.slice(peIdx - 12, peIdx).map((x) => x.high)) : 0;
        const ceVAvg = optVolAvg(ts, 'CE');
        const peVAvg = optVolAvg(ts, 'PE');
        const ceHit = ceHi > 0 && ceBar.close > ceHi && ceBar.close > ceBar.open && bodyRatioOf(ceBar) >= 0.45 && (ceVAvg <= 0 || ceBar.volume >= ceVAvg * 1.2);
        const peHit = peHi > 0 && peBar.close > peHi && peBar.close > peBar.open && bodyRatioOf(peBar) >= 0.45 && (peVAvg <= 0 || peBar.volume >= peVAvg * 1.2);
        if (ceHit && !peHit) { side = 'CE'; note = 'CE 12-bar high break'; }
        else if (peHit && !ceHit) { side = 'PE'; note = 'PE 12-bar high break'; }
      } else if (strategy.id === 'OPT_1HR_BREAK' && mins >= 10 * 60 + 15 && mins < 14 * 60 + 45) {
        const ceHit = ceFhHigh && ceBar.close > ceFhHigh && ceBar.close > ceBar.open && bodyRatioOf(ceBar) >= 0.45;
        const peHit = peFhHigh && peBar.close > peFhHigh && peBar.close > peBar.open && bodyRatioOf(peBar) >= 0.45;
        if (ceHit && !peHit) { side = 'CE'; note = 'CE 1st-hr high break'; }
        else if (peHit && !ceHit) { side = 'PE'; note = 'PE 1st-hr high break'; }
      } else if (strategy.id === 'PIVOT_R1_S1' && pivotR1 && pivotS1 && mins >= 9 * 60 + 25 && mins < 14 * 60 + 30) {
        if (prev.close <= pivotR1 && bar.close > pivotR1 && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = `Break R1 ₹${(pivotR1 / 100).toFixed(0)}`; }
        else if (prev.close >= pivotS1 && bar.close < pivotS1 && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = `Break S1 ₹${(pivotS1 / 100).toFixed(0)}`; }
      } else if (strategy.id === 'EMA_5_13_CROSS' && mins >= 9 * 60 + 30 && mins < 14 * 60 + 45 && spotE5[i] != null && spotE13[i] != null && spotE5[i - 1] != null && spotE13[i - 1] != null) {
        if (spotE5[i - 1] <= spotE13[i - 1] && spotE5[i] > spotE13[i] && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = 'EMA 5 crossed above 13'; }
        else if (spotE5[i - 1] >= spotE13[i - 1] && spotE5[i] < spotE13[i] && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = 'EMA 5 crossed below 13'; }
      } else if (strategy.id === 'EMA_20_RECLAIM' && mins >= 9 * 60 + 30 && mins < 14 * 60 + 45 && i >= 4 && spotE20[i] != null && spotE20[i - 1] != null) {
        const hi3 = Math.max(...daySpot.slice(i - 3, i).map((x) => x.high));
        const lo3 = Math.min(...daySpot.slice(i - 3, i).map((x) => x.low));
        if (prev.close <= spotE20[i - 1] && bar.close > spotE20[i] && bar.close > hi3 && bar.close > bar.open) { side = 'CE'; note = 'EMA20 + 3-bar reclaim'; }
        else if (prev.close >= spotE20[i - 1] && bar.close < spotE20[i] && bar.close < lo3 && bar.close < bar.open) { side = 'PE'; note = 'EMA20 + 3-bar reject'; }
      } else if (strategy.id === 'ROC_BURST' && mins >= 9 * 60 + 30 && mins < 14 * 60 + 45 && i >= 5) {
        const roc5 = daySpot[i - 5].close > 0 ? ((bar.close - daySpot[i - 5].close) / daySpot[i - 5].close) * 100 : 0;
        if (roc5 >= 0.25 && bar.close > bar.open && br >= 0.5) { side = 'CE'; note = `ROC-5 +${roc5.toFixed(2)}%`; }
        else if (roc5 <= -0.25 && bar.close < bar.open && br >= 0.5) { side = 'PE'; note = `ROC-5 ${roc5.toFixed(2)}%`; }
      } else if (strategy.id === 'STOCH_CROSS' && mins >= 9 * 60 + 35 && mins < 14 * 60 + 30 && spotStoch.k[i] != null && spotStoch.d[i] != null && spotStoch.k[i - 1] != null && spotStoch.d[i - 1] != null) {
        if (spotStoch.k[i - 1] <= spotStoch.d[i - 1] && spotStoch.k[i] > spotStoch.d[i] && spotStoch.k[i - 1] <= 28 && bar.close > bar.open) { side = 'CE'; note = `Stoch OS cross (${spotStoch.k[i].toFixed(0)})`; }
        else if (spotStoch.k[i - 1] >= spotStoch.d[i - 1] && spotStoch.k[i] < spotStoch.d[i] && spotStoch.k[i - 1] >= 72 && bar.close < bar.open) { side = 'PE'; note = `Stoch OB cross (${spotStoch.k[i].toFixed(0)})`; }
      } else if (strategy.id === 'VOL_EXPANSION' && mins >= 9 * 60 + 30 && mins < 14 * 60 + 45 && i >= 6 && rngAvg > 0) {
        const barRng = bar.high - bar.low;
        const hi5 = Math.max(...daySpot.slice(i - 5, i).map((x) => x.high));
        const lo5 = Math.min(...daySpot.slice(i - 5, i).map((x) => x.low));
        if (barRng >= rngAvg * 1.8 && br >= 0.55) {
          if (bar.close > hi5 && bar.close > bar.open) { side = 'CE'; note = 'ATR vol expansion UP'; }
          else if (bar.close < lo5 && bar.close < bar.open) { side = 'PE'; note = 'ATR vol expansion DN'; }
        }
      } else if (strategy.id === 'POWER_HR_BREAK' && phHigh && phLow && mins >= 13 * 60 + 45 && mins < 15 * 60) {
        if (prev.close <= phHigh && bar.close > phHigh && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = 'Power-hr high break'; }
        else if (prev.close >= phLow && bar.close < phLow && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = 'Power-hr low break'; }
      }

      if (side) {
        if (cfg.applyRiskLocks) {
          if (netPnlInr <= -cfg.maxDailyLossInr) {
            lockedBy = 'DAILY_LOSS_LOCK';
            lockedReason = `Daily max loss reached (₹${netPnlInr.toFixed(0)} ≤ −₹${cfg.maxDailyLossInr.toFixed(0)})`;
            side = null;
          } else if (cfg.maxConsecutiveLosses > 0 && consecutiveLosses >= cfg.maxConsecutiveLosses) {
            lockedBy = 'CONSECUTIVE_LOSS_LOCK';
            lockedReason = `Consecutive-loss lock (${consecutiveLosses}/${cfg.maxConsecutiveLosses})`;
            side = null;
          } else {
            const remainingRiskInr = Math.max(0, cfg.maxDailyLossInr + netPnlInr);
            const minRiskNeeded = cfg.roundTripChargesPerTradeInr + cfg.quantity * 3;
            if (remainingRiskInr < minRiskNeeded) {
              lockedBy = 'DAILY_LOSS_LOCK';
              lockedReason = `Remaining budget (₹${remainingRiskInr.toFixed(0)}) too small for safe 3pt SL`;
              side = null;
            } else {
              const netRoom = Math.max(0, remainingRiskInr - cfg.roundTripChargesPerTradeInr);
              const maxSlPts = Math.floor((netRoom / cfg.quantity) * 2) / 2;
              if (maxSlPts < 3) {
                lockedBy = 'DAILY_LOSS_LOCK';
                lockedReason = `Remaining budget too small for safe 3pt SL`;
                side = null;
              } else if (maxSlPts < slPts) {
                slPts = maxSlPts;
                note = `${note} · SL capped ${slPts}pt`;
              }
            }
          }
        }
      }

      if (side) {
        const optBar = side === 'CE' ? ceBar : peBar;
        if (optBar.close > 0) {
          const tick = cfg.tickSizePaise || 5;
          const entryPaise = Math.ceil(optBar.close / tick) * tick;
          const stopPaise = Math.floor((entryPaise - Math.round(slPts * 100)) / tick) * tick;
          pos = {
            side,
            openedAt: barCloseMs,
            entryPaise,
            lastOptClose: optBar.close,
            highWatermarkPaise: entryPaise,
            stopPaise,
            slPts,
            note,
            customExitTargetVwap,
          };
        }
      }
    }

    runDayHigh = Math.max(runDayHigh, bar.high);
    runDayLow = Math.min(runDayLow, bar.low);
    if (ceBar) ceDayHigh = Math.max(ceDayHigh, ceBar.high);
    if (peBar) peDayHigh = Math.max(peDayHigh, peBar.high);
  }

  if (pos) {
    const last = daySpot[daySpot.length - 1];
    closeTrade(pos.lastOptClose, last.timestamp + 300000, 'EOD_CLOSE');
  }

  const wins = trades.filter((t) => t.netPnlInr > 0);
  const losses = trades.filter((t) => t.netPnlInr < 0);
  const sumWin = wins.reduce((s, t) => s + t.netPnlInr, 0);
  const sumLoss = Math.abs(losses.reduce((s, t) => s + t.netPnlInr, 0));
  return {
    date,
    metrics: {
      trades: trades.length,
      wins: wins.length,
      losses: losses.length,
      winRatePct: trades.length ? Number(((wins.length / trades.length) * 100).toFixed(1)) : 0,
      grossPnlInr,
      chargesInr,
      netPnlInr,
      maxDrawdownInr: Number(maxDrawdownInr.toFixed(2)),
      profitFactor: sumLoss > 0 ? Number((sumWin / sumLoss).toFixed(2)) : sumWin > 0 ? 99 : 0,
      lockedBy,
      lockedReason,
    },
    trades,
  };
}

function summarizeStrategyDays(meta, dayResults) {
  let totalTrades = 0;
  let totalWins = 0;
  let totalLosses = 0;
  let totalGrossPnlInr = 0;
  let totalChargesInr = 0;
  let totalNetPnlInr = 0;
  let greenDays = 0;
  let redDays = 0;
  let maxDrawdownInr = 0;
  let sumWin = 0;
  let sumLoss = 0;
  let bestDay = null;
  let worstDay = null;

  for (const d of dayResults) {
    totalTrades += d.metrics.trades;
    totalWins += d.metrics.wins;
    totalLosses += d.metrics.losses;
    totalGrossPnlInr += d.metrics.grossPnlInr;
    totalChargesInr += d.metrics.chargesInr;
    totalNetPnlInr += d.metrics.netPnlInr;
    maxDrawdownInr = Math.max(maxDrawdownInr, d.metrics.maxDrawdownInr);
    if (d.metrics.trades > 0) {
      if (d.metrics.netPnlInr >= 0) greenDays += 1;
      else redDays += 1;
      if (!bestDay || d.metrics.netPnlInr > bestDay.netPnlInr) bestDay = { date: d.date, netPnlInr: d.metrics.netPnlInr };
      if (!worstDay || d.metrics.netPnlInr < worstDay.netPnlInr) worstDay = { date: d.date, netPnlInr: d.metrics.netPnlInr };
    }
    for (const t of d.trades || []) {
      if (t.netPnlInr > 0) sumWin += t.netPnlInr;
      else if (t.netPnlInr < 0) sumLoss += Math.abs(t.netPnlInr);
    }
  }

  return {
    ...meta,
    summary: {
      daysWithData: dayResults.length,
      greenDays,
      redDays,
      totalTrades,
      totalWins,
      totalLosses,
      winRatePct: totalTrades ? Number(((totalWins / totalTrades) * 100).toFixed(1)) : 0,
      totalGrossPnlInr: Number(totalGrossPnlInr.toFixed(2)),
      totalChargesInr: Number(totalChargesInr.toFixed(2)),
      totalNetPnlInr: Number(totalNetPnlInr.toFixed(2)),
      maxDrawdownInr: Number(maxDrawdownInr.toFixed(2)),
      profitFactor: sumLoss > 0 ? Number((sumWin / sumLoss).toFixed(2)) : sumWin > 0 ? 99 : 0,
      bestDay,
      worstDay,
    },
    days: dayResults,
  };
}

// Runs ALL 10 strategies side-by-side over the same fetched multi-day dataset.
function runStrategyLab({ allSpot5m = [], allSpot15m = [], dayBundles = [], config = {} }) {
  const cfg = normalizeLabConfig(config);
  const spot5 = normalizeBars(allSpot5m);
  const spot15 = normalizeBars(allSpot15m);
  const results = [];

  for (const strat of LAB_STRATEGIES) {
    const dayResults = [];
    for (const bundle of dayBundles) {
      const { date, weekday, selectedStrike, dayOpenSpot, ce5m, pe5m } = bundle;
      const daySpot = spot5.filter((b) => istDateKey(b.timestamp) === date);
      const priorDay = computePriorDayOHLC(spot5, date);
      const res = runSingle5mStrategy({
        strategy: strat,
        date,
        daySpot,
        dayCe: normalizeBars(ce5m || []),
        dayPe: normalizeBars(pe5m || []),
        priorDay,
        cfg,
      });
      dayResults.push({ ...res, weekday, selectedStrike, dayOpenSpot });
    }
    results.push(summarizeStrategyDays(strat, dayResults));
  }

  // Sort leaderboard: highest Net P&L first (tie-break by Profit Factor)
  results.sort((a, b) => {
    const diff = b.summary.totalNetPnlInr - a.summary.totalNetPnlInr;
    if (diff !== 0) return diff;
    return b.summary.profitFactor - a.summary.profitFactor;
  });

  return {
    config: cfg,
    daysCount: dayBundles.length,
    leaderboard: results.map((r, i) => ({ rank: i + 1, ...r })),
    winner: results[0]
      ? {
          id: results[0].id,
          name: results[0].name,
          netPnlInr: results[0].summary.totalNetPnlInr,
          winRatePct: results[0].summary.winRatePct,
          totalTrades: results[0].summary.totalTrades,
          profitFactor: results[0].summary.profitFactor,
          lowSampleWarning: results[0].summary.totalTrades < 5,
        }
      : null,
  };
}

// Shared pure evaluator for the champion strategy: Donchian 10-Bar Fast Break.
// Used identically by BOTH Live Scalper and Donchian 10 Backtest.
function evaluateDonchian10(spotBars = [], opts = {}) {
  const minBodyRatio = Number.isFinite(Number(opts.minBodyRatio)) ? Number(opts.minBodyRatio) : 0.45;
  if (!Array.isArray(spotBars) || spotBars.length < 11) {
    return {
      ready: false,
      side: null,
      barTimestamp: null,
      channelHighPaise: null,
      channelLowPaise: null,
      spotClosePaise: spotBars?.at(-1)?.close || null,
      bodyRatio: 0,
      reason: `Warming up Spot 5m bars (${spotBars?.length || 0}/11)`,
    };
  }
  const bar = spotBars[spotBars.length - 1];
  const ch = spotBars.slice(-11, -1);
  const hi = Math.max(...ch.map((x) => x.high));
  const lo = Math.min(...ch.map((x) => x.low));
  const br = bodyRatioOf(bar);
  const mins = istMinutesOfDay(bar.timestamp);
  const inWindow = mins >= 9 * 60 + 30 && mins < 14 * 60 + 45;
  if (!inWindow) {
    return {
      ready: true,
      side: null,
      barTimestamp: bar.timestamp,
      channelHighPaise: hi,
      channelLowPaise: lo,
      spotClosePaise: bar.close,
      bodyRatio: Number(br.toFixed(2)),
      reason: 'Outside Donchian-10 window (09:30–14:45 IST)',
    };
  }
  if (bar.close > hi && bar.close > bar.open && br >= minBodyRatio) {
    return {
      ready: true,
      side: 'CE',
      barTimestamp: bar.timestamp,
      channelHighPaise: hi,
      channelLowPaise: lo,
      spotClosePaise: bar.close,
      bodyRatio: Number(br.toFixed(2)),
      reason: `Spot closed ₹${(bar.close / 100).toFixed(1)} > 10-bar High ₹${(hi / 100).toFixed(1)} (body ${(br * 100).toFixed(0)}%)`,
    };
  }
  if (bar.close < lo && bar.close < bar.open && br >= minBodyRatio) {
    return {
      ready: true,
      side: 'PE',
      barTimestamp: bar.timestamp,
      channelHighPaise: hi,
      channelLowPaise: lo,
      spotClosePaise: bar.close,
      bodyRatio: Number(br.toFixed(2)),
      reason: `Spot closed ₹${(bar.close / 100).toFixed(1)} < 10-bar Low ₹${(lo / 100).toFixed(1)} (body ${(br * 100).toFixed(0)}%)`,
    };
  }
  return {
    ready: true,
    side: null,
    barTimestamp: bar.timestamp,
    channelHighPaise: hi,
    channelLowPaise: lo,
    spotClosePaise: bar.close,
    bodyRatio: Number(br.toFixed(2)),
    reason: `Watching Spot ₹${(bar.close / 100).toFixed(1)} inside 10-bar channel ₹${(lo / 100).toFixed(1)}–₹${(hi / 100).toFixed(1)}`,
  };
}

function runDonchian10Backtest({ allSpot5m = [], dayBundles = [], config = {} }) {
  const cfg = normalizeDonchian10Config(config);
  const spot5 = normalizeBars(allSpot5m);
  const strat = LAB_STRATEGIES.find((s) => s.id === 'DONCHIAN_10') || {
    id: 'DONCHIAN_10',
    name: 'Donchian 10-Bar Fast Break',
    tf: '5m',
    window: '09:30–14:45',
    style: 'Breakout',
  };
  const dayResults = [];
  for (const bundle of dayBundles) {
    const { date, weekday, selectedStrike, dayOpenSpot, ce5m, pe5m } = bundle;
    const daySpot = spot5.filter((b) => istDateKey(b.timestamp) === date);
    const priorDay = computePriorDayOHLC(spot5, date);
    const res = runSingle5mStrategy({
      strategy: strat,
      date,
      daySpot,
      dayCe: normalizeBars(ce5m || []),
      dayPe: normalizeBars(pe5m || []),
      priorDay,
      cfg,
    });
    dayResults.push({ ...res, weekday, selectedStrike, dayOpenSpot });
  }
  return summarizeStrategyDays(strat, dayResults);
}

module.exports = {
  LAB_STRATEGIES,
  normalizeLabConfig,
  normalizeDonchian10Config,
  computePriorDayOHLC,
  evaluateDonchian10,
  runDonchian10Backtest,
  runStrategyLab,
};
