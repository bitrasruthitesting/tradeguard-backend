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

// Round 3: Exact Top 20 Winners Kept (#1–#20) + 20 Completely New Popular Strategies (#21–#40) = 40 total!
const LAB_ROUND = 3;
const LAB_STRATEGIES = Object.freeze([
  // --- Kept Top 20 Winners (User's Live Leaderboard Order) ---
  { id: 'DONCHIAN_10', name: '1. Donchian 10-Bar Fast Break', tf: '5m', window: '09:30–14:45', style: 'Breakout', batch: 'core' },
  { id: 'CE_PE_MOMENTUM_DIV', name: '2. Option Premium Divergence', tf: '5m', window: '09:30–14:45', style: 'OptionFlow', batch: 'core' },
  { id: 'DONCHIAN_20', name: '3. Donchian 20-Bar Breakout', tf: '5m', window: '09:40–14:30', style: 'Breakout', batch: 'core' },
  { id: 'OPT_MOM_BURST', name: '4. Option 3-Bar Velocity Thrust', tf: '5m', window: '09:30–14:45', style: 'OptionFlow', batch: 'core' },
  { id: 'FIRST_HR_BREAK', name: '5. First-Hour Range Break', tf: '5m', window: '10:15–14:30', style: 'Breakout', batch: 'core' },
  { id: 'DONCHIAN_30', name: '6. Donchian 30-Bar Swing Break', tf: '5m', window: '09:45–14:30', style: 'Breakout', batch: 'core' },
  { id: 'OPT_DONCHIAN_12', name: '7. Option 12-Bar High Break', tf: '5m', window: '09:35–14:45', style: 'OptionFlow', batch: 'core' },
  { id: 'ORB_30M_BREAK', name: '8. 30m Range (9:15–9:45) Break', tf: '5m', window: '09:45–14:30', style: 'Breakout', batch: 'core' },
  { id: 'ROC_BURST', name: '9. ROC-5 Momentum Surge', tf: '5m', window: '09:30–14:45', style: 'Momentum', batch: 'core' },
  { id: 'VOL_EXPANSION', name: '10. ATR Volatility Expansion', tf: '5m', window: '09:30–14:45', style: 'Momentum', batch: 'core' },
  { id: 'MIDDAY_BOX_BREAK', name: '11. Midday Box Breakout', tf: '5m', window: '12:30–15:00', style: 'Breakout', batch: 'core' },
  { id: 'OPT_1HR_BREAK', name: '12. Option 1st-Hr High Break', tf: '5m', window: '10:15–14:45', style: 'OptionFlow', batch: 'core' },
  { id: 'OPT_DAY_HIGH', name: '13. Option Day-High Break', tf: '5m', window: '09:35–14:45', style: 'OptionFlow', batch: 'core' },
  { id: 'GAP_FILL_FADE', name: '14. Opening Gap-Fill Fade', tf: '5m', window: '09:25–11:15', style: 'Fade', batch: 'core' },
  { id: 'EMA_20_RECLAIM', name: '15. EMA 20 + 3-Bar Reclaim', tf: '5m', window: '09:30–14:45', style: 'Trend', batch: 'core' },
  { id: 'INSIDE_BAR_COIL', name: '16. Double Inside-Bar Breakout', tf: '5m', window: '09:30–14:45', style: 'Breakout', batch: 'core' },
  { id: 'KELTNER_BREAK', name: '17. Keltner (20,1.5) Breakout', tf: '5m', window: '09:35–14:30', style: 'Breakout', batch: 'core' },
  { id: 'HEIKIN_ASHI_THRUST', name: '18. Heikin-Ashi Flat-Base Thrust', tf: '5m', window: '09:30–14:45', style: 'Trend', batch: 'core' },
  { id: 'CAMARILLA_H3_L3_FADE', name: '19. Camarilla H3 / L3 Reversal', tf: '5m', window: '09:25–14:30', style: 'Fade', batch: 'core' },
  { id: 'PDH_PDL_TRAP', name: '20. PDH / PDL False-Break Trap', tf: '5m', window: '09:25–14:30', style: 'Reversal', batch: 'core' },
  // --- 20 Completely New Popular Unique Scalping Strategies (#21–#40) ---
  { id: 'CHANDELIER_FLIP', name: '21. Chandelier Exit (22,3) Flip', tf: '5m', window: '09:40–14:45', style: 'Trend', batch: 'new' },
  { id: 'HULL_MA_FLIP', name: '22. Hull MA (16) Slope Flip', tf: '5m', window: '09:35–14:45', style: 'Trend', batch: 'new' },
  { id: 'ADX_DI_IGNITION', name: '23. ADX (14) >22 + DI Cross', tf: '5m', window: '09:40–14:45', style: 'Momentum', batch: 'new' },
  { id: 'OPT_STRADDLE_EXP', name: '24. Option Straddle Expansion', tf: '5m', window: '09:35–14:45', style: 'OptionFlow', batch: 'new' },
  { id: 'PARABOLIC_SAR_FLIP', name: '25. Parabolic SAR (0.02,0.2) Flip', tf: '5m', window: '09:35–14:45', style: 'Trend', batch: 'new' },
  { id: 'ICHIMOKU_TK_CROSS', name: '26. Ichimoku Tenkan/Kijun Cross', tf: '5m', window: '09:45–14:30', style: 'Trend', batch: 'new' },
  { id: 'CCI_100_THRUST', name: '27. CCI (20) ±100 Thrust', tf: '5m', window: '09:40–14:45', style: 'Momentum', batch: 'new' },
  { id: 'WILLIAMS_R_BREAK', name: '28. Williams %R (14) −20/−80', tf: '5m', window: '09:35–14:45', style: 'Momentum', batch: 'new' },
  { id: 'FVG_RETEST', name: '29. Fair Value Gap (FVG) Retest', tf: '5m', window: '09:30–14:45', style: 'Breakout', batch: 'new' },
  { id: 'BOS_PULLBACK', name: '30. BOS Structure Pullback', tf: '5m', window: '09:40–14:45', style: 'Trend', batch: 'new' },
  { id: 'DOUBLE_TOP_BOTTOM', name: '31. Double Bottom / Top (W/M)', tf: '5m', window: '09:45–14:30', style: 'Reversal', batch: 'new' },
  { id: 'ENGULFING_VWAP', name: '32. Engulfing Candle at VWAP', tf: '5m', window: '09:30–14:45', style: 'Reversal', batch: 'new' },
  { id: 'TWEEZER_REVERSAL', name: '33. Tweezer Bottom / Top', tf: '5m', window: '09:35–14:30', style: 'Reversal', batch: 'new' },
  { id: 'ROUND_100_BREAK', name: '34. Round-100 Level Break', tf: '5m', window: '09:25–14:45', style: 'Levels', batch: 'new' },
  { id: 'PDC_DEFENSE', name: '35. Prev-Day Close (PDC) Bounce', tf: '5m', window: '09:25–14:30', style: 'Levels', batch: 'new' },
  { id: 'IB_FAILED_BREAK', name: '36. Initial Balance Failed-Break', tf: '5m', window: '10:15–14:30', style: 'Fade', batch: 'new' },
  { id: 'GAP_AND_GO', name: '37. Opening Gap-and-Go', tf: '5m', window: '09:25–11:15', style: 'Breakout', batch: 'new' },
  { id: 'AFTERNOON_VWAP_RESUME', name: '38. Post-13:00 VWAP Resume', tf: '5m', window: '13:00–14:45', style: 'Trend', batch: 'new' },
  { id: 'CLOSING_BURST', name: '39. Closing-Burst (14:40–15:00)', tf: '5m', window: '14:40–15:00', style: 'Momentum', batch: 'new' },
  { id: 'OPT_VOL_CLIMAX_BREAK', name: '40. Option Vol Climax Breakout', tf: '5m', window: '09:30–14:45', style: 'OptionFlow', batch: 'new' },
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

function heikinAshiSeries(bars) {
  const out = [];
  for (let i = 0; i < bars.length; i += 1) {
    const b = bars[i];
    const close = (b.open + b.high + b.low + b.close) / 4;
    const open = i === 0 ? (b.open + b.close) / 2 : (out[i - 1].open + out[i - 1].close) / 2;
    const high = Math.max(b.high, open, close);
    const low = Math.min(b.low, open, close);
    out.push({ open, high, low, close });
  }
  return out;
}

function wmaSeries(values, period) {
  const out = new Array(values.length).fill(null);
  const denom = (period * (period + 1)) / 2;
  for (let i = period - 1; i < values.length; i += 1) {
    let sum = 0;
    let ok = true;
    for (let j = 0; j < period; j += 1) {
      const v = values[i - period + 1 + j];
      if (v == null) { ok = false; break; }
      sum += v * (j + 1);
    }
    if (ok) out[i] = sum / denom;
  }
  return out;
}

function hullMaSeries(closes, period = 16) {
  const half = Math.max(2, Math.round(period / 2));
  const sq = Math.max(2, Math.round(Math.sqrt(period)));
  const wHalf = wmaSeries(closes, half);
  const wFull = wmaSeries(closes, period);
  const raw = closes.map((_, i) => (wHalf[i] != null && wFull[i] != null ? 2 * wHalf[i] - wFull[i] : null));
  return wmaSeries(raw, sq);
}

function chandelierDirSeries(bars, period = 22, mult = 3) {
  const out = new Array(bars.length).fill(null);
  if (bars.length < period + 2) return out;
  const trs = bars.map((b, i) =>
    i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close)),
  );
  let dir = 1;
  for (let i = period; i < bars.length; i += 1) {
    const atr = trs.slice(i - period + 1, i + 1).reduce((s, v) => s + v, 0) / period;
    const sl = bars.slice(i - period + 1, i + 1);
    const hh = Math.max(...sl.map((b) => b.high));
    const ll = Math.min(...sl.map((b) => b.low));
    const longStop = hh - mult * atr;
    const shortStop = ll + mult * atr;
    if (bars[i].close > shortStop) dir = 1;
    else if (bars[i].close < longStop) dir = -1;
    out[i] = dir;
  }
  return out;
}

