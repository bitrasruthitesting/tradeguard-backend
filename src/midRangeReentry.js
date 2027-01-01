'use strict';

// Computes Wilder 14-bar ATR, +DI, -DI, ADX (available from 28 bars), and RSI
// on 5m option bars. Works on short intraday histories without requiring 100 bars.
function computeIndicators(rows) {
  if (!Array.isArray(rows) || rows.length < 2) {
    return { atr: null, rsi: null, plus: null, minus: null, adx: null, prevAdx: null };
  }
  let atr = 0;
  let gain = 0;
  let loss = 0;
  let plusDm = 0;
  let minusDm = 0;
  let adx = null;
  let prevAdx = null;
  const dxValues = [];
  const period = 14;
  for (let i = 1; i < rows.length; i += 1) {
    const bar = rows[i];
    const prev = rows[i - 1];
    const up = bar.high - prev.high;
    const down = prev.low - bar.low;
    const tr = Math.max(
      bar.high - bar.low,
      Math.abs(bar.high - prev.close),
      Math.abs(bar.low - prev.close),
    );
    const chg = bar.close - prev.close;
    const g = Math.max(0, chg);
    const l = Math.max(0, -chg);
    const p = up > down && up > 0 ? up : 0;
    const m = down > up && down > 0 ? down : 0;
    if (i <= period) {
      atr += tr;
      gain += g;
      loss += l;
      plusDm += p;
      minusDm += m;
      if (i === period) {
        atr /= period;
        gain /= period;
        loss /= period;
        plusDm /= period;
        minusDm /= period;
      }
    } else {
      atr = ((period - 1) * atr + tr) / period;
      gain = ((period - 1) * gain + g) / period;
      loss = ((period - 1) * loss + l) / period;
      plusDm = ((period - 1) * plusDm + p) / period;
      minusDm = ((period - 1) * minusDm + m) / period;
    }
    if (i >= period && atr > 0) {
      const plus = (100 * plusDm) / atr;
      const minus = (100 * minusDm) / atr;
      const dx = plus + minus > 0 ? (100 * Math.abs(plus - minus)) / (plus + minus) : 0;
      dxValues.push(dx);
      if (dxValues.length === period) {
        adx = dxValues.reduce((sum, v) => sum + v, 0) / period;
      } else if (dxValues.length > period) {
        prevAdx = adx;
        adx = ((period - 1) * adx + dx) / period;
      }
    }
  }
  const hasPeriod = rows.length > period;
  const plus = hasPeriod && atr > 0 ? (100 * plusDm) / atr : null;
  const minus = hasPeriod && atr > 0 ? (100 * minusDm) / atr : null;
  const rsi = !hasPeriod ? null : loss > 0 ? 100 - 100 / (1 + gain / loss) : gain > 0 ? 100 : 50;
  return {
    atr: hasPeriod ? atr : null,
    rsi,
    plus,
    minus,
    adx,
    prevAdx,
  };
}

function sessionVwap(rows) {
  let pv = 0;
  let vol = 0;
  for (const bar of rows || []) {
    const v = Number(bar.volume || 0);
    if (!(v > 0)) continue;
    const typical = (Number(bar.high) + Number(bar.low) + Number(bar.close)) / 3;
    pv += typical * v;
    vol += v;
  }
  return vol > 0 ? pv / vol : null;
}

function hasBearishDivergence(rows) {
  if (!Array.isArray(rows) || rows.length < 18) return false;
  const recentHigh = Math.max(...rows.slice(-4).map((b) => b.high));
  const priorHigh = Math.max(...rows.slice(-14, -4).map((b) => b.high));
  if (!(recentHigh > priorHigh)) return false;
  const recentRsi = computeIndicators(rows).rsi;
  const priorRsi = computeIndicators(rows.slice(0, -4)).rsi;
  return recentRsi != null && priorRsi != null && priorRsi - recentRsi >= 5;
}

function scoreOi(entryBars, breakBars) {
  const validEntry = (entryBars || []).filter((b) => Number.isFinite(b.openInterest) && b.openInterest > 0);
  const validBreak = (breakBars || []).filter((b) => Number.isFinite(b.openInterest) && b.openInterest > 0);
  if (validEntry.length < 4) return { points: 12, label: 'OI n/a (neutral)' };
  const entryNow = validEntry.at(-1).openInterest;
  const entryPrev = validEntry.slice(-4, -1).reduce((s, b) => s + b.openInterest, 0) / 3;
  const entryRising = entryNow > entryPrev;
  const entryChangePct = entryPrev > 0 ? ((entryNow - entryPrev) / entryPrev) * 100 : 0;
  let breakWriting = false;
  if (validBreak.length >= 4) {
    const breakNow = validBreak.at(-1).openInterest;
    const breakPrev = validBreak.slice(-4, -1).reduce((s, b) => s + b.openInterest, 0) / 3;
    breakWriting = breakNow >= breakPrev * 0.99;
  }
  if (entryRising && breakWriting) return { points: 25, label: `OI +${entryChangePct.toFixed(1)}% & opp writing` };
  if (entryRising) return { points: 18, label: `OI +${entryChangePct.toFixed(1)}%` };
  if (entryChangePct >= -2) return { points: 10, label: `OI flat (${entryChangePct.toFixed(1)}%)` };
  return { points: 0, label: `OI unwinding (${entryChangePct.toFixed(1)}%)` };
}

