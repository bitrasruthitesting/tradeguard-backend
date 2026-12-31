'use strict';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DEFAULT_WEEKDAY_CAPS = Object.freeze({
  Sun: 1,
  Mon: 8,
  Tue: 15,
  Wed: 1,
  Thu: 3,
  Fri: 4,
  Sat: 1,
});

const DEFAULT_RISK_PLAN = Object.freeze({
  enabled: false,
  autoSize: true,
  capitalInr: 200000,
  maxRiskPerTradePct: 2,
  maxDailyLossPct: 4,
  minLots: 1,
  maxLots: 15,
  weekdayCaps: DEFAULT_WEEKDAY_CAPS,
  partialBooking: true,
  t1BookPct: 35,
  t2BookPct: 35,
  breakevenAfterT1: true,
  profitFloorEnabled: true,
  profitFloorGivebackPct: 30,
  lossStepDown: true,
  pyramidLateReentry: true,
  chopFilter: true,
  chopDecayPct: 5,
  skipOpeningMinutes: 0,
  bigLotSlippageTicks: 1,
  stalledExpiryBars: 15,
});

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const money = (n) => Math.round(Number(n) * 100) / 100;

function positiveNum(value, fallback, label) {
  const num = value === undefined || value === null || value === '' ? fallback : Number(value);
  if (!Number.isFinite(num) || num <= 0) throw new Error(`${label} must be a positive number.`);
  return num;
}

function nonNegNum(value, fallback, label) {
  const num = value === undefined || value === null || value === '' ? fallback : Number(value);
  if (!Number.isFinite(num) || num < 0) throw new Error(`${label} cannot be negative.`);
  return num;
}

function normalizeRiskPlan(raw) {
  if (!raw || raw.enabled !== true) return { ...DEFAULT_RISK_PLAN, enabled: false, weekdayCaps: { ...DEFAULT_WEEKDAY_CAPS } };
  const capitalInr = positiveNum(raw.capitalInr, DEFAULT_RISK_PLAN.capitalInr, 'Capital');
  const maxRiskPerTradePct = clamp(positiveNum(raw.maxRiskPerTradePct, DEFAULT_RISK_PLAN.maxRiskPerTradePct, 'Max risk per trade %'), 0.1, 20);
  const maxDailyLossPct = clamp(positiveNum(raw.maxDailyLossPct, DEFAULT_RISK_PLAN.maxDailyLossPct, 'Max daily loss %'), 0.2, 50);
  const minLots = Math.max(1, Math.floor(positiveNum(raw.minLots, DEFAULT_RISK_PLAN.minLots, 'Min lots')));
  const maxLots = Math.max(minLots, Math.floor(positiveNum(raw.maxLots, DEFAULT_RISK_PLAN.maxLots, 'Max lots')));
  const weekdayCaps = { ...DEFAULT_WEEKDAY_CAPS };
  if (raw.weekdayCaps && typeof raw.weekdayCaps === 'object') {
    for (const day of WEEKDAYS) {
      if (raw.weekdayCaps[day] !== undefined && raw.weekdayCaps[day] !== '') {
        const cap = Math.floor(Number(raw.weekdayCaps[day]));
        if (!Number.isFinite(cap) || cap < 1) throw new Error(`Weekday cap for ${day} must be at least 1 lot.`);
        weekdayCaps[day] = clamp(cap, 1, maxLots);
      }
    }
  }
  const t1BookPct = clamp(nonNegNum(raw.t1BookPct, DEFAULT_RISK_PLAN.t1BookPct, 'T1 booking %'), 0, 100);
  const t2BookPct = clamp(nonNegNum(raw.t2BookPct, DEFAULT_RISK_PLAN.t2BookPct, 'T2 booking %'), 0, 100 - t1BookPct);
  return {
    enabled: true,
    autoSize: raw.autoSize !== false,
    capitalInr: money(capitalInr),
    maxRiskPerTradePct,
    maxDailyLossPct,
    tradeRiskBudgetInr: money((capitalInr * maxRiskPerTradePct) / 100),
    dailyLossCapInr: money((capitalInr * maxDailyLossPct) / 100),
    minLots,
    maxLots,
    weekdayCaps,
    partialBooking: raw.partialBooking !== false,
    t1BookPct,
    t2BookPct,
    breakevenAfterT1: raw.breakevenAfterT1 !== false,
    profitFloorEnabled: raw.profitFloorEnabled !== false,
    profitFloorGivebackPct: clamp(nonNegNum(raw.profitFloorGivebackPct, DEFAULT_RISK_PLAN.profitFloorGivebackPct, 'Profit floor giveback %'), 5, 80),
    lossStepDown: raw.lossStepDown !== false,
    pyramidLateReentry: raw.pyramidLateReentry !== false,
    chopFilter: raw.chopFilter !== false,
    chopDecayPct: clamp(nonNegNum(raw.chopDecayPct, DEFAULT_RISK_PLAN.chopDecayPct, 'Chop decay %'), 1, 40),
    skipOpeningMinutes: clamp(Math.floor(nonNegNum(raw.skipOpeningMinutes, DEFAULT_RISK_PLAN.skipOpeningMinutes, 'Opening skip minutes')), 0, 60),
    bigLotSlippageTicks: clamp(nonNegNum(raw.bigLotSlippageTicks, DEFAULT_RISK_PLAN.bigLotSlippageTicks, 'Big-lot slippage ticks'), 0, 10),
    stalledExpiryBars: clamp(Math.floor(nonNegNum(raw.stalledExpiryBars, DEFAULT_RISK_PLAN.stalledExpiryBars, 'Expiry stalled bars')), 0, 60),
  };
}

