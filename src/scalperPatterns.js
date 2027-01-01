'use strict';

// Pure, zero-I/O technical structure analyzer for the NIFTY Scalper:
//   1. Top-down MTF context: H1 (trend) -> M15 (key levels) -> M5 (confirmation)
//   2. 9 EMA + Fibonacci Pivot Points breakout detection
//   3. Candle types & candlestick reversal patterns (Engulfing, Hammer/Pin Bar,
//      Shooting Star, Morning/Evening Star, Marubozu, Doji)
//   4. Chart patterns (Double Bottom, Double Top, Higher Lows, Lower Highs,
//      Support Bounce, Resistance Reject)

function calcEma(values, period = 9) {
  if (!Array.isArray(values) || !values.length) return null;
  const k = 2 / (period + 1);
  let ema = Number(values[0]);
  for (let i = 1; i < values.length; i += 1) {
    ema = Number(values[i]) * k + ema * (1 - k);
  }
  return ema;
}

function resampleCandles(bars = [], bucketMs = 300000) {
  if (!Array.isArray(bars) || !bars.length || !(bucketMs > 0)) return [];
  const buckets = [];
  let cur = null;
  for (const b of bars) {
    const start = Math.floor(Number(b.timestamp) / bucketMs) * bucketMs;
    if (!cur || cur.timestamp !== start) {
      cur = {
        timestamp: start,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: Number(b.volume || 0),
        count: 1,
      };
      buckets.push(cur);
    } else {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;
      cur.volume += Number(b.volume || 0);
      cur.count += 1;
    }
  }
  return buckets;
}

function detectCandleType(bar) {
  if (!bar) return 'NONE';
  const range = Math.max(0, bar.high - bar.low);
  if (range <= 0) return 'FLAT';
  const body = Math.abs(bar.close - bar.open);
  const bodyRatio = body / range;
  const upperWick = bar.high - Math.max(bar.open, bar.close);
  const lowerWick = Math.min(bar.open, bar.close) - bar.low;
  const isGreen = bar.close > bar.open;
  const isRed = bar.close < bar.open;

  if (lowerWick >= Math.max(body * 2, range * 0.55) && upperWick <= range * 0.2) {
    return isGreen ? 'HAMMER' : 'BULL_PIN_BAR';
  }
  if (upperWick >= Math.max(body * 2, range * 0.55) && lowerWick <= range * 0.2) {
    return isRed ? 'SHOOTING_STAR' : 'BEAR_PIN_BAR';
  }
  if (bodyRatio <= 0.12) return 'DOJI';
  if (isGreen && bodyRatio >= 0.78 && upperWick <= range * 0.12) return 'BULL_MARUBOZU';
  if (isRed && bodyRatio >= 0.78 && lowerWick <= range * 0.12) return 'BEAR_MARUBOZU';
  if (isGreen && bodyRatio >= 0.55) return 'STRONG_GREEN';
  if (isRed && bodyRatio >= 0.55) return 'STRONG_RED';
  return isGreen ? 'GREEN' : 'RED';
}

function detectCandlePatterns(bars = []) {
  const patterns = [];
  if (!Array.isArray(bars) || !bars.length) return { candleType: 'NONE', patterns, bullish: false, bearish: false };
  const c = bars[bars.length - 1];
  const candleType = detectCandleType(c);
  const p = bars.length >= 2 ? bars[bars.length - 2] : null;
  const p2 = bars.length >= 3 ? bars[bars.length - 3] : null;

  if (['HAMMER', 'BULL_PIN_BAR'].includes(candleType)) patterns.push('HAMMER');
  if (['SHOOTING_STAR', 'BEAR_PIN_BAR'].includes(candleType)) patterns.push('SHOOTING_STAR');
  if (candleType === 'BULL_MARUBOZU') patterns.push('BULL_MARUBOZU');
  if (candleType === 'BEAR_MARUBOZU') patterns.push('BEAR_MARUBOZU');

  if (p) {
    const cBody = c.close - c.open;
    const pBody = p.close - p.open;
    // Bullish engulfing: prior red, current green wraps prior body
    if (pBody < 0 && cBody > 0 && c.open <= p.close && c.close >= p.open && Math.abs(cBody) > Math.abs(pBody) * 1.05) {
      patterns.push('BULL_ENGULFING');
    }
    // Bearish engulfing: prior green, current red wraps prior body
    if (pBody > 0 && cBody < 0 && c.open >= p.close && c.close <= p.open && Math.abs(cBody) > Math.abs(pBody) * 1.05) {
      patterns.push('BEAR_ENGULFING');
    }
  }

  if (p && p2) {
    const b2Body = p2.close - p2.open;
    const b1Range = Math.max(1, p.high - p.low);
    const b1BodyRatio = Math.abs(p.close - p.open) / b1Range;
    const cBody = c.close - c.open;
    const b2Mid = (p2.open + p2.close) / 2;
    // Morning Star: strong red -> small indecision -> strong green closing above bar-1 midpoint
    if (b2Body < 0 && b1BodyRatio <= 0.35 && cBody > 0 && c.close > b2Mid) {
      patterns.push('MORNING_STAR');
    }
    // Evening Star: strong green -> small indecision -> strong red closing below bar-1 midpoint
    if (b2Body > 0 && b1BodyRatio <= 0.35 && cBody < 0 && c.close < b2Mid) {
      patterns.push('EVENING_STAR');
    }
  }

  const bullSet = new Set(['HAMMER', 'BULL_ENGULFING', 'MORNING_STAR', 'BULL_MARUBOZU']);
  const bearSet = new Set(['SHOOTING_STAR', 'BEAR_ENGULFING', 'EVENING_STAR', 'BEAR_MARUBOZU']);
  const bullish = patterns.some((x) => bullSet.has(x));
  const bearish = patterns.some((x) => bearSet.has(x));
  return { candleType, patterns, bullish, bearish };
}

// Computes Fibonacci Pivot Points from prior completed range (or prior session H/L/C).
// Never looks ahead: excludes the latest bar when deriving the pivot anchor.
function computeFibPivots(bars = [], priorDay = null) {
  let high = 0;
  let low = 0;
  let close = 0;
  let source = 'NONE';
  if (priorDay && priorDay.high > 0 && priorDay.low > 0 && priorDay.close > 0) {
    high = Number(priorDay.high);
    low = Number(priorDay.low);
    close = Number(priorDay.close);
    source = 'PRIOR_DAY';
  } else if (Array.isArray(bars) && bars.length >= 6) {
    // Use rolling prior completed bars (exclude current bar so breakout can cross above it)
    const slice = bars.slice(Math.max(0, bars.length - 18), bars.length - 1);
    high = Math.max(...slice.map((b) => b.high));
    low = Math.min(...slice.map((b) => b.low));
    close = slice[slice.length - 1].close;
    source = 'ROLLING';
  } else {
    return null;
  }
  const range = Math.max(0, high - low);
  if (range <= 0) return null;
  const pp = (high + low + close) / 3;
  return {
    source,
    pp: Math.round(pp),
    r1: Math.round(pp + 0.382 * range),
    r2: Math.round(pp + 0.618 * range),
    r3: Math.round(pp + 1.0 * range),
    s1: Math.round(pp - 0.382 * range),
    s2: Math.round(pp - 0.618 * range),
    s3: Math.round(pp - 1.0 * range),
    levels: [
      { name: 'S3', price: Math.round(pp - 1.0 * range) },
      { name: 'S2', price: Math.round(pp - 0.618 * range) },
      { name: 'S1', price: Math.round(pp - 0.382 * range) },
      { name: 'PP', price: Math.round(pp) },
      { name: 'R1', price: Math.round(pp + 0.382 * range) },
      { name: 'R2', price: Math.round(pp + 0.618 * range) },
      { name: 'R3', price: Math.round(pp + 1.0 * range) },
    ],
  };
}

