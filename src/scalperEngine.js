'use strict';

const {
  computeIndicators,
  sessionVwap,
  hasBearishDivergence,
} = require('./midRangeReentry');
const mongoStore = require('./mongoStore');
const { analyzeScalperStructure } = require('./scalperPatterns');

const TIMEFRAME_PRESETS = Object.freeze({
  '5m': Object.freeze({
    stopLossPts: 7,
    breakevenPts: 8,
    breakevenOffsetPts: 1,
    targetPts: 0,
    adverseFlipPts: 5,
    timeStopMinutes: 10,
    minVolRatio: 1.35,
    maxTradesPerDay: 5,
    parentFlipPts: 15,
  }),
  '1m': Object.freeze({
    stopLossPts: 6,
    breakevenPts: 7,
    breakevenOffsetPts: 1,
    targetPts: 0,
    adverseFlipPts: 5,
    timeStopMinutes: 5,
    minVolRatio: 1.35,
    maxTradesPerDay: 6,
    parentFlipPts: 12,
  }),
});

const estimatedChargesInr = (lots) => Math.round(50 + Math.max(1, Number(lots || 1)) * 22);

const DEFAULT_CONFIG = Object.freeze({
  market: 'NIFTY',
  candleSize: '5m', // '5m' | '1m'
  lots: 1,
  lotSize: 65,
  tickSizePaise: 5,
  stopLossPts: 7,
  breakevenPts: 8,
  breakevenOffsetPts: 1, // covers charges once breakeven triggers
  targetPts: 0, // 0 = uncapped runner using giveback trail
  givebackMinBufferPts: 3.5,
  adverseFlipPts: 5,
  timeStopMinutes: 10,
  timeStopMinGainPts: 3,
  breakoutLookback: 3,
  minVolRatio: 1.35,
  maxSpreadPts: 1.0,
  minBodyRatio: 0.45,
  maxUpperWickRatio: 0.35,
  rsiMin: 52,
  rsiMax: 82,
  maxTradesPerDay: 5,
  maxConsecutiveLosses: 3,
  lossPauseAfter: 2,
  lossPauseMinutes: 15,
  winCooldownSeconds: 60,
  lossCooldownSeconds: 180,
  maxDailyLossInr: 0, // 0 = auto (lots * 1200, min ₹2,000)
  profitFloorActivationInr: 0, // 0 = auto (lots * 1500, min ₹2,000)
  profitFloorPct: 0.5,
  roundTripChargesPerTradeInr: 0, // 0 = auto (50 + lots * 22)
  spikeExhaustPeakPts: 12,
  spikeExhaustDropPts: 3,
  useParentIndex: true,
  parentFlipPts: 15,
  minEntryScore: 70,
  autoTune: true,
  usePatterns: true,
  enableRollover: true,
  maxRolloversPerDay: 2,
  useBreakoutCandleSl: false,
});

function normalizeConfig(input = {}) {
  const num = (v, fallback, min = -Infinity, max = Infinity) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  };
  const defaults = typeof mongoStore.getRiskDefaultsSync === 'function'
    ? mongoStore.getRiskDefaultsSync()
    : { scalperMaxLossPerLotInr: 1200, scalperProfitFloorPerLotInr: 1500, scalperProfitFloorPct: 0.5, scalperMaxConsecutiveLosses: 3, scalperMinAutoMaxLossInr: 2000 };
  const lots = Math.round(num(input.lots, DEFAULT_CONFIG.lots, 1, 100));
  const lotSize = Math.round(num(input.lotSize, DEFAULT_CONFIG.lotSize, 1, 10000));
  const candleSize = input.candleSize === '1m' ? '1m' : '5m';
  const preset = TIMEFRAME_PRESETS[candleSize];
  const maxLossPerLotInr = num(input.maxLossPerLotInr, defaults.scalperMaxLossPerLotInr, 300, 500000);
  const profitFloorPerLotInr = num(input.profitFloorPerLotInr, defaults.scalperProfitFloorPerLotInr, 300, 500000);
  const minAutoMaxLossInr = num(defaults.scalperMinAutoMaxLossInr, 2000, 500, 500000);
  const maxDailyLossInr =
    num(input.maxDailyLossInr, 0, 0, 1e8) > 0
      ? num(input.maxDailyLossInr, 0, 0, 1e8)
      : Math.max(minAutoMaxLossInr, lots * maxLossPerLotInr);
  const profitFloorActivationInr =
    num(input.profitFloorActivationInr, 0, 0, 1e8) > 0
      ? num(input.profitFloorActivationInr, 0, 0, 1e8)
      : Math.max(minAutoMaxLossInr, lots * profitFloorPerLotInr);
  const roundTripChargesPerTradeInr =
    num(input.roundTripChargesPerTradeInr, 0, 0, 5000) > 0
      ? num(input.roundTripChargesPerTradeInr, 0, 0, 5000)
      : estimatedChargesInr(lots);
  return {
    ...DEFAULT_CONFIG,
    ...preset,
    market: 'NIFTY',
    candleSize,
    lots,
    lotSize,
    quantity: lots * lotSize,
    tickSizePaise: Math.round(num(input.tickSizePaise, DEFAULT_CONFIG.tickSizePaise, 1, 100)),
    stopLossPts: num(input.stopLossPts, preset.stopLossPts, 1, 50),
    breakevenPts: num(input.breakevenPts, preset.breakevenPts, 1, 50),
    breakevenOffsetPts: num(input.breakevenOffsetPts, preset.breakevenOffsetPts, 0, 10),
    targetPts: num(input.targetPts, preset.targetPts, 0, 200),
    givebackMinBufferPts: num(input.givebackMinBufferPts, DEFAULT_CONFIG.givebackMinBufferPts, 1, 30),
    adverseFlipPts: num(input.adverseFlipPts, preset.adverseFlipPts, 0.5, 30),
    timeStopMinutes: num(input.timeStopMinutes, preset.timeStopMinutes, 0, 60),
    timeStopMinGainPts: num(input.timeStopMinGainPts, DEFAULT_CONFIG.timeStopMinGainPts, 0, 20),
    breakoutLookback: Math.round(num(input.breakoutLookback, DEFAULT_CONFIG.breakoutLookback, 2, 15)),
    minVolRatio: num(input.minVolRatio, preset.minVolRatio, 0.5, 5),
    maxSpreadPts: num(input.maxSpreadPts, DEFAULT_CONFIG.maxSpreadPts, 0.1, 10),
    minBodyRatio: num(input.minBodyRatio, DEFAULT_CONFIG.minBodyRatio, 0.1, 0.95),
    maxUpperWickRatio: num(input.maxUpperWickRatio, DEFAULT_CONFIG.maxUpperWickRatio, 0.05, 0.9),
    rsiMin: num(input.rsiMin, DEFAULT_CONFIG.rsiMin, 20, 80),
    rsiMax: num(input.rsiMax, DEFAULT_CONFIG.rsiMax, 55, 95),
    maxTradesPerDay: Math.round(num(input.maxTradesPerDay, preset.maxTradesPerDay, 1, 50)),
    maxConsecutiveLosses: Math.round(num(input.maxConsecutiveLosses, defaults.scalperMaxConsecutiveLosses, 0, 20)),
    lossPauseAfter: Math.round(num(input.lossPauseAfter, DEFAULT_CONFIG.lossPauseAfter, 1, 10)),
    lossPauseMinutes: num(input.lossPauseMinutes, DEFAULT_CONFIG.lossPauseMinutes, 0, 120),
    winCooldownSeconds: num(input.winCooldownSeconds, DEFAULT_CONFIG.winCooldownSeconds, 0, 1800),
    lossCooldownSeconds: num(input.lossCooldownSeconds, DEFAULT_CONFIG.lossCooldownSeconds, 0, 3600),
    maxLossPerLotInr,
    profitFloorPerLotInr,
    maxDailyLossInr,
    profitFloorActivationInr,
    profitFloorPct: num(input.profitFloorPct, defaults.scalperProfitFloorPct, 0.1, 0.95),
    roundTripChargesPerTradeInr,
    spikeExhaustPeakPts: num(input.spikeExhaustPeakPts, DEFAULT_CONFIG.spikeExhaustPeakPts, 3, 100),
    spikeExhaustDropPts: num(input.spikeExhaustDropPts, DEFAULT_CONFIG.spikeExhaustDropPts, 1, 30),
    useParentIndex: input.useParentIndex !== false,
    parentFlipPts: num(input.parentFlipPts, preset.parentFlipPts, 5, 100),
    minEntryScore: Math.round(num(input.minEntryScore, DEFAULT_CONFIG.minEntryScore, 40, 100)),
    autoTune: input.autoTune !== false,
    usePatterns: input.usePatterns !== false,
    enableRollover: input.enableRollover !== false,
    maxRolloversPerDay: Math.round(num(input.maxRolloversPerDay, DEFAULT_CONFIG.maxRolloversPerDay, 0, 10)),
    useBreakoutCandleSl: input.useBreakoutCandleSl === true,
  };
}