function adxDiSeries(bars, period = 14) {
  const out = bars.map(() => ({ adx: null, plusDi: null, minusDi: null }));
  if (bars.length < period * 2) return out;
  const tr = [0];
  const pdm = [0];
  const mdm = [0];
  for (let i = 1; i < bars.length; i += 1) {
    const up = bars[i].high - bars[i - 1].high;
    const dn = bars[i - 1].low - bars[i].low;
    pdm.push(up > dn && up > 0 ? up : 0);
    mdm.push(dn > up && dn > 0 ? dn : 0);
    tr.push(Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - bars[i - 1].close), Math.abs(bars[i].low - bars[i - 1].close)));
  }
  let sTr = tr.slice(1, period + 1).reduce((a, b) => a + b, 0);
  let sP = pdm.slice(1, period + 1).reduce((a, b) => a + b, 0);
  let sM = mdm.slice(1, period + 1).reduce((a, b) => a + b, 0);
  const dxArr = [];
  for (let i = period; i < bars.length; i += 1) {
    if (i > period) {
      sTr = sTr - sTr / period + tr[i];
      sP = sP - sP / period + pdm[i];
      sM = sM - sM / period + mdm[i];
    }
    const plusDi = sTr > 0 ? (100 * sP) / sTr : 0;
    const minusDi = sTr > 0 ? (100 * sM) / sTr : 0;
    const dx = plusDi + minusDi > 0 ? (100 * Math.abs(plusDi - minusDi)) / (plusDi + minusDi) : 0;
    dxArr.push(dx);
    let adx = null;
    if (dxArr.length >= period) {
      adx = dxArr.slice(-period).reduce((a, b) => a + b, 0) / period;
    }
    out[i] = { adx, plusDi, minusDi };
  }
  return out;
}