// Image 2 setup: strong candle breaking and closing decisively above/below
// BOTH 9 EMA and a Fibonacci Pivot level.
function detectEma9FibBreak(bars = [], fibPivots = null) {
  if (!Array.isArray(bars) || bars.length < 10 || !fibPivots?.levels?.length) {
    return { direction: 'NONE', ema9Paise: null, levelName: null, levelPaise: null };
  }
  const bar = bars[bars.length - 1];
  const prev = bars[bars.length - 2];
  const ema9 = calcEma(bars.slice(-30).map((b) => b.close), 9);
  const prevEma9 = calcEma(bars.slice(-31, -1).map((b) => b.close), 9);
  const range = Math.max(1, bar.high - bar.low);
  const bodyRatio = Math.abs(bar.close - bar.open) / range;
  const strongGreen = bar.close > bar.open && bodyRatio >= 0.45;
  const strongRed = bar.close < bar.open && bodyRatio >= 0.45;

  if (strongGreen && ema9 != null && bar.close > ema9) {
    const crossedLevel = fibPivots.levels.find(
      (lv) => (prev.close <= lv.price || (prevEma9 != null && prev.close <= prevEma9)) && bar.open <= lv.price * 1.008 && bar.close > lv.price,
    );
    if (crossedLevel) {
      return {
        direction: 'BULL',
        ema9Paise: Math.round(ema9),
        levelName: crossedLevel.name,
        levelPaise: crossedLevel.price,
      };
    }
  }
  if (strongRed && ema9 != null && bar.close < ema9) {
    const crossedLevel = [...fibPivots.levels].reverse().find(
      (lv) => (prev.close >= lv.price || (prevEma9 != null && prev.close >= prevEma9)) && bar.open >= lv.price * 0.992 && bar.close < lv.price,
    );
    if (crossedLevel) {
      return {
        direction: 'BEAR',
        ema9Paise: Math.round(ema9),
        levelName: crossedLevel.name,
        levelPaise: crossedLevel.price,
      };
    }
  }
  return {
    direction: 'NONE',
    ema9Paise: ema9 != null ? Math.round(ema9) : null,
    levelName: null,
    levelPaise: null,
  };
}

function findSwings(bars = [], radius = 2) {
  const highs = [];
  const lows = [];
  for (let i = radius; i < bars.length - radius; i += 1) {
    let isHigh = true;
    let isLow = true;
    for (let j = i - radius; j <= i + radius; j += 1) {
      if (j === i) continue;
      if (bars[j].high >= bars[i].high) isHigh = false;
      if (bars[j].low <= bars[i].low) isLow = false;
    }
    if (isHigh) highs.push({ idx: i, price: bars[i].high, timestamp: bars[i].timestamp });
    if (isLow) lows.push({ idx: i, price: bars[i].low, timestamp: bars[i].timestamp });
  }
  return { highs, lows };
}

function detectChartPatterns(bars = [], keyLevels = null, candleInfo = null) {
  const patterns = [];
  if (!Array.isArray(bars) || bars.length < 8) {
    return { patterns, bullish: false, bearish: false };
  }
  const win = bars.slice(-30);
  const bar = win[win.length - 1];
  const { highs, lows } = findSwings(win, 1);

  // Double Bottom: two swing lows within 1.2% of each other, separated by a bounce peak,
  // with latest green candle reclaiming toward/above the neckline.
  if (lows.length >= 2) {
    const l2 = lows[lows.length - 1];
    const l1 = lows[lows.length - 2];
    const tol = Math.max(200, Math.round(l2.price * 0.015));
    if (l2.idx - l1.idx >= 2 && Math.abs(l2.price - l1.price) <= tol && bar.close > bar.open) {
      const midHigh = Math.max(...win.slice(l1.idx, l2.idx + 1).map((b) => b.high));
      if (midHigh > Math.max(l1.price, l2.price) * 1.01 && bar.close >= l2.price + (midHigh - l2.price) * 0.55) {
        patterns.push('DOUBLE_BOTTOM');
      }
    }
    if (l2.price > l1.price && bar.close >= l2.price) {
      patterns.push('HIGHER_LOWS');
    }
  }

  // Double Top: two swing highs within 1.2%, red breakdown below mid pullback.
  if (highs.length >= 2) {
    const h2 = highs[highs.length - 1];
    const h1 = highs[highs.length - 2];
    const tol = Math.max(200, Math.round(h2.price * 0.015));
    if (h2.idx - h1.idx >= 2 && Math.abs(h2.price - h1.price) <= tol && bar.close < bar.open) {
      const midLow = Math.min(...win.slice(h1.idx, h2.idx + 1).map((b) => b.low));
      if (midLow < Math.min(h1.price, h2.price) * 0.99 && bar.close <= h2.price - (h2.price - midLow) * 0.55) {
        patterns.push('DOUBLE_TOP');
      }
    }
    if (h2.price < h1.price && bar.close <= h2.price) {
      patterns.push('LOWER_HIGHS');
    }
  }

  // Support bounce / Resistance reject against M15 key levels
  if (keyLevels?.supportPaise > 0) {
    const sup = keyLevels.supportPaise;
    const nearSup = bar.low <= sup * 1.015 && bar.close > sup;
    if (nearSup && (bar.close > bar.open || candleInfo?.patterns?.includes('HAMMER'))) {
      patterns.push('SUPPORT_BOUNCE');
    }
  }
  if (keyLevels?.resistancePaise > 0) {
    const res = keyLevels.resistancePaise;
    const nearRes = bar.high >= res * 0.985 && bar.close < res;
    if (nearRes && (bar.close < bar.open || candleInfo?.patterns?.includes('SHOOTING_STAR'))) {
      patterns.push('RESISTANCE_REJECT');
    }
  }

  const bullSet = new Set(['DOUBLE_BOTTOM', 'HIGHER_LOWS', 'SUPPORT_BOUNCE']);
  const bearSet = new Set(['DOUBLE_TOP', 'LOWER_HIGHS', 'RESISTANCE_REJECT']);
  return {
    patterns,
    bullish: patterns.some((x) => bullSet.has(x)),
    bearish: patterns.some((x) => bearSet.has(x)),
  };
}