function weekdayNameIST(dateStr) {
  const ts = Date.parse(`${dateStr}T09:15:00+05:30`);
  if (!Number.isFinite(ts)) return 'Mon';
  const istDay = new Date(ts + 330 * 60 * 1000).getUTCDay();
  return WEEKDAYS[istDay] || 'Mon';
}

function detectChop({ ceRows, peRows, index, chopDecayPct = 5, lookback = 30 }) {
  if (!Array.isArray(ceRows) || !Array.isArray(peRows) || index < lookback) {
    return { isChop: false, straddleNow: null, straddleBefore: null, changePct: 0 };
  }
  const nowSum = ceRows[index].close + peRows[index].close;
  const beforeSum = ceRows[index - lookback].close + peRows[index - lookback].close;
  if (!(nowSum > 0 && beforeSum > 0)) {
    return { isChop: false, straddleNow: nowSum || null, straddleBefore: beforeSum || null, changePct: 0 };
  }
  const changePct = money(((nowSum - beforeSum) / beforeSum) * 100);
  // Check recent range compression: both sides shrinking/stalling over lookback.
  const isChop = changePct <= -Math.abs(chopDecayPct);
  return { isChop, straddleNow: nowSum, straddleBefore: beforeSum, changePct };
}

function setupQualityGrade({ breakDepthPaise = 0, atr = 0, spreadPaise = 0, isChop = false, reentryTargetIndex = 0 }) {
  let score = 70;
  if (atr > 0) {
    if (breakDepthPaise >= 2 * atr) score += 15;
    else if (breakDepthPaise >= atr) score += 8;
    const spreadRatio = spreadPaise / atr;
    if (spreadRatio <= 0.08) score += 10;
    else if (spreadRatio >= 0.2) score -= 15;
  } else if (breakDepthPaise >= 2000) {
    score += 10;
  }
  if (isChop) score -= 25;
  if (reentryTargetIndex >= 5) score -= 20;
  else if (reentryTargetIndex >= 3) score -= 10;
  score = clamp(Math.round(score), 0, 100);
  const grade = score >= 75 ? 'A' : score >= 50 ? 'B' : 'C';
  return { score, grade };
}

function profitFloorFor(peakRealizedNet, tradeRiskBudgetInr, givebackPct = 30) {
  if (!(peakRealizedNet >= tradeRiskBudgetInr && tradeRiskBudgetInr > 0)) return null;
  return money(peakRealizedNet * (1 - givebackPct / 100));
}

function effectiveSlippagePaise(baseTickPaise, lots, bigLotSlippageTicks = 1) {
  const extraSteps = lots > 5 ? Math.floor((lots - 1) / 5) : 0;
  return Math.round(baseTickPaise * (1 + extraSteps * bigLotSlippageTicks));
}

function planPartialSplits(lots, t1BookPct = 35, t2BookPct = 35, enabled = true) {
  const total = Math.max(1, Math.floor(Number(lots)));
  if (!enabled || total === 1) return { t1: 0, t2: 0, runner: total };
  if (total === 2) return { t1: 1, t2: 0, runner: 1 };
  if (total === 3) return { t1: 1, t2: 1, runner: 1 };
  const t1 = Math.max(1, Math.min(total - 2, Math.floor((total * t1BookPct) / 100)));
  const remainingAfterT1 = total - t1;
  const t2Raw = Math.floor((total * t2BookPct) / 100);
  const t2 = t2BookPct > 0 ? Math.max(1, Math.min(remainingAfterT1 - 1, t2Raw)) : 0;
  const runner = total - t1 - t2;
  return { t1, t2, runner };
}