function psarDirSeries(bars, step = 0.02, maxAf = 0.2) {
  const out = new Array(bars.length).fill(null);
  if (bars.length < 3) return out;
  let bull = bars[1].close >= bars[0].close;
  let af = step;
  let ep = bull ? Math.max(bars[0].high, bars[1].high) : Math.min(bars[0].low, bars[1].low);
  let sar = bull ? Math.min(bars[0].low, bars[1].low) : Math.max(bars[0].high, bars[1].high);
  out[1] = bull ? 1 : -1;
  for (let i = 2; i < bars.length; i += 1) {
    sar = sar + af * (ep - sar);
    if (bull) {
      sar = Math.min(sar, bars[i - 1].low, bars[i - 2].low);
      if (bars[i].low < sar) {
        bull = false;
        sar = ep;
        ep = bars[i].low;
        af = step;
      } else if (bars[i].high > ep) {
        ep = bars[i].high;
        af = Math.min(maxAf, af + step);
      }
    } else {
      sar = Math.max(sar, bars[i - 1].high, bars[i - 2].high);
      if (bars[i].high > sar) {
        bull = true;
        sar = ep;
        ep = bars[i].high;
        af = step;
      } else if (bars[i].low < ep) {
        ep = bars[i].low;
        af = Math.min(maxAf, af + step);
      }
    }
    out[i] = bull ? 1 : -1;
  }
  return out;
}

function ichimokuTKSeries(bars, tenkanP = 9, kijunP = 26) {
  const midOf = (idx, p) => {
    if (idx < p - 1) return null;
    const sl = bars.slice(idx - p + 1, idx + 1);
    return (Math.max(...sl.map((b) => b.high)) + Math.min(...sl.map((b) => b.low))) / 2;
  };
  return bars.map((_, i) => ({ tenkan: midOf(i, tenkanP), kijun: midOf(i, kijunP) }));
}

function cciSeries(bars, period = 20) {
  const out = new Array(bars.length).fill(null);
  const tps = bars.map((b) => (b.high + b.low + b.close) / 3);
  for (let i = period - 1; i < bars.length; i += 1) {
    const sl = tps.slice(i - period + 1, i + 1);
    const mean = sl.reduce((a, b) => a + b, 0) / period;
    const md = sl.reduce((a, b) => a + Math.abs(b - mean), 0) / period;
    out[i] = md > 0 ? (tps[i] - mean) / (0.015 * md) : 0;
  }
  return out;
}

function williamsRSeries(bars, period = 14) {
  const out = new Array(bars.length).fill(null);
  for (let i = period - 1; i < bars.length; i += 1) {
    const sl = bars.slice(i - period + 1, i + 1);
    const hh = Math.max(...sl.map((b) => b.high));
    const ll = Math.min(...sl.map((b) => b.low));
    out[i] = hh > ll ? ((hh - bars[i].close) / (hh - ll)) * -100 : -50;
  }
  return out;
}