// Smart Money Concepts (SMC) & Institutional Price Action detector:
//   - BOS (Break of Structure: trend continuation close beyond swing high/low)
//   - CHoCH (Change of Character: first counter-trend close breaking prior structure)
//   - Liquidity Sweep (wick hunts stop-loss pool beyond swing H/L and snaps back)
//   - Order Block (last opposite candle before impulsive institutional displacement)
//   - Big Institutional Candle / Displacement (range + body + volume surge)
//   - Bullish/Bearish FVG (Fair Value Gap / 3-bar imbalance) & Range Break
function detectSmcConcepts(bars = []) {
  const tags = [];
  const bullTags = [];
  const bearTags = [];
  const empty = {
    tags,
    bullTags,
    bearTags,
    bos: 'NONE',
    choch: 'NONE',
    liquiditySweep: 'NONE',
    orderBlock: null,
    institutionalCandle: 'NONE',
    fvg: 'NONE',
    rangeBreak: 'NONE',
    bullish: false,
    bearish: false,
  };
  if (!Array.isArray(bars) || bars.length < 8) return empty;

  const win = bars.slice(-36);
  const bar = win[win.length - 1];
  const prev = win[win.length - 2];
  const priorBars = win.slice(0, -1);
  const { highs, lows } = findSwings(priorBars, 1);

  const avgBody =
    priorBars.slice(-10).reduce((s, b) => s + Math.abs(b.close - b.open), 0) /
    Math.max(1, Math.min(10, priorBars.length));
  const recentVols = priorBars.slice(-10).map((b) => Number(b.volume || 0)).filter((v) => v > 0);
  const avgVol = recentVols.length >= 3 ? recentVols.reduce((s, v) => s + v, 0) / recentVols.length : 0;
  const barRange = Math.max(1, bar.high - bar.low);
  const barBody = bar.close - bar.open;
  const barBodyRatio = Math.abs(barBody) / barRange;
  const volSpike = avgVol > 0 ? Number(bar.volume || 0) >= avgVol * 1.6 : true;

  // 1) Big Institutional Candle (Displacement)
  let institutionalCandle = 'NONE';
  if (avgBody > 0 && Math.abs(barBody) >= avgBody * 1.6 && barBodyRatio >= 0.62 && volSpike) {
    institutionalCandle = barBody > 0 ? 'BULL' : 'BEAR';
    const tag = barBody > 0 ? 'INST_BULL' : 'INST_BEAR';
    tags.push(tag);
    (barBody > 0 ? bullTags : bearTags).push(tag);
  }

  // 2) BOS vs CHoCH (using confirmed prior swing highs/lows, zero look-ahead)
  let bos = 'NONE';
  let choch = 'NONE';
  const lastH = highs.length ? highs[highs.length - 1] : null;
  const prevH = highs.length >= 2 ? highs[highs.length - 2] : null;
  const lastL = lows.length ? lows[lows.length - 1] : null;
  const prevL = lows.length >= 2 ? lows[lows.length - 2] : null;
  const wasDowntrend = Boolean((prevH && lastH && lastH.price < prevH.price) || (prevL && lastL && lastL.price < prevL.price));
  const wasUptrend = Boolean((prevH && lastH && lastH.price > prevH.price) || (prevL && lastL && lastL.price > prevL.price));

  if (lastH && prev.close <= lastH.price && bar.close > lastH.price) {
    if (wasDowntrend) {
      choch = 'BULL';
      tags.push('BULL_CHOCH');
      bullTags.push('BULL_CHOCH');
    } else {
      bos = 'BULL';
      tags.push('BULL_BOS');
      bullTags.push('BULL_BOS');
    }
  } else if (lastL && prev.close >= lastL.price && bar.close < lastL.price) {
    if (wasUptrend) {
      choch = 'BEAR';
      tags.push('BEAR_CHOCH');
      bearTags.push('BEAR_CHOCH');
    } else {
      bos = 'BEAR';
      tags.push('BEAR_BOS');
      bearTags.push('BEAR_BOS');
    }
  }

  // 3) Liquidity Sweep (stop-hunt wick beyond swing H/L with close back inside)
  let liquiditySweep = 'NONE';
  if (lastL && bar.low < lastL.price && bar.close > lastL.price && (Math.min(bar.open, bar.close) - bar.low) >= barRange * 0.35) {
    liquiditySweep = 'BULL_SWEEP';
    tags.push('BULL_LIQ_SWEEP');
    bullTags.push('BULL_LIQ_SWEEP');
  } else if (lastH && bar.high > lastH.price && bar.close < lastH.price && (bar.high - Math.max(bar.open, bar.close)) >= barRange * 0.35) {
    liquiditySweep = 'BEAR_SWEEP';
    tags.push('BEAR_LIQ_SWEEP');
    bearTags.push('BEAR_LIQ_SWEEP');
  }

  // 4) Order Block (last opposite candle before an impulsive institutional move)
  let orderBlock = null;
  for (let i = priorBars.length - 1; i >= Math.max(1, priorBars.length - 12); i -= 1) {
    const disp = priorBars[i];
    const ob = priorBars[i - 1];
    const dBody = disp.close - disp.open;
    const dRange = Math.max(1, disp.high - disp.low);
    const dVolOk = avgVol > 0 ? Number(disp.volume || 0) >= avgVol * 1.4 : true;
    if (avgBody > 0 && dBody >= avgBody * 1.5 && dBody / dRange >= 0.55 && dVolOk && ob.close < ob.open) {
      const retest = bar.low <= ob.high && bar.close >= ob.low && bar.close > bar.open;
      orderBlock = { type: 'BULL_OB', lowPaise: ob.low, highPaise: ob.high, retest };
      if (retest) {
        tags.push('BULL_OB_RETEST');
        bullTags.push('BULL_OB_RETEST');
      }
      break;
    }
    if (avgBody > 0 && dBody <= -avgBody * 1.5 && Math.abs(dBody) / dRange >= 0.55 && dVolOk && ob.close > ob.open) {
      const retest = bar.high >= ob.low && bar.close <= ob.high && bar.close < bar.open;
      orderBlock = { type: 'BEAR_OB', lowPaise: ob.low, highPaise: ob.high, retest };
      if (retest) {
        tags.push('BEAR_OB_REJECT');
        bearTags.push('BEAR_OB_REJECT');
      }
      break;
    }
  }

  // 5) Fair Value Gap (FVG — 3-bar institutional imbalance)
  let fvg = 'NONE';
  if (win.length >= 3) {
    const b0 = win[win.length - 3];
    if (bar.low > b0.high) {
      fvg = 'BULL_FVG';
      tags.push('BULL_FVG');
      bullTags.push('BULL_FVG');
    } else if (bar.high < b0.low) {
      fvg = 'BEAR_FVG';
      tags.push('BEAR_FVG');
      bearTags.push('BEAR_FVG');
    }
  }

  // 6) Consolidation Range Break (6+ bar tight box broken with close)
  let rangeBreak = 'NONE';
  if (priorBars.length >= 6) {
    const box = priorBars.slice(-6);
    const boxHigh = Math.max(...box.map((b) => b.high));
    const boxLow = Math.min(...box.map((b) => b.low));
    const boxSpanPct = boxLow > 0 ? (boxHigh - boxLow) / boxLow : 1;
    if (boxSpanPct <= 0.12) {
      if (bar.close > boxHigh && bar.close > bar.open) {
        rangeBreak = 'UP';
        tags.push('RANGE_BREAK_UP');
        bullTags.push('RANGE_BREAK_UP');
      } else if (bar.close < boxLow && bar.close < bar.open) {
        rangeBreak = 'DOWN';
        tags.push('RANGE_BREAK_DOWN');
        bearTags.push('RANGE_BREAK_DOWN');
      }
    }
  }

  return {
    tags,
    bullTags,
    bearTags,
    bos,
    choch,
    liquiditySweep,
    orderBlock,
    institutionalCandle,
    fvg,
    rangeBreak,
    bullish: bullTags.length > 0,
    bearish: bearTags.length > 0,
  };
}

