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
const { calcEma } = require('./scalperPatterns');
const { emaSeries } = require('./scalperStrategy1');

// Top 4 kept from empirical backtest + 16 brand-new distinct strategies = 20 total!
const LAB_STRATEGIES = Object.freeze([
  // --- Kept Top 4 Winners ---
  { id: 'VWAP_PULLBACK', name: '1. VWAP Pullback', tf: '5m', window: '09:25–14:30', style: 'Trend' },
  { id: 'ROUND_LEVEL', name: '2. Round-100 Level Bounce', tf: '5m', window: '09:20–14:30', style: 'Levels' },
  { id: 'NARROW_CPR_IB', name: '3. Narrow CPR / Inside-Bar', tf: '5m', window: '09:30–14:30', style: 'Breakout' },
  { id: 'PDH_PDL_SWEEP', name: '4. PDH / PDL Liquidity Sweep', tf: '5m', window: '09:20–12:00', style: 'Reversal' },
  // --- 16 Brand-New Strategies ---
  { id: 'SUPERTREND_FLIP', name: '5. Supertrend (10,2) Flip', tf: '5m', window: '09:30–14:45', style: 'Trend' },
  { id: 'BB_SQUEEZE', name: '6. Bollinger Squeeze Breakout', tf: '5m', window: '09:35–14:30', style: 'Breakout' },
  { id: 'RSI_HOOK_REV', name: '7. RSI (14) OS/OB Hook', tf: '5m', window: '09:30–14:30', style: 'Reversal' },
  { id: 'MACD_HIST_CROSS', name: '8. MACD (12,26,9) Cross', tf: '5m', window: '09:40–14:45', style: 'Momentum' },
  { id: 'DONCHIAN_20', name: '9. Donchian 20-Bar Breakout', tf: '5m', window: '09:40–14:30', style: 'Breakout' },
  { id: 'GAP_FILL_FADE', name: '10. Opening Gap-Fill Fade', tf: '5m', window: '09:25–11:15', style: 'Fade' },
  { id: 'GAP_AND_GO', name: '11. Opening Gap-and-Go', tf: '5m', window: '09:25–11:30', style: 'Trend' },
  { id: 'FIRST_HR_BREAK', name: '12. First-Hour Range Break', tf: '5m', window: '10:15–14:30', style: 'Breakout' },
  { id: 'PIN_BAR_SR', name: '13. Hammer / Star at S/R', tf: '5m', window: '09:30–14:30', style: 'Pattern' },
  { id: 'ENGULFING_MOM', name: '14. Engulfing Momentum', tf: '5m', window: '09:25–14:45', style: 'Pattern' },
  { id: 'DOUBLE_BT_REV', name: '15. Double Bottom / Top', tf: '5m', window: '09:45–14:30', style: 'Pattern' },
  { id: 'THREE_SOLDIERS', name: '16. 3-Bar Momentum Burst', tf: '5m', window: '09:30–14:45', style: 'Momentum' },
  { id: 'VWAP_BAND_REV', name: '17. VWAP ±1.5σ Band Fade', tf: '5m', window: '09:35–14:30', style: 'Fade' },
  { id: 'OPT_VWAP_CROSS', name: '18. Option VWAP Cross + Vol', tf: '5m', window: '09:25–14:45', style: 'OptionFlow' },
  { id: 'OPT_DAY_HIGH', name: '19. Option Day-High Break', tf: '5m', window: '09:35–14:45', style: 'OptionFlow' },
  { id: 'MIDDAY_BOX_BREAK', name: '20. Midday Box Breakout', tf: '5m', window: '12:30–15:00', style: 'Breakout' },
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

// Generic 5m day runner for any strategy signal callback (apples-to-apples option execution).
function runSingle5mStrategy({ strategy, date, daySpot, dayCe, dayPe, priorDay, cfg }) {
  const ceMap = new Map(dayCe.map((b) => [b.timestamp, b]));
  const peMap = new Map(dayPe.map((b) => [b.timestamp, b]));
  const spotCloses = daySpot.map((b) => b.close);
  const spotVwaps = sessionVwaps(daySpot);
  const spotVwapBands = vwapBandStats(daySpot);
  const spotRsi = rsiSeries(spotCloses, 14);
  const spotMacd = macdSeries(spotCloses);
  const spotST = supertrendSeries(daySpot, 10, 2);
  const spotBB = bollingerSeries(spotCloses, 20, 2);

  const ceVwaps = sessionVwaps(dayCe);
  const ceVwapMap = new Map(dayCe.map((b, i) => [b.timestamp, ceVwaps[i]]));
  const peVwaps = sessionVwaps(dayPe);
  const peVwapMap = new Map(dayPe.map((b, i) => [b.timestamp, peVwaps[i]]));

  // First-hour range (09:15–10:15) and Midday box (11:00–12:30)
  const fhBars = daySpot.filter((b) => { const m = istMinutesOfDay(b.timestamp); return m >= 555 && m < 615; });
  const fhHigh = fhBars.length >= 6 ? Math.max(...fhBars.map((b) => b.high)) : null;
  const fhLow = fhBars.length >= 6 ? Math.min(...fhBars.map((b) => b.low)) : null;
  const mbBars = daySpot.filter((b) => { const m = istMinutesOfDay(b.timestamp); return m >= 660 && m < 750; });
  const mbHigh = mbBars.length >= 6 ? Math.max(...mbBars.map((b) => b.high)) : null;
  const mbLow = mbBars.length >= 6 ? Math.min(...mbBars.map((b) => b.low)) : null;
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
  const trades = [];

  const closeTrade = (exitOptPaise, exitTime, reason) => {
    const pts = (exitOptPaise - pos.entryPaise) / 100;
    const gross = pts * cfg.quantity;
    const charges = cfg.roundTripChargesPerTradeInr;
    const net = gross - charges;
    grossPnlInr = Number((grossPnlInr + gross).toFixed(2));
    chargesInr = Number((chargesInr + charges).toFixed(2));
    netPnlInr = Number((netPnlInr + net).toFixed(2));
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
      const optVwapFor = (sideStr) => (sideStr === 'CE' ? ceVwapMap.get(ts) : peVwapMap.get(ts)) || null;
      const optPrevFor = (sideStr) => {
        const arr = sideStr === 'CE' ? dayCe : dayPe;
        const idx = arr.findIndex((x) => x.timestamp === ts);
        return idx > 0 ? arr[idx - 1] : null;
      };
      const vw = spotVwaps[i];
      const br = bodyRatioOf(bar);
      const prevBR = bodyRatioOf(prev);

      // --- TOP 4 KEPT ---
      if (strategy.id === 'VWAP_PULLBACK' && mins >= 9 * 60 + 25 && mins < 14 * 60 + 30 && i >= 4) {
        const checkOptPb = (optBar, sideStr) => {
          const ovw = optVwapFor(sideStr);
          if (!(ovw > 0)) return false;
          const vAvg = optVolAvg(ts, sideStr);
          const arr = sideStr === 'CE' ? dayCe : dayPe;
          const k = arr.findIndex((x) => x.timestamp === ts);
          if (k < 4) return false;
          const hadImp = arr.slice(Math.max(0, k - 6), k).some((x) => x.close > x.open && (x.high - ovw) / ovw >= 0.025);
          const touched = Math.min(optBar.low, arr[k - 1].low) <= ovw * 1.02;
          const volOk = vAvg <= 0 || optBar.volume >= vAvg * 1.1;
          return hadImp && touched && optBar.close > optBar.open && optBar.close >= ovw && bodyRatioOf(optBar) >= 0.4 && volOk;
        };
        if (checkOptPb(ceBar, 'CE') && !checkOptPb(peBar, 'PE')) { side = 'CE'; note = 'Option VWAP pullback'; }
        else if (checkOptPb(peBar, 'PE') && !checkOptPb(ceBar, 'CE')) { side = 'PE'; note = 'Option VWAP pullback'; }
      } else if (strategy.id === 'ROUND_LEVEL' && mins >= 9 * 60 + 20 && mins < 14 * 60 + 30) {
        const roundNear = Math.round(bar.close / 10000) * 10000;
        if (bar.low <= roundNear + 500 && bar.close > roundNear + 400 && bar.close > bar.open && lowerWickRatioOf(bar) >= 0.3 && br >= 0.35) {
          side = 'CE'; note = `Bounce off ${roundNear / 100}`;
        } else if (bar.high >= roundNear - 500 && bar.close < roundNear - 400 && bar.close < bar.open && upperWickRatioOf(bar) >= 0.3 && br >= 0.35) {
          side = 'PE'; note = `Reject at ${roundNear / 100}`;
        }
      } else if (strategy.id === 'NARROW_CPR_IB' && mins >= 9 * 60 + 30 && mins < 14 * 60 + 30 && i >= 2) {
        const p2 = daySpot[i - 2];
        const isInsideBreak = prev.high <= p2.high && prev.low >= p2.low;
        const isNarrowCpr = Boolean(priorDay && priorDay.cprWidthPct <= 0.35);
        if (isInsideBreak || (isNarrowCpr && prevDayHigh > 0)) {
          if (bar.close > prev.high && bar.close > bar.open && br >= 0.5 && (!isNarrowCpr || bar.close > priorDay.tc)) {
            side = 'CE'; note = isInsideBreak ? 'Inside-bar break UP' : 'Narrow CPR break UP';
          } else if (bar.close < prev.low && bar.close < bar.open && br >= 0.5 && (!isNarrowCpr || bar.close < priorDay.bc)) {
            side = 'PE'; note = isInsideBreak ? 'Inside-bar break DN' : 'Narrow CPR break DN';
          }
        }
      } else if (strategy.id === 'PDH_PDL_SWEEP' && priorDay && mins >= 9 * 60 + 20 && mins < 12 * 60) {
        if (bar.high > priorDay.high && bar.close < priorDay.high && upperWickRatioOf(bar) >= 0.35) {
          side = 'PE'; note = `Failed PDH ₹${(priorDay.high / 100).toFixed(0)} sweep`;
        } else if (bar.low < priorDay.low && bar.close > priorDay.low && lowerWickRatioOf(bar) >= 0.35) {
          side = 'CE'; note = `Failed PDL ₹${(priorDay.low / 100).toFixed(0)} sweep`;
        }
      // --- 16 BRAND-NEW STRATEGIES ---
      } else if (strategy.id === 'SUPERTREND_FLIP' && mins >= 9 * 60 + 30 && mins < 14 * 60 + 45 && i >= 12) {
        if (spotST[i - 1] === -1 && spotST[i] === 1 && bar.close > bar.open) { side = 'CE'; note = 'Supertrend flipped BULL'; }
        else if (spotST[i - 1] === 1 && spotST[i] === -1 && bar.close < bar.open) { side = 'PE'; note = 'Supertrend flipped BEAR'; }
      } else if (strategy.id === 'BB_SQUEEZE' && mins >= 9 * 60 + 35 && mins < 14 * 60 + 30 && i >= 21 && spotBB[i] && spotBB[i - 1]) {
        const wasTight = spotBB[i - 1].widthPct <= 0.45;
        if (wasTight && bar.close > spotBB[i].upper && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = 'BB squeeze break UP'; }
        else if (wasTight && bar.close < spotBB[i].lower && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = 'BB squeeze break DN'; }
      } else if (strategy.id === 'RSI_HOOK_REV' && mins >= 9 * 60 + 30 && mins < 14 * 60 + 30 && spotRsi[i] != null && spotRsi[i - 1] != null) {
        if (spotRsi[i - 1] <= 32 && spotRsi[i] > spotRsi[i - 1] + 2 && bar.close > bar.open) { side = 'CE'; note = `RSI hook UP (${spotRsi[i].toFixed(0)})`; }
        else if (spotRsi[i - 1] >= 68 && spotRsi[i] < spotRsi[i - 1] - 2 && bar.close < bar.open) { side = 'PE'; note = `RSI hook DN (${spotRsi[i].toFixed(0)})`; }
      } else if (strategy.id === 'MACD_HIST_CROSS' && mins >= 9 * 60 + 40 && mins < 14 * 60 + 45 && spotMacd.hist[i] != null && spotMacd.hist[i - 1] != null) {
        if (spotMacd.hist[i - 1] <= 0 && spotMacd.hist[i] > 0 && bar.close > bar.open) { side = 'CE'; note = 'MACD bullish cross'; }
        else if (spotMacd.hist[i - 1] >= 0 && spotMacd.hist[i] < 0 && bar.close < bar.open) { side = 'PE'; note = 'MACD bearish cross'; }
      } else if (strategy.id === 'DONCHIAN_20' && mins >= 9 * 60 + 40 && mins < 14 * 60 + 30 && i >= 20) {
        const ch = daySpot.slice(i - 20, i);
        const hi = Math.max(...ch.map((x) => x.high));
        const lo = Math.min(...ch.map((x) => x.low));
        if (bar.close > hi && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = 'Donchian 20-bar high'; }
        else if (bar.close < lo && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = 'Donchian 20-bar low'; }
      } else if (strategy.id === 'GAP_FILL_FADE' && priorDay && Math.abs(gapPct) >= 0.25 && mins >= 9 * 60 + 25 && mins < 11 * 60 + 15) {
        if (gapPct >= 0.25 && bar.close < bar.open && bar.close < vw && br >= 0.45) { side = 'PE'; note = `Gap-up ${gapPct.toFixed(2)}% fade`; customExitTargetVwap = true; }
        else if (gapPct <= -0.25 && bar.close > bar.open && bar.close > vw && br >= 0.45) { side = 'CE'; note = `Gap-dn ${gapPct.toFixed(2)}% fill`; customExitTargetVwap = true; }
      } else if (strategy.id === 'GAP_AND_GO' && priorDay && Math.abs(gapPct) >= 0.25 && mins >= 9 * 60 + 25 && mins < 11 * 60 + 30) {
        if (gapPct >= 0.25 && bar.close > prevDayHigh && bar.close > bar.open && bar.close > vw && br >= 0.45) { side = 'CE'; note = `Gap-up +${gapPct.toFixed(2)}% go`; }
        else if (gapPct <= -0.25 && bar.close < prevDayLow && bar.close < bar.open && bar.close < vw && br >= 0.45) { side = 'PE'; note = `Gap-dn ${gapPct.toFixed(2)}% go`; }
      } else if (strategy.id === 'FIRST_HR_BREAK' && fhHigh && fhLow && mins >= 10 * 60 + 15 && mins < 14 * 60 + 30) {
        if (prev.close <= fhHigh && bar.close > fhHigh && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = '1st-hour high break'; }
        else if (prev.close >= fhLow && bar.close < fhLow && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = '1st-hour low break'; }
      } else if (strategy.id === 'PIN_BAR_SR' && mins >= 9 * 60 + 30 && mins < 14 * 60 + 30 && i >= 6) {
        const winL = Math.min(...daySpot.slice(Math.max(0, i - 10), i).map((x) => x.low));
        const winH = Math.max(...daySpot.slice(Math.max(0, i - 10), i).map((x) => x.high));
        if (bar.low <= winL * 1.0005 && lowerWickRatioOf(bar) >= 0.5 && bar.close > bar.open) { side = 'CE'; note = 'Hammer pin at support'; }
        else if (bar.high >= winH * 0.9995 && upperWickRatioOf(bar) >= 0.5 && bar.close < bar.open) { side = 'PE'; note = 'Shooting star at res'; }
      } else if (strategy.id === 'ENGULFING_MOM' && mins >= 9 * 60 + 25 && mins < 14 * 60 + 45) {
        const bullEng = prev.close < prev.open && bar.close > bar.open && bar.open <= prev.close && bar.close >= prev.open && br >= 0.55;
        const bearEng = prev.close > prev.open && bar.close < bar.open && bar.open >= prev.close && bar.close <= prev.open && br >= 0.55;
        if (bullEng) { side = 'CE'; note = 'Bullish engulfing'; }
        else if (bearEng) { side = 'PE'; note = 'Bearish engulfing'; }
      } else if (strategy.id === 'DOUBLE_BT_REV' && mins >= 9 * 60 + 45 && mins < 14 * 60 + 30 && i >= 8) {
        const seg = daySpot.slice(i - 8, i);
        const l1 = Math.min(...seg.slice(0, 4).map((x) => x.low));
        const l2 = Math.min(...seg.slice(4).map((x) => x.low));
        const h1 = Math.max(...seg.slice(0, 4).map((x) => x.high));
        const h2 = Math.max(...seg.slice(4).map((x) => x.high));
        if (Math.abs(l1 - l2) / Math.max(1, l1) <= 0.0015 && bar.close > Math.max(...seg.map((x) => x.high)) * 0.999 && bar.close > bar.open) {
          side = 'CE'; note = 'Double bottom reclaim';
        } else if (Math.abs(h1 - h2) / Math.max(1, h1) <= 0.0015 && bar.close < Math.min(...seg.map((x) => x.low)) * 1.001 && bar.close < bar.open) {
          side = 'PE'; note = 'Double top break';
        }
      } else if (strategy.id === 'THREE_SOLDIERS' && mins >= 9 * 60 + 30 && mins < 14 * 60 + 45 && i >= 2) {
        const p2 = daySpot[i - 2];
        const threeUp = p2.close > p2.open && prev.close > prev.open && bar.close > bar.open && bar.close > prev.close && prev.close > p2.close && br >= 0.45 && prevBR >= 0.45;
        const threeDn = p2.close < p2.open && prev.close < prev.open && bar.close < bar.open && bar.close < prev.close && prev.close < p2.close && br >= 0.45 && prevBR >= 0.45;
        if (threeUp) { side = 'CE'; note = '3 strong green bars'; }
        else if (threeDn) { side = 'PE'; note = '3 strong red bars'; }
      } else if (strategy.id === 'VWAP_BAND_REV' && mins >= 9 * 60 + 35 && mins < 14 * 60 + 30 && spotVwapBands[i]?.sd > 0) {
        const { mean, sd } = spotVwapBands[i];
        if (bar.low <= mean - 1.5 * sd && bar.close > bar.open && lowerWickRatioOf(bar) >= 0.3) { side = 'CE'; note = 'VWAP -1.5σ bounce'; customExitTargetVwap = true; }
        else if (bar.high >= mean + 1.5 * sd && bar.close < bar.open && upperWickRatioOf(bar) >= 0.3) { side = 'PE'; note = 'VWAP +1.5σ reject'; customExitTargetVwap = true; }
      } else if (strategy.id === 'OPT_VWAP_CROSS' && mins >= 9 * 60 + 25 && mins < 14 * 60 + 45) {
        const checkOptVwapX = (optBar, sideStr) => {
          const op = optPrevFor(sideStr);
          const ovw = optVwapFor(sideStr);
          const vAvg = optVolAvg(ts, sideStr);
          return Boolean(op && ovw > 0 && op.close <= ovw && optBar.close > ovw && optBar.close > optBar.open && bodyRatioOf(optBar) >= 0.45 && (vAvg <= 0 || optBar.volume >= vAvg * 1.25));
        };
        if (checkOptVwapX(ceBar, 'CE') && !checkOptVwapX(peBar, 'PE')) { side = 'CE'; note = 'CE crossed above VWAP'; }
        else if (checkOptVwapX(peBar, 'PE') && !checkOptVwapX(ceBar, 'CE')) { side = 'PE'; note = 'PE crossed above VWAP'; }
      } else if (strategy.id === 'OPT_DAY_HIGH' && mins >= 9 * 60 + 35 && mins < 14 * 60 + 45) {
        const ceVAvg = optVolAvg(ts, 'CE');
        const peVAvg = optVolAvg(ts, 'PE');
        const ceHit = ceDayHigh > 0 && ceBar.close > ceDayHigh && ceBar.close > ceBar.open && bodyRatioOf(ceBar) >= 0.45 && (ceVAvg <= 0 || ceBar.volume >= ceVAvg * 1.3);
        const peHit = peDayHigh > 0 && peBar.close > peDayHigh && peBar.close > peBar.open && bodyRatioOf(peBar) >= 0.45 && (peVAvg <= 0 || peBar.volume >= peVAvg * 1.3);
        if (ceHit && !peHit) { side = 'CE'; note = 'CE new day-high break'; }
        else if (peHit && !ceHit) { side = 'PE'; note = 'PE new day-high break'; }
      } else if (strategy.id === 'MIDDAY_BOX_BREAK' && mbHigh && mbLow && mins >= 12 * 60 + 30 && mins < 15 * 60) {
        if (prev.close <= mbHigh && bar.close > mbHigh && bar.close > bar.open && br >= 0.45) { side = 'CE'; note = 'Midday box break UP'; }
        else if (prev.close >= mbLow && bar.close < mbLow && bar.close < bar.open && br >= 0.45) { side = 'PE'; note = 'Midday box break DN'; }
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

module.exports = {
  LAB_STRATEGIES,
  normalizeLabConfig,
  computePriorDayOHLC,
  runStrategyLab,
};
