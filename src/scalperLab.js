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
const { runStrategy1Day, emaSeries, smaSeries } = require('./scalperStrategy1');

const LAB_STRATEGIES = Object.freeze([
  { id: 'ORB', name: '1. ORB + Retest (15m range)', tf: '5m', window: '09:30–11:00', style: 'Trend' },
  { id: 'VWAP_PULLBACK', name: '2. VWAP Pullback', tf: '5m', window: '09:25–14:30', style: 'Trend' },
  { id: 'PDH_PDL_SWEEP', name: '3. PDH / PDL Liquidity Sweep', tf: '5m', window: '09:20–12:00', style: 'Reversal' },
  { id: 'S1_ALL_TOUCH', name: '4. All-Touch EMA 5/9/20 + SMA 20', tf: '15m', window: '09:15–10:00', style: 'Squeeze' },
  { id: 'EMA_9_21_CONT', name: '5. EMA 9/21/50 Continuation', tf: '5m', window: '09:25–14:45', style: 'Trend' },
  { id: 'OPEN_MEAN_REV', name: '6. Opening Mean-Rev to VWAP', tf: '5m', window: '09:25–10:45', style: 'Fade' },
  { id: 'ROUND_LEVEL', name: '7. Round-100 Level Bounce', tf: '5m', window: '09:20–14:30', style: 'Levels' },
  { id: 'NARROW_CPR_IB', name: '8. Narrow CPR / Inside-Bar', tf: '5m', window: '09:30–14:30', style: 'Breakout' },
  { id: 'GAMMA_SPIKE', name: '9. Afternoon Gamma Spike', tf: '5m', window: '13:30–15:00', style: 'Momentum' },
  { id: 'FAILED_BREAKOUT', name: '10. Failed Breakout Trap', tf: '5m', window: '09:45–14:30', style: 'Trap' },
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
    stopLossPts: num(input.stopLossPts, 7, 3, 30),
    breakevenPts: num(input.breakevenPts, 8, 2, 30),
    targetPts: num(input.targetPts, 0, 0, 100), // 0 = tiered giveback trail
    maxTradesPerDay: Math.round(num(input.maxTradesPerDay, 4, 1, 15)),
    s1TargetPts: num(input.s1TargetPts, 15, 10, 20),
    s1MinSlPts: num(input.s1MinSlPts, 15, 15, 100),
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

// Generic 5m day runner for any strategy signal callback (apples-to-apples option execution).
function runSingle5mStrategy({ strategy, date, daySpot, dayCe, dayPe, priorDay, cfg }) {
  const ceMap = new Map(dayCe.map((b) => [b.timestamp, b]));
  const peMap = new Map(dayPe.map((b) => [b.timestamp, b]));
  const spotCloses = daySpot.map((b) => b.close);
  const spotE9 = emaSeries(spotCloses, 9);
  const spotE21 = emaSeries(spotCloses, 21);
  const spotE50 = emaSeries(spotCloses, Math.min(50, Math.max(5, Math.floor(daySpot.length * 0.7))));
  const spotVwaps = sessionVwaps(daySpot);

  const ceVwaps = sessionVwaps(dayCe);
  const ceVwapMap = new Map(dayCe.map((b, i) => [b.timestamp, ceVwaps[i]]));
  const peVwaps = sessionVwaps(dayPe);
  const peVwapMap = new Map(dayPe.map((b, i) => [b.timestamp, peVwaps[i]]));

  // Track ORB (first 15m = first three 5m bars: 09:15, 09:20, 09:25)
  const orbBars = daySpot.filter((b) => {
    const m = istMinutesOfDay(b.timestamp);
    return m >= 9 * 60 + 15 && m < 9 * 60 + 30;
  });
  const orbHigh = orbBars.length >= 2 ? Math.max(...orbBars.map((b) => b.high)) : null;
  const orbLow = orbBars.length >= 2 ? Math.min(...orbBars.map((b) => b.low)) : null;
  let orbState = { brokenUp: false, brokenDn: false };

  let runDayHigh = -Infinity;
  let runDayLow = Infinity;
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
      const e9 = spotE9[i];
      const e21 = spotE21[i];
      const e50 = spotE50[i];
      const vw = spotVwaps[i];
      const rngAvg = avgRange(daySpot, i, 6);
      const barRng = bar.high - bar.low;
      const br = bodyRatioOf(bar);

      if (strategy.id === 'ORB' && orbHigh && orbLow && mins >= 9 * 60 + 30 && mins < 11 * 60) {
        if (prev.close > orbHigh && !orbState.brokenUp) orbState.brokenUp = true;
        if (prev.close < orbLow && !orbState.brokenDn) orbState.brokenDn = true;
        // Immediate clean break OR shallow retest hold
        if (bar.close > orbHigh && bar.close > bar.open && br >= 0.45 && (prev.close <= orbHigh || (orbState.brokenUp && bar.low <= orbHigh * 1.001))) {
          side = 'CE'; note = 'ORB High break/retest';
        } else if (bar.close < orbLow && bar.close < bar.open && br >= 0.45 && (prev.close >= orbLow || (orbState.brokenDn && bar.high >= orbLow * 0.999))) {
          side = 'PE'; note = 'ORB Low break/retest';
        }
      } else if (strategy.id === 'VWAP_PULLBACK' && mins >= 9 * 60 + 25 && mins < 14 * 60 + 30 && i >= 4) {
        // Check option pullback directly on CE and PE
        const checkOptPb = (optBar, sideStr) => {
          const ovw = optVwapFor(sideStr);
          if (!(ovw > 0)) return false;
          const vAvg = optVolAvg(ts, sideStr);
          const sep = (optBar.high - ovw) / ovw;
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
      } else if (strategy.id === 'PDH_PDL_SWEEP' && priorDay && mins >= 9 * 60 + 20 && mins < 12 * 60) {
        if (bar.high > priorDay.high && bar.close < priorDay.high && upperWickRatioOf(bar) >= 0.35) {
          side = 'PE'; note = `Failed PDH ₹${(priorDay.high / 100).toFixed(0)} sweep`;
        } else if (bar.low < priorDay.low && bar.close > priorDay.low && lowerWickRatioOf(bar) >= 0.35) {
          side = 'CE'; note = `Failed PDL ₹${(priorDay.low / 100).toFixed(0)} sweep`;
        }
      } else if (strategy.id === 'EMA_9_21_CONT' && mins >= 9 * 60 + 25 && mins < 14 * 60 + 45 && e9 && e21 && e50) {
        if (e9 > e21 && e21 >= e50 * 0.999 && bar.low <= e21 * 1.0008 && bar.close > e9 && bar.close > bar.open && br >= 0.4) {
          side = 'CE'; note = 'EMA 9/21/50 pullback bounce';
        } else if (e9 < e21 && e21 <= e50 * 1.001 && bar.high >= e21 * 0.9992 && bar.close < e9 && bar.close < bar.open && br >= 0.4) {
          side = 'PE'; note = 'EMA 9/21/50 pullback reject';
        }
      } else if (strategy.id === 'OPEN_MEAN_REV' && mins >= 9 * 60 + 25 && mins < 10 * 60 + 45 && vw > 0) {
        const stretchPct = ((bar.high - vw) / vw) * 100;
        const dropPct = ((vw - bar.low) / vw) * 100;
        if (stretchPct >= 0.25 && bar.close < bar.open && upperWickRatioOf(bar) >= 0.35) {
          side = 'PE'; note = `Stretch +${stretchPct.toFixed(2)}% -> fade to VWAP`; customExitTargetVwap = true;
        } else if (dropPct >= 0.25 && bar.close > bar.open && lowerWickRatioOf(bar) >= 0.35) {
          side = 'CE'; note = `Stretch -${dropPct.toFixed(2)}% -> revert to VWAP`; customExitTargetVwap = true;
        }
      } else if (strategy.id === 'ROUND_LEVEL' && mins >= 9 * 60 + 20 && mins < 14 * 60 + 30) {
        const roundNear = Math.round(bar.close / 10000) * 10000; // nearest 100 Spot pts (10000 paise)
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
      } else if (strategy.id === 'GAMMA_SPIKE' && mins >= 13 * 60 + 30 && mins < 15 * 60 && prevDayHigh > 0) {
        const ceVAvg = optVolAvg(ts, 'CE');
        const peVAvg = optVolAvg(ts, 'PE');
        if (bar.close > prevDayHigh && bar.close > bar.open && br >= 0.5 && (ceVAvg <= 0 || ceBar.volume >= ceVAvg * 1.6)) {
          side = 'CE'; note = 'Afternoon day-high gamma surge'; slPts = Math.min(cfg.stopLossPts, 6);
        } else if (bar.close < prevDayLow && bar.close < bar.open && br >= 0.5 && (peVAvg <= 0 || peBar.volume >= peVAvg * 1.6)) {
          side = 'PE'; note = 'Afternoon day-low gamma surge'; slPts = Math.min(cfg.stopLossPts, 6);
        }
      } else if (strategy.id === 'FAILED_BREAKOUT' && mins >= 9 * 60 + 45 && mins < 14 * 60 + 30 && prevDayHigh > 0 && i >= 4) {
        const prevPriorH = Math.max(...daySpot.slice(0, i - 1).map((b) => b.high));
        const prevPriorL = Math.min(...daySpot.slice(0, i - 1).map((b) => b.low));
        const prevWeak = rngAvg > 0 ? (prev.high - prev.low) <= rngAvg * 1.4 : true;
        // Bull trap: prev pierced above prior day high, current red candle engulfs back below
        if (prev.high > prevPriorH && prevWeak && bar.close < prevPriorH && bar.close < bar.open && bar.close <= prev.open) {
          side = 'PE'; note = 'Bull trap engulf back inside';
        } else if (prev.low < prevPriorL && prevWeak && bar.close > prevPriorL && bar.close > bar.open && bar.close >= prev.open) {
          side = 'CE'; note = 'Bear trap engulf back inside';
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
      const { date, weekday, selectedStrike, dayOpenSpot, ce5m, pe5m, ce15m, pe15m } = bundle;
      let res;
      if (strat.id === 'S1_ALL_TOUCH') {
        res = runStrategy1Day({
          date,
          allSpot15m: spot15,
          ce15m: ce15m || [],
          pe15m: pe15m || [],
          config: {
            lots: cfg.lots,
            lotSize: cfg.lotSize,
            targetPts: cfg.s1TargetPts,
            minSlPts: cfg.s1MinSlPts,
            maxTradesPerDay: Math.min(3, cfg.maxTradesPerDay),
            roundTripChargesPerTradeInr: cfg.roundTripChargesPerTradeInr,
          },
        });
      } else {
        const daySpot = spot5.filter((b) => istDateKey(b.timestamp) === date);
        const priorDay = computePriorDayOHLC(spot5, date);
        res = runSingle5mStrategy({
          strategy: strat,
          date,
          daySpot,
          dayCe: normalizeBars(ce5m || []),
          dayPe: normalizeBars(pe5m || []),
          priorDay,
          cfg,
        });
      }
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