// Buy-on-Dip / Sell-on-Rise premium & LTP analyzer using:
//   - Option premium distance vs EMA-9, EMA-20, Session VWAP & Fib/M15 S/R
//   - Controlled pullback depth vs recent 6-bar high (discount zone vs chasing tops)
//   - Candle rejection wicks & LTP velocity (pts/bar)
//   - Open Interest shift (long buildup vs short-covering vs distribution)
function detectBuyDipSellRise(bars = [], opts = {}) {
  const empty = {
    action: 'NEUTRAL', // 'BUY_ON_DIP' | 'SELL_ON_RISE' | 'NEUTRAL'
    zone: 'FAIR_VALUE', // 'DISCOUNT_DIP' | 'FAIR_VALUE' | 'STRETCHED_HIGH'
    distFromEma9Pct: 0,
    distFromVwapPct: null,
    dipDepthPct: 0,
    velocityPtsPerBar: 0,
    oiChangePct: null,
    oiBias: 'NEUTRAL',
    blockChase: false,
    reason: 'Fair value',
  };
  if (!Array.isArray(bars) || bars.length < 8) return empty;

  const bar = bars[bars.length - 1];
  const prev = bars[bars.length - 2];
  const recent = bars.slice(-8);
  const ema9 = calcEma(bars.slice(-30).map((b) => b.close), 9);
  const ema20 = calcEma(bars.slice(-40).map((b) => b.close), 20);
  const recentHigh = Math.max(...recent.slice(0, -1).map((b) => b.high));
  const recentLow = Math.min(...recent.slice(0, -1).map((b) => b.low));

  // Running VWAP (when volume available)
  let pv = 0;
  let vv = 0;
  for (const b of bars) {
    const vol = Number(b.volume || 0);
    if (vol > 0) {
      pv += ((b.high + b.low + b.close) / 3) * vol;
      vv += vol;
    }
  }
  const vwap = vv > 0 ? pv / vv : null;

  const distFromEma9Pct = ema9 > 0 ? ((bar.close - ema9) / ema9) * 100 : 0;
  const distFromVwapPct = vwap > 0 ? ((bar.close - vwap) / vwap) * 100 : null;
  const dipDepthPct = recentHigh > 0 ? ((recentHigh - Math.min(bar.low, prev.low)) / recentHigh) * 100 : 0;
  const velocityPtsPerBar = bars.length >= 4 ? (bar.close - bars[bars.length - 4].close) / 300 : 0;

  // OI delta: compare bounce bar vs prior bar during dips (avoid mislabeling healthy dip as SHORT_BUILDUP)
  const oiNow = Number(bar.openInterest);
  const oiPrev = Number(prev.openInterest);
  const oiLookback = Number(bars[Math.max(0, bars.length - 4)].openInterest);
  let oiChangePct = null;
  let oiBias = 'NEUTRAL';
  if (Number.isFinite(oiNow) && Number.isFinite(oiPrev) && oiPrev > 0) {
    oiChangePct = Number((((oiNow - oiPrev) / oiPrev) * 100).toFixed(2));
    const barUp = bar.close >= prev.close;
    const trendPct = Number.isFinite(oiLookback) && oiLookback > 0 ? ((oiNow - oiLookback) / oiLookback) * 100 : oiChangePct;
    if (barUp && (oiChangePct > 0.3 || trendPct > 0.5)) oiBias = 'LONG_BUILDUP';
    else if (!barUp && oiChangePct > 0.5) oiBias = 'SHORT_BUILDUP';
    else if (barUp && oiChangePct < -0.3) oiBias = 'SHORT_COVERING';
    else if (!barUp && oiChangePct < -0.3) oiBias = 'LONG_UNWINDING';
  }

  const range = Math.max(1, bar.high - bar.low);
  const lowerWickRatio = (Math.min(bar.open, bar.close) - bar.low) / range;
  const upperWickRatio = (bar.high - Math.max(bar.open, bar.close)) / range;
  const greenBounce = bar.close > bar.open && (bar.close > prev.close || lowerWickRatio >= 0.3);
  const redReject = bar.close < bar.open || upperWickRatio >= 0.38;

  const keySupport = opts.keyLevels?.supportPaise || opts.fibPivots?.s1 || opts.fibPivots?.pp || null;
  const keyRes = opts.keyLevels?.resistancePaise || opts.fibPivots?.r1 || opts.fibPivots?.r2 || null;
  const nearSupport =
    (ema9 > 0 && Math.min(bar.low, prev.low) <= ema9 * 1.015 && bar.close >= ema9 * 0.992) ||
    (ema20 > 0 && Math.min(bar.low, prev.low) <= ema20 * 1.02 && bar.close >= ema20 * 0.99) ||
    (vwap > 0 && Math.min(bar.low, prev.low) <= vwap * 1.015 && bar.close >= vwap * 0.992) ||
    (keySupport > 0 && Math.min(bar.low, prev.low) <= keySupport * 1.02 && bar.close > keySupport) ||
    Boolean(opts.orderBlock?.type === 'BULL_OB' && opts.orderBlock?.retest);

  const nearResistance =
    (keyRes > 0 && bar.high >= keyRes * 0.985) ||
    (recentHigh > 0 && bar.high >= recentHigh * 0.995 && bar.close > recentLow * 1.08);

  const uptrendBias = (ema9 && ema20 && ema9 >= ema20 * 0.995) || opts.h1Trend === 'UPTREND' || (vwap && bar.close >= vwap * 0.985);
  const stretchedHigh = distFromEma9Pct >= 7 || (distFromVwapPct !== null && distFromVwapPct >= 14);
  const controlledDip = dipDepthPct >= 1.5 && dipDepthPct <= 14;

  let zone = 'FAIR_VALUE';
  if (stretchedHigh) zone = 'STRETCHED_HIGH';
  else if (controlledDip && nearSupport) zone = 'DISCOUNT_DIP';

  let action = 'NEUTRAL';
  let blockChase = false;
  let reason = `Premium ${distFromEma9Pct >= 0 ? '+' : ''}${distFromEma9Pct.toFixed(1)}% vs EMA9`;

  if (stretchedHigh && redReject) {
    action = 'SELL_ON_RISE';
    blockChase = true;
    reason = `Stretched +${distFromEma9Pct.toFixed(1)}% above EMA9 with rejection wick — sell/bank on rise`;
  } else if (nearResistance && upperWickRatio >= 0.38 && distFromEma9Pct >= 3.5) {
    action = 'SELL_ON_RISE';
    blockChase = true;
    reason = `Rejection into resistance (+${distFromEma9Pct.toFixed(1)}% vs EMA9) — sell on rise`;
  } else if (stretchedHigh) {
    blockChase = true;
    reason = `Extended +${distFromEma9Pct.toFixed(1)}% vs EMA9 — wait for dip`;
  } else if (uptrendBias && controlledDip && nearSupport && greenBounce && oiBias !== 'SHORT_BUILDUP') {
    action = 'BUY_ON_DIP';
    reason = `Controlled dip (${dipDepthPct.toFixed(1)}%) bounced at support/EMA9${oiBias !== 'NEUTRAL' ? ` · ${oiBias}` : ''}`;
  }

  return {
    action,
    zone,
    distFromEma9Pct: Number(distFromEma9Pct.toFixed(2)),
    distFromVwapPct: distFromVwapPct != null ? Number(distFromVwapPct.toFixed(2)) : null,
    dipDepthPct: Number(dipDepthPct.toFixed(2)),
    velocityPtsPerBar: Number(velocityPtsPerBar.toFixed(2)),
    oiChangePct,
    oiBias,
    blockChase,
    reason,
  };
}