// Auto-calibrates scalper risk/exit parameters directly from live/historical
// option ATR(14) and ADX(14) — adapts cleanly between calm low-IV days and
// explosive expiry swings without manual guesswork.
function computeAdaptiveScalpParams(bars = [], baseCfg = DEFAULT_CONFIG) {
  const cfg = normalizeConfig(baseCfg);
  if (!cfg.autoTune || !Array.isArray(bars) || bars.length < 16) {
    return {
      applied: false,
      regime: 'MANUAL',
      atrPts: null,
      adx: null,
      deadChop: false,
      config: cfg,
      summary: cfg.autoTune ? 'Warming up ATR/ADX (using base rules)' : 'Manual rules active',
    };
  }
  const ind = computeIndicators(bars.slice(-60));
  const atrPts = ind.atr != null && ind.atr > 0 ? ind.atr / 100 : null;
  const adx = ind.adx != null ? Number(ind.adx) : null;
  if (atrPts == null) {
    return { applied: false, regime: 'WARMUP', atrPts: null, adx, deadChop: false, config: cfg, summary: 'ATR warming up' };
  }
  const is5m = cfg.candleSize === '5m';
  const deadMinAtr = is5m ? 2.0 : 1.0;
  const calmMaxAtr = is5m ? 5.0 : 2.5;
  const volatileMinAtr = is5m ? 9.0 : 4.5;
  const deadChop = atrPts < deadMinAtr;
  const regime = deadChop
    ? 'DEAD_CHOP'
    : atrPts >= volatileMinAtr
      ? 'VOLATILE'
      : atrPts <= calmMaxAtr
        ? 'CALM'
        : 'NORMAL';
  const roundHalf = (v) => Math.round(v * 2) / 2;
  const stopLossPts = roundHalf(Math.max(4, Math.min(14, atrPts * 1.2)));
  const breakevenPts = roundHalf(Math.max(5, stopLossPts * 1.1));
  const adverseFlipPts = roundHalf(Math.max(3.5, stopLossPts * 0.85));
  const givebackMinBufferPts = roundHalf(Math.max(3, stopLossPts * 0.5));
  const timeStopMinutes = is5m
    ? regime === 'VOLATILE' ? 10 : regime === 'CALM' ? 20 : 15
    : regime === 'VOLATILE' ? 5 : regime === 'CALM' ? 9 : 7;
  const isTrending = adx != null && adx >= 25;
  const isChoppy = adx != null && adx < 20;
  const minVolRatio = isTrending ? 1.15 : isChoppy ? 1.3 : 1.2;
  const maxTradesPerDay = isChoppy ? 6 : isTrending ? 10 : 8;
  const minEntryScore = isChoppy ? 75 : isTrending ? 65 : 70;
  const tunedCfg = {
    ...cfg,
    stopLossPts,
    breakevenPts,
    adverseFlipPts,
    givebackMinBufferPts,
    timeStopMinutes,
    minVolRatio,
    maxTradesPerDay,
    minEntryScore,
  };
  return {
    applied: true,
    regime,
    atrPts: Number(atrPts.toFixed(2)),
    adx: adx != null ? Number(adx.toFixed(1)) : null,
    deadChop,
    config: tunedCfg,
    summary: `${regime} · ATR ₹${atrPts.toFixed(1)}${adx != null ? ` · ADX ${adx.toFixed(0)}` : ''} → SL ${stopLossPts} · BE ${breakevenPts} · Flip ${adverseFlipPts} · Time ${timeStopMinutes}m · Vol ${minVolRatio}x · Cap ${maxTradesPerDay}T`,
  };
}

function normalizeBars(raw = []) {
  const out = [];
  for (const row of raw) {
    if (Array.isArray(row)) {
      const timestamp = Number(row[0]);
      const open = Number(row[1]);
      const high = Number(row[2]);
      const low = Number(row[3]);
      const close = Number(row[4]);
      const volume = Number(row[5] || 0);
      const openInterest = row[6] != null ? Number(row[6]) : null;
      if (Number.isFinite(timestamp) && high > 0 && low > 0 && close > 0) {
        out.push({ timestamp, open, high, low, close, volume, openInterest });
      }
    } else if (row && typeof row === 'object') {
      const timestamp = Number(row.timestamp ?? row.time ?? 0);
      const open = Number(row.open);
      const high = Number(row.high);
      const low = Number(row.low);
      const close = Number(row.close);
      const volume = Number(row.volume || 0);
      const openInterest = row.openInterest != null ? Number(row.openInterest) : null;
      if (Number.isFinite(timestamp) && high > 0 && low > 0 && close > 0) {
        out.push({ timestamp, open, high, low, close, volume, openInterest });
      }
    }
  }
  out.sort((a, b) => a.timestamp - b.timestamp);
  const deduped = [];
  for (const bar of out) {
    if (deduped.length && deduped[deduped.length - 1].timestamp === bar.timestamp) {
      deduped[deduped.length - 1] = bar;
    } else {
      deduped.push(bar);
    }
  }
  return deduped;
}