function computeLotSize({
  plan,
  date,
  requestedLots = 1,
  entryPaise,
  stopPaise,
  lotSize,
  multiplier = 1,
  estCostPerLotInr = 45,
  realizedNet = 0,
  peakRealizedNet = 0,
  consecutiveLosses = 0,
  reentryTargetIndex = 0,
  isChop = false,
  grade = 'B',
}) {
  const weekday = weekdayNameIST(date);
  const weekdayCap = plan.weekdayCaps[weekday] ?? plan.maxLots;
  const tradeBudget = plan.tradeRiskBudgetInr;
  const dailyLossRemaining = money(plan.dailyLossCapInr + realizedNet);
  const profitFloor = plan.profitFloorEnabled
    ? profitFloorFor(peakRealizedNet, tradeBudget, plan.profitFloorGivebackPct)
    : null;
  const profitCushion = profitFloor != null ? money(realizedNet - profitFloor) : null;
  const breakdown = {
    weekday,
    weekdayCap,
    tradeBudgetInr: tradeBudget,
    dailyLossRemainingInr: dailyLossRemaining,
    profitFloorInr: profitFloor,
    profitCushionInr: profitCushion,
    consecutiveLosses,
    reentryTargetIndex,
    isChop,
    grade,
  };
  if (dailyLossRemaining <= 0) {
    return { blocked: true, reason: 'DAILY_LOSS_LOCK', lots: 0, limitingFactor: 'DAILY_LOSS_LOCK', breakdown };
  }
  if (profitFloor != null && profitCushion <= 0) {
    return { blocked: true, reason: 'PROFIT_FLOOR_LOCK', lots: 0, limitingFactor: 'PROFIT_FLOOR_LOCK', breakdown };
  }
  const effectiveBudget = Math.min(
    tradeBudget,
    dailyLossRemaining,
    profitCushion != null ? profitCushion : Infinity,
  );
  const riskPerLot = Math.max(0, ((entryPaise - stopPaise) * lotSize * multiplier) / 100) + estCostPerLotInr;
  const riskLots = riskPerLot > 0 ? Math.floor(effectiveBudget / riskPerLot) : plan.minLots;
  breakdown.riskPerLotInr = money(riskPerLot);
  breakdown.effectiveBudgetInr = money(effectiveBudget);
  breakdown.riskLots = riskLots;

  if (!plan.autoSize) {
    const manualLots = clamp(Math.floor(Number(requestedLots) || 1), plan.minLots, plan.maxLots);
    return {
      blocked: false,
      reason: null,
      lots: manualLots,
      recommendedLots: clamp(Math.min(Math.max(plan.minLots, riskLots), weekdayCap), plan.minLots, plan.maxLots),
      overRiskWarning: riskLots < manualLots,
      limitingFactor: 'MANUAL',
      breakdown,
    };
  }

  let lots = Math.min(plan.maxLots, Math.max(plan.minLots, riskLots));
  let limitingFactor = riskLots <= weekdayCap ? 'RISK_BUDGET' : 'WEEKDAY_CAP';
  if (weekdayCap < lots) {
    lots = weekdayCap;
    limitingFactor = `${weekday.toUpperCase()}_CAP`;
  }
  if (plan.pyramidLateReentry && reentryTargetIndex >= 2) {
    const factor = reentryTargetIndex >= 5 ? 0.25 : reentryTargetIndex >= 3 ? 0.4 : 0.6;
    const capped = Math.max(plan.minLots, Math.floor(lots * factor));
    if (capped < lots) {
      lots = capped;
      limitingFactor = 'LATE_REENTRY_PYRAMID';
    }
  }
  if (plan.lossStepDown && consecutiveLosses >= 1) {
    const stepped = consecutiveLosses >= 2 ? plan.minLots : Math.max(plan.minLots, Math.floor(lots * 0.5));
    if (stepped < lots) {
      lots = stepped;
      limitingFactor = 'LOSS_STEPDOWN';
    }
  }
  if (plan.chopFilter && isChop) {
    const chopped = Math.max(plan.minLots, Math.floor(lots * 0.5));
    if (chopped < lots) {
      lots = chopped;
      limitingFactor = 'CHOP_FILTER';
    }
  } else if (grade === 'C') {
    const graded = Math.max(plan.minLots, Math.floor(lots * 0.5));
    if (graded < lots) {
      lots = graded;
      limitingFactor = 'GRADE_C_SCALE';
    }
  } else if (grade === 'B') {
    const graded = Math.max(plan.minLots, Math.floor(lots * 0.75));
    if (graded < lots) {
      lots = graded;
      limitingFactor = 'GRADE_B_SCALE';
    }
  }
  if (profitCushion != null && profitCushion < tradeBudget && lots > riskLots) {
    lots = Math.max(plan.minLots, riskLots);
    limitingFactor = 'PROFIT_LOCK_BUFFER';
  }
  lots = clamp(lots, plan.minLots, plan.maxLots);
  return {
    blocked: false,
    reason: null,
    lots,
    recommendedLots: lots,
    overRiskWarning: riskLots < lots,
    limitingFactor,
    breakdown,
  };
}

module.exports = {
  WEEKDAYS,
  DEFAULT_WEEKDAY_CAPS,
  DEFAULT_RISK_PLAN,
  normalizeRiskPlan,
  weekdayNameIST,
  detectChop,
  setupQualityGrade,
  profitFloorFor,
  effectiveSlippagePaise,
  planPartialSplits,
  computeLotSize,
};