function classifyTrend(bars = []) {
  if (!Array.isArray(bars) || bars.length < 2) return 'SIDEWAYS';
  const closes = bars.map((b) => b.close);
  const emaFast = calcEma(closes, Math.min(5, closes.length));
  const emaSlow = calcEma(closes, Math.min(12, closes.length));
  const last = bars[bars.length - 1];
  const first = bars[Math.max(0, bars.length - 6)];
  const driftPct = first.open > 0 ? (last.close - first.open) / first.open : 0;
  if (emaFast > emaSlow && driftPct >= 0.004) return 'UPTREND';
  if (emaFast < emaSlow && driftPct <= -0.004) return 'DOWNTREND';
  if (last.close > last.open && driftPct >= 0.01) return 'UPTREND';
  if (last.close < last.open && driftPct <= -0.01) return 'DOWNTREND';
  return 'SIDEWAYS';
}

// Top-down MTF analyzer matching Image 1:
//   H1  -> Trend direction
//   M15 -> Key support / resistance levels
//   M5  -> Confirmation candle pattern + EMA slope
function analyzeMtf(bars = []) {
  if (!Array.isArray(bars) || bars.length < 4) {
    return {
      h1Trend: 'SIDEWAYS',
      m15Levels: { supportPaise: null, resistancePaise: null },
      m5Confirm: 'NEUTRAL',
      m5Patterns: [],
    };
  }
  const h1Bars = resampleCandles(bars, 3600000);
  const m15Bars = resampleCandles(bars, 900000);
  const m5Bars = resampleCandles(bars, 300000);

  // Use H1 once >= 2 hourly bars exist; gracefully fall back to M15 earlier in session
  const h1Trend = h1Bars.length >= 2 ? classifyTrend(h1Bars) : classifyTrend(m15Bars.length >= 2 ? m15Bars : bars);

  // M15 key levels exclude the latest forming/active bar to prevent self-reference
  const levelSrc = m15Bars.length >= 3 ? m15Bars.slice(0, -1).slice(-8) : bars.slice(0, -1).slice(-12);
  const supportPaise = levelSrc.length ? Math.min(...levelSrc.map((b) => b.low)) : null;
  const resistancePaise = levelSrc.length ? Math.max(...levelSrc.map((b) => b.high)) : null;

  const m5Info = detectCandlePatterns(m5Bars.slice(-5));
  const m5Last = m5Bars[m5Bars.length - 1];
  let m5Confirm = 'NEUTRAL';
  if (m5Info.bullish || (m5Last && m5Last.close > m5Last.open)) m5Confirm = 'BULLISH';
  else if (m5Info.bearish || (m5Last && m5Last.close < m5Last.open)) m5Confirm = 'BEARISH';

  return {
    h1Trend,
    m15Levels: { supportPaise, resistancePaise },
    m5Confirm,
    m5Patterns: m5Info.patterns,
  };
}

// Best institutional EMA ribbon for NIFTY intraday option scalping:
//   - EMA-9:  fast momentum & trigger line
//   - EMA-21: Fibonacci dynamic pullback (Buy-on-Dip) line
//   - EMA-50: session trend anchor
function detectEmaRibbon(bars = []) {
  if (!Array.isArray(bars) || bars.length < 10) {
    return {
      ema9Paise: null,
      ema21Paise: null,
      ema50Paise: null,
      alignment: 'WARMUP', // 'FULL_BULL' | 'BULL' | 'FULL_BEAR' | 'BEAR' | 'MIXED' | 'WARMUP'
      cross: 'NONE', // 'BULL_CROSS' | 'BEAR_CROSS' | 'NONE'
      dipToEma21: false,
      summary: 'EMA warming up',
    };
  }
  const closes = bars.map((b) => b.close);
  const prevCloses = closes.slice(0, -1);
  const ema9 = calcEma(closes, 9);
  const ema21 = calcEma(closes, 21);
  const ema50 = bars.length >= 25 ? calcEma(closes, Math.min(50, closes.length)) : null;
  const prevEma9 = calcEma(prevCloses, 9);
  const prevEma21 = calcEma(prevCloses, 21);
  const bar = bars[bars.length - 1];

  let alignment = 'MIXED';
  if (ema9 > ema21) alignment = ema50 != null && ema21 > ema50 ? 'FULL_BULL' : 'BULL';
  else if (ema9 < ema21) alignment = ema50 != null && ema21 < ema50 ? 'FULL_BEAR' : 'BEAR';

  let cross = 'NONE';
  if (prevEma9 <= prevEma21 && ema9 > ema21) cross = 'BULL_CROSS';
  else if (prevEma9 >= prevEma21 && ema9 < ema21) cross = 'BEAR_CROSS';

  const dipToEma21 = Boolean(
    (alignment === 'FULL_BULL' || alignment === 'BULL') &&
    bar.low <= ema21 * 1.012 &&
    bar.close >= ema21 &&
    bar.close > bar.open,
  );

  return {
    ema9Paise: Math.round(ema9),
    ema21Paise: Math.round(ema21),
    ema50Paise: ema50 != null ? Math.round(ema50) : null,
    alignment,
    cross,
    dipToEma21,
    summary: `EMA 9/21${ema50 != null ? '/50' : ''} ${alignment}${cross !== 'NONE' ? ` · ${cross}` : ''}${dipToEma21 ? ' · DIP21' : ''}`,
  };
}