// Generic 5m day runner for any strategy signal callback (apples-to-apples option execution).
function runSingle5mStrategy({ strategy, date, daySpot, dayCe, dayPe, priorDay, cfg }) {
  const ceMap = new Map(dayCe.map((b) => [b.timestamp, b]));
  const peMap = new Map(dayPe.map((b) => [b.timestamp, b]));
  const spotCloses = daySpot.map((b) => b.close);
  const spotVwaps = sessionVwaps(daySpot);
  const spotKC = keltnerSeries(daySpot, 20, 1.5);
  const spotE20 = emaSeries(spotCloses, 20);
  const spotHA = heikinAshiSeries(daySpot);
  const spotChand = chandelierDirSeries(daySpot, 22, 3);
  const spotHma = hullMaSeries(spotCloses, 16);
  const spotAdx = adxDiSeries(daySpot, 14);
  const spotPsar = psarDirSeries(daySpot, 0.02, 0.2);
  const spotIchi = ichimokuTKSeries(daySpot, 9, 26);
  const spotCci = cciSeries(daySpot, 20);
  const spotWr = williamsRSeries(daySpot, 14);

  // Ranges: 10m (09:15–09:25), 30m (09:15–09:45), 1st-Hour (09:15–10:15), Midday (11:00–12:30)
  const r10Bars = daySpot.filter((b) => { const m = istMinutesOfDay(b.timestamp); return m >= 555 && m < 565; });
  const r10High = r10Bars.length >= 2 ? Math.max(...r10Bars.map((b) => b.high)) : null;
  const r10Low = r10Bars.length >= 2 ? Math.min(...r10Bars.map((b) => b.low)) : null;
  const r30Bars = daySpot.filter((b) => { const m = istMinutesOfDay(b.timestamp); return m >= 555 && m < 585; });
  const r30High = r30Bars.length >= 4 ? Math.max(...r30Bars.map((b) => b.high)) : null;
  const r30Low = r30Bars.length >= 4 ? Math.min(...r30Bars.map((b) => b.low)) : null;
  const fhBars = daySpot.filter((b) => { const m = istMinutesOfDay(b.timestamp); return m >= 555 && m < 615; });
  const fhHigh = fhBars.length >= 6 ? Math.max(...fhBars.map((b) => b.high)) : null;
  const fhLow = fhBars.length >= 6 ? Math.min(...fhBars.map((b) => b.low)) : null;
  const mbBars = daySpot.filter((b) => { const m = istMinutesOfDay(b.timestamp); return m >= 660 && m < 750; });
  const mbHigh = mbBars.length >= 6 ? Math.max(...mbBars.map((b) => b.high)) : null;
  const mbLow = mbBars.length >= 6 ? Math.min(...mbBars.map((b) => b.low)) : null;
  const ceFhBars = dayCe.filter((b) => { const m = istMinutesOfDay(b.timestamp); return m >= 555 && m < 615; });
  const peFhBars = dayPe.filter((b) => { const m = istMinutesOfDay(b.timestamp); return m >= 555 && m < 615; });
  const ceFhHigh = ceFhBars.length >= 6 ? Math.max(...ceFhBars.map((b) => b.high)) : null;
  const peFhHigh = peFhBars.length >= 6 ? Math.max(...peFhBars.map((b) => b.high)) : null;

  const pdRange = priorDay ? priorDay.high - priorDay.low : 0;
  const camH3 = priorDay ? priorDay.close + pdRange * 0.275 : null;
  const camL3 = priorDay ? priorDay.close - pdRange * 0.275 : null;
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

      // --- KEPT TOP 20 WINNERS (#1–#20) ---
      if (strategy.id === 'DONCHIAN_10' && mins >= 9 * 60 + 30 && mins < 14 * 60 + 45 && i >= 10) {
        const ch = daySpot.slice(i - 10, i);
        const hi = Math.max(...ch.map((x) => x.high));
        const lo = Math.min(...ch.map((x) => x.low));
        if (bar.close > hi && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = 'Donchian 10-bar high'; }
        else if (bar.close < lo && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = 'Donchian 10-bar low'; }
      } else if (strategy.id === 'CE_PE_MOMENTUM_DIV' && mins >= 9 * 60 + 30 && mins < 14 * 60 + 45) {
        const ceIdx = optIdxFor('CE');
        const peIdx = optIdxFor('PE');
        if (ceIdx >= 3 && peIdx >= 3) {
          const cePct3 = dayCe[ceIdx - 3].close > 0 ? ((ceBar.close - dayCe[ceIdx - 3].close) / dayCe[ceIdx - 3].close) * 100 : 0;
          const pePct3 = dayPe[peIdx - 3].close > 0 ? ((peBar.close - dayPe[peIdx - 3].close) / dayPe[peIdx - 3].close) * 100 : 0;
          const ceVAvg = optVolAvg(ts, 'CE');
          const peVAvg = optVolAvg(ts, 'PE');
          if (cePct3 >= 4 && pePct3 <= -4 && ceBar.close > ceBar.open && (ceVAvg <= 0 || ceBar.volume >= ceVAvg * 1.1)) { side = 'CE'; note = `CE +${cePct3.toFixed(1)}% vs PE ${pePct3.toFixed(1)}%`; }
          else if (pePct3 >= 4 && cePct3 <= -4 && peBar.close > peBar.open && (peVAvg <= 0 || peBar.volume >= peVAvg * 1.1)) { side = 'PE'; note = `PE +${pePct3.toFixed(1)}% vs CE ${cePct3.toFixed(1)}%`; }
        }
      } else if (strategy.id === 'DONCHIAN_20' && mins >= 9 * 60 + 40 && mins < 14 * 60 + 30 && i >= 20) {
        const ch = daySpot.slice(i - 20, i);
        const hi = Math.max(...ch.map((x) => x.high));
        const lo = Math.min(...ch.map((x) => x.low));
        if (bar.close > hi && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = 'Donchian 20-bar high'; }
        else if (bar.close < lo && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = 'Donchian 20-bar low'; }
      } else if (strategy.id === 'OPT_MOM_BURST' && mins >= 9 * 60 + 30 && mins < 14 * 60 + 45) {
        const ceIdx = optIdxFor('CE');
        const peIdx = optIdxFor('PE');
        if (ceIdx >= 3 && peIdx >= 3) {
          const ceUp3 = dayCe[ceIdx].close > dayCe[ceIdx - 1].close && dayCe[ceIdx - 1].close > dayCe[ceIdx - 2].close && dayCe[ceIdx - 2].close > dayCe[ceIdx - 3].close;
          const peUp3 = dayPe[peIdx].close > dayPe[peIdx - 1].close && dayPe[peIdx - 1].close > dayPe[peIdx - 2].close && dayPe[peIdx - 2].close > dayPe[peIdx - 3].close;
          const cePct3 = dayCe[ceIdx - 3].close > 0 ? ((ceBar.close - dayCe[ceIdx - 3].close) / dayCe[ceIdx - 3].close) * 100 : 0;
          const pePct3 = dayPe[peIdx - 3].close > 0 ? ((peBar.close - dayPe[peIdx - 3].close) / dayPe[peIdx - 3].close) * 100 : 0;
          if (ceUp3 && cePct3 >= 6 && peBar.close <= dayPe[peIdx - 1].close) { side = 'CE'; note = `CE 3-bar +${cePct3.toFixed(1)}%`; }
          else if (peUp3 && pePct3 >= 6 && ceBar.close <= dayCe[ceIdx - 1].close) { side = 'PE'; note = `PE 3-bar +${pePct3.toFixed(1)}%`; }
        }
      } else if (strategy.id === 'FIRST_HR_BREAK' && fhHigh && fhLow && mins >= 10 * 60 + 15 && mins < 14 * 60 + 30) {
        if (prev.close <= fhHigh && bar.close > fhHigh && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = '1st-hour high break'; }
        else if (prev.close >= fhLow && bar.close < fhLow && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = '1st-hour low break'; }
      } else if (strategy.id === 'DONCHIAN_30' && mins >= 9 * 60 + 45 && mins < 14 * 60 + 30 && i >= 30) {
        const ch = daySpot.slice(i - 30, i);
        const hi = Math.max(...ch.map((x) => x.high));
        const lo = Math.min(...ch.map((x) => x.low));
        if (bar.close > hi && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = 'Donchian 30-bar high'; }
        else if (bar.close < lo && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = 'Donchian 30-bar low'; }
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
      } else if (strategy.id === 'ORB_30M_BREAK' && r30High && r30Low && mins >= 9 * 60 + 45 && mins < 14 * 60 + 30) {
        if (prev.close <= r30High && bar.close > r30High && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = '30m range high break'; }
        else if (prev.close >= r30Low && bar.close < r30Low && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = '30m range low break'; }
      } else if (strategy.id === 'ROC_BURST' && mins >= 9 * 60 + 30 && mins < 14 * 60 + 45 && i >= 5) {
        const roc5 = daySpot[i - 5].close > 0 ? ((bar.close - daySpot[i - 5].close) / daySpot[i - 5].close) * 100 : 0;
        if (roc5 >= 0.25 && bar.close > bar.open && br >= 0.5) { side = 'CE'; note = `ROC-5 +${roc5.toFixed(2)}%`; }
        else if (roc5 <= -0.25 && bar.close < bar.open && br >= 0.5) { side = 'PE'; note = `ROC-5 ${roc5.toFixed(2)}%`; }
      } else if (strategy.id === 'VOL_EXPANSION' && mins >= 9 * 60 + 30 && mins < 14 * 60 + 45 && i >= 6 && rngAvg > 0) {
        const barRng = bar.high - bar.low;
        const hi5 = Math.max(...daySpot.slice(i - 5, i).map((x) => x.high));
        const lo5 = Math.min(...daySpot.slice(i - 5, i).map((x) => x.low));
        if (barRng >= rngAvg * 1.8 && br >= 0.55) {
          if (bar.close > hi5 && bar.close > bar.open) { side = 'CE'; note = 'ATR vol expansion UP'; }
          else if (bar.close < lo5 && bar.close < bar.open) { side = 'PE'; note = 'ATR vol expansion DN'; }
        }
      } else if (strategy.id === 'MIDDAY_BOX_BREAK' && mbHigh && mbLow && mins >= 12 * 60 + 30 && mins < 15 * 60) {
        if (prev.close <= mbHigh && bar.close > mbHigh && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = 'Midday box break UP'; }
        else if (prev.close >= mbLow && bar.close < mbLow && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = 'Midday box break DN'; }
      } else if (strategy.id === 'OPT_1HR_BREAK' && mins >= 10 * 60 + 15 && mins < 14 * 60 + 45) {
        const ceHit = ceFhHigh && ceBar.close > ceFhHigh && ceBar.close > ceBar.open && bodyRatioOf(ceBar) >= 0.45;
        const peHit = peFhHigh && peBar.close > peFhHigh && peBar.close > peBar.open && bodyRatioOf(peBar) >= 0.45;
        if (ceHit && !peHit) { side = 'CE'; note = 'CE 1st-hr high break'; }
        else if (peHit && !ceHit) { side = 'PE'; note = 'PE 1st-hr high break'; }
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
      } else if (strategy.id === 'EMA_20_RECLAIM' && mins >= 9 * 60 + 30 && mins < 14 * 60 + 45 && i >= 4 && spotE20[i] != null && spotE20[i - 1] != null) {
        const hi3 = Math.max(...daySpot.slice(i - 3, i).map((x) => x.high));
        const lo3 = Math.min(...daySpot.slice(i - 3, i).map((x) => x.low));
        if (prev.close <= spotE20[i - 1] && bar.close > spotE20[i] && bar.close > hi3 && bar.close > bar.open) { side = 'CE'; note = 'EMA20 + 3-bar reclaim'; }
        else if (prev.close >= spotE20[i - 1] && bar.close < spotE20[i] && bar.close < lo3 && bar.close < bar.open) { side = 'PE'; note = 'EMA20 + 3-bar reject'; }
      } else if (strategy.id === 'INSIDE_BAR_COIL' && mins >= 9 * 60 + 30 && mins < 14 * 60 + 45 && i >= 2) {
        const prev2 = daySpot[i - 2];
        const prevRng = prev.high - prev.low;
        const p2Rng = Math.max(1, prev2.high - prev2.low);
        const inside = prev.high <= prev2.high && prev.low >= prev2.low && prevRng <= p2Rng * 0.85;
        if (inside && bar.close > prev2.high && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = 'Inside-bar break UP'; }
        else if (inside && bar.close < prev2.low && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = 'Inside-bar break DN'; }
      } else if (strategy.id === 'KELTNER_BREAK' && mins >= 9 * 60 + 35 && mins < 14 * 60 + 30 && spotKC[i] && spotKC[i - 1]) {
        if (prev.close <= spotKC[i - 1].upper && bar.close > spotKC[i].upper && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = 'Keltner upper break'; }
        else if (prev.close >= spotKC[i - 1].lower && bar.close < spotKC[i].lower && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = 'Keltner lower break'; }
      } else if (strategy.id === 'HEIKIN_ASHI_THRUST' && mins >= 9 * 60 + 30 && mins < 14 * 60 + 45 && i >= 2) {
        const ha = spotHA[i];
        const haP = spotHA[i - 1];
        const haRng = Math.max(1, ha.high - ha.low);
        const bullFlat = haP.close < haP.open && ha.close > ha.open && (ha.open - ha.low) / haRng <= 0.08 && bar.close > bar.open;
        const bearFlat = haP.close > haP.open && ha.close < ha.open && (ha.high - ha.open) / haRng <= 0.08 && bar.close < bar.open;
        if (bullFlat) { side = 'CE'; note = 'HA flat-base thrust UP'; }
        else if (bearFlat) { side = 'PE'; note = 'HA flat-top thrust DN'; }
      } else if (strategy.id === 'CAMARILLA_H3_L3_FADE' && camH3 && camL3 && mins >= 9 * 60 + 25 && mins < 14 * 60 + 30) {
        if (bar.high >= camH3 && bar.close < camH3 && bar.close < bar.open && br >= 0.4) { side = 'PE'; note = `Camarilla H3 fade ₹${(camH3 / 100).toFixed(0)}`; }
        else if (bar.low <= camL3 && bar.close > camL3 && bar.close > bar.open && br >= 0.4) { side = 'CE'; note = `Camarilla L3 bounce ₹${(camL3 / 100).toFixed(0)}`; }
      } else if (strategy.id === 'PDH_PDL_TRAP' && priorDay && mins >= 9 * 60 + 25 && mins < 14 * 60 + 30) {
        if (bar.high > priorDay.high && bar.close < priorDay.high && upperWickRatioOf(bar) >= 0.4) { side = 'PE'; note = `PDH sweep trap ₹${(priorDay.high / 100).toFixed(0)}`; }
        else if (bar.low < priorDay.low && bar.close > priorDay.low && lowerWickRatioOf(bar) >= 0.4) { side = 'CE'; note = `PDL sweep trap ₹${(priorDay.low / 100).toFixed(0)}`; }
      // --- 20 COMPLETELY NEW POPULAR UNIQUE STRATEGIES (#21–#40) ---
      } else if (strategy.id === 'CHANDELIER_FLIP' && mins >= 9 * 60 + 40 && mins < 14 * 60 + 45 && spotChand[i] != null && spotChand[i - 1] != null) {
        if (spotChand[i - 1] === -1 && spotChand[i] === 1 && bar.close > bar.open && br >= 0.4) { side = 'CE'; note = 'Chandelier flip BULL'; }
        else if (spotChand[i - 1] === 1 && spotChand[i] === -1 && bar.close < bar.open && br >= 0.4) { side = 'PE'; note = 'Chandelier flip BEAR'; }
      } else if (strategy.id === 'HULL_MA_FLIP' && mins >= 9 * 60 + 35 && mins < 14 * 60 + 45 && i >= 2 && spotHma[i] != null && spotHma[i - 1] != null && spotHma[i - 2] != null) {
        if (spotHma[i - 1] <= spotHma[i - 2] && spotHma[i] > spotHma[i - 1] && bar.close > spotHma[i] && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = 'Hull MA(16) turn UP'; }
        else if (spotHma[i - 1] >= spotHma[i - 2] && spotHma[i] < spotHma[i - 1] && bar.close < spotHma[i] && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = 'Hull MA(16) turn DN'; }
      } else if (strategy.id === 'ADX_DI_IGNITION' && mins >= 9 * 60 + 40 && mins < 14 * 60 + 45 && spotAdx[i].adx != null && spotAdx[i - 1].plusDi != null) {
        const a = spotAdx[i];
        const ap = spotAdx[i - 1];
        if (a.adx >= 22 && ap.plusDi <= ap.minusDi && a.plusDi > a.minusDi && bar.close > bar.open) { side = 'CE'; note = `ADX ${a.adx.toFixed(0)} +DI cross`; }
        else if (a.adx >= 22 && ap.minusDi <= ap.plusDi && a.minusDi > a.plusDi && bar.close < bar.open) { side = 'PE'; note = `ADX ${a.adx.toFixed(0)} −DI cross`; }
      } else if (strategy.id === 'OPT_STRADDLE_EXP' && mins >= 9 * 60 + 35 && mins < 14 * 60 + 45) {
        const ceIdx = optIdxFor('CE');
        const peIdx = optIdxFor('PE');
        if (ceIdx >= 3 && peIdx >= 3) {
          const stradNow = ceBar.close + peBar.close;
          const stradPrev = dayCe[ceIdx - 3].close + dayPe[peIdx - 3].close;
          const stradPct = stradPrev > 0 ? ((stradNow - stradPrev) / stradPrev) * 100 : 0;
          const ceGain = ceBar.close - dayCe[ceIdx - 3].close;
          const peGain = peBar.close - dayPe[peIdx - 3].close;
          if (stradPct >= 3 && ceGain > peGain && ceBar.close > ceBar.open) { side = 'CE'; note = `Straddle +${stradPct.toFixed(1)}% CE lead`; }
          else if (stradPct >= 3 && peGain > ceGain && peBar.close > peBar.open) { side = 'PE'; note = `Straddle +${stradPct.toFixed(1)}% PE lead`; }
        }
      } else if (strategy.id === 'PARABOLIC_SAR_FLIP' && mins >= 9 * 60 + 35 && mins < 14 * 60 + 45 && spotPsar[i] != null && spotPsar[i - 1] != null) {
        if (spotPsar[i - 1] === -1 && spotPsar[i] === 1 && bar.close > bar.open && br >= 0.4) { side = 'CE'; note = 'PSAR first dot UP'; }
        else if (spotPsar[i - 1] === 1 && spotPsar[i] === -1 && bar.close < bar.open && br >= 0.4) { side = 'PE'; note = 'PSAR first dot DN'; }
      } else if (strategy.id === 'ICHIMOKU_TK_CROSS' && mins >= 9 * 60 + 45 && mins < 14 * 60 + 30 && spotIchi[i].kijun != null && spotIchi[i - 1].kijun != null) {
        const ic = spotIchi[i];
        const ip = spotIchi[i - 1];
        if (ip.tenkan <= ip.kijun && ic.tenkan > ic.kijun && bar.close > ic.kijun && bar.close > bar.open) { side = 'CE'; note = 'Ichimoku TK cross UP'; }
        else if (ip.tenkan >= ip.kijun && ic.tenkan < ic.kijun && bar.close < ic.kijun && bar.close < bar.open) { side = 'PE'; note = 'Ichimoku TK cross DN'; }
      } else if (strategy.id === 'CCI_100_THRUST' && mins >= 9 * 60 + 40 && mins < 14 * 60 + 45 && spotCci[i] != null && spotCci[i - 1] != null) {
        if (spotCci[i - 1] <= 100 && spotCci[i] > 100 && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = `CCI +${spotCci[i].toFixed(0)} break`; }
        else if (spotCci[i - 1] >= -100 && spotCci[i] < -100 && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = `CCI ${spotCci[i].toFixed(0)} break`; }
      } else if (strategy.id === 'WILLIAMS_R_BREAK' && mins >= 9 * 60 + 35 && mins < 14 * 60 + 45 && spotWr[i] != null && spotWr[i - 1] != null) {
        if (spotWr[i - 1] <= -20 && spotWr[i] > -20 && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = `Williams %R ${spotWr[i].toFixed(0)} thrust`; }
        else if (spotWr[i - 1] >= -80 && spotWr[i] < -80 && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = `Williams %R ${spotWr[i].toFixed(0)} thrust`; }
      } else if (strategy.id === 'FVG_RETEST' && mins >= 9 * 60 + 30 && mins < 14 * 60 + 45 && i >= 3) {
        const b1 = daySpot[i - 3];
        const b3 = daySpot[i - 1];
        const bullFvg = b3.low > b1.high;
        const bearFvg = b3.high < b1.low;
        if (bullFvg && bar.low <= b3.low && bar.low >= b1.high && bar.close > b3.low && bar.close > bar.open) { side = 'CE'; note = 'Bullish FVG retest'; }
        else if (bearFvg && bar.high >= b3.high && bar.high <= b1.low && bar.close < b3.high && bar.close < bar.open) { side = 'PE'; note = 'Bearish FVG retest'; }
      } else if (strategy.id === 'BOS_PULLBACK' && mins >= 9 * 60 + 40 && mins < 14 * 60 + 45 && i >= 12) {
        const swingHi = Math.max(...daySpot.slice(i - 12, i - 2).map((x) => x.high));
        const swingLo = Math.min(...daySpot.slice(i - 12, i - 2).map((x) => x.low));
        const brokeUp = daySpot[i - 2].close > swingHi && prev.low <= swingHi * 1.0008 && bar.close > prev.high;
        const brokeDn = daySpot[i - 2].close < swingLo && prev.high >= swingLo * 0.9992 && bar.close < prev.low;
        if (brokeUp && bar.close > bar.open) { side = 'CE'; note = 'BOS pullback UP'; }
        else if (brokeDn && bar.close < bar.open) { side = 'PE'; note = 'BOS pullback DN'; }
      } else if (strategy.id === 'DOUBLE_TOP_BOTTOM' && mins >= 9 * 60 + 45 && mins < 14 * 60 + 30 && i >= 14) {
        const win = daySpot.slice(i - 14, i);
        const half = Math.floor(win.length / 2);
        const firstH = win.slice(0, half);
        const secH = win.slice(half);
        const l1 = Math.min(...firstH.map((x) => x.low));
        const l2 = Math.min(...secH.map((x) => x.low));
        const neckUp = Math.max(...firstH.slice(-3).map((x) => x.high), ...secH.slice(0, 3).map((x) => x.high));
        const h1 = Math.max(...firstH.map((x) => x.high));
        const h2 = Math.max(...secH.map((x) => x.high));
        const neckDn = Math.min(...firstH.slice(-3).map((x) => x.low), ...secH.slice(0, 3).map((x) => x.low));
        if (Math.abs(l1 - l2) / Math.max(1, l1) <= 0.0012 && prev.close <= neckUp && bar.close > neckUp && bar.close > bar.open) { side = 'CE'; note = 'Double-Bottom W break'; }
        else if (Math.abs(h1 - h2) / Math.max(1, h1) <= 0.0012 && prev.close >= neckDn && bar.close < neckDn && bar.close < bar.open) { side = 'PE'; note = 'Double-Top M break'; }
      } else if (strategy.id === 'ENGULFING_VWAP' && mins >= 9 * 60 + 30 && mins < 14 * 60 + 45) {
        const bullEng = prev.close < prev.open && bar.close > bar.open && bar.close >= prev.open && bar.open <= prev.close;
        const bearEng = prev.close > prev.open && bar.close < bar.open && bar.close <= prev.open && bar.open >= prev.close;
        const nearVw = bar.low <= vw * 1.0005 && bar.high >= vw * 0.9995;
        if (nearVw && bullEng && bar.close > vw) { side = 'CE'; note = 'Bull engulfing at VWAP'; }
        else if (nearVw && bearEng && bar.close < vw) { side = 'PE'; note = 'Bear engulfing at VWAP'; }
      } else if (strategy.id === 'TWEEZER_REVERSAL' && mins >= 9 * 60 + 35 && mins < 14 * 60 + 30 && i >= 6) {
        const lo6 = Math.min(...daySpot.slice(i - 6, i - 1).map((x) => x.low));
        const hi6 = Math.max(...daySpot.slice(i - 6, i - 1).map((x) => x.high));
        const twBot = prev.close < prev.open && bar.close > bar.open && Math.abs(bar.low - prev.low) / Math.max(1, bar.low) <= 0.00035 && Math.min(bar.low, prev.low) <= lo6;
        const twTop = prev.close > prev.open && bar.close < bar.open && Math.abs(bar.high - prev.high) / Math.max(1, bar.high) <= 0.00035 && Math.max(bar.high, prev.high) >= hi6;
        if (twBot) { side = 'CE'; note = 'Tweezer bottom bounce'; }
        else if (twTop) { side = 'PE'; note = 'Tweezer top reject'; }
      } else if (strategy.id === 'ROUND_100_BREAK' && mins >= 9 * 60 + 25 && mins < 14 * 60 + 45) {
        const pStep = Math.floor(prev.close / 10000);
        const cStep = Math.floor(bar.close / 10000);
        if (cStep > pStep && bar.close > bar.open && br >= 0.5) { side = 'CE'; note = `Break round ₹${cStep * 100}`; }
        else if (cStep < pStep && bar.close < bar.open && br >= 0.5) { side = 'PE'; note = `Break round ₹${pStep * 100}`; }
      } else if (strategy.id === 'PDC_DEFENSE' && priorDay && mins >= 9 * 60 + 25 && mins < 14 * 60 + 30) {
        const pdc = priorDay.close;
        if (bar.low <= pdc && bar.close > pdc && bar.close > bar.open && br >= 0.4) { side = 'CE'; note = `PDC defense ₹${(pdc / 100).toFixed(0)}`; }
        else if (bar.high >= pdc && bar.close < pdc && bar.close < bar.open && br >= 0.4) { side = 'PE'; note = `PDC reject ₹${(pdc / 100).toFixed(0)}`; }
      } else if (strategy.id === 'IB_FAILED_BREAK' && fhHigh && fhLow && mins >= 10 * 60 + 15 && mins < 14 * 60 + 30) {
        if (prev.high > fhHigh && bar.close < fhHigh && bar.close < bar.open && br >= 0.4) { side = 'PE'; note = '1st-hr failed break UP'; }
        else if (prev.low < fhLow && bar.close > fhLow && bar.close > bar.open && br >= 0.4) { side = 'CE'; note = '1st-hr failed break DN'; }
      } else if (strategy.id === 'GAP_AND_GO' && priorDay && r10High && r10Low && Math.abs(gapPct) >= 0.25 && mins >= 9 * 60 + 25 && mins < 11 * 60 + 15) {
        if (gapPct >= 0.25 && prev.close <= r10High && bar.close > r10High && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = `Gap-and-Go +${gapPct.toFixed(2)}%`; }
        else if (gapPct <= -0.25 && prev.close >= r10Low && bar.close < r10Low && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = `Gap-and-Go ${gapPct.toFixed(2)}%`; }
      } else if (strategy.id === 'AFTERNOON_VWAP_RESUME' && mins >= 13 * 60 && mins < 14 * 60 + 45) {
        const upMorning = dayOpenSpot > 0 && prev.close > dayOpenSpot;
        const dnMorning = dayOpenSpot > 0 && prev.close < dayOpenSpot;
        if (upMorning && bar.low <= vw * 1.0008 && bar.close > vw && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = 'PM VWAP trend resume UP'; }
        else if (dnMorning && bar.high >= vw * 0.9992 && bar.close < vw && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = 'PM VWAP trend resume DN'; }
      } else if (strategy.id === 'CLOSING_BURST' && mins >= 14 * 60 + 40 && mins < 15 * 60 && i >= 10) {
        const ch = daySpot.slice(i - 10, i);
        const hi = Math.max(...ch.map((x) => x.high));
        const lo = Math.min(...ch.map((x) => x.low));
        if (bar.close > hi && bar.close > bar.open && br >= 0.5) { side = 'CE'; note = 'Closing burst UP'; }
        else if (bar.close < lo && bar.close < bar.open && br >= 0.5) { side = 'PE'; note = 'Closing burst DN'; }
      } else if (strategy.id === 'OPT_VOL_CLIMAX_BREAK' && mins >= 9 * 60 + 30 && mins < 14 * 60 + 45) {
        const ceIdx = optIdxFor('CE');
        const peIdx = optIdxFor('PE');
        if (ceIdx >= 6 && peIdx >= 6) {
          const ceVAvg = optVolAvg(ts, 'CE');
          const peVAvg = optVolAvg(ts, 'PE');
          const ceHi5 = Math.max(...dayCe.slice(ceIdx - 5, ceIdx).map((x) => x.high));
          const peLo5 = Math.min(...dayPe.slice(peIdx - 5, peIdx).map((x) => x.low));
          const peHi5 = Math.max(...dayPe.slice(peIdx - 5, peIdx).map((x) => x.high));
          const ceLo5 = Math.min(...dayCe.slice(ceIdx - 5, ceIdx).map((x) => x.low));
          if (ceBar.close > ceHi5 && peBar.close < peLo5 && ceBar.close > ceBar.open && (ceVAvg <= 0 || ceBar.volume >= ceVAvg * 2.5)) { side = 'CE'; note = 'CE vol climax 2.5x'; }
          else if (peBar.close > peHi5 && ceBar.close < ceLo5 && peBar.close > peBar.open && (peVAvg <= 0 || peBar.volume >= peVAvg * 2.5)) { side = 'PE'; note = 'PE vol climax 2.5x'; }
        }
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
  LAB_ROUND,
  LAB_STRATEGIES,
  normalizeLabConfig,
  normalizeDonchian10Config,
  computePriorDayOHLC,
  evaluateDonchian10,
  runDonchian10Backtest,
  runStrategyLab,
};