function evaluateMidRange({
  entryBars = [],
  breakBars = [],
  entryQuote = null,
  breakQuote = null,
  entryLtp,
  breakLtp,
  entryHighPaise,
  breakLowPaise,
  minimumBreakPaise = 1000,
  targetsAboveHigh = [],
  formingEntryBar = null,
  threshold = 75,
}) {
  const ind = computeIndicators(entryBars);
  const vwap = Number(entryQuote?.average_price || 0) > 0
    ? Number(entryQuote.average_price)
    : sessionVwap(entryBars);
  const breakVwap = Number(breakQuote?.average_price || 0) > 0
    ? Number(breakQuote.average_price)
    : sessionVwap(breakBars);

  // 1. OI confirmation (25 pts)
  const oi = scoreOi(entryBars, breakBars);

  // 2. Trend strength: ADX + DI (20 pts)
  let adxPts = 10;
  let adxLabel = 'ADX warmup';
  if (ind.adx != null && ind.plus != null && ind.minus != null) {
    if (ind.plus > ind.minus && ind.adx >= 22) {
      const rising = ind.prevAdx == null || ind.adx >= ind.prevAdx;
      adxPts = rising ? 20 : 15;
      adxLabel = `ADX ${ind.adx.toFixed(1)}${rising ? '↑' : ''} +DI>${ind.minus.toFixed(0)}`;
    } else if (ind.plus > ind.minus && ind.adx >= 18) {
      adxPts = 10;
      adxLabel = `ADX ${ind.adx.toFixed(1)} moderate`;
    } else {
      adxPts = 0;
      adxLabel = `ADX ${ind.adx.toFixed(1)} weak/chop`;
    }
  } else if (ind.plus != null && ind.minus != null) {
    adxPts = ind.plus > ind.minus ? 14 : 0;
    adxLabel = `+DI ${ind.plus.toFixed(0)} vs -DI ${ind.minus.toFixed(0)}`;
  }

  // 3. Price vs VWAP, structure & exhaustion guard (20 pts)
  const lastBar = formingEntryBar || entryBars.at(-1) || null;
  const barRange = lastBar ? Math.max(0, Number(lastBar.high) - Number(lastBar.low)) : 0;
  const exhausted = Boolean(ind.atr && ind.atr > 0 && barRange > 2.5 * ind.atr);
  const aboveVwap = vwap == null || entryLtp >= vwap;
  const prevEntry = entryBars.at(-1);
  const higherTrend = !prevEntry || entryLtp >= prevEntry.low;
  let momPts = 0;
  if (!exhausted) {
    if (aboveVwap) momPts += 12;
    if (higherTrend) momPts += 8;
  }
  const momLabel = exhausted
    ? `Exhausted (${(barRange / ind.atr).toFixed(1)}× ATR)`
    : `${aboveVwap ? '>VWAP' : '<VWAP'}${higherTrend ? ' · HH/HL' : ''}`;

  // 4. Opposite-leg weakness (15 pts)
  const breakThreshold = breakLowPaise - minimumBreakPaise;
  const firmlyBroken = breakLtp > 0 && breakLtp < breakThreshold;
  const belowBreakVwap = breakVwap == null || breakLtp <= breakVwap;
  let weakPts = 0;
  if (firmlyBroken) weakPts += 10;
  if (firmlyBroken && belowBreakVwap) weakPts += 5;
  const weakLabel = firmlyBroken ? (belowBreakVwap ? 'Opp broken <VWAP' : 'Opp broken') : 'Opp not broken';

  // 5. RSI health (10 pts) — bullish momentum zone 55..85 without divergence
  let rsiPts = 5;
  let rsiLabel = 'RSI warmup';
  if (ind.rsi != null) {
    const div = hasBearishDivergence(entryBars);
    if (!div && ind.rsi >= 55 && ind.rsi <= 85) {
      rsiPts = 10;
      rsiLabel = `RSI ${ind.rsi.toFixed(0)} healthy`;
    } else if (!div && ind.rsi >= 48) {
      rsiPts = 5;
      rsiLabel = `RSI ${ind.rsi.toFixed(0)}`;
    } else {
      rsiPts = 0;
      rsiLabel = div ? `RSI ${ind.rsi.toFixed(0)} div` : `RSI ${ind.rsi.toFixed(0)} weak`;
    }
  }

  // 6. Room to next target (10 pts)
  const nextTarget = targetsAboveHigh.find((value) => value > entryLtp) ?? null;
  const roomPaise = nextTarget != null ? nextTarget - entryLtp : 0;
  const minRoom = ind.atr && ind.atr > 0 ? Math.max(500, 0.8 * ind.atr) : 1000;
  let roomPts = 0;
  if (nextTarget != null) {
    if (roomPaise >= minRoom) roomPts = 10;
    else if (roomPaise >= 500) roomPts = 5;
  }
  const roomLabel = nextTarget != null ? `₹${(roomPaise / 100).toFixed(2)} room` : 'No target left';

  const score = oi.points + adxPts + momPts + weakPts + rsiPts + roomPts;
  const qualified =
    !exhausted &&
    entryLtp > entryHighPaise &&
    nextTarget != null &&
    roomPaise >= 500 &&
    firmlyBroken &&
    score >= threshold;

  return {
    qualified,
    score,
    threshold,
    exhausted,
    nextTargetPaise: nextTarget,
    roomPaise,
    breakdown: {
      oi: oi.points,
      adx: adxPts,
      momentum: momPts,
      weakness: weakPts,
      rsi: rsiPts,
      room: roomPts,
    },
    notes: [oi.label, adxLabel, momLabel, weakLabel, rsiLabel, roomLabel],
    updatedAt: Date.now(),
  };
}

module.exports = { computeIndicators, sessionVwap, hasBearishDivergence, scoreOi, evaluateMidRange };