// Wilder's Parabolic SAR (step 0.02, max AF 0.20) for trailing momentum & flip confirmation.
function computeParabolicSar(bars = [], step = 0.02, maxStep = 0.2) {
  if (!Array.isArray(bars) || bars.length < 5) {
    return { sarPaise: null, trend: 'NEUTRAL', flipped: 'NONE' };
  }
  let isUp = bars[1].close >= bars[0].close;
  let af = step;
  let ep = isUp ? Math.max(bars[0].high, bars[1].high) : Math.min(bars[0].low, bars[1].low);
  let sar = isUp ? Math.min(bars[0].low, bars[1].low) : Math.max(bars[0].high, bars[1].high);
  let prevTrend = isUp ? 'BULL' : 'BEAR';

  for (let i = 2; i < bars.length; i += 1) {
    const b = bars[i];
    const p = bars[i - 1];
    prevTrend = isUp ? 'BULL' : 'BEAR';
    sar = sar + af * (ep - sar);
    if (isUp) {
      sar = Math.min(sar, p.low, bars[i - 2].low);
      if (b.low < sar) {
        isUp = false;
        sar = ep;
        ep = b.low;
        af = step;
      } else if (b.high > ep) {
        ep = b.high;
        af = Math.min(maxStep, af + step);
      }
    } else {
      sar = Math.max(sar, p.high, bars[i - 2].high);
      if (b.high > sar) {
        isUp = true;
        sar = ep;
        ep = b.high;
        af = step;
      } else if (b.low < ep) {
        ep = b.low;
        af = Math.min(maxStep, af + step);
      }
    }
  }
  const trend = isUp ? 'BULL' : 'BEAR';
  const flipped = prevTrend !== trend ? (isUp ? 'BULL_FLIP' : 'BEAR_FLIP') : 'NONE';
  return { sarPaise: Math.round(sar), trend, flipped };
}

// OHLCV-approximated Order Flow / Delta (SAHI provides candles + OI, not L2 trade-aggressor ticks):
//   - Candle delta via Close Location Value (CLV) weighted by volume
//   - Cumulative Volume Delta (CVD) slope over last 5 bars
//   - Bullish / Bearish delta divergence & institutional absorption at S/R
function computeOrderFlow(bars = []) {
  if (!Array.isArray(bars) || bars.length < 5) {
    return {
      barDelta: 0,
      deltaRatio: 0,
      cvdSlope: 'NEUTRAL',
      buyPressurePct: 50,
      absorption: 'NONE', // 'BULL_ABSORB' | 'BEAR_ABSORB' | 'NONE'
      divergence: 'NONE', // 'BULL_DIV' | 'BEAR_DIV' | 'NONE'
    };
  }
  const win = bars.slice(-24);
  const deltas = win.map((b) => {
    const range = b.high - b.low;
    const vol = Math.max(0, Number(b.volume || 0));
    const clv = range > 0 ? ((b.close - b.low) - (b.high - b.close)) / range : 0;
    return clv * vol;
  });
  let cum = 0;
  const cvd = deltas.map((d) => { cum += d; return cum; });
  const bar = win[win.length - 1];
  const barVol = Math.max(0, Number(bar.volume || 0));
  const barDelta = deltas[deltas.length - 1];
  const deltaRatio = barVol > 0 ? barDelta / barVol : 0;
  const buyPressurePct = Math.round(Math.max(0, Math.min(100, (deltaRatio + 1) * 50)));

  const cvdNow = cvd[cvd.length - 1];
  const cvdPrev = cvd[Math.max(0, cvd.length - 5)];
  const cvdSlope = cvdNow > cvdPrev ? 'BULL' : cvdNow < cvdPrev ? 'BEAR' : 'NEUTRAL';

  // Absorption: big volume (>= 1.5x avg) but small body (<= 30% range) with long wick
  const priorVols = win.slice(-11, -1).map((b) => Number(b.volume || 0)).filter((v) => v > 0);
  const avgVol = priorVols.length >= 3 ? priorVols.reduce((s, v) => s + v, 0) / priorVols.length : 0;
  const range = Math.max(1, bar.high - bar.low);
  const bodyRatio = Math.abs(bar.close - bar.open) / range;
  const lowerWickRatio = (Math.min(bar.open, bar.close) - bar.low) / range;
  const upperWickRatio = (bar.high - Math.max(bar.open, bar.close)) / range;
  let absorption = 'NONE';
  if (avgVol > 0 && barVol >= avgVol * 1.5 && bodyRatio <= 0.35) {
    if (lowerWickRatio >= 0.45) absorption = 'BULL_ABSORB';
    else if (upperWickRatio >= 0.45) absorption = 'BEAR_ABSORB';
  }

  // Bearish delta divergence: higher price close vs 4 bars ago, but CVD fell
  const refIdx = Math.max(0, win.length - 5);
  let divergence = 'NONE';
  if (bar.close > win[refIdx].close && cvdNow < cvd[refIdx]) divergence = 'BEAR_DIV';
  else if (bar.close < win[refIdx].close && cvdNow > cvd[refIdx]) divergence = 'BULL_DIV';

  return {
    barDelta: Math.round(barDelta),
    deltaRatio: Number(deltaRatio.toFixed(2)),
    cvdSlope,
    buyPressurePct,
    absorption,
    divergence,
  };
}

// Intraday Volume Profile (excludes latest bar so levels are non-repainting):
//   - POC: Point of Control (highest traded volume price bin)
//   - VAH / VAL: 70% Value Area High / Low
//   - Current position tag: VAL_BOUNCE | POC_RECLAIM | VAH_REJECT | IN_VALUE | ABOVE_VAH | BELOW_VAL
function computeVolumeProfile(bars = [], binsCount = 12) {
  if (!Array.isArray(bars) || bars.length < 8) {
    return { pocPaise: null, vahPaise: null, valPaise: null, position: 'WARMUP', signal: 'NONE' };
  }
  const src = bars.slice(0, -1).slice(-60);
  const bar = bars[bars.length - 1];
  const minLow = Math.min(...src.map((b) => b.low));
  const maxHigh = Math.max(...src.map((b) => b.high));
  const span = maxHigh - minLow;
  if (!(span > 0)) {
    return { pocPaise: null, vahPaise: null, valPaise: null, position: 'WARMUP', signal: 'NONE' };
  }
  const n = Math.max(6, Math.min(24, binsCount));
  const binSize = span / n;
  const bins = Array.from({ length: n }, () => 0);
  let totalVol = 0;

  for (const b of src) {
    const vol = Math.max(0, Number(b.volume || 0));
    if (vol <= 0) continue;
    const tp = (b.high + b.low + b.close) / 3;
    const idx = Math.max(0, Math.min(n - 1, Math.floor((tp - minLow) / binSize)));
    bins[idx] += vol;
    totalVol += vol;
  }
  if (!(totalVol > 0)) {
    return { pocPaise: null, vahPaise: null, valPaise: null, position: 'WARMUP', signal: 'NONE' };
  }

  let pocIdx = 0;
  for (let i = 1; i < n; i += 1) {
    if (bins[i] > bins[pocIdx]) pocIdx = i;
  }
  // Expand symmetrically from POC until >= 70% of total session volume is captured
  let areaVol = bins[pocIdx];
  let lo = pocIdx;
  let hi = pocIdx;
  while (areaVol < totalVol * 0.7 && (lo > 0 || hi < n - 1)) {
    const leftVol = lo > 0 ? bins[lo - 1] : -1;
    const rightVol = hi < n - 1 ? bins[hi + 1] : -1;
    if (rightVol >= leftVol) {
      hi += 1;
      areaVol += bins[hi];
    } else {
      lo -= 1;
      areaVol += bins[lo];
    }
  }
  const pocPaise = Math.round(minLow + (pocIdx + 0.5) * binSize);
  const valPaise = Math.round(minLow + lo * binSize);
  const vahPaise = Math.round(minLow + (hi + 1) * binSize);

  let position = 'IN_VALUE';
  if (bar.close > vahPaise) position = 'ABOVE_VAH';
  else if (bar.close < valPaise) position = 'BELOW_VAL';

  let signal = 'NONE';
  if (bar.low <= valPaise * 1.005 && bar.close > valPaise && bar.close > bar.open) {
    signal = 'VP_VAL_BOUNCE';
  } else if (bar.low <= pocPaise * 1.005 && bar.close > pocPaise && bar.close > bar.open) {
    signal = 'VP_POC_RECLAIM';
  } else if (bar.high >= vahPaise * 0.995 && bar.close < vahPaise && bar.close < bar.open) {
    signal = 'VP_VAH_REJECT';
  }
  return { pocPaise, vahPaise, valPaise, position, signal };
}