function istMinutesOfDay(timestampMs) {
  const d = new Date(timestampMs + 5.5 * 60 * 60 * 1000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

function isAllowedSessionTime(timestampMs) {
  const mins = istMinutesOfDay(timestampMs);
  // Skip opening 5 min noise (09:15 - 09:20) and cutoff >= 15:05 IST
  if (mins < 9 * 60 + 20 || mins >= 15 * 60 + 5) return { ok: false, reason: 'Outside scalping session window (09:20–15:05 IST)' };
  return { ok: true, reason: '' };
}

function checkScalpLocks(state, cfg, now) {
  const dayNet = Number(state.dayNetPnlInr || 0);
  const dayPeak = Math.max(Number(state.dayPeakNetPnlInr || 0), dayNet);
  const floor = dayPeak >= cfg.profitFloorActivationInr
    ? Math.round(dayPeak * cfg.profitFloorPct)
    : null;
  const trades = Number(state.tradesCount || 0);
  const consecLosses = Number(state.consecutiveLosses || 0);
  const base = { dayNetPnlInr: dayNet, dayPeakNetPnlInr: dayPeak, profitFloorInr: floor, maxDailyLossInr: cfg.maxDailyLossInr, tradesCount: trades, consecutiveLosses: consecLosses };

  if (dayNet <= -cfg.maxDailyLossInr) {
    return { allowed: false, code: 'DAILY_LOSS_LOCK', reason: `Daily max loss reached (₹${dayNet.toFixed(0)} ≤ −₹${cfg.maxDailyLossInr.toFixed(0)}). Scalper locked for today.`, ...base };
  }
  if (floor !== null && dayNet <= floor) {
    return { allowed: false, code: 'PROFIT_FLOOR_LOCK', reason: `Profit floor hit (peak +₹${dayPeak.toFixed(0)} → net ₹${dayNet.toFixed(0)} ≤ floor +₹${floor.toFixed(0)}). Green day protected.`, ...base };
  }
  if (cfg.maxConsecutiveLosses > 0 && consecLosses >= cfg.maxConsecutiveLosses) {
    return { allowed: false, code: 'CONSECUTIVE_LOSS_LOCK', reason: `Consecutive-loss lock (${consecLosses}/${cfg.maxConsecutiveLosses} losses). Scalper locked for today.`, ...base };
  }
  if (trades >= cfg.maxTradesPerDay) {
    return { allowed: false, code: 'MAX_TRADES_LOCK', reason: `Daily trade cap reached (${trades}/${cfg.maxTradesPerDay} scalps).`, ...base };
  }
  if (state.pausedUntil && now < state.pausedUntil) {
    const secs = Math.ceil((state.pausedUntil - now) / 1000);
    return { allowed: false, code: 'COOLDOWN', reason: `Cooldown active (${secs}s remaining).`, ...base };
  }
  const remainingRiskInr = Math.max(0, cfg.maxDailyLossInr + dayNet);
  const minRiskNeeded = cfg.roundTripChargesPerTradeInr + cfg.quantity * 3; // need room for >= 3 pt SL + charges
  if (remainingRiskInr < minRiskNeeded) {
    return {
      allowed: false,
      code: 'DAILY_LOSS_LOCK',
      reason: `Remaining daily risk budget (₹${remainingRiskInr.toFixed(0)}) is too small for a safe stop. Stopping before breaching −₹${cfg.maxDailyLossInr.toFixed(0)}.`,
      ...base,
      remainingRiskInr,
    };
  }
  return { allowed: true, code: 'READY', reason: '', ...base, remainingRiskInr };
}

// Caps a new trade's SL (and adverse flip) so that even a full stop-out + charges
// cannot push day Net P&L past -maxDailyLossInr.
function capTradeConfigToBudget(tradeCfg, state) {
  const remainingRiskInr = Math.max(0, tradeCfg.maxDailyLossInr + Number(state.dayNetPnlInr || 0));
  const netRoomForPts = Math.max(0, remainingRiskInr - tradeCfg.roundTripChargesPerTradeInr);
  const maxSlPts = Math.floor((netRoomForPts / tradeCfg.quantity) * 2) / 2;
  if (maxSlPts < 3) return null; // skip trade — not enough room left
  if (maxSlPts >= tradeCfg.stopLossPts) return tradeCfg;
  return {
    ...tradeCfg,
    stopLossPts: maxSlPts,
    adverseFlipPts: Math.min(tradeCfg.adverseFlipPts, Math.max(2, Math.round(maxSlPts * 0.85 * 2) / 2)),
  };
}

function scoreSide(bars, cfg, spreadPaise = null) {
  const minBars = Math.max(cfg.breakoutLookback + 2, 6);
  if (!Array.isArray(bars) || bars.length < minBars) {
    return { qualified: false, score: 0, reason: `Warming up bars (${bars?.length || 0}/${minBars})`, checks: {} };
  }
  const bar = bars[bars.length - 1];
  const prev = bars[bars.length - 2];
  const prior = bars.slice(-(cfg.breakoutLookback + 1), -1);
  const priorHigh = Math.max(...prior.map((b) => b.high));
  const range = bar.high - bar.low;
  const body = bar.close - bar.open;
  const upperWick = bar.high - Math.max(bar.open, bar.close);
  const bodyRatio = range > 0 ? body / range : 0;
  const upperWickRatio = range > 0 ? upperWick / range : 1;

  const vwap = sessionVwap(bars);
  const ema20 = computeEma(bars.slice(-40).map((b) => b.close), 20);
  const ind = computeIndicators(bars);
  const bearDiv = hasBearishDivergence(bars);
  const structure = cfg.usePatterns !== false ? analyzeScalperStructure(bars, { useAdvancedExtras: false }) : null;

  const recentVols = bars.slice(-6, -1).map((b) => b.volume).filter((v) => Number.isFinite(v) && v > 0);
  const avgVol = recentVols.length >= 3 ? recentVols.reduce((s, v) => s + v, 0) / recentVols.length : 0;
  const volRatio = avgVol > 0 ? bar.volume / avgVol : null;
  const volStrong = volRatio === null ? true : volRatio >= cfg.minVolRatio;
  const volOk = volRatio === null ? true : volRatio >= 1.0;

  const microBreakout = bar.close > priorHigh;
  const vwapReclaim = vwap !== null && prev.close <= vwap && bar.close > vwap;
  const emaReclaim = ema20 !== null && prev.close <= ema20 && bar.close > ema20;
  const ema9FibBull = Boolean(structure?.ema9FibBreak?.direction === 'BULL');
  const smcBullTrigger = Boolean(
    structure?.smc &&
    (structure.smc.choch === 'BULL' ||
      structure.smc.bos === 'BULL' ||
      structure.smc.liquiditySweep === 'BULL_SWEEP' ||
      structure.smc.rangeBreak === 'UP' ||
      structure.bullTags?.includes('BULL_OB_RETEST')),
  );
  const buyOnDip = Boolean(structure?.dipRise?.action === 'BUY_ON_DIP');
  const vwapPullback = Boolean(structure?.vwapPullback?.qualified);
  const reversalTrigger = Boolean((structure?.reversalBullish || smcBullTrigger || buyOnDip || vwapPullback) && body > 0);
  const aboveVwap = vwap !== null && bar.close >= vwap;
  const aboveEma20 = ema20 !== null && bar.close >= ema20;
  const trendAbove = vwap === null && ema20 === null ? true : aboveVwap || aboveEma20;
  const candleStrong = body > 0 && bodyRatio >= cfg.minBodyRatio && upperWickRatio <= cfg.maxUpperWickRatio;
  const candleOk = body > 0 && bodyRatio >= Math.max(0.35, cfg.minBodyRatio - 0.1) && upperWickRatio <= Math.min(0.45, cfg.maxUpperWickRatio + 0.1);
  const rsiOk = ind.rsi === null ? true : ind.rsi >= Math.min(cfg.rsiMin, 50) && ind.rsi <= cfg.rsiMax && !bearDiv;
  const diOk = ind.plus === null || ind.minus === null ? true : ind.plus > ind.minus;
  const spreadOk = spreadPaise === null ? true : spreadPaise <= Math.round(cfg.maxSpreadPts * 100);
  const patternBearBlock = Boolean(structure?.bearWarning);

  // Weighted 100-pt scalper score incorporating:
  //   - Micro-breakout / VWAP reclaim / EMA20 reclaim / 9 EMA + Fib Pivot breakout
  //   - Candle types & reversal patterns (Hammer, Engulfing, Morning Star, Double Bottom)
  //   - Top-down MTF alignment (H1 trend -> M15 levels -> M5 confirmation)
  let score = 0;
  if (microBreakout) score += 35;
  else if (ema9FibBull) score += 32;
  else if (vwapReclaim || emaReclaim) score += 28;
  else if (reversalTrigger) score += 28;
  if (candleStrong) score += 20;
  else if (candleOk) score += 10;
  if (volStrong) score += 15;
  else if (volOk) score += 8;
  if (trendAbove) score += 10;
  if (rsiOk) score += 10;
  if (diOk) score += 10;
  if (structure) score = Math.min(100, score + Math.min(25, structure.bullScoreBonus || 0));

  const threshold = Number(cfg.minEntryScore || 70);
  const hasTrigger = microBreakout || vwapReclaim || emaReclaim || ema9FibBull || reversalTrigger;
  const triggerType = vwapPullback && !microBreakout
    ? 'VWAP_PULLBACK'
    : buyOnDip && !microBreakout && !smcBullTrigger
      ? 'BUY_ON_DIP'
    : smcBullTrigger && structure?.smc?.choch === 'BULL'
      ? 'SMC_BULL_CHOCH'
    : smcBullTrigger && structure?.smc?.liquiditySweep === 'BULL_SWEEP'
      ? 'SMC_LIQ_SWEEP'
      : smcBullTrigger && structure?.smc?.bos === 'BULL'
        ? 'SMC_BULL_BOS'
        : smcBullTrigger && structure?.bullTags?.includes('BULL_OB_RETEST')
          ? 'SMC_OB_RETEST'
          : microBreakout
            ? 'MICRO_BREAKOUT'
            : ema9FibBull
              ? `EMA9_FIB_${structure.ema9FibBreak.levelName}`
              : vwapReclaim
                ? 'VWAP_RECLAIM'
                : emaReclaim
                  ? 'EMA20_RECLAIM'
                  : smcBullTrigger && structure?.smc?.rangeBreak === 'UP'
                    ? 'RANGE_BREAK_UP'
                    : reversalTrigger
                      ? `REVERSAL_${structure.patternTag}`
                      : 'NONE';
  const qualified =
    hasTrigger &&
    body > 0 &&
    (candleOk || reversalTrigger) &&
    spreadOk &&
    !bearDiv &&
    !patternBearBlock &&
    score >= threshold;

  const reasons = [];
  if (!hasTrigger) reasons.push(`No break > ₹${(priorHigh / 100).toFixed(2)}`);
  if (body <= 0) reasons.push('Red bar');
  else if (!candleOk && !reversalTrigger) reasons.push('Weak body/wick');
  if (patternBearBlock) reasons.push(structure.dipRise?.blockChase ? structure.dipRise.reason : `Bearish ${structure.bearTags[0] || 'pattern'}`);
  if (!trendAbove) reasons.push('Below VWAP & EMA20');
  if (volRatio !== null && !volStrong) reasons.push(`Vol ${volRatio.toFixed(2)}x`);
  if (!rsiOk) reasons.push(bearDiv ? 'RSI bear div' : `RSI ${ind.rsi?.toFixed(0)}`);
  if (!diOk) reasons.push('DI- ≥ DI+');
  if (!spreadOk) reasons.push(`Spread ₹${(spreadPaise / 100).toFixed(2)} > ₹${cfg.maxSpreadPts.toFixed(2)}`);
  if (hasTrigger && body > 0 && (candleOk || reversalTrigger) && spreadOk && !bearDiv && !patternBearBlock && score < threshold) {
    reasons.unshift(`Score ${score}/${threshold}`);
  }

  return {
    qualified,
    score,
    threshold,
    triggerType,
    patternTag: structure?.patternTag || 'NONE',
    reversalBullish: Boolean(structure?.reversalBullish),
    reversalBearish: Boolean(structure?.reversalBearish),
    mtf: structure?.mtf || null,
    fibPivots: structure?.fibPivots || null,
    smc: structure?.smc || null,
    emaRibbon: structure?.emaRibbon || null,
    parabolicSar: structure?.parabolicSar || null,
    orderFlow: structure?.orderFlow || null,
    volumeProfile: structure?.volumeProfile || null,
    vwapPullback: structure?.vwapPullback || null,
    dipRise: structure?.dipRise || null,
    ema9FibBreak: structure?.ema9FibBreak || null,
    candleType: structure?.candleType || null,
    patterns: structure?.patterns || [],
    chartPatterns: structure?.chartPatterns || [],
    bullTags: structure?.bullTags || [],
    bearTags: structure?.bearTags || [],
    barClosePaise: bar.close,
    barLowPaise: bar.low,
    priorHighPaise: priorHigh,
    vwapPaise: vwap ? Math.round(vwap) : null,
    ema20Paise: ema20 ? Math.round(ema20) : null,
    atrPts: ind.atr != null ? Number((ind.atr / 100).toFixed(2)) : null,
    rsi: ind.rsi != null ? Number(ind.rsi.toFixed(1)) : null,
    plusDi: ind.plus != null ? Number(ind.plus.toFixed(1)) : null,
    minusDi: ind.minus != null ? Number(ind.minus.toFixed(1)) : null,
    adx: ind.adx != null ? Number(ind.adx.toFixed(1)) : null,
    volRatio: volRatio != null ? Number(volRatio.toFixed(2)) : null,
    bodyRatio: Number(bodyRatio.toFixed(2)),
    upperWickRatio: Number(upperWickRatio.toFixed(2)),
    spreadPaise,
    reason: qualified
      ? `${triggerType.replaceAll('_', ' ')} (score ${score}/${threshold}${structure?.patternTag && structure.patternTag !== 'NONE' ? ` · ${structure.patternTag}` : ''})`
      : reasons.join(' · '),
    checks: { microBreakout, vwapReclaim, emaReclaim, ema9FibBull, reversalTrigger, aboveVwap, aboveEma20, candleOk, volOk, rsiOk, diOk, spreadOk, patternBearBlock },
  };
}

function computeEma(values, period = 9) {
  if (!Array.isArray(values) || !values.length) return null;
  const k = 2 / (period + 1);
  let ema = Number(values[0]);
  for (let i = 1; i < values.length; i += 1) {
    ema = Number(values[i]) * k + ema * (1 - k);
  }
  return ema;
}

// Evaluates the parent NIFTY Spot Index (faster & zero-lag compared to offshore GIFT Nifty
// during live NSE hours; uses EMA-9 + 3-bar structure since Spot index has no volume).
function evaluateParentIndex(bars = [], liveLtpPaise = null) {
  if (!Array.isArray(bars) || bars.length < 4) {
    const ltp = Number(liveLtpPaise || 0);
    return {
      ready: false,
      bias: 'NEUTRAL',
      ltpPaise: ltp > 0 ? ltp : null,
      ema9Paise: null,
      priorHighPaise: null,
      priorLowPaise: null,
      reason: `Warming up NIFTY Spot (${bars?.length || 0}/4)`,
    };
  }
  const bar = bars[bars.length - 1];
  const prior = bars.slice(-4, -1);
  const priorHighPaise = Math.max(...prior.map((b) => b.high));
  const priorLowPaise = Math.min(...prior.map((b) => b.low));
  const ema9 = computeEma(bars.slice(-30).map((b) => b.close), 9);
  const ltpPaise = Number(liveLtpPaise || 0) > 0 ? Number(liveLtpPaise) : bar.close;
  const bullBreak = ltpPaise > priorHighPaise;
  const bearBreak = ltpPaise < priorLowPaise;
  const aboveEma = ema9 != null ? ltpPaise >= ema9 : true;
  const greenBar = bar.close >= bar.open;
  const range = Math.max(1, bar.high - bar.low);
  const lowerWick = Math.min(bar.open, bar.close) - bar.low;
  const upperWick = bar.high - Math.max(bar.open, bar.close);
  const spotBuyDip = bar.low <= priorLowPaise * 1.001 && greenBar && lowerWick >= range * 0.3;
  const spotSellRise = bar.high >= priorHighPaise * 0.999 && !greenBar && upperWick >= range * 0.3;
  let bias = 'NEUTRAL';
  if (bullBreak || spotBuyDip || (aboveEma && greenBar && !bearBreak)) bias = 'BULLISH';
  else if (bearBreak || spotSellRise || (!aboveEma && !greenBar && !bullBreak)) bias = 'BEARISH';
  return {
    ready: true,
    bias,
    ltpPaise,
    ema9Paise: ema9 != null ? Math.round(ema9) : null,
    priorHighPaise,
    priorLowPaise,
    bullBreak,
    bearBreak,
    spotAction: spotBuyDip ? 'BUY_ON_DIP' : spotSellRise ? 'SELL_ON_RISE' : 'NEUTRAL',
    reason: `${bias}${spotBuyDip ? ' · Spot Buy-on-Dip' : spotSellRise ? ' · Spot Sell-on-Rise' : ''} · Spot ₹${(ltpPaise / 100).toFixed(1)} vs EMA9 ₹${ema9 ? (ema9 / 100).toFixed(1) : '—'}`,
  };
}

function checkParentFlipExit(position, parentInfo, cfg) {
  if (!cfg.useParentIndex || !parentInfo?.ready || !position) return { exit: false };
  const ltp = Number(parentInfo.ltpPaise || 0);
  const entryIdx = Number(position.entryIndexPaise || 0);
  if (!(ltp > 0)) return { exit: false };
  if (position.side === 'CE') {
    if (parentInfo.bearBreak && parentInfo.bias === 'BEARISH') {
      return { exit: true, reason: 'PARENT_INDEX_FLIP_EXIT' };
    }
    if (entryIdx > 0 && (entryIdx - ltp) / 100 >= cfg.parentFlipPts) {
      return { exit: true, reason: 'PARENT_INDEX_DROP_EXIT' };
    }
  } else if (position.side === 'PE') {
    if (parentInfo.bullBreak && parentInfo.bias === 'BULLISH') {
      return { exit: true, reason: 'PARENT_INDEX_FLIP_EXIT' };
    }
    if (entryIdx > 0 && (ltp - entryIdx) / 100 >= cfg.parentFlipPts) {
      return { exit: true, reason: 'PARENT_INDEX_SPIKE_EXIT' };
    }
  }
  return { exit: false };
}

function evaluateScalpEntry(ceBars, peBars, cfg, opts = {}) {
  const now = opts.now ?? (ceBars?.at(-1)?.timestamp || peBars?.at(-1)?.timestamp || Date.now());
  const timeOk = isAllowedSessionTime(now);
  const ce = scoreSide(ceBars, cfg, opts.ceSpreadPaise ?? null);
  const pe = scoreSide(peBars, cfg, opts.peSpreadPaise ?? null);
  const parent = opts.parentInfo || null;
  if (!timeOk.ok) {
    return { side: null, reason: timeOk.reason, ce, pe, parent };
  }
  // Never enter when both CE and PE surge simultaneously (volatility/IV chop spike)
  if (ce.qualified && pe.qualified) {
    return { side: null, reason: 'Both CE and PE surged together (IV chop spike); skipping.', ce, pe, parent };
  }
  if (ce.qualified) {
    if (cfg.useParentIndex && parent?.ready && parent.bias !== 'BULLISH') {
      return { side: null, reason: `CE blocked by Parent NIFTY (${parent.bias})`, ce, pe, parent };
    }
    return { side: 'CE', score: ce.score, triggerType: ce.triggerType, patternTag: ce.patternTag, reason: ce.reason, ce, pe, parent };
  }
  if (pe.qualified) {
    if (cfg.useParentIndex && parent?.ready && parent.bias !== 'BEARISH') {
      return { side: null, reason: `PE blocked by Parent NIFTY (${parent.bias})`, ce, pe, parent };
    }
    return { side: 'PE', score: pe.score, triggerType: pe.triggerType, patternTag: pe.patternTag, reason: pe.reason, ce, pe, parent };
  }
  return {
    side: null,
    reason: ce.score >= pe.score ? `CE: ${ce.reason}` : `PE: ${pe.reason}`,
    ce,
    pe,
    parent,
  };
}

// Reversal Roll-Over (CE <-> PE flip) shared by Live Scalper and Backtest.
// Fires when holding one side and the opposite leg confirms a reversal pattern,
// 9 EMA + Fib Pivot break, or strong breakout while the held leg stalls/reverses.
function evaluateRolloverSignal(position, ceBars, peBars, cfg, opts = {}) {
  if (!cfg.enableRollover || !position) return { rollover: false };
  const rolloversCount = Number(opts.rolloversCount || 0);
  if (rolloversCount >= Number(cfg.maxRolloversPerDay || 0)) return { rollover: false };
  const now = opts.now ?? (ceBars?.at(-1)?.timestamp || peBars?.at(-1)?.timestamp || Date.now());
  if (!isAllowedSessionTime(now).ok) return { rollover: false };
  const heldSide = position.side;
  const targetSide = heldSide === 'CE' ? 'PE' : 'CE';
  const heldSpread = heldSide === 'CE' ? opts.ceSpreadPaise ?? null : opts.peSpreadPaise ?? null;
  const targetSpread = targetSide === 'CE' ? opts.ceSpreadPaise ?? null : opts.peSpreadPaise ?? null;
  const heldEval = scoreSide(heldSide === 'CE' ? ceBars : peBars, cfg, heldSpread);
  const targetEval = scoreSide(targetSide === 'CE' ? ceBars : peBars, cfg, targetSpread);
  if (!targetEval.qualified) return { rollover: false, heldEval, targetEval };

  const parent = opts.parentInfo || null;
  if (cfg.useParentIndex && parent?.ready) {
    if (targetSide === 'CE' && parent.bias === 'BEARISH') return { rollover: false, heldEval, targetEval };
    if (targetSide === 'PE' && parent.bias === 'BULLISH') return { rollover: false, heldEval, targetEval };
  }

  const currentLtp = Number(opts.currentLtpPaise ?? (heldSide === 'CE' ? ceBars?.at(-1)?.close : peBars?.at(-1)?.close) ?? position.entryPaise);
  const currentGainPts = (currentLtp - Number(position.entryPaise)) / 100;
  const heldReversing = Boolean(heldEval.reversalBearish || heldEval.ema9FibBreak?.direction === 'BEAR');
  const strongOpposite = Boolean(
    targetEval.reversalBullish ||
    targetEval.ema9FibBreak?.direction === 'BULL' ||
    targetEval.score >= targetEval.threshold + 5,
  );
  if (heldReversing || (strongOpposite && currentGainPts <= 2)) {
    return {
      rollover: true,
      fromSide: heldSide,
      targetSide,
      triggerType: `ROLLOVER_${targetEval.triggerType}`,
      patternTag: targetEval.patternTag,
      score: targetEval.score,
      reason: `Roll-over ${heldSide}→${targetSide} (${heldReversing ? 'held reversal' : targetEval.triggerType} · ${targetEval.patternTag})`,
      heldEval,
      targetEval,
    };
  }
  return { rollover: false, heldEval, targetEval };
}

function computeScalpStopPaise(currentStopPaise, entryPaise, highWatermarkPaise, cfg) {
  const tick = Math.max(1, cfg.tickSizePaise || 5);
  const floorTick = (p) => Math.floor(p / tick) * tick;
  const initialStop = floorTick(entryPaise - Math.round(cfg.stopLossPts * 100));
  let best = Math.max(Number(currentStopPaise || 0), initialStop);
  const peakGainPaise = Math.max(0, Number(highWatermarkPaise || entryPaise) - entryPaise);

  // Fast breakeven lock (+1 pt above entry to cover charges)
  const beActivation = Math.round(cfg.breakevenPts * 100);
  if (peakGainPaise >= beActivation) {
    const beLock = floorTick(entryPaise + Math.round(cfg.breakevenOffsetPts * 100));
    if (beLock > best) best = beLock;
  }

  // Tiered peak-profit giveback trail:
  //   +6 to <+12 pts: 35% giveback (locks 65%)
  //   +12 to <+20 pts: 25% giveback (locks 75%)
  //   >= +20 pts: 20% giveback (locks 80%)
  const minActivation = Math.round(Math.max(cfg.breakevenPts + 1, 6) * 100);
  if (peakGainPaise >= minActivation) {
    const pct = peakGainPaise >= 2000 ? 0.2 : peakGainPaise >= 1200 ? 0.25 : 0.35;
    const minBuf = Math.round(cfg.givebackMinBufferPts * 100);
    const giveback = Math.max(minBuf, Math.round(peakGainPaise * pct));
    const lock = floorTick(highWatermarkPaise - giveback);
    if (lock > best) best = lock;
  }
  return best;
}

function evaluateScalpExit(position, barOrPrice, cfg, now, oppBreakout = false) {
  const entry = Number(position.entryPaise);
  const high = Math.max(Number(position.highWatermarkPaise || entry), Number(barOrPrice.high ?? barOrPrice.price ?? entry));
  const ltp = Number(barOrPrice.close ?? barOrPrice.price ?? entry);
  const stop = Number(position.stopPaise);
  const peakGainPts = (high - entry) / 100;
  const currentGainPts = (ltp - entry) / 100;

  if (cfg.targetPts > 0 && currentGainPts >= cfg.targetPts) {
    return { exit: true, reason: 'TARGET_HIT', exitPaise: ltp };
  }
  // Instant exhaustion spike bank: spiked >= spikeExhaustPeakPts and snapped back >= spikeExhaustDropPts
  if (peakGainPts >= cfg.spikeExhaustPeakPts && (high - ltp) / 100 >= cfg.spikeExhaustDropPts) {
    return { exit: true, reason: 'SPIKE_EXHAUST_BANK', exitPaise: ltp };
  }
  // Instant adverse flip exit (sharp red reversal >= adverseFlipPts below entry or opposite leg surged)
  if (currentGainPts <= -cfg.adverseFlipPts) {
    return { exit: true, reason: 'ADVERSE_FLIP_EXIT', exitPaise: ltp };
  }
  if (oppBreakout && currentGainPts < 2) {
    return { exit: true, reason: 'OPPOSITE_SURGE_EXIT', exitPaise: ltp };
  }
  // Hard stop hit (in live mode broker SL-LMT handles this first; in backtest check low)
  if (barOrPrice.low != null && barOrPrice.low <= stop) {
    return { exit: true, reason: stop > entry ? 'TRAIL_PROFIT_STOP' : 'STOP_LOSS', exitPaise: Math.min(stop, barOrPrice.open || stop) };
  }
  if (ltp <= stop) {
    return { exit: true, reason: stop > entry ? 'TRAIL_PROFIT_STOP' : 'STOP_LOSS', exitPaise: ltp };
  }
  // Time-stop: stalled trade bleeding theta
  if (cfg.timeStopMinutes > 0 && now - Number(position.openedAt) >= cfg.timeStopMinutes * 60 * 1000) {
    if (peakGainPts < cfg.timeStopMinGainPts) {
      return { exit: true, reason: 'TIME_STOP', exitPaise: ltp };
    }
  }
  return { exit: false, highWatermarkPaise: high, nextStopPaise: computeScalpStopPaise(stop, entry, high, cfg) };
}

function runScalperBacktest({ ceCandles = [], peCandles = [], indexCandles = [], config = {}, date = '' }) {
  const cfg = normalizeConfig(config);
  const ceAll = normalizeBars(ceCandles);
  const peAll = normalizeBars(peCandles);
  const idxAll = normalizeBars(indexCandles);
  const idxMap = new Map(idxAll.map((b) => [b.timestamp, b]));
  const peMap = new Map(peAll.map((b) => [b.timestamp, b]));
  const paired = ceAll
    .filter((b) => peMap.has(b.timestamp))
    .map((ce) => ({ timestamp: ce.timestamp, ce, pe: peMap.get(ce.timestamp), idx: idxMap.get(ce.timestamp) || null }));

  if (!paired.length) {
    throw new Error('No overlapping CE and PE candles found for the selected date/timeframe.');
  }

  const state = {
    dayNetPnlInr: 0,
    dayGrossPnlInr: 0,
    dayChargesInr: 0,
    dayPeakNetPnlInr: 0,
    tradesCount: 0,
    consecutiveLosses: 0,
    pausedUntil: 0,
    peakEquityInr: 0,
    maxDrawdownInr: 0,
  };
  let pos = null;
  let lastTuning = null;
  let stoppedBy = null;
  let stoppedReason = '';
  let rolloversCount = 0;
  let patternTradesCount = 0;
  const trades = [];
  const equityCurve = [];
  const exitReasons = {};
  const ceHistory = [];
  const peHistory = [];
  const idxHistory = [];

  for (const row of paired) {
    ceHistory.push(row.ce);
    peHistory.push(row.pe);
    if (row.idx) idxHistory.push(row.idx);
    const parentInfo = idxHistory.length ? evaluateParentIndex(idxHistory) : null;
    const ts = row.timestamp;
    const barCloseMs = ts + (cfg.candleSize === '5m' ? 300000 : 60000);

    if (pos) {
      const pCfg = pos.tradeConfig || cfg;
      const heldBar = pos.side === 'CE' ? row.ce : row.pe;
      const oppBar = pos.side === 'CE' ? row.pe : row.ce;
      const oppPrior = (pos.side === 'CE' ? peHistory : ceHistory).slice(-(pCfg.breakoutLookback + 1), -1);
      const oppBreakout =
        oppPrior.length >= 2 &&
        oppBar.close > oppBar.open &&
        oppBar.close > Math.max(...oppPrior.map((b) => b.high));

      // Check protective stop first (conservative intra-bar assumption)
      const beforeHigh = pos.highWatermarkPaise;
      let exitRes = null;
      let pendingRollover = null;
      const parentFlip = checkParentFlipExit(pos, parentInfo, pCfg);
      if (heldBar.low <= pos.stopPaise) {
        const fillPx = Math.min(pos.stopPaise, heldBar.open > 0 ? heldBar.open : pos.stopPaise);
        exitRes = { exit: true, reason: pos.stopPaise > pos.entryPaise ? 'TRAIL_PROFIT_STOP' : 'STOP_LOSS', exitPaise: fillPx };
      } else if (parentFlip.exit) {
        exitRes = { exit: true, reason: parentFlip.reason, exitPaise: heldBar.close };
      } else {
        // Check target hit intra-bar
        if (pCfg.targetPts > 0 && heldBar.high >= pos.entryPaise + Math.round(pCfg.targetPts * 100)) {
          exitRes = { exit: true, reason: 'TARGET_HIT', exitPaise: pos.entryPaise + Math.round(pCfg.targetPts * 100) };
        } else {
          exitRes = evaluateScalpExit(pos, heldBar, pCfg, barCloseMs, oppBreakout);
        }
        // Sell-on-Rise profit bank when holding a solid gain and premium spikes into resistance w/ rejection
        if (!exitRes.exit && pCfg.usePatterns !== false && barCloseMs > pos.openedAt) {
          const curGainPts = (heldBar.close - Number(pos.entryPaise)) / 100;
          if (curGainPts >= Math.max(5, pCfg.breakevenPts * 0.75)) {
            const heldScore = scoreSide(pos.side === 'CE' ? ceHistory : peHistory, pCfg);
            if (heldScore.dipRise?.action === 'SELL_ON_RISE') {
              exitRes = { exit: true, reason: 'SELL_ON_RISE_EXIT', exitPaise: heldBar.close };
            }
          }
        }
        // Check Roll-Over (CE <-> PE reversal flip) when trade didn't already hit stop/target
        if (!exitRes.exit && barCloseMs > pos.openedAt) {
          const ro = evaluateRolloverSignal(pos, ceHistory, peHistory, pCfg, {
            now: ts,
            parentInfo,
            rolloversCount,
            currentLtpPaise: heldBar.close,
          });
          if (ro.rollover) {
            exitRes = { exit: true, reason: 'ROLLOVER_FLIP_EXIT', exitPaise: heldBar.close };
            pendingRollover = ro;
          }
        }
      }

      if (exitRes.exit) {
        const gross = ((exitRes.exitPaise - pos.entryPaise) / 100) * cfg.quantity;
        const charges = cfg.roundTripChargesPerTradeInr;
        const net = gross - charges;
        state.dayGrossPnlInr = Number((state.dayGrossPnlInr + gross).toFixed(2));
        state.dayChargesInr = Number((state.dayChargesInr + charges).toFixed(2));
        state.dayNetPnlInr = Number((state.dayNetPnlInr + net).toFixed(2));
        state.dayPeakNetPnlInr = Math.max(state.dayPeakNetPnlInr, state.dayNetPnlInr);
        state.peakEquityInr = Math.max(state.peakEquityInr, state.dayNetPnlInr);
        state.maxDrawdownInr = Math.max(state.maxDrawdownInr, state.peakEquityInr - state.dayNetPnlInr);
        state.tradesCount += 1;
        if (net < 0) {
          state.consecutiveLosses += 1;
          const pauseMs = state.consecutiveLosses >= cfg.lossPauseAfter
            ? Math.max(cfg.lossCooldownSeconds * 1000, cfg.lossPauseMinutes * 60 * 1000)
            : cfg.lossCooldownSeconds * 1000;
          state.pausedUntil = pendingRollover ? 0 : barCloseMs + pauseMs;
        } else {
          state.consecutiveLosses = 0;
          state.pausedUntil = pendingRollover ? 0 : barCloseMs + cfg.winCooldownSeconds * 1000;
        }
        exitReasons[exitRes.reason] = (exitReasons[exitRes.reason] || 0) + 1;
        trades.push({
          index: trades.length + 1,
          side: pos.side,
          triggerType: pos.triggerType,
          patternTag: pos.patternTag || 'NONE',
          isRollover: Boolean(pos.isRollover),
          entryTime: pos.openedAt,
          exitTime: barCloseMs,
          holdSeconds: Math.round((barCloseMs - pos.openedAt) / 1000),
          qty: cfg.quantity,
          entryPrice: Number((pos.entryPaise / 100).toFixed(2)),
          peakPrice: Number((Math.max(beforeHigh, heldBar.high) / 100).toFixed(2)),
          exitPrice: Number((exitRes.exitPaise / 100).toFixed(2)),
          points: Number(((exitRes.exitPaise - pos.entryPaise) / 100).toFixed(2)),
          grossPnlInr: Number(gross.toFixed(2)),
          chargesInr: Number(charges.toFixed(2)),
          netPnlInr: Number(net.toFixed(2)),
          exitReason: exitRes.reason,
        });
        equityCurve.push({ timestamp: barCloseMs, netPnlInr: state.dayNetPnlInr });
        pos = null;

        // Immediately execute Roll-Over entry into opposite leg if daily locks & risk budget allow
        if (pendingRollover && istMinutesOfDay(ts) < 15 * 60 + 5) {
          const roLock = checkScalpLocks(state, pCfg, ts);
          if (roLock.allowed) {
            const roCfg = capTradeConfigToBudget(pCfg, state);
            if (roCfg) {
              const roBar = pendingRollover.targetSide === 'CE' ? row.ce : row.pe;
              const tick = Math.max(1, roCfg.tickSizePaise || 5);
              const entryPaise = Math.ceil(roBar.close / tick) * tick;
              let slPts = roCfg.stopLossPts;
              if (roCfg.useBreakoutCandleSl && roBar.low > 0 && roBar.low < entryPaise) {
                const candleSl = (entryPaise - (roBar.low - 50)) / 100;
                slPts = Math.max(3, Math.min(roCfg.stopLossPts, Math.round(candleSl * 2) / 2));
              }
              const stopPaise = Math.floor((entryPaise - Math.round(slPts * 100)) / tick) * tick;
              rolloversCount += 1;
              if (pendingRollover.patternTag && pendingRollover.patternTag !== 'NONE') patternTradesCount += 1;
              pos = {
                side: pendingRollover.targetSide,
                triggerType: pendingRollover.triggerType,
                patternTag: pendingRollover.patternTag || 'NONE',
                isRollover: true,
                openedAt: barCloseMs,
                entryPaise,
                entryIndexPaise: parentInfo?.ltpPaise || null,
                highWatermarkPaise: entryPaise,
                stopPaise,
                tradeConfig: roCfg,
              };
            }
          } else if (roLock.code !== 'COOLDOWN' && !stoppedBy) {
            stoppedBy = roLock.code;
            stoppedReason = roLock.reason;
          }
        }
      } else {
        pos.highWatermarkPaise = exitRes.highWatermarkPaise;
        pos.stopPaise = Math.max(pos.stopPaise, exitRes.nextStopPaise);
      }
      continue;
    }

    // End-of-day cutoff check for flat state
    if (istMinutesOfDay(ts) >= 15 * 60 + 5) continue;
    const ceTune = computeAdaptiveScalpParams(ceHistory, cfg);
    const peTune = computeAdaptiveScalpParams(peHistory, cfg);
    const activeTune = ceTune.applied ? ceTune : peTune;
    lastTuning = activeTune;
    if (activeTune.applied && activeTune.deadChop) continue;
    const stepCfg = activeTune.applied ? activeTune.config : cfg;
    const lock = checkScalpLocks(state, stepCfg, ts);
    if (!lock.allowed) {
      if (lock.code !== 'COOLDOWN' && !stoppedBy) {
        stoppedBy = lock.code;
        stoppedReason = lock.reason;
      }
      continue;
    }

    const signal = evaluateScalpEntry(ceHistory, peHistory, stepCfg, { now: ts, parentInfo });
    if (signal.side) {
      const entryBar = signal.side === 'CE' ? row.ce : row.pe;
      const tradeTune = signal.side === 'CE' ? ceTune : peTune;
      const baseTradeCfg = tradeTune.applied ? tradeTune.config : stepCfg;
      const tradeCfg = capTradeConfigToBudget(baseTradeCfg, state);
      if (!tradeCfg) {
        if (!stoppedBy) {
          stoppedBy = 'DAILY_LOSS_LOCK';
          stoppedReason = `Remaining daily risk budget too small for a safe stop (cap −₹${cfg.maxDailyLossInr.toFixed(0)}).`;
        }
        continue;
      }
      const tick = Math.max(1, tradeCfg.tickSizePaise || 5);
      const entryPaise = Math.ceil(entryBar.close / tick) * tick;
      let slPts = tradeCfg.stopLossPts;
      if (tradeCfg.useBreakoutCandleSl && entryBar.low > 0 && entryBar.low < entryPaise) {
        const candleSl = (entryPaise - (entryBar.low - 50)) / 100;
        slPts = Math.max(3, Math.min(tradeCfg.stopLossPts, Math.round(candleSl * 2) / 2));
      }
      const stopPaise = Math.floor((entryPaise - Math.round(slPts * 100)) / tick) * tick;
      if (signal.patternTag && signal.patternTag !== 'NONE') patternTradesCount += 1;
      pos = {
        side: signal.side,
        triggerType: signal.triggerType,
        patternTag: signal.patternTag || 'NONE',
        isRollover: false,
        openedAt: barCloseMs,
        entryPaise,
        entryIndexPaise: parentInfo?.ltpPaise || null,
        highWatermarkPaise: entryPaise,
        stopPaise,
        tradeConfig: tradeCfg,
      };
    }
  }

  // Force close any trade open at end of replay data
  if (pos) {
    const last = paired[paired.length - 1];
    const lastBar = pos.side === 'CE' ? last.ce : last.pe;
    const gross = ((lastBar.close - pos.entryPaise) / 100) * cfg.quantity;
    const charges = cfg.roundTripChargesPerTradeInr;
    const net = gross - charges;
    state.dayGrossPnlInr = Number((state.dayGrossPnlInr + gross).toFixed(2));
    state.dayChargesInr = Number((state.dayChargesInr + charges).toFixed(2));
    state.dayNetPnlInr = Number((state.dayNetPnlInr + net).toFixed(2));
    state.peakEquityInr = Math.max(state.peakEquityInr, state.dayNetPnlInr);
    state.maxDrawdownInr = Math.max(state.maxDrawdownInr, state.peakEquityInr - state.dayNetPnlInr);
    exitReasons.EOD_CLOSE = (exitReasons.EOD_CLOSE || 0) + 1;
    trades.push({
      index: trades.length + 1,
      side: pos.side,
      triggerType: pos.triggerType,
      patternTag: pos.patternTag || 'NONE',
      isRollover: Boolean(pos.isRollover),
      entryTime: pos.openedAt,
      exitTime: last.timestamp,
      holdSeconds: Math.max(0, Math.round((last.timestamp - pos.openedAt) / 1000)),
      qty: cfg.quantity,
      entryPrice: Number((pos.entryPaise / 100).toFixed(2)),
      peakPrice: Number((pos.highWatermarkPaise / 100).toFixed(2)),
      exitPrice: Number((lastBar.close / 100).toFixed(2)),
      points: Number(((lastBar.close - pos.entryPaise) / 100).toFixed(2)),
      grossPnlInr: Number(gross.toFixed(2)),
      chargesInr: Number(charges.toFixed(2)),
      netPnlInr: Number(net.toFixed(2)),
      exitReason: 'EOD_CLOSE',
    });
    equityCurve.push({ timestamp: last.timestamp, netPnlInr: state.dayNetPnlInr });
  }

  const wins = trades.filter((t) => t.netPnlInr > 0);
  const losses = trades.filter((t) => t.netPnlInr < 0);
  const sumWin = wins.reduce((s, t) => s + t.netPnlInr, 0);
  const sumLoss = Math.abs(losses.reduce((s, t) => s + t.netPnlInr, 0));
  const profitFactor = sumLoss > 0 ? Number((sumWin / sumLoss).toFixed(2)) : sumWin > 0 ? 99 : 0;

  return {
    date,
    candleSize: cfg.candleSize,
    barsProcessed: paired.length,
    config: cfg,
    autoTuning: lastTuning,
    metrics: {
      trades: trades.length,
      wins: wins.length,
      losses: losses.length,
      winRatePct: trades.length ? Number(((wins.length / trades.length) * 100).toFixed(1)) : 0,
      grossPnlInr: state.dayGrossPnlInr,
      chargesInr: state.dayChargesInr,
      netPnlInr: state.dayNetPnlInr,
      maxDrawdownInr: Number(state.maxDrawdownInr.toFixed(2)),
      profitFactor,
      avgWinInr: wins.length ? Number((sumWin / wins.length).toFixed(2)) : 0,
      avgLossInr: losses.length ? Number((-sumLoss / losses.length).toFixed(2)) : 0,
      bestTradeInr: trades.length ? Math.max(...trades.map((t) => t.netPnlInr)) : 0,
      worstTradeInr: trades.length ? Math.min(...trades.map((t) => t.netPnlInr)) : 0,
      avgHoldSeconds: trades.length ? Math.round(trades.reduce((s, t) => s + t.holdSeconds, 0) / trades.length) : 0,
    },
    exitReasons,
    diagnostics: {
      maxDailyLossInr: cfg.maxDailyLossInr,
      maxConsecutiveLosses: cfg.maxConsecutiveLosses,
      enableRollover: cfg.enableRollover,
      maxRolloversPerDay: cfg.maxRolloversPerDay,
      rolloversCount,
      patternTradesCount,
      usePatterns: cfg.usePatterns,
      stoppedBy: stoppedBy || 'NONE',
      stoppedReason,
    },
    equityCurve,
    trades,
  };
}

module.exports = {
  DEFAULT_CONFIG,
  TIMEFRAME_PRESETS,
  estimatedChargesInr,
  normalizeConfig,
  computeAdaptiveScalpParams,
  normalizeBars,
  istMinutesOfDay,
  isAllowedSessionTime,
  checkScalpLocks,
  capTradeConfigToBudget,
  scoreSide,
  computeEma,
  evaluateParentIndex,
  checkParentFlipExit,
  evaluateScalpEntry,
  evaluateRolloverSignal,
  scoreSide,
  computeScalpStopPaise,
  evaluateScalpExit,
  runScalperBacktest,
};