// Exact VWAP Pullback sequence (Steps 3–5 from strategy screenshots):
//   1. Prior strong high-volume impulse separated clearly above session VWAP (hlc3)
//   2. Calm retracement back near VWAP / EMA-9 (no breakdown far below VWAP)
//   3. First bullish confirmation candle closing back up -> enter, SL below candle low
function detectVwapPullback(bars = []) {
  const empty = { qualified: false, vwapPaise: null, separationPct: 0, reason: '' };
  if (!Array.isArray(bars) || bars.length < 7) return empty;
  let pv = 0;
  let vv = 0;
  const vwaps = [];
  for (const b of bars) {
    const vol = Math.max(0, Number(b.volume || 0));
    const hlc3 = (b.high + b.low + b.close) / 3;
    if (vol > 0) {
      pv += hlc3 * vol;
      vv += vol;
    }
    vwaps.push(vv > 0 ? pv / vv : null);
  }
  const vwap = vwaps[vwaps.length - 1];
  if (!(vwap > 0)) return empty;

  const bar = bars[bars.length - 1];
  const prev = bars[bars.length - 2];
  const prior = bars.slice(Math.max(0, bars.length - 10), -1);
  const avgVol = prior.reduce((s, b) => s + Number(b.volume || 0), 0) / Math.max(1, prior.length);

  // Step 3: Strong high-volume upmove separated clearly above VWAP
  let maxSepPct = 0;
  let hadImpulse = false;
  for (let i = Math.max(1, bars.length - 10); i < bars.length - 1; i += 1) {
    const b = bars[i];
    const vw = vwaps[i];
    if (!(vw > 0)) continue;
    const sepPct = ((b.high - vw) / vw) * 100;
    if (sepPct > maxSepPct) maxSepPct = sepPct;
    const range = Math.max(1, b.high - b.low);
    const bodyRatio = (b.close - b.open) / range;
    if (sepPct >= 2.5 && b.close > b.open && bodyRatio >= 0.45 && (avgVol <= 0 || Number(b.volume || 0) >= avgVol * 1.25)) {
      hadImpulse = true;
    }
  }
  if (!hadImpulse) return { qualified: false, vwapPaise: Math.round(vwap), separationPct: Number(maxSepPct.toFixed(2)), reason: '' };

  // Step 4: Calm pullback near VWAP (and EMA-9/EMA-15 bracket) + first bullish confirmation candle
  const ema9 = calcEma(bars.slice(-30).map((b) => b.close), 9);
  const ema15 = calcEma(bars.slice(-35).map((b) => b.close), 15);
  const touchedZone =
    Math.min(bar.low, prev.low) <= vwap * 1.02 ||
    (ema9 > 0 && Math.min(bar.low, prev.low) <= ema9 * 1.015) ||
    (ema15 > 0 && Math.min(bar.low, prev.low) <= ema15 * 1.015);
  const heldVwap = bar.close >= vwap * 0.995;
  const prevPulledBack = prev.close < prev.open || prev.low <= vwap * 1.02 || prev.close <= Math.max(...prior.map((b) => b.close)) * 0.99;
  const range = Math.max(1, bar.high - bar.low);
  const bullConfirm = bar.close > bar.open && (bar.close - bar.open) / range >= 0.4 && bar.close >= prev.close;

  const qualified = touchedZone && heldVwap && prevPulledBack && bullConfirm;
  return {
    qualified,
    vwapPaise: Math.round(vwap),
    separationPct: Number(maxSepPct.toFixed(2)),
    reason: qualified ? `VWAP pullback after +${maxSepPct.toFixed(1)}% high-vol impulse` : '',
  };
}

function analyzeScalperStructure(bars = [], opts = {}) {
  const advanced = opts.useAdvancedExtras === true;
  const mtf = analyzeMtf(bars);
  const candleInfo = detectCandlePatterns(bars);
  const keyLevels = {
    supportPaise: mtf.m15Levels.supportPaise || null,
    resistancePaise: mtf.m15Levels.resistancePaise || null,
  };
  const chartInfo = detectChartPatterns(bars, keyLevels, candleInfo);
  const emaRibbon = detectEmaRibbon(bars);
  const vwapPullback = detectVwapPullback(bars);

  // Advanced extras (SMC, Fib Pivots, SAR, Order Flow, Volume Profile, Buy/Sell-on-Dip)
  // are OFF by default so scalper stays lean on: EMA, VWAP, Volume, Trend, Chart Patterns, Candle Types.
  const fibPivots = advanced ? computeFibPivots(bars, opts.priorDay || null) : null;
  const ema9FibBreak = advanced ? detectEma9FibBreak(bars, fibPivots) : { direction: 'NONE', ema9Paise: null, levelName: null, levelPaise: null };
  const smc = advanced ? detectSmcConcepts(bars) : null;
  const parabolicSar = advanced ? computeParabolicSar(bars) : null;
  const orderFlow = advanced ? computeOrderFlow(bars) : null;
  const volumeProfile = advanced ? computeVolumeProfile(bars) : null;
  const dipRise = advanced
    ? detectBuyDipSellRise(bars, {
        keyLevels,
        fibPivots,
        orderBlock: smc?.orderBlock,
        h1Trend: mtf.h1Trend,
      })
    : null;

  const bullTags = [];
  const bearTags = [];
  if (smc) {
    for (const t of smc.bullTags) bullTags.push(t);
    for (const t of smc.bearTags) bearTags.push(t);
  }
  if (emaRibbon.cross === 'BULL_CROSS') bullTags.push('EMA_9_21_UP');
  if (emaRibbon.cross === 'BEAR_CROSS') bearTags.push('EMA_9_21_DN');
  if (emaRibbon.dipToEma21) bullTags.push('EMA21_DIP');
  if (vwapPullback.qualified) bullTags.push('VWAP_PULLBACK');
  if (parabolicSar?.flipped === 'BULL_FLIP') bullTags.push('SAR_BULL_FLIP');
  if (parabolicSar?.flipped === 'BEAR_FLIP') bearTags.push('SAR_BEAR_FLIP');
  if (volumeProfile?.signal === 'VP_VAL_BOUNCE' || volumeProfile?.signal === 'VP_POC_RECLAIM') bullTags.push(volumeProfile.signal);
  if (volumeProfile?.signal === 'VP_VAH_REJECT') bearTags.push('VP_VAH_REJECT');
  if (orderFlow?.absorption === 'BULL_ABSORB') bullTags.push('BULL_ABSORB');
  if (orderFlow?.absorption === 'BEAR_ABSORB') bearTags.push('BEAR_ABSORB');
  if (orderFlow?.divergence === 'BEAR_DIV') bearTags.push('OF_BEAR_DIV');
  if (dipRise?.action === 'BUY_ON_DIP') bullTags.push('BUY_ON_DIP');
  if (dipRise?.action === 'SELL_ON_RISE') bearTags.push('SELL_ON_RISE');
  if (ema9FibBreak.direction === 'BULL') bullTags.push(`EMA9+${ema9FibBreak.levelName}`);
  if (ema9FibBreak.direction === 'BEAR') bearTags.push(`EMA9-${ema9FibBreak.levelName}`);
  for (const p of candleInfo.patterns) {
    if (['HAMMER', 'BULL_ENGULFING', 'MORNING_STAR', 'BULL_MARUBOZU'].includes(p)) bullTags.push(p);
    if (['SHOOTING_STAR', 'BEAR_ENGULFING', 'EVENING_STAR', 'BEAR_MARUBOZU'].includes(p)) bearTags.push(p);
  }
  for (const p of chartInfo.patterns) {
    if (['DOUBLE_BOTTOM', 'HIGHER_LOWS', 'SUPPORT_BOUNCE'].includes(p)) bullTags.push(p);
    if (['DOUBLE_TOP', 'LOWER_HIGHS', 'RESISTANCE_REJECT'].includes(p)) bearTags.push(p);
  }

  // Reversal setup from core candle + chart patterns (plus SMC when advanced mode enabled)
  const reversalBullish =
    Boolean(smc && (smc.choch === 'BULL' || smc.liquiditySweep === 'BULL_SWEEP')) ||
    bullTags.includes('BULL_OB_RETEST') ||
    bullTags.includes('BULL_ENGULFING') ||
    bullTags.includes('MORNING_STAR') ||
    bullTags.includes('DOUBLE_BOTTOM') ||
    (bullTags.includes('HAMMER') && (bullTags.includes('SUPPORT_BOUNCE') || mtf.m5Confirm === 'BULLISH'));

  const reversalBearish =
    Boolean(smc && (smc.choch === 'BEAR' || smc.liquiditySweep === 'BEAR_SWEEP')) ||
    bearTags.includes('BEAR_OB_REJECT') ||
    bearTags.includes('INST_BEAR') ||
    bearTags.includes('BEAR_ENGULFING') ||
    bearTags.includes('EVENING_STAR') ||
    bearTags.includes('DOUBLE_TOP') ||
    (bearTags.includes('SHOOTING_STAR') && bearTags.includes('RESISTANCE_REJECT'));

  let bullScoreBonus = 0;
  if (mtf.h1Trend === 'UPTREND') bullScoreBonus += 8;
  if (mtf.m5Confirm === 'BULLISH') bullScoreBonus += 5;
  if (emaRibbon.alignment === 'FULL_BULL') bullScoreBonus += 8;
  else if (emaRibbon.alignment === 'BULL') bullScoreBonus += 4;
  if (emaRibbon.cross === 'BULL_CROSS' || emaRibbon.dipToEma21) bullScoreBonus += 8;
  if (vwapPullback.qualified) bullScoreBonus += 12;
  if (reversalBullish) bullScoreBonus += 10;
  else if (candleInfo.bullish || chartInfo.bullish) bullScoreBonus += 6;
  if (smc) {
    if (smc.choch === 'BULL' || smc.liquiditySweep === 'BULL_SWEEP') bullScoreBonus += 14;
    else if (smc.bos === 'BULL' || smc.institutionalCandle === 'BULL' || bullTags.includes('BULL_OB_RETEST')) bullScoreBonus += 10;
    if (smc.fvg === 'BULL_FVG') bullScoreBonus += 4;
  }
  if (parabolicSar) {
    if (parabolicSar.flipped === 'BULL_FLIP') bullScoreBonus += 8;
    else if (parabolicSar.trend === 'BULL') bullScoreBonus += 4;
  }
  if (volumeProfile && (volumeProfile.signal === 'VP_VAL_BOUNCE' || volumeProfile.signal === 'VP_POC_RECLAIM')) bullScoreBonus += 8;
  if (orderFlow?.cvdSlope === 'BULL' && orderFlow.buyPressurePct >= 60) bullScoreBonus += 6;
  if (orderFlow?.absorption === 'BULL_ABSORB') bullScoreBonus += 6;
  if (dipRise?.action === 'BUY_ON_DIP') bullScoreBonus += 12;
  if (dipRise?.oiBias === 'LONG_BUILDUP') bullScoreBonus += 5;
  if (ema9FibBreak.direction === 'BULL') bullScoreBonus += 10;
  bullScoreBonus = Math.min(25, bullScoreBonus);

  const patternTag = bullTags[0] || bearTags[0] || candleInfo.candleType || 'NONE';
  const summaryParts = [
    `H1:${mtf.h1Trend}`,
    `M5:${mtf.m5Confirm}`,
    emaRibbon.alignment !== 'WARMUP' ? `EMA:${emaRibbon.alignment}` : null,
    vwapPullback.qualified ? 'VWAP_PULLBACK' : null,
    candleInfo.candleType !== 'NONE' ? candleInfo.candleType : null,
    ...bullTags.slice(0, 2),
    ...bearTags.slice(0, 1),
  ].filter(Boolean);

  return {
    mtf,
    fibPivots,
    smc,
    emaRibbon,
    parabolicSar,
    orderFlow,
    volumeProfile,
    vwapPullback,
    dipRise,
    candleType: candleInfo.candleType,
    patterns: candleInfo.patterns,
    chartPatterns: chartInfo.patterns,
    ema9FibBreak,
    bullTags,
    bearTags,
    reversalBullish,
    reversalBearish:
      reversalBearish ||
      Boolean(dipRise?.action === 'SELL_ON_RISE') ||
      Boolean(parabolicSar?.flipped === 'BEAR_FLIP') ||
      Boolean(volumeProfile?.signal === 'VP_VAH_REJECT'),
    bearWarning:
      reversalBearish ||
      Boolean(dipRise?.blockChase) ||
      Boolean(volumeProfile?.signal === 'VP_VAH_REJECT') ||
      Boolean(orderFlow?.divergence === 'BEAR_DIV') ||
      Boolean(orderFlow?.absorption === 'BEAR_ABSORB') ||
      bearTags.includes('SHOOTING_STAR') ||
      bearTags.includes('DOUBLE_TOP') ||
      bearTags.includes('BEAR_BOS'),
    bullScoreBonus,
    patternTag,
    summary: summaryParts.join(' · '),
  };
}

module.exports = {
  calcEma,
  resampleCandles,
  detectCandleType,
  detectCandlePatterns,
  computeFibPivots,
  detectEma9FibBreak,
  detectChartPatterns,
  detectSmcConcepts,
  detectBuyDipSellRise,
  detectEmaRibbon,
  computeParabolicSar,
  computeOrderFlow,
  computeVolumeProfile,
  detectVwapPullback,
  analyzeMtf,
  analyzeScalperStructure,
};
