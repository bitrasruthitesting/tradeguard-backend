"use strict";

const marketData = require("./sahiMarketData");
const sahiOrders = require("./sahiOrders");
const mongoStore = require("./mongoStore");
const liveArm = require("./liveArm");
const liveStreams = require("./sahiLiveStreams");
const { runBacktest } = require("./backtestEngine");
const strategyEngine = require("./strategyEngine");
const { evaluateMidRange } = require("./midRangeReentry");
const midRangeEnabled = () =>
  String(process.env.LIVE_MID_RANGE_REENTRY ?? "true").toLowerCase() !== "false";
const pendingEntryTrailEnabled = () =>
  String(process.env.LIVE_PENDING_ENTRY_TRAIL_DOWN ?? "true").toLowerCase() !==
  "false";
const midStepTrailEnabled = () =>
  String(process.env.LIVE_MID_STEP_TRAIL ?? "true").toLowerCase() !== "false";
const liveNearTargetWickEnabled = () =>
  String(process.env.LIVE_NEAR_TARGET_WICK_EXIT ?? "true").toLowerCase() !==
  "false";
const profitGivebackEnabled = () =>
  String(process.env.LIVE_PROFIT_GIVEBACK_TRAIL ?? "true").toLowerCase() !==
  "false";
const capitalProtectionEnabled = () =>
  String(process.env.LIVE_CAPITAL_PROTECTION ?? "true").toLowerCase() !==
  "false";

// Evaluates daily capital-protection locks for NEW entries only (never blocks
// exiting or protecting an already open position).
//   - Max daily loss kill-switch (default ₹2,000/lot; override LIVE_MAX_DAILY_LOSS_INR)
//   - Daily profit floor ratchet (default activates at ₹2,000/lot, locks 50%)
//   - Consecutive-loss lock (default 3 losses in a row)
function checkLiveCapitalProtection(plan) {
  const lots = Math.max(1, Number(plan?.config?.lots || 1));
  const defaults =
    typeof mongoStore.getRiskDefaultsSync === "function"
      ? mongoStore.getRiskDefaultsSync()
      : {
          v1MaxLossPerLotInr: 2000,
          v1ProfitFloorPerLotInr: 2000,
          v1ProfitFloorPct: 0.5,
          v1MaxConsecutiveLosses: 3,
          v1MaxTradesPerDay: 5,
        };
  const envLoss = Number(process.env.LIVE_MAX_DAILY_LOSS_INR || 0);
  const maxDailyLossInr =
    envLoss > 0
      ? envLoss
      : Math.max(defaults.v1MaxLossPerLotInr, lots * defaults.v1MaxLossPerLotInr);
  const envFloorAct = Number(process.env.LIVE_PROFIT_FLOOR_ACTIVATION_INR || 0);
  const floorActivationInr =
    envFloorAct > 0
      ? envFloorAct
      : Math.max(
          defaults.v1ProfitFloorPerLotInr,
          lots * defaults.v1ProfitFloorPerLotInr,
        );
  const floorPct = Math.max(
    0.1,
    Math.min(
      0.95,
      Number(process.env.LIVE_PROFIT_FLOOR_PCT || defaults.v1ProfitFloorPct || 0.5),
    ),
  );
  const maxConsecLosses = Math.max(
    0,
    Number(
      process.env.LIVE_MAX_CONSECUTIVE_LOSSES ??
        defaults.v1MaxConsecutiveLosses ??
        3,
    ),
  );
  const dayPnlInr = Number(plan?.dayRealizedPnlInr || 0);
  const peakDayPnlInr = Math.max(
    Number(plan?.dayPeakRealizedPnlInr || 0),
    dayPnlInr,
  );
  const maxTradesPerDay = Math.max(
    0,
    Math.round(
      Number(
        process.env.LIVE_MAX_TRADES_PER_DAY ??
          defaults.v1MaxTradesPerDay ??
          0,
      ),
    ),
  );
  const tradesCount = Number(plan?.liveClosedTradesCount || 0);
  const consecutiveLosses = Number(plan?.consecutiveLosses || 0);
  const profitFloorInr =
    peakDayPnlInr >= floorActivationInr
      ? Math.round(peakDayPnlInr * floorPct)
      : null;
  const summary = {
    dayPnlInr,
    peakDayPnlInr,
    maxDailyLossInr,
    profitFloorInr,
    consecutiveLosses,
    tradesCount,
    maxTradesPerDay,
  };
  if (!capitalProtectionEnabled()) return { allowed: true, ...summary };
  if (dayPnlInr <= -maxDailyLossInr) {
    return {
      allowed: false,
      code: "DAILY_LOSS_LOCK",
      reason: `Daily max loss lock reached (day P&L −₹${Math.abs(dayPnlInr).toFixed(0)} ≤ −₹${maxDailyLossInr.toFixed(0)}). New entries paused for today.`,
      ...summary,
    };
  }
  if (profitFloorInr !== null && dayPnlInr <= profitFloorInr) {
    return {
      allowed: false,
      code: "DAILY_PROFIT_FLOOR_LOCK",
      reason: `Daily profit floor hit (peak +₹${peakDayPnlInr.toFixed(0)} → day P&L ₹${dayPnlInr.toFixed(0)} ≤ floor +₹${profitFloorInr.toFixed(0)}). Protecting green day; new entries paused.`,
      ...summary,
    };
  }
  if (maxConsecLosses > 0 && consecutiveLosses >= maxConsecLosses) {
    return {
      allowed: false,
      code: "CONSECUTIVE_LOSS_LOCK",
      reason: `Consecutive-loss lock reached (${consecutiveLosses}/${maxConsecLosses} losses in a row). New entries paused for today.`,
      ...summary,
    };
  }
  if (maxTradesPerDay > 0 && tradesCount >= maxTradesPerDay) {
    return {
      allowed: false,
      code: "MAX_TRADES_LOCK",
      reason: `V1 max trades/day reached (${tradesCount}/${maxTradesPerDay} trades). New entries paused for today.`,
      ...summary,
    };
  }
  return { allowed: true, ...summary };
}

// Time-decay ("Dead Trade") stop tighten:
// If a trade has been open >= LIVE_DEAD_TRADE_MINUTES (default 20 min) without
// hitting T1 or gaining >= LIVE_DEAD_TRADE_MIN_GAIN_PAISE (default +6 pts),
// tighten the SL up toward breakeven (staying >= ₹2 below current LTP).
function deadTradeTightenStop(
  plan,
  currentLtpPaise,
  now = Date.now(),
) {
  const stop = Number(plan?.activeStopPaise || 0);
  const mins = Number(process.env.LIVE_DEAD_TRADE_MINUTES ?? 20);
  if (!(mins > 0)) return stop;
  const openedAt = Number(plan?.positionOpenedAt || 0);
  const fill = Number(plan?.fillPricePaise || 0);
  const high = Math.max(Number(plan?.highWatermarkPaise || 0), fill);
  const ltp = Number(currentLtpPaise || 0);
  const tick = Math.max(1, Number(plan?.config?.tickSizePaise || 5));
  const minGain = Number(process.env.LIVE_DEAD_TRADE_MIN_GAIN_PAISE ?? 600);
  if (!(openedAt > 0 && fill > 0 && ltp > 0)) return stop;
  if (Number(plan?.targetHits || 0) > 0) return stop;
  if (now - openedAt < mins * 60 * 1000) return stop;
  if (high - fill >= minGain) return stop;
  const targetTight = Math.min(fill, ltp - 200);
  const snapped = Math.floor(targetTight / tick) * tick;
  return snapped > stop ? snapped : stop;
}

// Tiered Peak-Profit Giveback trailing stop (Pro-Scalper rule):
//   - Off below activation threshold (default +12 pts = 1200 paise)
//   - +12 to <+23 pts: max 30% giveback (locks 70% of peak profit)
//   - +23 to <+45 pts: max 25% giveback (locks 75% of peak profit)
//   - >= +45 pts:      max 20% giveback (locks 80% of peak profit)
// Always keeps >= minBufferPaise (default 4 pts) breathing room and strictly
// ratchets UP only (floored to exchange tick).
function profitGivebackTrailStop(
  stopPaise,
  fillPricePaise,
  highWatermarkPaise,
  tickSizePaise = 5,
  opts = {},
) {
  const stop = Number(stopPaise || 0);
  const fill = Number(fillPricePaise || 0);
  const high = Number(highWatermarkPaise || 0);
  const tick = Math.max(1, Number(tickSizePaise || 5));
  const activation = Number(
    opts.activationPaise ?? process.env.LIVE_GIVEBACK_ACTIVATION_PAISE ?? 1200,
  );
  const minBuffer = Number(
    opts.minBufferPaise ?? process.env.LIVE_GIVEBACK_MIN_BUFFER_PAISE ?? 400,
  );
  if (!(fill > 0 && high > fill)) return stop;
  const peakGain = high - fill;
  if (peakGain < activation) return stop;
  const givebackPct =
    peakGain >= 4500 ? 0.2 : peakGain >= 2300 ? 0.25 : 0.3;
  const allowedGiveback = Math.max(minBuffer, Math.round(peakGain * givebackPct));
  const rawLock = high - allowedGiveback;
  const locked = Math.floor(rawLock / tick) * tick;
  return locked > stop ? locked : stop;
}

function recordLiveExitMeta(plan, exitPricePaise, now = Date.now()) {
  const side = plan.entrySide || null;
  if (!side) return {};
  const fill = Number(plan.fillPricePaise || 0);
  const exitPx = Number(exitPricePaise || 0);
  const peak = Math.max(Number(plan.highWatermarkPaise || 0), fill, exitPx);
  const rungIndex = Number(plan.targetHits || 0);
  const rungKey = `${side}:${rungIndex}`;
  const prevCounts =
    plan.rungAttemptCounts && typeof plan.rungAttemptCounts === "object"
      ? { ...plan.rungAttemptCounts }
      : {};
  prevCounts[rungKey] = Number(prevCounts[rungKey] || 0) + 1;
  const qty = Number(plan.filledQty || 0);
  const hasRealized = exitPx > 0 && fill > 0 && qty > 0;
  const tradePnlInr = hasRealized ? ((exitPx - fill) / 100) * qty : 0;
  const prevDayPnlInr = Number(plan.dayRealizedPnlInr || 0);
  const dayRealizedPnlInr = hasRealized
    ? Number((prevDayPnlInr + tradePnlInr).toFixed(2))
    : prevDayPnlInr;
  const dayPeakRealizedPnlInr = Math.max(
    Number(plan.dayPeakRealizedPnlInr || 0),
    dayRealizedPnlInr,
  );
  const isLoss = exitPx > 0 && fill > 0 && exitPx < fill;
  const isWin = exitPx > 0 && fill > 0 && exitPx > fill;
  const consecutiveLosses = isLoss
    ? Number(plan.consecutiveLosses || 0) + 1
    : isWin
      ? 0
      : Number(plan.consecutiveLosses || 0);
  const liveClosedTradesCount = Number(plan.liveClosedTradesCount || 0) + 1;
  return {
    lastExitSide: side,
    lastExitAt: now,
    lastExitPeakPaise: peak > 0 ? peak : null,
    lastExitWasLoss: isLoss,
    lastExitRungIndex: rungIndex,
    rungAttemptCounts: prevCounts,
    dayRealizedPnlInr,
    dayPeakRealizedPnlInr,
    consecutiveLosses,
    liveClosedTradesCount,
    positionOpenedAt: null,
  };
}

// Progressive mid-step trailing stop between consecutive targets (T1->T2, T2->T3, ...):
//   - At 50% progress toward T(n+1): lock T(n)
//   - At 80% progress toward T(n+1): lock 50% of T(n)->T(n+1)
// Strictly ratchets UP only, floored to exchange tick.
function midStepTrailStop(stopPaise, highWatermarkPaise, targetsPaise, tickSizePaise) {
  const stop = Number(stopPaise || 0);
  const high = Number(highWatermarkPaise || 0);
  const tick = Math.max(1, Number(tickSizePaise || 5));
  if (!(high > 0) || !Array.isArray(targetsPaise) || targetsPaise.length < 2) {
    return stop;
  }
  let best = stop;
  for (let i = 0; i < targetsPaise.length - 1; i += 1) {
    const prev = Number(targetsPaise[i] || 0);
    const next = Number(targetsPaise[i + 1] || 0);
    if (!(prev > 0 && next > prev)) continue;
    const span = next - prev;
    const progress = (high - prev) / span;
    if (progress >= 0.8) {
      const lock = Math.floor((prev + span * 0.5) / tick) * tick;
      if (lock > best) best = lock;
    } else if (progress >= 0.5) {
      const lock = Math.floor(prev / tick) * tick;
      if (lock > best) best = lock;
    }
  }
  return best;
}

// Evaluates a completed 5m candle directly against live position targets
// (works for synced positions too, independent of replay entry matching).
// Fires when a long upper rejection wick either sweeps a target and closes
// back below it, or reaches >= 85% of the span toward the next target.
function evaluateLiveNearTargetWickRejection({
  candle,
  targetsPaise = [],
  fillPricePaise = 0,
  now = Date.now(),
  lastWickBarTs = 0,
  nearPct = 0.85,
  maxAgeMs = 10 * 60 * 1000,
}) {
  if (!candle) return null;
  const ts = Number(candle.timestamp ?? candle[0] ?? 0);
  const open = Number(candle.open ?? candle[1] ?? 0);
  const high = Number(candle.high ?? candle[2] ?? 0);
  const low = Number(candle.low ?? candle[3] ?? 0);
  const close = Number(candle.close ?? candle[4] ?? 0);
  if (!(ts > 0 && high > low)) return null;
  const barCloseMs = ts + 300000;
  // Must be strictly completed, not already processed, and fresh (restart-safe)
  if (barCloseMs > now) return null;
  if (Number(lastWickBarTs || 0) > 0 && ts <= Number(lastWickBarTs)) return null;
  if (now - barCloseMs > maxAgeMs) return null;

  const range = high - low;
  const body = Math.abs(close - open);
  const upperWick = high - Math.max(open, close);
  const hasRejectionWick =
    upperWick >= range * 0.4 &&
    upperWick >= Math.max(body * 1.5, 1) &&
    close <= low + range * 0.6;
  if (!hasRejectionWick) return null;

  const validTargets = (targetsPaise || [])
    .map(Number)
    .filter((v) => Number.isFinite(v) && v > Number(fillPricePaise || 0))
    .sort((a, b) => a - b);
  if (!validTargets.length) return null;

  // Case A: Swept a target and closed back below it
  for (let i = validTargets.length - 1; i >= 0; i -= 1) {
    const target = validTargets[i];
    if (high >= target && close < target) {
      return {
        reason: "TARGET_WICK_REJECTION",
        timestamp: ts,
        targetPaise: target,
        highPaise: high,
        closePaise: close,
        upperWickPaise: upperWick,
        rangePaise: range,
        label: `Swept ₹${paiseToRupees(target).toFixed(2)} (high ₹${paiseToRupees(high).toFixed(2)}) and closed below at ₹${paiseToRupees(close).toFixed(2)}`,
      };
    }
  }

  // Case B: Reached >= 85% of span toward next target with rejection wick
  for (let i = validTargets.length - 1; i >= 0; i -= 1) {
    const next = validTargets[i];
    const prev = i > 0 ? validTargets[i - 1] : Number(fillPricePaise || 0);
    if (!(prev > 0 && next > prev)) continue;
    const threshold = prev + (next - prev) * nearPct;
    if (high >= threshold && close < next) {
      return {
        reason: "LIVE_NEAR_TARGET_WICK_REJECTION",
        timestamp: ts,
        targetPaise: next,
        thresholdPaise: Math.round(threshold),
        highPaise: high,
        closePaise: close,
        upperWickPaise: upperWick,
        rangePaise: range,
        label: `Reached ₹${paiseToRupees(high).toFixed(2)} (≥${Math.round(nearPct * 100)}% to ₹${paiseToRupees(next).toFixed(2)}) with upper wick rejection; closed at ₹${paiseToRupees(close).toFixed(2)}`,
      };
    }
  }
  return null;
}

function evaluatePendingEntryTrailDown({
  entryLtp,
  entryHigh,
  entryLow,
  pendingTriggerPaise,
  targetsPaise = [],
  tickSizePaise = 5,
  breakLtp,
  breakLow,
  minimumBreakPaise = strategyEngine.DEFAULTS.minimumBreakBelowLowPaise,
  midRangeEnabled: allowMidRange = false,
  midRangeArgs = null,
  now = Date.now(),
  lastEntryTrailDownAt = 0,
  minStepPaise = Number(process.env.LIVE_ENTRY_TRAIL_MIN_STEP_PAISE || 300),
  cooldownMs = Number(process.env.LIVE_ENTRY_TRAIL_COOLDOWN_MS || 15000),
  nearHighPct = 0.15,
  retestBufferPaise = 300,
  midRangeOffsetPaise = 500,
}) {
  const ltp = Number(entryLtp || 0);
  const high = Number(entryHigh || 0);
  const low = Number(entryLow || 0);
  const trigger = Number(pendingTriggerPaise || 0);
  const tick = Math.max(1, Number(tickSizePaise || 5));
  if (!(trigger > high && ltp > 0 && ltp > low)) {
    return { action: "HOLD", reason: "out_of_bounds" };
  }
  const oppConfirmed =
    Number(breakLtp || 0) > 0 &&
    Number(breakLtp) < Number(breakLow || 0) - Number(minimumBreakPaise || 0);
  // Existing clean break below High resets immediately (no cooldown)
  if (ltp < high) {
    return {
      action: "RESET_BELOW_HIGH",
      triggerPaise: Math.ceil(high / tick) * tick,
      oppConfirmed,
    };
  }
  if (!oppConfirmed) {
    return { action: "HOLD", reason: "opposite_leg_not_broken" };
  }
  if (Number(lastEntryTrailDownAt || 0) > 0 && now - Number(lastEntryTrailDownAt) < cooldownMs) {
    return { action: "HOLD", reason: "cooldown" };
  }
  const targetsAboveHigh = (targetsPaise || [])
    .map(Number)
    .filter((value) => Number.isFinite(value) && value > high)
    .sort((a, b) => a - b);
  const firstTarget = targetsAboveHigh[0] || trigger;
  const gap = Math.max(0, firstTarget - high);
  const nearHighBand = Math.max(200, Math.min(500, Math.round(gap * nearHighPct)));
  const nearHighCeiling = high + nearHighBand;

  // Rule B: Price tested near High (within 15% of High->T1 gap, ₹2–₹5 band)
  if (ltp <= nearHighCeiling) {
    const rawTrigger = Math.max(high, ltp + retestBufferPaise);
    const candidate = Math.ceil(rawTrigger / tick) * tick;
    if (candidate > ltp && candidate < trigger && trigger - candidate >= minStepPaise) {
      return {
        action: "TRAIL_NEAR_HIGH",
        triggerPaise: candidate,
        nearHighCeilingPaise: nearHighCeiling,
        improvementPaise: trigger - candidate,
      };
    }
    return { action: "HOLD", reason: "near_high_step_too_small", nearHighCeilingPaise: nearHighCeiling };
  }

  // Rule C: Mid-range pullback bounce confirmed by 6-factor score >= threshold
  if (allowMidRange && midRangeArgs && ltp < trigger) {
    const midRange = evaluateMidRange(midRangeArgs);
    if (midRange.qualified && !midRange.exhausted) {
      const candidate = Math.ceil((ltp + midRangeOffsetPaise) / tick) * tick;
      const midMinStep = Math.max(minStepPaise, 500);
      if (candidate > ltp && candidate < trigger && trigger - candidate >= midMinStep) {
        return {
          action: "TRAIL_MID_RANGE",
          triggerPaise: candidate,
          improvementPaise: trigger - candidate,
          midRangeScore: midRange,
        };
      }
    }
    return {
      action: "HOLD",
      reason: "mid_range_not_qualified",
      midRangeScore: midRange,
    };
  }
  return { action: "HOLD", reason: "above_near_high" };
}

async function modifyPendingEntrySafe(
  plan,
  order,
  decision,
  quotes,
  now = Date.now(),
) {
  const tickPaise = Number(plan.config.tickSizePaise || 5);
  const prices = buyTriggerLimitPrices(
    paiseToRupees(decision.triggerPaise),
    paiseToRupees(tickPaise),
  );
  const newTriggerPaise = rupeesToPaise(prices.triggerPrice);
  const newLimitPaise = rupeesToPaise(prices.limitPrice);
  const session = strategyEngine.createSession(plan.config);
  const stopPaise = strategyEngine.structureStop(
    session,
    plan.latestStrategyHistory || { CE: [], PE: [] },
    plan.entrySide,
    newTriggerPaise,
  );
  if (!(stopPaise > 0 && stopPaise < newTriggerPaise)) {
    return false;
  }
  const oldTriggerPaise = Number(plan.triggerPaise || 0);
  const reasonLabel =
    decision.action === "TRAIL_NEAR_HIGH"
      ? "near-High retest"
      : `mid-range bounce (score ${decision.midRangeScore?.score}/${decision.midRangeScore?.threshold})`;
  const body = {
    price: newLimitPaise,
    trigger_price: newTriggerPaise,
  };
  let modifiedInPlace = false;
  try {
    await sahiOrders.modifyOrder(plan.entryOrderId, {
      order_type: "SL-LMT",
      ...body,
    });
    modifiedInPlace = true;
  } catch (err) {
    if (!/not in a modifiable state/i.test(String(err?.message || ""))) {
      recordCheck(
        plan,
        "Entry trail",
        `Could not lower pending entry ${plan.entryOrderId}: ${err.message}. Existing order kept.`,
      );
      return false;
    }
    const book = extractOrders(await sahiOrders.orders());
    const existing = book?.find(
      (row) => String(row.order_id) === String(plan.entryOrderId),
    );
    const filledQty = Number(
      existing?.filled_qty ?? existing?.filled_quantity ?? existing?.filledQty ?? 0,
    );
    if (!existing || !isActive(existing) || filledQty > 0) {
      const fresh = await getBrokerSnapshot();
      await trackedEntryStatus(plan, fresh);
      return false;
    }
    try {
      await sahiOrders.modifyOrder(plan.entryOrderId, body);
      modifiedInPlace = true;
    } catch (retryErr) {
      if (!/not in a modifiable state/i.test(String(retryErr?.message || ""))) {
        recordCheck(
          plan,
          "Entry trail",
          `Could not lower pending entry ${plan.entryOrderId}: ${retryErr.message}. Existing order kept.`,
        );
        return false;
      }
      // SAHI refused PUT modification on the resting SL-LMT entry.
      // Cancel-and-verify first, then immediately submit at the lower trigger.
      const resetEntrySide = plan.entrySide;
      const resetBreakSide = plan.breakSide;
      await cancelAndVerify(plan.entryOrderId);
      const fresh = await getBrokerSnapshot();
      await trackedEntryStatus(plan, fresh);
      if (plan.entryOrderId) return false;
      const resetSignal = {
        type:
          decision.action === "TRAIL_NEAR_HIGH"
            ? "REENTRY_TRAIL_NEAR_HIGH"
            : "REENTRY_TRAIL_MID_RANGE",
        intrabarLiveReentry: true,
        timestamp: Math.floor(now / 300000) * 300000,
        entrySide: resetEntrySide,
        breakSide: resetBreakSide,
        quantity: Number(order?.qty ?? order?.quantity ?? session.risk.quantity),
        triggerPaise: newTriggerPaise,
        stopPaise,
        isReentry: true,
        orderReady: true,
        entryReason: `Lowered pending entry on ${reasonLabel}: ₹${paiseToRupees(oldTriggerPaise).toFixed(2)} → ₹${paiseToRupees(newTriggerPaise).toFixed(2)}`,
      };
      await persist(plan, {
        state: "MONITORING",
        entryOrderId: null,
        entryIsReentry: false,
        lastEntryTrailDownAt: now,
        ...(decision.midRangeScore
          ? { lastMidRangeScore: { ...decision.midRangeScore, side: resetEntrySide } }
          : {}),
        message: `Lowered pending ${resetEntrySide} entry on ${reasonLabel}: ₹${paiseToRupees(oldTriggerPaise).toFixed(2)} → ₹${paiseToRupees(newTriggerPaise).toFixed(2)}.`,
      });
      recordCheck(
        plan,
        "Entry trail",
        `Replaced ${resetEntrySide} entry on ${reasonLabel}: ₹${paiseToRupees(oldTriggerPaise).toFixed(2)} → ₹${paiseToRupees(newTriggerPaise).toFixed(2)}.`,
      );
      await sendEntry(plan, resetSignal, quotes);
      return true;
    }
  }
  if (modifiedInPlace) {
    const message = `Lowered pending ${plan.entrySide} entry (${plan.entryOrderId}) on ${reasonLabel}: ₹${paiseToRupees(oldTriggerPaise).toFixed(2)} → ₹${paiseToRupees(newTriggerPaise).toFixed(2)} (limit ₹${paiseToRupees(newLimitPaise).toFixed(2)}).`;
    await persist(plan, {
      triggerPaise: newTriggerPaise,
      limitPaise: newLimitPaise,
      stopPaise,
      lastEntryTrailDownAt: now,
      ...(decision.midRangeScore
        ? { lastMidRangeScore: { ...decision.midRangeScore, side: plan.entrySide } }
        : {}),
      message,
    });
    recordCheck(plan, "Entry trail", message);
    return true;
  }
  return false;
}
const {
  buyTriggerLimitPrices,
  sellStopLimitPrice,
  sellExitLimitPrice,
} = require("./liveOrderPricing");

const TICK_MS = Math.max(
  15000,
  Number(process.env.LIVE_EXECUTION_POLL_MS || 15000),
);
const activeLoops = new Map();
const keyFor = (event) =>
  `${event.type}:${event.timestamp}:${event.breakSide}:${event.entrySide}`;
const rupeesToPaise = (value) => Math.round(Number(value) * 100);
const paiseToRupees = (value) => Number(value) / 100;
const normStatus = (order) =>
  String(order?.status || order?.order_status || "")
    .toUpperCase()
    .replaceAll("_", "")
    .replaceAll(" ", "");
const isActive = (order) =>
  [
    "OPEN",
    "OPENPARTIAL",
    "PARTIAL",
    "PARTIALFILLED",
    "PARTIALLYFILLED",
    "TRIGGERPENDING",
    "TRIGGERWAIT",
    "TRIGGERWAITING",
    "PENDING",
    "CANCELPENDING",
    "MODIFYPENDING",
  ].includes(normStatus(order));
const isFilled = (order) =>
  ["COMPLETE", "COMPLETED", "FILLED", "TRADED"].includes(normStatus(order)) ||
  Number(
    order?.filled_qty ?? order?.filled_quantity ?? order?.filledQty ?? 0,
  ) >= Number(order?.qty ?? order?.quantity ?? Infinity);
const extractOrders = (result) =>
  Array.isArray(result)
    ? result
    : Array.isArray(result?.orders)
      ? result.orders
      : Array.isArray(result?.data?.orders)
        ? result.data.orders
        : null;
const extractPositions = (result) =>
  Array.isArray(result)
    ? result
    : Array.isArray(result?.positions)
      ? result.positions
      : Array.isArray(result?.data?.positions)
        ? result.data.positions
        : null;
function quoteFor(quotes, instrumentId) {
  const id = String(instrumentId);
  for (const source of [quotes?.data, quotes?.quotes, quotes]) {
    if (Array.isArray(source)) {
      const match = source.find(
        (row) =>
          String(row?.instrument_id ?? row?.instrumentId ?? row?.id) === id,
      );
      if (match) return match;
    } else if (source && typeof source === "object" && source[id])
      return source[id];
  }
  return null;
}
function quoteLtpPaise(quote) {
  return Number(
    quote?.last_trade_price ?? quote?.last_price ?? quote?.ltp ?? 0,
  );
}

function orderProduct(position, fallback = process.env.SAHI_ORDER_PRODUCT || "I") {
  const candidate = String(position?.product || fallback || "I").toUpperCase();
  return ["C", "I", "M", "F"].includes(candidate) ? candidate : "I";
}

function stopPrices(stopPaise, tickPaise) {
  const trigger = Number(
    (
      Math.ceil(Number(stopPaise) / Number(tickPaise)) * Number(tickPaise)
    ).toFixed(2),
  );
  return {
    trigger,
    limit: rupeesToPaise(
      sellStopLimitPrice(
        { price: paiseToRupees(trigger) },
        Number(tickPaise) / 100,
      ),
    ),
  };
}

function targetLimitPaise(targetPaise, tickPaise) {
  return Math.ceil(Number(targetPaise) / Number(tickPaise)) * Number(tickPaise);
}

async function persist(plan, changes = {}) {
  Object.assign(plan, changes, { updatedAt: Date.now() });
  await mongoStore.saveLivePlan(plan);
}

async function getBrokerSnapshot() {
  const [ordersResult, positionsResult] = await Promise.all([
    sahiOrders.orders(),
    sahiOrders.positions(),
  ]);
  const orders = extractOrders(ordersResult);
  const positions = extractPositions(positionsResult);
  if (!orders || !positions)
    throw new Error(
      "SAHI order/position response shape was not recognized; automatic execution paused for reconciliation.",
    );
  return { orders, positions };
}

async function cancelAndVerify(orderId) {
  await sahiOrders.cancelOrder(String(orderId));
  const orders = extractOrders(await sahiOrders.orders());
  if (!orders)
    throw new Error("SAHI order-book response could not confirm cancellation.");
  const remaining = orders.find(
    (row) => String(row.order_id) === String(orderId),
  );
  if (
    !remaining ||
    !["CANCELLED", "CANCELED", "REJECTED", "EXPIRED"].includes(
      normStatus(remaining),
    )
  )
    throw new Error(
      `SAHI order ${orderId} cancellation is not confirmed (${normStatus(remaining) || "missing"}).`,
    );
  return remaining;
}

function positionFor(positions, symbol) {
  const match = positions.find(
    (row) =>
      String(row.symbol || row.trading_symbol || "").toUpperCase() ===
      String(symbol).toUpperCase(),
  );
  return match
    ? {
        ...match,
        qty: Number(match.net_qty ?? match.quantity ?? match.qty ?? 0),
        avgPricePaise: Number(
          match.net_avg_price ?? match.average_price ?? match.avg_price ?? 0,
        ),
      }
    : null;
}

const syncing = new WeakSet();
const firstEntryQuotes = new WeakMap();

// Live first entries use actual last trades, not a fabricated completed candle.
function firstSignal(plan, pair, quotes, history, now) {
  const session = strategyEngine.createSession(plan.config);
  const prices = {};
  for (const side of ["CE", "PE"]) {
    const q = quoteFor(quotes, pair[side].id);
    const age = now - Number(q?.last_trade_time);
    prices[side] = quoteLtpPaise(q);
    if (
      !(age >= 0 && age <= 10000) ||
      !Number.isSafeInteger(prices[side]) ||
      prices[side] <= 0
    )
      return null;
  }
  const breaks = ["CE", "PE"].filter(
    (k) =>
      prices[k] <
      session.levels[k].lowPaise - session.minimumBreakBelowLowPaise,
  );
  const usedOrders = Number(plan.liveClosedTradesCount || 0) * 2;
  if (
    breaks.length !== 1 ||
    usedOrders + 1 >= session.maxDailyOrderCount
  )
    return null;
  const breakSide = breaks[0],
    entrySide = breakSide === "CE" ? "PE" : "CE";
  const level = session.levels[entrySide],
    ltp = prices[entrySide];
  if (ltp <= level.lowPaise) return null;
  const triggerPaise =
    ltp < level.highPaise
      ? level.highPaise
      : ltp + session.alreadyAboveHighOffsetPaise;
  const stopPaise = strategyEngine.structureStop(
    session,
    history,
    entrySide,
    triggerPaise,
  );
  if (!(stopPaise > 0 && stopPaise < triggerPaise)) return null;
  return {
    type: "SIGNAL",
    intrabarFirst: true,
    timestamp: Math.floor(now / 300000) * 300000,
    entrySide,
    breakSide,
    quantity: session.risk.quantity,
    triggerPaise,
    stopPaise,
    isReentry: false,
  };
}

// Broker-flat live re-entry pre-arms at the next configured rung strictly above
// live LTP (High or T1-T7) without waiting for candle close or a phantom replay
// trade to hit its stop.
function liveReentrySignal(plan, pair, quotes, history, now) {
  if (strategyEngine.isReentryCutoffReached(plan.market, now)) return null;
  const capGuard = checkLiveCapitalProtection(plan);
  if (!capGuard.allowed) {
    plan.reentryPauseReason = capGuard.reason;
    return null;
  }
  const session = strategyEngine.createSession(plan.config);
  const prices = {};
  for (const side of ["CE", "PE"]) {
    const q = quoteFor(quotes, pair[side].id);
    const age = now - Number(q?.last_trade_time);
    prices[side] = quoteLtpPaise(q);
    if (
      !(age >= 0 && age <= 10000) ||
      !Number.isSafeInteger(prices[side]) ||
      prices[side] <= 0
    )
      return null;
  }
  const breaks = ["CE", "PE"].filter(
    (k) =>
      prices[k] <
      session.levels[k].lowPaise - session.minimumBreakBelowLowPaise,
  );
  const usedOrders = Number(plan.liveClosedTradesCount || 0) * 2;
  if (
    breaks.length !== 1 ||
    usedOrders + 1 >= session.maxDailyOrderCount
  )
    return null;
  const breakSide = breaks[0],
    entrySide = breakSide === "CE" ? "PE" : "CE";
  const level = session.levels[entrySide],
    ltp = prices[entrySide];
  if (ltp <= level.lowPaise) return null;
  const targetsAboveHigh = level.targetsPaise.filter(
    (value) => value > level.highPaise,
  );
  const nextTarget = targetsAboveHigh.find((value) => value > ltp) ?? null;
  // Post-exit cooldown & rejection-rung guard (Pro-Scalper anti-churn rules)
  const reclaimOffset = Number(
    process.env.LIVE_PEAK_RECLAIM_OFFSET_PAISE ?? 200,
  );
  const baseCooldownMs = Number(
    process.env.LIVE_POST_EXIT_COOLDOWN_MS ?? 300000,
  );
  const maxPerRung = Number(
    process.env.LIVE_MAX_REENTRIES_PER_RUNG ?? 2,
  );
  const lastExitAt = Number(plan.lastExitAt || 0);
  const lastExitPeak = Number(plan.lastExitPeakPaise || 0);
  const sameSideAsLastExit =
    lastExitAt > 0 && plan.lastExitSide === entrySide;
  const requiredCooldownMs = plan.lastExitWasLoss
    ? baseCooldownMs * 2
    : baseCooldownMs;
  const cleanBreakout =
    !plan.lastExitWasLoss && lastExitPeak > 0 && ltp >= lastExitPeak + reclaimOffset;
  if (
    sameSideAsLastExit &&
    baseCooldownMs > 0 &&
    now - lastExitAt < requiredCooldownMs &&
    !cleanBreakout &&
    !(nextTarget && ltp >= nextTarget && !plan.lastExitWasLoss)
  ) {
    const waitSec = Math.ceil((requiredCooldownMs - (now - lastExitAt)) / 1000);
    plan.reentryPauseReason = `Post-exit cooldown (${waitSec}s left) on ${entrySide}; resumes after breather or breakout above ₹${paiseToRupees(lastExitPeak + reclaimOffset).toFixed(2)}.`;
    return null;
  }
  const currentRungIndex = targetsAboveHigh.filter((v) => ltp >= v).length;
  const rungAttempts = Number(
    plan.rungAttemptCounts?.[`${entrySide}:${currentRungIndex}`] || 0,
  );
  const rungBlockedForMidRange =
    sameSideAsLastExit &&
    maxPerRung > 0 &&
    rungAttempts >= maxPerRung &&
    ltp > level.highPaise &&
    !cleanBreakout;
  plan.reentryPauseReason = rungBlockedForMidRange
    ? `Rung capped (${rungAttempts}/${maxPerRung} attempts on ${entrySide}); waiting for breakout above ₹${paiseToRupees(nextTarget || lastExitPeak + reclaimOffset).toFixed(2)} or High reset.`
    : null;
  let rawTrigger = ltp < level.highPaise ? level.highPaise : nextTarget;
  let entryReason = "Broker-flat live breakout re-entry pre-armed at next configured rung";
  let midRange = null;
  if (
    midRangeEnabled() &&
    !rungBlockedForMidRange &&
    ltp > level.highPaise &&
    nextTarget
  ) {
    const breakQuote = quoteFor(quotes, pair[breakSide].id);
    const entryQuote = quoteFor(quotes, pair[entrySide].id);
    const formingEntryBar = liveStreams.formingCandle(
      pair[entrySide].id,
      Math.floor(now / 300000) * 300000,
    );
    midRange = evaluateMidRange({
      entryBars: history?.[entrySide] || [],
      breakBars: history?.[breakSide] || [],
      entryQuote,
      breakQuote,
      entryLtp: ltp,
      breakLtp: prices[breakSide],
      entryHighPaise: level.highPaise,
      breakLowPaise: session.levels[breakSide].lowPaise,
      minimumBreakPaise: session.minimumBreakBelowLowPaise,
      targetsAboveHigh,
      formingEntryBar,
    });
    plan.lastMidRangeScore = { ...midRange, side: entrySide };
    const candidateTrigger = ltp + session.alreadyAboveHighOffsetPaise;
    const minTriggerFloor =
      sameSideAsLastExit && lastExitPeak > 0
        ? lastExitPeak + reclaimOffset
        : 0;
    const effectiveTrigger = Math.max(candidateTrigger, minTriggerFloor);
    if (midRange.qualified && effectiveTrigger < nextTarget) {
      rawTrigger = effectiveTrigger;
      entryReason = `Mid-range momentum re-entry (score ${midRange.score}/${midRange.threshold}: ${midRange.notes.join(", ")})`;
    }
  }
  if (!rawTrigger) return null;
  const tickPaise = Number(plan.config.tickSizePaise || 5);
  const triggerPaise = Math.ceil(rawTrigger / tickPaise) * tickPaise;
  const stopPaise = strategyEngine.structureStop(
    session,
    history || { CE: [], PE: [] },
    entrySide,
    triggerPaise,
  );
  if (!(stopPaise > 0 && stopPaise < triggerPaise)) return null;
  return {
    type: "REENTRY_SIGNAL",
    intrabarLiveReentry: true,
    timestamp: Math.floor(now / 300000) * 300000,
    entrySide,
    breakSide,
    quantity: session.risk.quantity,
    triggerPaise,
    stopPaise,
    isReentry: true,
    orderReady: true,
    midRangeScore: midRange,
    entryReason,
  };
}

async function tryFirstEntry(plan, tick) {
  let quotes = firstEntryQuotes.get(plan);
  if (
    !quotes ||
    plan.entrySide ||
    plan.lastSignalKey ||
    syncing.has(plan) ||
    !["ARMED", "MONITORING", "EXECUTION_ERROR"].includes(
      plan.state,
    )
  )
    return false;
  if (tick) {
    if (
      ![plan.contract.CE.id, plan.contract.PE.id].some(
        (id) => String(id) === String(tick.instrument_id),
      )
    )
      return false;
    if (!tick.last_trade_time) return false;
    quotes = quotesWithTick(plan, quotes, tick.instrument_id, tick);
    firstEntryQuotes.set(plan, quotes);
  }
  const signal = firstSignal(
    plan,
    plan.contract,
    quotes,
    plan.latestStrategyHistory,
    Date.now(),
  );
  if (!signal || !canRoute(plan, signal)) return false;
  {
    const snapshot = await getBrokerSnapshot();
    const symbols = [plan.contract.CE.symbol, plan.contract.PE.symbol];
    if (
      symbols.some((s) => positionFor(snapshot.positions, s)?.qty) ||
      snapshot.orders.some(
        (o) => symbols.includes(o.symbol || o.trading_symbol) && isActive(o),
      )
    ) {
      await persist(plan, {
        state: "BROKER_RECONCILIATION_REQUIRED",
        message:
          "Existing order or position on this pair. No duplicate entry sent.",
      });
      return true;
    }
    if (
      !canRoute(plan, signal) ||
      !firstSignal(
        plan,
        plan.contract,
        quotes,
        plan.latestStrategyHistory,
        Date.now(),
      )
    )
      return false;
  }
  await sendEntry(plan, signal, quotes);
  return true;
}
function canRoute(plan, signal) {
  const now = Date.now();
  return (
    now >= Date.parse(plan.date + "T09:15:00+05:30") &&
    now < Date.parse(plan.date + "T15:30:00+05:30") &&
    !plan.pendingMarketExitIds?.length &&
    plan.enabled &&
    plan.date === mongoStore.todayIST() &&
    liveArm.status(plan.date).armed &&
    sahiOrders.status().writeEnabled &&
    activeLoops.get(plan.market)?.plan === plan &&
    !plan.entryOrderId &&
    !plan.stopOrderId &&
    !plan.targetOrderId &&
    !plan.exitOrderId &&
    (!plan.lastClosedAtSlot || signal.isReentry) &&
    (!signal.isReentry || !strategyEngine.isReentryCutoffReached("NIFTY", now)) &&
    Number(plan.liveClosedTradesCount || 0) * 2 + 1 <
      Number(
        plan.config?.maxExecutedOrdersPerDay ||
          strategyEngine.DEFAULTS.maxExecutedOrdersPerDay,
      ) &&
    checkLiveCapitalProtection(plan).allowed
  );
}

async function sendEntry(plan, signal, quotes) {
  if (!canRoute(plan, signal)) {
    const capGuard = checkLiveCapitalProtection(plan);
    const reason = !capGuard.allowed
      ? capGuard.reason
      : plan.entryOrderId ||
          plan.stopOrderId ||
          plan.targetOrderId ||
          plan.exitOrderId
        ? "A tracked broker order still needs reconciliation."
        : plan.lastClosedAtSlot && !signal.isReentry
          ? "Waiting for a V1 re-entry after the previous exit."
          : "Check market hours, re-entry cutoff, arm and order-write status.";
    if (activity.get(plan)?.[0]?.message !== reason)
      recordCheck(plan, !capGuard.allowed ? "Capital lock" : "Entry paused", reason);
    return false;
  }
  return submitEntry(plan, signal, quotes);
}

async function submitEntry(plan, signal, quotes) {
  firstEntryQuotes.delete(plan);
  const side = signal.entrySide;
  const instrument = plan.contract[side];
  const quote = quoteFor(quotes, instrument.id);
  const ltp = quoteLtpPaise(quote);
  if (!Number.isSafeInteger(ltp) || ltp <= 0)
    throw new Error(
      `SAHI quote response did not contain a valid price for entry contract ${instrument.symbol} (instrument ${instrument.id}).`,
    );
  const tickPaise = Number(plan.config.tickSizePaise);
  const entryHighPaise = Number(
    plan.config.legs?.[side]?.highPaise ?? plan.config.highPaise,
  );
  let triggerPaise = Number(signal.triggerPaise);
  let adjustedForLiveMove = false;
  // For a fresh setup, use the actual live premium when High has already been
  // crossed. Keep re-entry triggers at their configured rungs; the re-entry
  // engine decides which rung is valid and must not turn it into an in-between
  // price.
  const continuationOffsetPaise = plan.market === "GOLDM" ? 2000 : 500;
  if (!signal.isReentry) {
    if (ltp < entryHighPaise) triggerPaise = entryHighPaise;
    else {
      triggerPaise =
        Math.ceil((ltp + continuationOffsetPaise) / tickPaise) * tickPaise;
      adjustedForLiveMove = true;
    }
  }
  const freezeQty = Number(instrument.freezeQuantity || 0);
  const orderQty = Number(signal.quantity);
  if (freezeQty > 0 && orderQty > freezeQty) {
    const message = `Entry quantity (${orderQty}) exceeds ${instrument.symbol} freeze limit (${freezeQty}). No oversized order sent; reduce lots to fit freeze quantity.`;
    recordCheck(plan, "Entry paused", message);
    await persist(plan, { state: "EXECUTION_ERROR", message });
    return false;
  }
  const lotSize = Number(instrument.lotSize || plan.config?.lotSize || 0);
  if (lotSize > 0 && orderQty % lotSize !== 0) {
    const message = `Entry quantity (${orderQty}) is not a multiple of lot size (${lotSize}). No order sent.`;
    recordCheck(plan, "Entry paused", message);
    await persist(plan, { state: "EXECUTION_ERROR", message });
    return false;
  }
  if (signal.isReentry && ltp >= triggerPaise) {
    const message = `Re-entry rung already crossed (LTP ₹${paiseToRupees(ltp).toFixed(2)} >= trigger ₹${paiseToRupees(triggerPaise).toFixed(2)}). Skipping below-market SL-LMT and waiting for the next configured rung or retest.`;
    recordCheck(plan, "Entry deferred", message);
    return false;
  }
  const pricesInRupees = buyTriggerLimitPrices(
    paiseToRupees(triggerPaise),
    tickPaise / 100,
  );
  const prices = {
    trigger: rupeesToPaise(pricesInRupees.triggerPrice),
    limit: rupeesToPaise(pricesInRupees.limitPrice),
  };
  const entryMessage = adjustedForLiveMove
    ? `${signal.isReentry ? `Intrabar re-entry qualified (${signal.entryReason || "shared re-entry filters"}). ` : ""}The live premium had already passed its configured trigger; submitting a continuation trigger at current + ₹${(continuationOffsetPaise / 100).toFixed(2)} (₹${paiseToRupees(prices.trigger).toFixed(2)} trigger, ₹${paiseToRupees(prices.limit).toFixed(2)} limit).`
    : `${signal.isReentry ? `Intrabar re-entry qualified (${signal.entryReason || "shared re-entry filters"}). ` : ""}Submitting the SAHI entry. If the response is ambiguous, this signal will not be submitted a second time automatically.`;
  const entryHistory = plan.latestStrategyHistory
    ? {
        CE: plan.latestStrategyHistory.CE.slice(-15),
        PE: plan.latestStrategyHistory.PE.slice(-15),
      }
    : { CE: [], PE: [] };
  const previous = Object.fromEntries(
    [
      "signalKey",
      "lastSignalKey",
      "entryOrderSymbol",
      "entrySide",
      "breakSide",
      "entryIsReentry",
      "signalTimestamp",
      "triggerPaise",
      "limitPaise",
      "plannedStopPaise",
      "entryHistory",
    ].map((k) => [k, plan[k] ?? null]),
  );
  await persist(plan, {
    state: "ENTRY_SUBMISSION_PENDING",
    signalKey: keyFor(signal),
    lastSignalKey: keyFor(signal),
    entryOrderSymbol: instrument.symbol,
    entrySide: side,
    breakSide: signal.breakSide,
    entryIsReentry: Boolean(signal.isReentry),
    signalTimestamp: signal.timestamp,
    triggerPaise: prices.trigger,
    limitPaise: prices.limit,
    plannedStopPaise: Number(signal.stopPaise),
    entryHistory,
    message: entryMessage,
  });
  if (
    (signal.intrabarFirst || signal.intrabarLiveReentry) &&
    (!canRoute(plan, signal) ||
      [signal.entrySide, signal.breakSide].some((k) => {
        const stamp = quoteFor(quotes, plan.contract[k].id)?.last_trade_time;
        return (
          !Number.isSafeInteger(stamp) ||
          stamp > Date.now() ||
          Date.now() - stamp > 10000
        );
      }))
  ) {
    // Only undo the reservation before the first broker write. A timeout
    // after placeOrder must retain the key until broker reconciliation.
    const message =
      "Arm or quote freshness changed before submission. No order sent. Rechecking V1 eligibility with fresh data.";
    await persist(plan, { ...previous, state: "MONITORING", message });
    recordCheck(plan, "Entry deferred", message);
    return false;
  }
  const response = await sahiOrders.placeOrder({
    exchange_segment: plan.market === "NIFTY" ? "NFO" : "MCX",
    symbol: instrument.symbol,
    txn_type: "B",
    qty: Number(signal.quantity),
    order_type: "SL-LMT",
    product: String(process.env.SAHI_ORDER_PRODUCT || "I").toUpperCase(),
    validity: "DAY",
    price: prices.limit,
    trigger_price: prices.trigger,
  });
  const ids = Array.isArray(response?.order_ids)
    ? response.order_ids.map(String)
    : response?.order_id
      ? [String(response.order_id)]
      : [];
  if (ids.length !== 1) {
    await persist(plan, {
      state: "RECONCILE_REQUIRED",
      message:
        "SAHI did not return exactly one entry order ID. No automatic retry will be sent; reconcile SAHI order book.",
    });
    throw new Error(
      "SAHI did not return exactly one entry order ID. Result is uncertain; reconcile the broker order book before retrying.",
    );
  }
  await persist(plan, {
    state: "ENTRY_ORDER_PENDING",
    entryOrderId: ids[0],
    entryOrderSymbol: instrument.symbol,
    signalKey: keyFor(signal),
    entrySide: side,
    breakSide: signal.breakSide,
    entryIsReentry: Boolean(signal.isReentry),
    signalTimestamp: signal.timestamp,
    triggerPaise: prices.trigger,
    limitPaise: prices.limit,
    plannedStopPaise: Number(signal.stopPaise),
    entryHistory,
    lastEventTimestamp: signal.timestamp,
    message: `SAHI SL-LMT entry submitted for ${side}; trigger ₹${paiseToRupees(prices.trigger).toFixed(2)}, limit ₹${paiseToRupees(prices.limit).toFixed(2)}.`,
  });
  return true;
}

function partialCandle(response, quote, timestamp, id) {
  const rows = response?.candles || [];
  const raw = rows.find(
    (row) => Number(Array.isArray(row) ? row[0] : row?.timestamp) === timestamp,
  );
  const observed = liveStreams.formingCandle(id, timestamp);
  if (!raw && !observed) return null;
  const candle = raw ? strategyEngine.normalizeCandle(raw) : observed;
  if (raw && observed) {
    candle.high = Math.max(candle.high, observed.high);
    candle.low = Math.min(candle.low, observed.low);
    candle.close = observed.close;
  }
  const ltp = quoteLtpPaise(quote);
  if (
    ltp > 0 &&
    quote?.last_trade_time >= timestamp &&
    quote.last_trade_time < timestamp + 300000
  ) {
    candle.high = Math.max(candle.high, ltp);
    candle.low = Math.min(candle.low, ltp);
    if (!observed || quote.last_trade_time >= observed.observedAt)
      candle.close = ltp;
  }
  return candle;
}

function intrabarReentryReady(runtime, bars) {
  const base = runtime?.session;
  if (!base || (!base.reentryEligible && !base.pending?.isReentry)) return null;
  const candidateSession = structuredClone(base);
  const before = candidateSession.events.length;
  const context = { history: runtime.history || { CE: [], PE: [] } };
  strategyEngine.advance(candidateSession, bars, context);
  // A ready V1 setup can stage a pending stop-limit before the level is
  // touched. Never treat a retest wait or an earlier wick as a new trigger.
  const ready = candidateSession.events
    .slice(before)
    .find(
      (event) =>
        event.type === "REENTRY_SIGNAL" &&
        event.isReentry &&
        event.orderReady === true,
    );
  if (ready && bars[ready.entrySide].high < ready.triggerPaise) return ready;
  // A re-entry break and its opposite-leg confirmation may both already be
  // present in the forming candle. Re-evaluate that candle once after creating
  // the pending setup so the tick path need not wait for close.
  if (
    !candidateSession.events
      .slice(before)
      .some((event) => event.type === "ENTRY_ORDER_READY") &&
    candidateSession.pending?.isReentry &&
    Number(candidateSession.pending.timestamp) === Number(bars.CE.timestamp)
  ) {
    candidateSession.lastProcessedTimestamp = Number(bars.CE.timestamp) - 1;
    candidateSession.pending.timestamp = Number(bars.CE.timestamp) - 1;
    strategyEngine.advance(candidateSession, bars, context);
  }
  return (
    candidateSession.events
      .slice(before)
      .find((event) => event.type === "ENTRY_ORDER_READY" && event.isReentry) ||
    null
  );
}

function quotesWithTick(plan, quotes, instrumentId, tick) {
  const data = {};
  for (const id of [plan.contract.CE.id, plan.contract.PE.id])
    data[String(id)] = quoteFor(quotes, id) || {};
  const current = data[String(instrumentId)] || {};
  data[String(instrumentId)] = {
    ...current,
    instrument_id: Number(instrumentId),
    last_trade_price: Number(tick.last_trade_price),
    last_trade_time: tick.last_trade_time || Date.now(),
  };
  return { data, fetchedAt: Number(tick.receivedAt || Date.now()) };
}

async function tryFastReentry(plan, tick = null) {
  if (strategyEngine.isReentryCutoffReached(plan.market, Date.now()))
    return false;
  const context = plan.fastReentryContext;
  if (
    !context ||
    Date.now() - context.refreshedAt > 20000 ||
    context.slot !== Math.floor(Date.now() / 300000) * 300000
  )
    return false;
  if (
    tick &&
    Math.floor(Number(tick.receivedAt || 0) / 300000) * 300000 !== context.slot
  )
    return false;
  if (
    plan.entryOrderId ||
    plan.stopOrderId ||
    plan.targetOrderId ||
    plan.exitOrderId ||
    plan.pendingMarketExitIds?.length ||
    [
      "ENTRY_SUBMISSION_PENDING",
      "ENTRY_ORDER_PENDING",
      "WAITING_FOR_POSITION_CONFIRMATION",
      "BROKER_POSITION_SYNC",
      "PROTECTION_SUBMISSION_PENDING",
      "PROTECTION_FAILED",
      "STOP_MODIFICATION_PENDING",
      "POSITION_PROTECTED",
      "EXIT_SUBMISSION_PENDING",
      "EXIT_PENDING",
      "BRACKET_FILL_RECONCILING",
      "RECONCILE_REQUIRED",
      "TARGET_RECONCILE_REQUIRED",
      "BROKER_RECONCILIATION_REQUIRED",
    ].includes(plan.state)
  )
    return false;
  const bars = structuredClone(context.bars);
  let quotes = context.quotes;
  for (const leg of ["CE", "PE"]) {
    const id = plan.contract[leg].id;
    const observed = liveStreams.formingCandle(id, context.slot);
    if (bars[leg].observedAt && !observed) return false;
    if (!observed) continue;
    bars[leg].high = Math.max(bars[leg].high, observed.high);
    bars[leg].low = Math.min(bars[leg].low, observed.low);
    if (observed.observedAt >= (quoteFor(quotes, id)?.last_trade_time || 0)) {
      bars[leg].close = observed.close;
      quotes = quotesWithTick(plan, quotes, id, {
        last_trade_price: observed.close,
        last_trade_time: observed.observedAt,
      });
    }
  }
  if (tick) {
    const side =
      String(tick.instrument_id) === String(plan.contract.CE.id)
        ? "CE"
        : String(tick.instrument_id) === String(plan.contract.PE.id)
          ? "PE"
          : null;
    if (!side || !bars[side]) return false;
    const price = quoteLtpPaise(tick);
    if (!(price > 0)) return false;
    bars[side].high = Math.max(bars[side].high, price);
    bars[side].low = Math.min(bars[side].low, price);
    if (
      tick.last_trade_time >=
      (quoteFor(quotes, tick.instrument_id)?.last_trade_time || context.slot)
    ) {
      bars[side].close = price;
      quotes = quotesWithTick(plan, quotes, tick.instrument_id, tick);
    }
  }
  let signal = null;
  const tickNow = Date.now();
  const capGuard = checkLiveCapitalProtection(plan);
  if (!capGuard.allowed) {
    plan.reentryPauseReason = capGuard.reason;
    return false;
  }
  const baseCooldownMs = Number(process.env.LIVE_POST_EXIT_COOLDOWN_MS ?? 300000);
  const lastExitAt = Number(plan.lastExitAt || 0);
  const requiredCooldownMs = plan.lastExitWasLoss ? baseCooldownMs * 2 : baseCooldownMs;
  const inStrictLossCooldown =
    plan.lastExitWasLoss && lastExitAt > 0 && baseCooldownMs > 0 && tickNow - lastExitAt < requiredCooldownMs;
  if (!inStrictLossCooldown) {
    signal = intrabarReentryReady(context.runtime, bars);
  }
  if (
    !signal &&
    (context.runtime?.session?.position ||
      context.runtime?.session?.reentryEligible ||
      plan.lastClosedAtSlot)
  ) {
    signal = liveReentrySignal(
      plan,
      plan.contract,
      quotes,
      context.runtime?.history || plan.latestStrategyHistory || { CE: [], PE: [] },
      tickNow,
    );
  }
  if (!signal) return false;
  const breakQuote = quoteFor(quotes, plan.contract[signal.breakSide].id);
  const breakLtp = quoteLtpPaise(breakQuote);
  const breakLowPaise = Number(
    plan.config.legs?.[signal.breakSide]?.lowPaise ?? plan.config.lowPaise,
  );
  const recoveryPaise = Number(
    plan.config.oppositeRecoveryPaise ??
      strategyEngine.DEFAULTS.oppositeRecoveryPaise,
  );
  const now = Date.now();
  const fresh = [signal.entrySide, signal.breakSide].every((side) => {
    const stamp = quoteFor(quotes, plan.contract[side].id)?.last_trade_time;
    return Number.isSafeInteger(stamp) && stamp <= now && now - stamp <= 10000;
  });
  if (!fresh || !(breakLtp > 0) || breakLtp >= breakLowPaise + recoveryPaise)
    return false;
  const entrySide = signal.entrySide;
  const entryQuote = quoteFor(quotes, plan.contract[entrySide].id);
  const entryLtp = quoteLtpPaise(entryQuote);
  if (!Number.isSafeInteger(entryLtp) || entryLtp <= 0) return false;
  if (signal.isReentry && entryLtp >= Number(signal.triggerPaise)) return false;
  if (
    signal.type === "REENTRY_SIGNAL" &&
    breakLtp >=
      breakLowPaise - context.runtime.session.minimumBreakBelowLowPaise
  )
    return false;
  const candidate = signal;
  const key = keyFor(candidate);
  if (key === plan.lastSignalKey) return false;
  if (!canRoute(plan, candidate)) return false;
  return sendEntry(plan, candidate, quotes);
}

const placeSeparateTargetOrder = () =>
  String(process.env.LIVE_PLACE_TARGET_ORDER || "false").toLowerCase() ===
  "true";

async function protectFilled(
  plan,
  order,
  existingBracket = {},
  confirmedPosition = null,
) {
  if (!confirmedPosition) {
    const positionRows = extractPositions(await sahiOrders.positions());
    if (!positionRows)
      throw new Error(
        "SAHI position response could not be read; no protective sell order was sent.",
      );
    confirmedPosition = positionFor(positionRows, plan.entryOrderSymbol);
  }
  const brokerQty = Math.abs(
    Number(
      confirmedPosition?.qty ??
        confirmedPosition?.net_qty ??
        confirmedPosition?.quantity ??
        0,
    ),
  );
  if (!Number.isSafeInteger(brokerQty) || brokerQty < 1) {
    await persist(plan, {
      state: "WAITING_FOR_POSITION_CONFIRMATION",
      message: `SAHI fill was reported for ${plan.entryOrderSymbol}, but SAHI positions do not yet show a positive open quantity. No sell stop or target was sent; the app will check again before protecting the confirmed position.`,
    });
    return false;
  }
  const filledQty = brokerQty;
  const product = orderProduct(confirmedPosition, plan.positionProduct);
  const avgPaise = Number(
    confirmedPosition.net_avg_price ??
      confirmedPosition.average_price ??
      confirmedPosition.avg_price ??
      confirmedPosition.avgPricePaise ??
      order.average_price ??
      order.avg_price ??
      order.price ??
      plan.triggerPaise,
  );
  const effectiveTargetsPaise = effectiveTargetsFor(plan, avgPaise);
  const finalTargetPaise = effectiveTargetsPaise.at(-1) || null;
  const entryHistory = plan.entryHistory ||
    plan.latestStrategyHistory || { CE: [], PE: [] };
  const strategySession = strategyEngine.createSession(plan.config);
  const structuralStopPaise = strategyEngine.structureStop(
    strategySession,
    entryHistory,
    plan.entrySide,
    avgPaise,
  );
  const brokerStopTrigger = Number(
    existingBracket.stop?.trigger_price ??
      existingBracket.stop?.triggerPrice ??
      0,
  );
  const stop = stopPrices(
    Math.max(structuralStopPaise, brokerStopTrigger),
    plan.config.tickSizePaise,
  );
  const validStopLevel = existingBracket.stop
    ? stop.trigger > 0
    : avgPaise > stop.trigger;
  if (!(filledQty > 0 && validStopLevel && stop.limit > 0))
    throw new Error(
      "Entry fill is confirmed but a valid protective stop cannot be calculated. Reconcile and protect the position in SAHI now.",
    );
  const existingStopId =
    existingBracket.stop?.order_id == null
      ? null
      : String(existingBracket.stop.order_id);
  // Check live LTP before sending an SL-LMT stop; if market already snapped
  // below stop.trigger right after fill, exit immediately via IOC limit instead
  // of sending a doomed SL-LMT trigger above LTP.
  if (!existingStopId && plan.contract?.[plan.entrySide]?.id) {
    try {
      const liveQuotes = await marketData.quotes([plan.contract[plan.entrySide].id]);
      const liveQuote = quoteFor(liveQuotes, plan.contract[plan.entrySide].id);
      const liveLtp = quoteLtpPaise(liveQuote);
      if (Number.isSafeInteger(liveLtp) && liveLtp > 0 && liveLtp <= stop.trigger) {
        const limit = rupeesToPaise(sellExitLimitPrice(liveQuote, Number(plan.config.tickSizePaise) / 100));
        const exitRes = await sahiOrders.placeOrder({
          exchange_segment: plan.market === "NIFTY" ? "NFO" : "MCX",
          symbol: plan.entryOrderSymbol,
          txn_type: "S",
          qty: filledQty,
          order_type: "LMT",
          product,
          validity: "IOC",
          price: limit,
        });
        const exitIds = Array.isArray(exitRes?.order_ids)
          ? exitRes.order_ids.map(String)
          : exitRes?.order_id
            ? [String(exitRes.order_id)]
            : [];
        if (exitIds.length !== 1) throw new Error("Protective IOC exit did not return a single order ID.");
        await persist(plan, {
          state: "EXIT_PENDING",
          exitOrderId: exitIds[0],
          exitReason: "STOP_BREACHED_AT_FILL",
          filledQty,
          fillPricePaise: avgPaise,
          positionProduct: product,
          activeStopPaise: stop.trigger,
          entryOrderId: null,
          message: `Live LTP (₹${paiseToRupees(liveLtp).toFixed(2)}) was already at/below protective stop (₹${paiseToRupees(stop.trigger).toFixed(2)}) after fill; submitted immediate IOC limit exit ${exitIds[0]} at ₹${paiseToRupees(limit).toFixed(2)}.`,
        });
        return true;
      }
    } catch (quoteErr) {
      if (plan.state === "EXIT_PENDING") return true;
      console.warn(`Live LTP pre-stop check skipped: ${quoteErr.message}`);
    }
  }
  await persist(plan, {
    state: "PROTECTION_SUBMISSION_PENDING",
    filledQty,
    fillPricePaise: avgPaise,
    positionProduct: product,
    activeStopPaise: stop.trigger,
    message: existingStopId
      ? "Broker position found; reconciling its existing protective stop against the live fill and strategy structure."
      : "Entry fill confirmed; submitting the protective SAHI stop.",
  });
  let stopOrderId = existingStopId;
  if (existingStopId) {
    const stopFilledQty = Number(
      existingBracket.stop.filled_qty ??
        existingBracket.stop.filled_quantity ??
        0,
    );
    const requiredStopQty = stopFilledQty + filledQty;
    const brokerQty = Number(
      existingBracket.stop.qty ?? existingBracket.stop.quantity ?? 0,
    );
    if (brokerStopTrigger < stop.trigger || brokerQty !== requiredStopQty) {
      stopOrderId = await modifyStopSafe(
        plan,
        existingStopId,
        stop,
        brokerQty !== requiredStopQty ? requiredStopQty : null,
        product,
      );
    }
  } else {
    const response = await sahiOrders.placeOrder({
      exchange_segment: plan.market === "NIFTY" ? "NFO" : "MCX",
      symbol: plan.entryOrderSymbol,
      txn_type: "S",
      qty: filledQty,
      order_type: "SL-LMT",
      product,
      validity: "DAY",
      price: stop.limit,
      trigger_price: stop.trigger,
    });
    const ids = Array.isArray(response?.order_ids)
      ? response.order_ids.map(String)
      : response?.order_id
        ? [String(response.order_id)]
        : [];
    if (ids.length !== 1) {
      await persist(plan, {
        state: "PROTECTION_FAILED",
        message:
          "Entry filled, but SAHI did not return exactly one protective stop ID. Check the position in SAHI immediately.",
      });
      throw new Error(
        "Entry filled but SAHI did not return a protective stop order ID. Check SAHI immediately.",
      );
    }
    stopOrderId = ids[0];
  }
  plan.stopOrderId = stopOrderId;
  const confirm = await confirmActiveStop(stopOrderId, stop.trigger, filledQty);
  if (!confirm.ok) {
    await persist(plan, {
      state: "PROTECTION_FAILED",
      stopOrderId,
      message: `Entry filled, but SAHI did not confirm protective stop ${stopOrderId} active for the remaining ${filledQty} units at or above ₹${paiseToRupees(stop.trigger).toFixed(2)} (${confirm.details}). Check SAHI immediately.`,
    });
    throw new Error(
      `SAHI did not confirm protective stop ${stopOrderId} (${confirm.details}).`,
    );
  }
  let targetOrderId =
    existingBracket.target?.order_id == null
      ? null
      : String(existingBracket.target.order_id);
  if (targetOrderId && finalTargetPaise) {
    const targetFilledQty = Number(
      existingBracket.target.filled_qty ??
        existingBracket.target.filled_quantity ??
        0,
    );
    const requiredTargetQty = targetFilledQty + filledQty;
    const targetQty = Number(
      existingBracket.target.qty ?? existingBracket.target.quantity ?? 0,
    );
    const requiredTargetPrice = targetLimitPaise(
      finalTargetPaise,
      plan.config.tickSizePaise,
    );
    const targetPrice = Number(existingBracket.target.price || 0);
    if (
      targetQty !== requiredTargetQty ||
      targetPrice !== requiredTargetPrice
    ) {
      await sahiOrders.modifyOrder(targetOrderId, {
        qty: requiredTargetQty,
        price: requiredTargetPrice,
      });
    }
    const targetSnapshot = extractOrders(await sahiOrders.orders());
    const confirmedTarget = targetSnapshot?.find(
      (item) => String(item.order_id) === targetOrderId,
    );
    const confirmedTargetFilledQty = Number(
      confirmedTarget?.filled_qty ?? confirmedTarget?.filled_quantity ?? 0,
    );
    if (
      !confirmedTarget ||
      !isActive(confirmedTarget) ||
      Number(confirmedTarget.qty ?? confirmedTarget.quantity ?? 0) !==
        confirmedTargetFilledQty + filledQty ||
      Number(confirmedTarget.price || 0) !== requiredTargetPrice
    ) {
      await persist(plan, {
        state: "TARGET_RECONCILE_REQUIRED",
        stopOrderId,
        filledQty,
        fillPricePaise: avgPaise,
        activeStopPaise: stop.trigger,
        effectiveTargetsPaise,
        targetHits: 0,
        message: `Protective stop ${stopOrderId} is active, but SAHI did not confirm existing target ${targetOrderId} for ${filledQty} units.`,
      });
      throw new Error(
        "Protective stop is active, but the existing target order could not be synchronized. Reconcile SAHI.",
      );
    }
  } else if (targetOrderId) {
    await cancelAndVerify(targetOrderId);
    targetOrderId = null;
  } else if (finalTargetPaise && placeSeparateTargetOrder()) {
    try {
      const target = await sahiOrders.placeOrder({
        exchange_segment: plan.market === "NIFTY" ? "NFO" : "MCX",
        symbol: plan.entryOrderSymbol,
        txn_type: "S",
        qty: filledQty,
        order_type: "LMT",
        product,
        validity: "DAY",
        price: targetLimitPaise(finalTargetPaise, plan.config.tickSizePaise),
      });
      const targetIds = Array.isArray(target?.order_ids)
        ? target.order_ids.map(String)
        : target?.order_id
          ? [String(target.order_id)]
          : [];
      if (targetIds.length !== 1)
        throw new Error(
          "SAHI did not return exactly one target order ID; reconcile the order book before retrying.",
        );
      targetOrderId = targetIds[0];
      let confirmedTarget = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
        const confirmedOrders = extractOrders(await sahiOrders.orders());
        confirmedTarget = confirmedOrders?.find(
          (item) => String(item.order_id) === targetIds[0],
        );
        if (confirmedTarget && isActive(confirmedTarget)) break;
        if (
          confirmedTarget &&
          ["CANCELLED", "CANCELED", "REJECTED", "EXPIRED"].includes(
            normStatus(confirmedTarget),
          )
        )
          break;
      }
      if (!confirmedTarget || !isActive(confirmedTarget)) {
        const why = confirmedTarget
          ? `status ${confirmedTarget.status || confirmedTarget.order_status || "unknown"}${confirmedTarget.rejection_reason ? ` (${confirmedTarget.rejection_reason})` : ""}`
          : "not yet visible in order book";
        throw new Error(
          `SAHI did not confirm target order ${targetIds[0]} active (${why}).`,
        );
      }
    } catch (error) {
      plan.targetOrderId = targetOrderId || null;
      await persist(plan, {
        state: "TARGET_RECONCILE_REQUIRED",
        stopOrderId,
        filledQty,
        fillPricePaise: avgPaise,
        activeStopPaise: stop.trigger,
        effectiveTargetsPaise,
        targetHits: 0,
        nextTargetPaise: effectiveTargetsPaise[0] || null,
        entryOrderId: null,
        message: `Protective stop ${stopOrderId} is active, but the T7 take-profit order needs SAHI reconciliation: ${error.message}`,
      });
      throw new Error(
        `Position is protected by SAHI stop ${stopOrderId}, but target placement is uncertain. Check SAHI before any retry. ${error.message}`,
      );
    }
  }
  await persist(plan, {
    state: "POSITION_PROTECTED",
    stopOrderId,
    targetOrderId,
    filledQty,
    fillPricePaise: avgPaise,
    positionProduct: product,
    activeStopPaise: stop.trigger,
    effectiveTargetsPaise,
    targetHits: 0,
    highWatermarkPaise: avgPaise,
    positionOpenedAt: Number(plan.positionOpenedAt || Date.now()),
    nextTargetPaise: effectiveTargetsPaise[0] || null,
    entryOrderId: null,
    entryIsReentry: false,
    syncedFromBroker: Boolean(existingBracket.imported),
    message: `${existingBracket.imported ? `Synced existing SAHI position (${filledQty} units at ₹${paiseToRupees(avgPaise).toFixed(2)})` : `Entry fill confirmed (${filledQty} units at ₹${paiseToRupees(avgPaise).toFixed(2)})`}; protective SL-LMT ${stopOrderId} confirmed at ₹${paiseToRupees(stop.trigger).toFixed(2)}.${targetOrderId ? ` SAHI target ${targetOrderId} is active; remaining strategy targets trail the stop.` : finalTargetPaise ? ` Final target ₹${paiseToRupees(finalTargetPaise).toFixed(2)} is software-monitored (no extra short-option margin needed); remaining strategy targets trail the stop.` : " No configured target remains above the fill; protective stop remains active."}`,
  });
}

// SAHI attaches server-side OCO trigger legs (SL/Target) ~14ms after a fill.
// While resting on SAHI's server, /v1/orders reports them with order_type "MKT",
// status "Open", exchange_order_id null, placed_at null, price 0, trigger_price 0.
function isSahiUnplacedOcoLeg(row) {
  return (
    ["MKT", "MARKET"].includes(
      String(row?.order_type || row?.type || "").toUpperCase(),
    ) &&
    normStatus(row) === "OPEN" &&
    row?.exchange_order_id === null &&
    row?.placed_at === null &&
    Number(row?.filled_qty ?? row?.filled_quantity ?? row?.filledQty ?? 0) ===
      0 &&
    Number(row?.price ?? 0) === 0 &&
    Number(row?.trigger_price ?? row?.triggerPrice ?? 0) === 0
  );
}

// Market exits are not protective brackets. Unknown statuses fail closed.
function pendingMarketExits(plan, snapshot) {
  const symbols = new Set(
    [plan.contract?.CE?.symbol, plan.contract?.PE?.symbol, plan.entryOrderSymbol]
      .filter(Boolean)
      .map((s) => String(s).toUpperCase()),
  );
  return snapshot.orders.filter((row) => {
    if (
      !symbols.has(
        String(row.symbol || row.trading_symbol || "").toUpperCase(),
      ) ||
      !["S", "SELL"].includes(
        String(row.txn_type || row.transaction_type || "").toUpperCase(),
      ) ||
      !["MKT", "MARKET"].includes(
        String(row.order_type || row.type || "").toUpperCase(),
      )
    )
      return false;
    if (
      [
        "CANCELLED",
        "CANCELED",
        "REJECTED",
        "EXPIRED",
        "COMPLETE",
        "COMPLETED",
        "FILLED",
        "TRADED",
      ].includes(normStatus(row))
    )
      return false;
    const qty = Number(row.qty ?? row.quantity ?? 0);
    const filled = Number(
      row.filled_qty ?? row.filled_quantity ?? row.filledQty ?? 0,
    );
    if (qty > 0 && filled >= qty) return false;
    if (isSahiUnplacedOcoLeg(row)) return false;
    const triggerPrice = Number(row.trigger_price ?? row.triggerPrice ?? 0);
    const limitPrice = Number(row.price ?? 0);
    if (triggerPrice > 0 || limitPrice > 0) return false;
    return true;
  });
}
async function pauseForMarketExits(plan, snapshot) {
  const exits = pendingMarketExits(plan, snapshot);
  if (!exits.length) {
    if (plan.pendingMarketExitIds?.length) {
      const nextState =
        plan.state === "BROKER_RECONCILIATION_REQUIRED" &&
        !plan.syncConflictOrders?.length
          ? plan.stopOrderId
            ? "POSITION_PROTECTED"
            : "MONITORING"
          : plan.state;
      await persist(plan, {
        pendingMarketExitIds: [],
        state: nextState,
        message:
          "Previously flagged market SELL order(s) are no longer unresolved in SAHI. Monitoring resumed.",
      });
    }
    return false;
  }
  const ids = exits.map((row) => String(row.order_id ?? row.id ?? "unknown"));
  const details = exits.map((row) => {
    const id = String(row.order_id ?? row.id ?? "unknown");
    const status = String(row.status || row.order_status || "UNKNOWN");
    const qty = Number(row.qty ?? row.quantity ?? 0);
    const filled = Number(
      row.filled_qty ?? row.filled_quantity ?? row.filledQty ?? 0,
    );
    const sym = String(row.symbol || row.trading_symbol || "?");
    const type = String(row.order_type || row.type || "MKT");
    const price = Number(row.price || 0);
    const trigger = Number(row.trigger_price ?? row.triggerPrice ?? 0);
    const extra = [
      row.product ? `prod ${row.product}` : "",
      row.validity ? `val ${row.validity}` : "",
      price > 0 ? `price ₹${paiseToRupees(price).toFixed(2)}` : "",
      trigger > 0 ? `trig ₹${paiseToRupees(trigger).toFixed(2)}` : "",
    ]
      .filter(Boolean)
      .join(", ");
    return `${id} (${sym}, ${type}/${status}, ${filled}/${qty} filled${extra ? `, ${extra}` : ""})`;
  });
  await persist(plan, {
    state: "BROKER_RECONCILIATION_REQUIRED",
    pendingMarketExitIds: ids,
    message: `SAHI reports ${ids.length} unresolved market SELL order(s): ${details.join("; ")}. New entries, exits and trailing paused. Existing broker orders left unchanged. Verify actual position and orders in SAHI.`,
  });
  return true;
}

async function syncSelectedBrokerPosition(
  plan,
  snapshot,
  quotes,
  timestamp,
  force = false,
) {
  if (await pauseForMarketExits(plan, snapshot)) return "market-exit-pending";
  if (plan.entryOrderId) {
    if (force) return "tracked";
    return "none";
  }
  if (plan.entrySide && !force) return "none";
  const contracts = new Map([
    [String(plan.contract.CE.symbol).toUpperCase(), "CE"],
    [String(plan.contract.PE.symbol).toUpperCase(), "PE"],
  ]);
  const openPositions = snapshot.positions.filter((row) => {
    const symbol = String(row.symbol || row.trading_symbol || "").toUpperCase();
    return (
      contracts.has(symbol) &&
      Math.abs(Number(row.net_qty ?? row.quantity ?? row.qty ?? 0)) > 0
    );
  });
  if (!openPositions.length) return "none";
  if (openPositions.length !== 1) {
    await persist(plan, {
      state: "BROKER_RECONCILIATION_REQUIRED",
      message:
        "SAHI shows open positions in both legs of the selected contract. No bracket orders were changed; reconcile the two positions before syncing.",
    });
    return "blocked";
  }
  const position = openPositions[0];
  const symbol = String(
    position.symbol || position.trading_symbol || "",
  ).toUpperCase();
  const side = contracts.get(symbol);
  const quantity = Number(
    position.net_qty ?? position.quantity ?? position.qty ?? 0,
  );
  if (plan.entrySide && plan.entrySide !== side) {
    await persist(plan, {
      state: "BROKER_RECONCILIATION_REQUIRED",
      message: `SAHI position is ${side}, while the tracked live plan is ${plan.entrySide}. No orders were changed; reconcile the contract position first.`,
    });
    return "blocked";
  }
  const matchingBuys = snapshot.orders
    .filter(
      (row) =>
        String(row.symbol || row.trading_symbol || "").toUpperCase() ===
          symbol &&
        String(row.txn_type || row.transaction_type || "").toUpperCase() ===
          "B" &&
        Number(row.filled_qty ?? row.filled_quantity ?? row.filledQty ?? 0) > 0,
    )
    .sort(
      (a, b) =>
        Number(b.last_modified_at || b.updated_at || b.created_at || 0) -
        Number(a.last_modified_at || a.updated_at || a.created_at || 0),
    );
  const matchingBuy = matchingBuys[0];
  const fillPricePaise = Number(
    position.net_avg_price ??
      position.average_price ??
      position.avg_price ??
      matchingBuy?.average_price ??
      matchingBuy?.avg_price ??
      matchingBuy?.price ??
      0,
  );
  if (
    !side ||
    quantity < 1 ||
    !Number.isSafeInteger(fillPricePaise) ||
    fillPricePaise <= 0
  ) {
    await persist(plan, {
      state: "BROKER_RECONCILIATION_REQUIRED",
      message:
        "SAHI shows an open selected-contract position, but its side, positive quantity or average fill price could not be confirmed. No broker orders were changed.",
    });
    return "blocked";
  }
  const activeSells = snapshot.orders.filter(
    (row) =>
      String(row.symbol || row.trading_symbol || "").toUpperCase() === symbol &&
      String(row.txn_type || row.transaction_type || "").toUpperCase() ===
        "S" &&
      isActive(row),
  );
  const sahiOcoLegs = activeSells.filter(isSahiUnplacedOcoLeg);
  if (sahiOcoLegs.length) {
    const ocoIds = sahiOcoLegs.map((row) => String(row.order_id ?? row.id ?? ""));
    const ocoMsg = `SAHI has ${sahiOcoLegs.length} resting server-side OCO leg(s) on ${symbol} (${ocoIds.join(", ")}, qty ${quantity}) with hidden trigger/target prices (exchange_order_id: null). Trade Guardian will NOT place duplicate SL/Target orders on top of them (to avoid double-exit). Cancel those OCO legs in SAHI or disable SAHI auto-SL/Target, then click Sync SAHI orders to enable auto-trailing.`;
    await persist(plan, {
      state: "BROKER_RECONCILIATION_REQUIRED",
      pendingMarketExitIds: [],
      syncConflictOrders: sahiOcoLegs.map((row) => ({
        orderId: String(row.order_id ?? row.id ?? ""),
        symbol,
        orderType: "SAHI_OCO_HIDDEN",
        status: String(row.status || row.order_status || "Open"),
        quantity: Number(row.qty ?? row.quantity ?? 0),
        filledQuantity: 0,
        pricePaise: 0,
        triggerPricePaise: 0,
      })),
      message: ocoMsg,
    });
    return "blocked";
  }
  const orderType = (row) =>
    String(row.order_type || row.type || "")
      .toUpperCase()
      .replaceAll("-", "")
      .replaceAll("_", "")
      .replaceAll(" ", "");
  const stops = activeSells.filter(
    (row) =>
      orderType(row).startsWith("SL") ||
      (orderType(row) === "MKT" &&
        Number(row.trigger_price ?? row.triggerPrice ?? 0) > 0),
  );
  const limitSells = activeSells.filter(
    (row) =>
      ["LMT", "LIMIT"].includes(orderType(row)) ||
      (orderType(row) === "MKT" &&
        !(Number(row.trigger_price ?? row.triggerPrice ?? 0) > 0) &&
        Number(row.price ?? 0) > 0),
  );
  const unclassifiedSells = activeSells.filter(
    (row) => !stops.includes(row) && !limitSells.includes(row),
  );
  const trackedStop = stops.find(
    (row) => String(row.order_id) === String(plan.stopOrderId),
  );
  const trackedTarget = limitSells.find(
    (row) => String(row.order_id) === String(plan.targetOrderId),
  );
  const candidateStops = trackedStop ? [trackedStop] : stops;
  const candidateTargets = trackedTarget ? [trackedTarget] : limitSells;
  if (
    stops.length > 1 ||
    limitSells.length > 1 ||
    candidateStops.length > 1 ||
    candidateTargets.length > 1 ||
    unclassifiedSells.length
  ) {
    const describe = (row) => {
      const type = row.order_type || row.type || "UNKNOWN";
      const status = row.status || row.order_status || "UNKNOWN";
      const id = row.order_id ?? row.id ?? "no id";
      const qty = Number(row.qty ?? row.quantity ?? 0);
      const filled = Number(
        row.filled_qty ?? row.filled_quantity ?? row.filledQty ?? 0,
      );
      const price = Number(row.price || 0);
      const trigger = Number(row.trigger_price || row.triggerPrice || 0);
      return `#${id} ${type}/${status} ${filled}/${qty} filled${price ? ` price ₹${paiseToRupees(price).toFixed(2)}` : ""}${trigger ? ` trigger ₹${paiseToRupees(trigger).toFixed(2)}` : ""}`;
    };
    const conflictOrders = activeSells.map((row) => ({
      orderId: String(row.order_id ?? row.id ?? ""),
      symbol,
      orderType: String(row.order_type || row.type || "UNKNOWN"),
      status: String(row.status || row.order_status || "UNKNOWN"),
      quantity: Number(row.qty ?? row.quantity ?? 0),
      filledQuantity: Number(
        row.filled_qty ?? row.filled_quantity ?? row.filledQty ?? 0,
      ),
      pricePaise: Number(row.price || 0),
      triggerPricePaise: Number(row.trigger_price || row.triggerPrice || 0),
    }));
    const reason = `Trailing paused for ${symbol}: ${stops.length} stop(s), ${limitSells.length} limit target(s), ${unclassifiedSells.length} unidentified sell(s). The app cannot verify which exits are linked.`;
    await persist(plan, {
      state: "BROKER_RECONCILIATION_REQUIRED",
      message: `SAHI sync paused: ${reason} No broker orders were changed. Active sells: ${activeSells.map(describe).join("; ") || "none"}. Verify the open quantity and linked exits in SAHI before retrying sync.`,
      syncConflictOrders: conflictOrders,
    });
    return "blocked";
  }
  plan.syncConflictOrders = [];
  plan.entrySide = side;
  plan.breakSide = side === "CE" ? "PE" : "CE";
  plan.entryOrderSymbol = symbol;
  plan.entryOrderId = null;
  plan.entryHistory = plan.latestStrategyHistory
    ? {
        CE: plan.latestStrategyHistory.CE.slice(-15),
        PE: plan.latestStrategyHistory.PE.slice(-15),
      }
    : { CE: [], PE: [] };
  plan.signalTimestamp = timestamp;
  plan.signalKey = `SAHI_SYNC:${symbol}:${timestamp}`;
  plan.lastSignalKey = plan.signalKey;
  plan.brokerEntryOrderIds = matchingBuys
    .map((row) => row.order_id)
    .filter((id) => id != null)
    .map(String);
  const quote = quoteFor(quotes, plan.contract[side].id);
  const currentLtpPaise = quoteLtpPaise(quote);
  await persist(plan, {
    state: "BROKER_POSITION_SYNC",
    message: `SAHI reports an existing ${side} position (${quantity} units). Reading its active stop/target and syncing protection to the strategy.`,
  });
  try {
    await protectFilled(
      plan,
      { filled_qty: quantity, quantity, average_price: fillPricePaise },
      {
        stop: candidateStops[0] || null,
        target: candidateTargets[0] || null,
        imported: true,
      },
      position,
    );
  } catch (error) {
    if (
      !["PROTECTION_FAILED", "TARGET_RECONCILE_REQUIRED"].includes(plan.state)
    ) {
      await persist(plan, {
        state: "PROTECTION_FAILED",
        message: `SAHI position sync could not confirm protective coverage: ${error.message}. Check the open position and active stop in SAHI immediately.`,
      });
    }
    throw error;
  }
  const targets =
    plan.effectiveTargetsPaise || effectiveTargetsFor(plan, fillPricePaise);
  if (Number.isSafeInteger(currentLtpPaise) && currentLtpPaise > 0) {
    await trailStopOnLiveTick(plan, {
      instrument_id: plan.contract[side].id,
      last_trade_price: currentLtpPaise,
      receivedAt: timestamp,
    });
  }
  await persist(plan, {
    nextTargetPaise:
      targets[Number(plan.targetHits || 0)] || targets.at(-1) || null,
    message: `Synced existing SAHI ${side} position (${quantity} units at ₹${paiseToRupees(fillPricePaise).toFixed(2)}). Protective stop ${plan.stopOrderId} and strategy T7 target ${plan.targetOrderId || "not available above fill"} are reconciled; live tick trailing is active.`,
  });
  return "adopted";
}

async function closePosition(plan, position, quote, reason, snapshot) {
  if (
    plan.exitOrderId ||
    plan.pendingMarketExitIds?.length ||
    plan.state !== "POSITION_PROTECTED"
  )
    return;
  snapshot = await getBrokerSnapshot();
  if (await pauseForMarketExits(plan, snapshot)) return;
  const freshPosition = positionFor(snapshot.positions, plan.entryOrderSymbol);
  const qty = Number(freshPosition?.qty);
  if (!Number.isSafeInteger(qty) || qty <= 0 || qty !== Number(position.qty))
    throw new Error(
      "Position changed before exit; reconcile SAHI before submitting another sell.",
    );
  const known = new Set(
    [plan.stopOrderId, plan.targetOrderId].filter(Boolean).map(String),
  );
  if (
    snapshot.orders.some(
      (row) =>
        String(row.symbol || row.trading_symbol || "").toUpperCase() ===
          String(plan.entryOrderSymbol).toUpperCase() &&
        isActive(row) &&
        !known.has(String(row.order_id)),
    )
  )
    throw new Error(
      "Unexpected active broker order; exit blocked for reconciliation.",
    );
  const bid = Number(quote?.best_buys?.[0]?.price || 0);
  const ltp = quoteLtpPaise(quote);
  const tick = Number(plan.config.tickSizePaise);
  const base = bid > 0 ? bid : ltp > 0 ? ltp - tick * 2 : 0;
  if (!(base > 0))
    throw new Error(
      "Exit condition is true, but SAHI returned no usable bid/last price. Protective stop remains active.",
    );
  const limit = rupeesToPaise(sellExitLimitPrice(quote, tick / 100));
  const product = orderProduct(freshPosition, plan.positionProduct);
  for (const siblingId of [plan.targetOrderId, plan.stopOrderId].filter(
    Boolean,
  )) {
    const sibling = snapshot.orders.find(
      (row) => String(row.order_id) === String(siblingId),
    );
    if (sibling && isActive(sibling)) await cancelAndVerify(siblingId);
  }
  await persist(plan, {
    state: "EXIT_SUBMISSION_PENDING",
    exitReason: reason,
    positionProduct: product,
    message: `${reason}; preparing an immediate SAHI exit. No duplicate exit will be sent if the response is uncertain.`,
  });
  const response = await sahiOrders.placeOrder({
    exchange_segment: plan.market === "NIFTY" ? "NFO" : "MCX",
    symbol: plan.entryOrderSymbol,
    txn_type: "S",
    qty,
    order_type: "LMT",
    product,
    validity: "IOC",
    price: limit,
  });
  const ids = Array.isArray(response?.order_ids)
    ? response.order_ids.map(String)
    : response?.order_id
      ? [String(response.order_id)]
      : [];
  if (ids.length !== 1)
    throw new Error(
      "Exit order was not confirmed by SAHI. Reconcile the broker book and open position immediately.",
    );
  const exitOrderId = ids[0];
  await persist(plan, {
    state: "EXIT_PENDING",
    exitOrderId,
    exitReason: reason,
    positionProduct: product,
    stopOrderId: null,
    targetOrderId: null,
    message: `${reason}; SAHI IOC limit exit submitted at ₹${paiseToRupees(limit).toFixed(2)} after cancelling the stop and target siblings.`,
  });
  // Immediately verify IOC outcome instead of leaving a 15-second naked window.
  try {
    const post = await getBrokerSnapshot();
    const postPos = positionFor(post.positions, plan.entryOrderSymbol);
    const remainingQty = Math.abs(Number(postPos?.qty || 0));
    const exitRow = post.orders.find((row) => String(row.order_id) === exitOrderId);
    if (remainingQty === 0) {
      const exitNow = Date.now();
      const exitMeta = recordLiveExitMeta(
        plan,
        Number(exitRow?.avg_price || exitRow?.average_price || limit || 0),
        exitNow,
      );
      await persist(plan, {
        ...exitMeta,
        state: "POSITION_CLOSED",
        lastClosedAtSlot: Math.floor(exitNow / 300000) * 300000,
        fastReentryContext: null,
        stopOrderId: null,
        targetOrderId: null,
        exitOrderId: null,
        entryOrderSymbol: null,
        entrySide: null,
        breakSide: null,
        filledQty: null,
        fillPricePaise: null,
        positionProduct: null,
        activeStopPaise: null,
        effectiveTargetsPaise: null,
        highWatermarkPaise: null,
        targetHits: 0,
        nextTargetPaise: null,
        pendingStopPaise: null,
        entryIsReentry: false,
        syncedFromBroker: false,
        message: `${reason}; IOC limit exit ${exitOrderId} closed the position cleanly.`,
      });
    } else if (exitRow && !isActive(exitRow)) {
      const stop = stopPrices(plan.activeStopPaise, tick);
      const rep = await sahiOrders.placeOrder({
        exchange_segment: plan.market === "NIFTY" ? "NFO" : "MCX",
        symbol: plan.entryOrderSymbol,
        txn_type: "S",
        qty: remainingQty,
        order_type: "SL-LMT",
        product,
        validity: "DAY",
        price: stop.limit,
        trigger_price: stop.trigger,
      });
      const repIds = Array.isArray(rep?.order_ids)
        ? rep.order_ids.map(String)
        : rep?.order_id
          ? [String(rep.order_id)]
          : [];
      if (repIds.length === 1) {
        await persist(plan, {
          state: "POSITION_PROTECTED",
          stopOrderId: repIds[0],
          exitOrderId: null,
          filledQty: remainingQty,
          activeStopPaise: stop.trigger,
          message: `IOC exit ${exitOrderId} left ${remainingQty} unit(s) open; immediately re-protected with SL-LMT ${repIds[0]} at ₹${paiseToRupees(stop.trigger).toFixed(2)}.`,
        });
      }
    }
  } catch (verifyErr) {
    console.error(`${plan.market} immediate IOC verification error: ${verifyErr.message}`);
  }
}

function effectiveTargetsFor(
  plan,
  entryPricePaise = Number(plan.fillPricePaise || plan.triggerPaise),
) {
  const configured =
    plan.config.legs?.[plan.entrySide]?.targetsPaise ||
    plan.config.targetsPaise ||
    [];
  return configured
    .map(Number)
    .filter((value) => Number.isSafeInteger(value) && value > entryPricePaise);
}

async function confirmActiveStop(
  orderId,
  requiredTriggerPaise,
  requiredRemainingQty = null,
) {
  const delays = process.env.NODE_TEST_CONTEXT
    ? [0, 10, 20, 30]
    : [0, 250, 500, 900];
  let lastStop = null;
  let lastTrigger = 0;
  let lastErr = null;
  for (let i = 0; i < delays.length; i += 1) {
    if (delays[i] > 0) await new Promise((resolve) => setTimeout(resolve, delays[i]));
    try {
      const book = extractOrders(await sahiOrders.orders());
      const row = book?.find(
        (item) => String(item.order_id) === String(orderId),
      );
      lastStop = row || null;
      lastErr = null;
      if (row) {
        const trig = Number(row.trigger_price ?? row.triggerPrice ?? 0);
        const filled = Number(row.filled_qty ?? row.filled_quantity ?? 0);
        const qty = Number(row.qty ?? row.quantity ?? 0);
        lastTrigger = trig;
        const qtyOk =
          requiredRemainingQty == null || qty === filled + Number(requiredRemainingQty);
        if (isActive(row) && trig >= Number(requiredTriggerPaise || 0) && qtyOk) {
          return { ok: true, confirmedStop: row, confirmedTriggerPaise: trig, details: "" };
        }
      }
    } catch (err) {
      lastErr = err;
      const transient =
        err?.status === 429 || /rate limit/i.test(String(err?.message || ""));
      if (!transient && i === delays.length - 1) throw err;
    }
  }
  const details = lastStop
    ? `status=${lastStop.status || lastStop.order_status || "?"}, qty=${lastStop.filled_qty ?? 0}/${lastStop.qty ?? 0}, trig=₹${paiseToRupees(lastTrigger).toFixed(2)}${lastStop.rejection_reason ? `, rej=${lastStop.rejection_reason}` : ""}`
    : lastErr
      ? `order check error: ${lastErr.message}`
      : "order not yet visible in SAHI order book";
  return { ok: false, confirmedStop: lastStop, confirmedTriggerPaise: lastTrigger, details };
}

async function modifyStopSafe(
  plan,
  orderId,
  prices,
  qtyOverride = null,
  productOverride = null,
) {
  const baseBody = {
    ...(qtyOverride ? { qty: qtyOverride } : {}),
    price: prices.limit,
    trigger_price: prices.trigger,
  };
  try {
    await sahiOrders.modifyOrder(orderId, {
      order_type: "SL-LMT",
      ...baseBody,
    });
    return String(orderId);
  } catch (err) {
    if (!/not in a modifiable state/i.test(String(err?.message || ""))) throw err;
    const book = extractOrders(await sahiOrders.orders());
    const existing = book?.find((row) => String(row.order_id) === String(orderId));
    if (!existing || !isActive(existing)) {
      const st = existing ? `${existing.status || existing.order_status || "unknown"}` : "missing";
      throw new Error(`Stop order ${orderId} is not modifiable (status: ${st}). Check SAHI order book.`);
    }
    try {
      await sahiOrders.modifyOrder(orderId, baseBody);
      return String(orderId);
    } catch (retryErr) {
      if (!/not in a modifiable state/i.test(String(retryErr?.message || ""))) {
        const details = `${existing.order_type || "?"}/${existing.status || "?"}, exchId=${existing.exchange_order_id ?? "null"}, trig=${existing.trigger_price ?? 0}`;
        throw new Error(`${retryErr.message} (stop ${orderId}: ${details})`);
      }
      // SAHI genuinely refuses PUT modification of this resting SL-LMT stop.
      // Cancel and confirm first (so zero double-order / margin conflict), then
      // immediately place the replacement stop at the new level.
      const symbol = plan.entryOrderSymbol || existing.symbol || existing.trading_symbol;
      const existingQty = Number(existing.qty ?? existing.quantity ?? 0);
      const existingFilled = Number(existing.filled_qty ?? existing.filled_quantity ?? 0);
      const qty = qtyOverride
        ? Number(qtyOverride) - existingFilled
        : Math.max(0, existingQty - existingFilled || Number(plan.filledQty || 0));
      const product = orderProduct(existing, productOverride || plan.positionProduct);
      if (!symbol || !(qty > 0)) {
        throw new Error(`Cannot cancel-and-replace stop ${orderId}: missing symbol or remaining qty.`);
      }
      await cancelAndVerify(orderId);
      const replacement = await sahiOrders.placeOrder({
        exchange_segment: plan.market === "NIFTY" ? "NFO" : "MCX",
        symbol,
        txn_type: "S",
        qty,
        order_type: "SL-LMT",
        product,
        validity: "DAY",
        price: prices.limit,
        trigger_price: prices.trigger,
      });
      const ids = Array.isArray(replacement?.order_ids)
        ? replacement.order_ids.map(String)
        : replacement?.order_id
          ? [String(replacement.order_id)]
          : [];
      if (ids.length !== 1) {
        throw new Error(
          `Cancelled stop ${orderId}, but replacement SL-LMT did not return a single order ID. Protect ${symbol} (${qty}) in SAHI immediately.`,
        );
      }
      plan.stopOrderId = ids[0];
      return ids[0];
    }
  }
}

async function trailStopOnLiveTick(plan, tick) {
  if (
    plan.enabled === false ||
    (plan.date &&
      (!liveArm.status(plan.date).armed || !sahiOrders.status().writeEnabled))
  )
    return;
  if (
    plan.state !== "POSITION_PROTECTED" ||
    String(tick.instrument_id) !== String(plan.contract[plan.entrySide]?.id)
  )
    return;
  const ltp = quoteLtpPaise(tick);
  if (!Number.isSafeInteger(ltp) || ltp <= 0) return;
  const targets = Array.isArray(plan.effectiveTargetsPaise)
    ? plan.effectiveTargetsPaise
    : effectiveTargetsFor(plan);
  const milestones = targets.slice(0, -1);
  const previousHighWatermarkPaise = Number(
    plan.highWatermarkPaise || plan.fillPricePaise,
  );
  const highWatermarkPaise = Math.max(previousHighWatermarkPaise, ltp);
  const targetHits = Math.max(
    Number(plan.targetHits || 0),
    milestones.filter((value) => highWatermarkPaise >= value).length,
  );
  const nextStop = Number(plan.activeStopPaise || plan.plannedStopPaise);
  const baseSnapped = strategyEngine.targetTrailStop(
    nextStop,
    Number(plan.fillPricePaise),
    targets,
    targetHits,
    plan.config.firstTargetProtectPct,
    plan.config.tickSizePaise,
  );
  const withMidStep = midStepTrailEnabled()
    ? Math.max(
        baseSnapped,
        midStepTrailStop(
          baseSnapped,
          highWatermarkPaise,
          targets,
          plan.config.tickSizePaise,
        ),
      )
    : baseSnapped;
  const withGiveback = profitGivebackEnabled()
    ? Math.max(
        withMidStep,
        profitGivebackTrailStop(
          withMidStep,
          Number(plan.fillPricePaise),
          highWatermarkPaise,
          plan.config.tickSizePaise,
        ),
      )
    : withMidStep;
  const snapped = Math.max(
    withGiveback,
    deadTradeTightenStop(plan, ltp, Date.now()),
  );
  const higherStop = snapped > Number(plan.activeStopPaise || 0);
  const canModify = Date.now() - Number(plan.lastStopModifyAt || 0) >= 1000;
  if (higherStop && snapped < ltp && canModify && plan.stopOrderId) {
    const prices = stopPrices(snapped, plan.config.tickSizePaise);
    await persist(plan, {
      state: "STOP_MODIFICATION_PENDING",
      pendingStopPaise: prices.trigger,
      targetHits,
      highWatermarkPaise,
      message: `Live tick trail is advancing the SAHI stop to ₹${paiseToRupees(prices.trigger).toFixed(2)}.`,
    });
    const updatedStopId = await modifyStopSafe(plan, plan.stopOrderId, prices);
    plan.stopOrderId = updatedStopId;
    const confirm = await confirmActiveStop(updatedStopId, prices.trigger);
    if (!confirm.ok)
      throw new Error(`SAHI did not confirm the tick-trailed protective stop ${updatedStopId} (${confirm.details}).`);
    const confirmedTriggerPaise = confirm.confirmedTriggerPaise;
    await persist(plan, {
      state: "POSITION_PROTECTED",
      pendingStopPaise: null,
      targetHits,
      highWatermarkPaise,
      activeStopPaise: confirmedTriggerPaise,
      lastStopModifyAt: Date.now(),
      nextTargetPaise: targets[targetHits] || targets.at(-1) || null,
      message: `Live tick trail: high ₹${paiseToRupees(highWatermarkPaise).toFixed(2)}, stop ₹${paiseToRupees(confirmedTriggerPaise).toFixed(2)}; final target remains ₹${paiseToRupees(targets.at(-1) || 0).toFixed(2)}.`,
    });
    return;
  }
  plan.highWatermarkPaise = highWatermarkPaise;
  const targetChanged = targetHits !== Number(plan.targetHits || 0);
  const statePersistDue =
    Date.now() - Number(plan.lastTrailStatePersistAt || 0) >= 1000;
  if (
    targetChanged ||
    (highWatermarkPaise > previousHighWatermarkPaise && statePersistDue)
  ) {
    const now = Date.now();
    await persist(plan, {
      state: "POSITION_PROTECTED",
      targetHits,
      highWatermarkPaise,
      lastTrailStatePersistAt: now,
      nextTargetPaise: targets[targetHits] || targets.at(-1) || null,
      message: targetChanged
        ? `Live tick reached milestone ${targetHits}; protective stop ₹${paiseToRupees(Number(plan.activeStopPaise || 0)).toFixed(2)}, final target remains ₹${paiseToRupees(targets.at(-1) || 0).toFixed(2)}.`
        : "V1 protective stop unchanged. Waiting for the next effective target.",
    });
  }
}

function latestUnresolvedSignal(events, now) {
  const ready = events.filter((event) => event.type === "ENTRY_ORDER_READY");
  if (ready.length) {
    const event = ready.at(-1);
    const next = events
      .slice(events.lastIndexOf(event) + 1)
      .find((item) =>
        [
          "ENTRY",
          "SIGNAL_INVALIDATED",
          "ENTRY_SKIPPED",
          "ENTRY_BLOCKED",
          "REENTRY_LEVEL_WAIT",
        ].includes(item.type),
      );
    if (
      !next ||
      (next.type === "ENTRY" && Number(event.timestamp) + 300000 >= now - 45000)
    )
      return event;
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!["SIGNAL", "REENTRY_SIGNAL"].includes(event.type)) continue;
    const next = events
      .slice(index + 1)
      .find((item) =>
        [
          "ENTRY",
          "SIGNAL_INVALIDATED",
          "ENTRY_SKIPPED",
          "ENTRY_BLOCKED",
        ].includes(item.type),
      );
    const reentryWait = events
      .slice(index + 1)
      .some((item) =>
        ["REENTRY_LEVEL_WAIT", "REENTRY_RETEST_CONFIRMED"].includes(item.type),
      );
    if (!next && event.orderReady !== false && !reentryWait) return event;
    // runBacktest can simulate an entry on the newest completed candle before
    // the live worker's next poll. That ENTRY is only a candle replay result,
    // not a confirmed SAHI order. Give the originating signal one fresh-bar
    // window so the broker executor can submit its SL-LMT trigger instead.
    if (next?.type === "ENTRY" && event.orderReady !== false && !reentryWait) {
      const exitedAfterReplayEntry = events
        .slice(events.indexOf(next) + 1)
        .some((item) => item.type === "EXIT");
      const stillFresh =
        Number(next.timestamp) + 5 * 60 * 1000 >= Number(now) - 45_000;
      if (!exitedAfterReplayEntry && stillFresh) return event;
    }
  }
  return null;
}

function confirmedBracket(plan, snapshot) {
  const symbol = plan.entryOrderSymbol;
  const qty = Number(plan.filledQty);
  if (
    !symbol ||
    !plan.stopOrderId ||
    !plan.targetOrderId ||
    !(qty > 0) ||
    plan.entryOrderId ||
    plan.exitOrderId ||
    plan.pendingStopPaise
  )
    return false;
  const matches = (row) => (row.symbol || row.trading_symbol) === symbol;
  const positions = snapshot.positions.filter(matches);
  if (positions.length !== 1 || positionFor(positions, symbol)?.qty !== qty)
    return false;
  const active = snapshot.orders.filter((row) => matches(row) && isActive(row));
  if (
    active.length !== 2 ||
    !active.every(
      (row) =>
        row.txn_type === "S" &&
        normStatus(row) === "OPEN" &&
        row.product === positions[0].product &&
        Number(row.qty) === qty &&
        Number(row.filled_qty) === 0,
    )
  )
    return false;
  const stop = active.find(
    (row) => String(row.order_id) === String(plan.stopOrderId),
  );
  const target = active.find(
    (row) => String(row.order_id) === String(plan.targetOrderId),
  );
  const final = plan.effectiveTargetsPaise?.at(-1);
  return (
    stop?.order_type === "SL-LMT" &&
    Number(stop.trigger_price) >= Number(plan.activeStopPaise) &&
    target?.order_type === "LMT" &&
    final > plan.fillPricePaise &&
    Number(target.price) === targetLimitPaise(final, plan.config.tickSizePaise)
  );
}

const activity = new WeakMap();
const tracking = new WeakMap();
const fmtRs = (paise) =>
  Number.isFinite(Number(paise)) && Number(paise) > 0
    ? `₹${(Number(paise) / 100).toFixed(2)}`
    : "—";
function legLevelsFor(plan, side) {
  const leg = plan.config?.legs?.[side] || plan.config || {};
  const lowPaise = Number(leg.lowPaise ?? plan.config?.lowPaise ?? 0);
  const highPaise = Number(leg.highPaise ?? plan.config?.highPaise ?? 0);
  const targetsPaise = (leg.targetsPaise || plan.config?.targetsPaise || [])
    .filter((value) => value != null && Number.isFinite(Number(value)))
    .map(Number);
  const minBreak = Number(strategyEngine.DEFAULTS.minimumBreakBelowLowPaise);
  const recovery = Number(
    plan.config?.oppositeRecoveryPaise ??
      strategyEngine.DEFAULTS.oppositeRecoveryPaise,
  );
  return {
    lowPaise,
    highPaise,
    breakTriggerPaise: lowPaise - minBreak,
    recoveryPaise: lowPaise + recovery,
    targetsPaise,
  };
}
function targetLabelFor(plan, side, pricePaise) {
  const configured = legLevelsFor(plan, side).targetsPaise;
  const idx = configured.findIndex((value) => value === Number(pricePaise));
  return idx >= 0 ? `T${idx + 1}` : "Target";
}
function computeNextMove(plan, snap, session, now) {
  if (
    /RECONCIL|PROTECTION_FAILED|WRITE_DISABLED|EXECUTION_ERROR|STOP_MODIFICATION_PENDING|EXIT_SUBMISSION_PENDING/.test(
      plan.state || "",
    ) ||
    plan.pendingMarketExitIds?.length
  ) {
    return {
      mode: "PAUSED",
      nextMove: plan.message || `Paused in ${plan.state}. Check SAHI orders.`,
    };
  }
  if (strategyEngine.isReentryCutoffReached(plan.market, now)) {
    return {
      mode: "CUTOFF",
      nextMove:
        "3:15 pm IST re-entry cutoff reached. No new entries will be sent; existing positions remain protected.",
    };
  }
  if (plan.entryOrderId) {
    const side = plan.entrySide || "CE";
    const other = side === "CE" ? "PE" : "CE";
    const otherRec = legLevelsFor(plan, other).recoveryPaise;
    const entryLow = legLevelsFor(plan, side).lowPaise;
    return {
      mode: "ENTRY_PENDING",
      nextMove: `Pending BUY SL-LMT (${plan.entryOrderId}) for ${side} at trigger ${fmtRs(plan.triggerPaise)} (limit ${fmtRs(plan.limitPaise)}). Cancels if ${other} reaches ${fmtRs(otherRec)} or ${side} drops to ${fmtRs(entryLow)}.`,
    };
  }
  if (plan.state === "POSITION_PROTECTED" && plan.entrySide) {
    const side = plan.entrySide;
    const other = side === "CE" ? "PE" : "CE";
    const otherRec = legLevelsFor(plan, other).recoveryPaise;
    const activeLtp = snap[side.toLowerCase()].ltpPaise;
    const base = `Holding ${side} (${plan.filledQty || 0} @ ${fmtRs(plan.fillPricePaise)}, SL ${fmtRs(plan.activeStopPaise)}).`;
    if (snap.nextTargetPaise) {
      const label = targetLabelFor(plan, side, snap.nextTargetPaise);
      const dist =
        activeLtp > 0
          ? `${fmtRs(Math.max(0, snap.nextTargetPaise - activeLtp))} away`
          : "waiting for LTP";
      const trailPart =
        snap.nextTrailStopPaise &&
        snap.nextTrailStopPaise > Number(plan.activeStopPaise || 0)
          ? ` → trail SL up to ${fmtRs(snap.nextTrailStopPaise)}`
          : " (final take-profit)";
      return {
        mode: "IN_POSITION",
        nextMove: `${base} Next: ${label} ${fmtRs(snap.nextTargetPaise)} (${dist})${trailPart}. Exits if ${other} ≥ ${fmtRs(otherRec)}.`,
      };
    }
    return {
      mode: "IN_POSITION",
      nextMove: `${base} No targets left above fill; holding under protective stop. Exits if ${other} ≥ ${fmtRs(otherRec)}.`,
    };
  }
  const ceLtp = snap.ce.ltpPaise;
  const peLtp = snap.pe.ltpPaise;
  if (
    session?.reentryEligible ||
    session?.pending?.isReentry ||
    session?.position ||
    plan.lastClosedAtSlot
  ) {
    if (session?.cooldownUntilTimestamp && now < session.cooldownUntilTimestamp) {
      const until = new Date(session.cooldownUntilTimestamp).toLocaleTimeString(
        "en-IN",
        { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" },
      );
      return {
        mode: "REENTRY_WATCH",
        nextMove: `Loss cooldown active until ${until} IST. Re-entry scan resumes automatically after cooldown.`,
      };
    }
    if (session?.pending?.waitingForHighRetest) {
      const side = session.pending.entrySide;
      const high = legLevelsFor(plan, side).highPaise;
      const filterText = plan.config?.reentryCandleFilter
        ? " or strong green + volume candle"
        : "";
      return {
        mode: "REENTRY_WATCH",
        nextMove: `${side} re-entry awaiting High retest (${fmtRs(high)})${filterText} to stage at the next target rung (through T7).`,
      };
    }
    if (session?.pending) {
      const side = session.pending.entrySide;
      const other = session.pending.breakSide;
      const sideSnap = side === "CE" ? snap.ce : snap.pe;
      const sideLevels = legLevelsFor(plan, side);
      const otherRec = legLevelsFor(plan, other).recoveryPaise;
      const liveBelowHigh =
        sideSnap?.ltpPaise > 0 &&
        sideLevels.highPaise > 0 &&
        sideSnap.ltpPaise < sideLevels.highPaise &&
        session.pending.triggerPaise > sideLevels.highPaise;
      if (liveBelowHigh) {
        const highTrigger = sideLevels.highPaise;
        const highLimit = highTrigger + Number(plan.config?.stopLimitOffsetPaise || 50);
        return {
          mode: "REENTRY_WATCH",
          effectivePendingTriggerPaise: highTrigger,
          effectivePendingLimitPaise: highLimit,
          nextMove: `${side} dropped below High (${fmtRs(sideSnap.ltpPaise)} < ${fmtRs(highTrigger)}). Re-entry resets to High ${fmtRs(highTrigger)} (limit ${fmtRs(highLimit)}) while ${other} stays below ${fmtRs(otherRec)}.`,
        };
      }
      const trigger = session.pending.triggerPaise;
      const label =
        trigger <= sideLevels.highPaise
          ? "High"
          : targetLabelFor(plan, side, trigger);
      return {
        mode: "REENTRY_WATCH",
        nextMove: `${side} re-entry staged at ${label} ${fmtRs(trigger)} (limit ${fmtRs(session.pending.limitPaise)}). Waiting for ${side} to reach ${fmtRs(trigger)} while ${other} stays below ${fmtRs(otherRec)}.`,
      };
    }
    if (session?.position) {
      const ghostQuotes = {
        data: {
          [plan.contract.CE.id]: {
            last_trade_price: snap.ce.ltpPaise,
            last_trade_time: snap.ce.lastTradeTime,
          },
          [plan.contract.PE.id]: {
            last_trade_price: snap.pe.ltpPaise,
            last_trade_time: snap.pe.lastTradeTime,
          },
        },
      };
      const nextLive = liveReentrySignal(
        plan,
        plan.contract,
        ghostQuotes,
        plan.latestStrategyHistory || { CE: [], PE: [] },
        now,
      );
      if (nextLive) {
        const label =
          nextLive.triggerPaise <= legLevelsFor(plan, nextLive.entrySide).highPaise
            ? "High"
            : targetLabelFor(plan, nextLive.entrySide, nextLive.triggerPaise);
        const otherRec = legLevelsFor(plan, nextLive.breakSide).recoveryPaise;
        return {
          mode: "REENTRY_WATCH",
          nextMove: `SAHI is flat (replay still tracks an older trade). Live re-entry watch (T1–T7): pre-arming ${nextLive.entrySide} at ${label} ${fmtRs(nextLive.triggerPaise)} (limit ${fmtRs(nextLive.triggerPaise + Number(plan.config?.stopLimitOffsetPaise || 50))}) while ${nextLive.breakSide} stays below ${fmtRs(otherRec)}.`,
        };
      }
      if (plan.reentryPauseReason) {
        return {
          mode: "REENTRY_WATCH",
          nextMove: plan.reentryPauseReason,
        };
      }
      return {
        mode: "REENTRY_WATCH",
        nextMove:
          "SAHI is flat (replay still tracks an older trade). Live re-entry watch active (T1–T7); waiting for fresh quotes and a configured rung above current LTP.",
      };
    }
    return {
      mode: "REENTRY_WATCH",
      nextMove: `Re-entry scan active (T1–T7). Waiting for CE < ${fmtRs(snap.ce.breakTriggerPaise)} (now ${fmtRs(ceLtp)}) or PE < ${fmtRs(snap.pe.breakTriggerPaise)} (now ${fmtRs(peLtp)}) and opposite-leg confirmation.`,
    };
  }
  return {
    mode: "FIRST_ENTRY_WATCH",
    nextMove: `First-entry live scan: waiting for CE < ${fmtRs(snap.ce.breakTriggerPaise)} (now ${fmtRs(ceLtp)}) or PE < ${fmtRs(snap.pe.breakTriggerPaise)} (now ${fmtRs(peLtp)}) with fresh quotes. Enters opposite leg at High (or LTP + ₹5 if above High).`,
  };
}
function buildLiveTracking(plan, quotes, session = null, now = Date.now()) {
  const prev = tracking.get(plan);
  const legSnap = (side) => {
    const id = plan.contract[side].id;
    const q = quoteFor(quotes, id);
    const ltpPaise = quoteLtpPaise(q);
    const lastTradeTime = Number(q?.last_trade_time || 0) || null;
    const age = lastTradeTime ? now - lastTradeTime : Infinity;
    const fresh = ltpPaise > 0 && age >= 0 && age <= 10000;
    return {
      symbol: plan.contract[side].symbol,
      ltpPaise: ltpPaise > 0 ? ltpPaise : 0,
      lastTradeTime,
      fresh,
      ...legLevelsFor(plan, side),
    };
  };
  const activeSide = plan.entrySide || session?.pending?.entrySide || null;
  const breakSide = plan.breakSide || session?.pending?.breakSide || null;
  const targets =
    Array.isArray(plan.effectiveTargetsPaise) && plan.effectiveTargetsPaise.length
      ? plan.effectiveTargetsPaise
      : activeSide
        ? legLevelsFor(plan, activeSide).targetsPaise.filter(
            (value) =>
              value > Number(plan.fillPricePaise || plan.triggerPaise || 0),
          )
        : [];
  const targetHits = Number(plan.targetHits || 0);
  const nextTargetPaise =
    plan.nextTargetPaise || targets[targetHits] || targets.at(-1) || null;
  const nextTrailStopPaise =
    plan.state === "POSITION_PROTECTED" &&
    plan.fillPricePaise &&
    targetHits < targets.length - 1
      ? strategyEngine.targetTrailStop(
          Number(plan.activeStopPaise || 0),
          Number(plan.fillPricePaise),
          targets,
          targetHits + 1,
          plan.config?.firstTargetProtectPct,
          plan.config?.tickSizePaise || 5,
        )
      : null;
  const snap = {
    updatedAt: now,
    ce: legSnap("CE"),
    pe: legSnap("PE"),
    activeSide,
    breakSide,
    pendingTriggerPaise:
      plan.entryOrderId && plan.triggerPaise
        ? Number(plan.triggerPaise)
        : session?.pending?.triggerPaise || null,
    pendingLimitPaise:
      plan.entryOrderId && plan.limitPaise
        ? Number(plan.limitPaise)
        : session?.pending?.limitPaise || null,
    pendingWaitingForRetest: Boolean(session?.pending?.waitingForHighRetest),
    fillPricePaise: plan.fillPricePaise ? Number(plan.fillPricePaise) : null,
    filledQty: plan.filledQty ? Number(plan.filledQty) : null,
    activeStopPaise: plan.activeStopPaise ? Number(plan.activeStopPaise) : null,
    highWatermarkPaise: plan.highWatermarkPaise
      ? Number(plan.highWatermarkPaise)
      : null,
    targetHits,
    effectiveTargetsPaise: targets,
    nextTargetPaise,
    nextTrailStopPaise,
    sessionReentryEligible: Boolean(session?.reentryEligible),
    sessionCooldownUntil: Number(session?.cooldownUntilTimestamp || 0) || null,
    sessionPending: session?.pending
      ? {
          entrySide: session.pending.entrySide,
          breakSide: session.pending.breakSide,
          triggerPaise: session.pending.triggerPaise,
          limitPaise: session.pending.limitPaise,
          waitingForHighRetest: Boolean(session.pending.waitingForHighRetest),
          isReentry: Boolean(session.pending.isReentry),
        }
      : null,
    sessionPosition: Boolean(session?.position),
    midRangeScore: plan.lastMidRangeScore || null,
    mode: prev?.mode || "FIRST_ENTRY_WATCH",
    nextMove: "",
  };
  const move = computeNextMove(plan, snap, session, now);
  snap.mode = move.mode;
  snap.nextMove = move.nextMove;
  if (!plan.entryOrderId && move.effectivePendingTriggerPaise) {
    snap.pendingTriggerPaise = move.effectivePendingTriggerPaise;
    snap.pendingLimitPaise = move.effectivePendingLimitPaise;
  }
  tracking.set(plan, snap);
  return snap;
}
function updateTickTracking(plan, tick) {
  const prev = tracking.get(plan);
  if (!prev) return;
  const side =
    String(tick.instrument_id) === String(plan.contract?.CE?.id)
      ? "ce"
      : String(tick.instrument_id) === String(plan.contract?.PE?.id)
        ? "pe"
        : null;
  if (!side) return;
  const price = quoteLtpPaise(tick);
  if (!(price > 0)) return;
  const now = Date.now();
  const stamp = Number(tick.last_trade_time || now);
  prev[side] = {
    ...prev[side],
    ltpPaise: price,
    lastTradeTime: stamp,
    fresh: now >= stamp && now - stamp <= 10000,
  };
  prev.updatedAt = now;
  prev.activeSide = plan.entrySide || prev.sessionPending?.entrySide || null;
  prev.breakSide = plan.breakSide || prev.sessionPending?.breakSide || null;
  prev.activeStopPaise = plan.activeStopPaise
    ? Number(plan.activeStopPaise)
    : prev.activeStopPaise;
  prev.highWatermarkPaise = plan.highWatermarkPaise
    ? Number(plan.highWatermarkPaise)
    : prev.highWatermarkPaise;
  prev.targetHits = Number(plan.targetHits || 0);
  if (
    plan.state === "POSITION_PROTECTED" &&
    Array.isArray(plan.effectiveTargetsPaise)
  ) {
    prev.effectiveTargetsPaise = plan.effectiveTargetsPaise;
    prev.nextTargetPaise =
      plan.nextTargetPaise ||
      plan.effectiveTargetsPaise[prev.targetHits] ||
      plan.effectiveTargetsPaise.at(-1) ||
      null;
    prev.nextTrailStopPaise =
      plan.fillPricePaise &&
      prev.targetHits < plan.effectiveTargetsPaise.length - 1
        ? strategyEngine.targetTrailStop(
            Number(plan.activeStopPaise || 0),
            Number(plan.fillPricePaise),
            plan.effectiveTargetsPaise,
            prev.targetHits + 1,
            plan.config?.firstTargetProtectPct,
            plan.config?.tickSizePaise || 5,
          )
        : null;
  }
  const fakeSession = {
    reentryEligible: prev.sessionReentryEligible,
    cooldownUntilTimestamp: prev.sessionCooldownUntil,
    pending: prev.sessionPending,
    position: prev.sessionPosition ? {} : null,
  };
  const move = computeNextMove(plan, prev, fakeSession, now);
  prev.mode = move.mode;
  prev.nextMove = move.nextMove;
}
function recordCheck(plan, kind, message) {
  const rows = activity.get(plan) || [];
  rows.unshift({ at: Date.now(), kind, message });
  activity.set(plan, rows.slice(0, 60));
}
function reentryCheck(plan, session, signal, now, hasBars) {
  if (plan.entryOrderId)
    return (
      "Broker entry ID " + plan.entryOrderId + " · check SAHI order status"
    );
  if (
    /RECONCIL|PENDING|PROTECTION_FAILED|POSITION_PROTECTED|WRITE_DISABLED|SIGNAL_CANCELLED/.test(
      plan.state,
    )
  )
    return plan.message || plan.state;
  if (plan.stopOrderId || plan.targetOrderId || plan.exitOrderId)
    return "Broker exit order still tracked";
  if (strategyEngine.isReentryCutoffReached("NIFTY", now))
    return "3:15 pm IST re-entry cutoff reached";
  if (!session) return "Waiting for paired completed candles";
  if (signal && keyFor(signal) === plan.lastSignalKey)
    return "Signal already reserved or submitted. Check broker history";
  if (session.position)
    return "V1 replay has an open trade. Re-entry waits for its exit. Verify the actual SAHI position separately";
  if (!session.reentryEligible && !session.pending?.isReentry)
    return "No V1 re-entry watch active · " + session.state;
  if (!session.pending) {
    const gate = strategyEngine.canStartNewEntry(
      session,
      Math.floor(now / 300000) * 300000,
    );
    if (!gate.ok) return "V1 guard · " + gate.reason;
  }
  if (signal?.isReentry)
    return "V1 signal available · broker submission unconfirmed";
  if (!hasBars)
    return "Current CE/PE candle pair unavailable for intrabar checks";
  if (session.pending?.waitingForHighRetest)
    return "Waiting for High retest or strong green continuation";
  if (session.pending)
    return (
      "Waiting for entry confirmation · " +
      session.pending.entrySide +
      " ₹" +
      (session.pending.triggerPaise / 100).toFixed(2)
    );
  return "Scanning both legs · no ready V1 re-entry on the last completed candle";
}

async function pollPlan(plan, check) {
  if (
    !liveArm.status(mongoStore.todayIST()).armed ||
    plan.date !== mongoStore.todayIST() ||
    !plan.enabled
  )
    return;
  if (!sahiOrders.status().writeEnabled) {
    await persist(plan, {
      state: "WRITE_DISABLED",
      message:
        "SAHI_LIVE_ORDERS_ENABLED is false; monitoring remains read-only.",
    });
    return;
  }
  const now = Date.now();
  const from = Date.parse(`${plan.date}T00:00:00+05:30`);
  const to = now;
  const ids = [plan.contract.CE.id, plan.contract.PE.id];
  const [ce, pe, quotes, snapshot] = await Promise.all([
    marketData.candles({ instrumentId: ids[0], size: "5m", from, to, oi: true }),
    marketData.candles({ instrumentId: ids[1], size: "5m", from, to, oi: true }),
    marketData.quotes(ids),
    getBrokerSnapshot(),
  ]);
  const complete = (rows) =>
    (rows.candles || []).filter(
      (row) => Array.isArray(row) && Number(row[0]) + 300000 <= now,
    );
  const ceRows = complete(ce);
  const peRows = complete(pe);
  const paired = ceRows.length && peRows.length;
  const closes = new Map(peRows.map((row) => [Number(row[0]), row]));
  const last = ceRows.filter((row) => closes.has(Number(row[0]))).at(-1);
  const prices = ids.map((id) => {
    const q = quoteFor(quotes, id);
    const price = quoteLtpPaise(q);
    const age = Date.now() - Number(q?.last_trade_time);
    return price > 0
      ? "₹" +
          (price / 100).toFixed(2) +
          (age >= 0 && age <= 10000 ? "" : " (freshness unverified)")
      : "unavailable";
  });
  check.message =
    plan.contract.CE.symbol +
    " " +
    prices[0] +
    " · " +
    plan.contract.PE.symbol +
    " " +
    prices[1] +
    (last
      ? " · Last paired close " +
        new Date(Number(last[0]) + 300000).toLocaleTimeString("en-IN", {
          timeZone: "Asia/Kolkata",
          hour: "2-digit",
          minute: "2-digit",
        }) +
        " IST"
      : " · No paired closed candle");
  const result = paired
    ? runBacktest({
        date: plan.date,
        config: plan.config,
        ceCandles: ceRows,
        peCandles: peRows,
        source: "SAHI_LIVE",
        includeRuntime: true,
      })
    : { events: [], runtime: null };
  const session = result.runtime?.session;
  if (last && session?.reentryEligible) {
    const pairedBars = { CE: last, PE: closes.get(Number(last[0])) };
    for (const side of ["CE", "PE"]) {
      const high = Number(pairedBars[side][2]);
      const threshold =
        session.levels[side].lowPaise - session.minimumBreakBelowLowPaise;
      check.message +=
        " · " +
        side +
        " wick high ₹" +
        (high / 100).toFixed(2) +
        (high < threshold ? " below " : " must be below ") +
        "₹" +
        (threshold / 100).toFixed(2);
    }
    if (session.pending)
      check.message +=
        " · " +
        session.pending.entrySide +
        (session.pending.waitingForHighRetest
          ? " awaiting High retest or strong green continuation"
          : " re-entry level ₹" +
            (session.pending.triggerPaise / 100).toFixed(2));
  }
  if (!paired && !plan.latestStrategyHistory)
    plan.latestStrategyHistory = { CE: [], PE: [] };
  plan.latestStrategyHistory =
    result.runtime?.history || plan.latestStrategyHistory;
  const events = result.events || [];
  const recentSignal = latestUnresolvedSignal(events, now);
  buildLiveTracking(plan, quotes, session, now);
  check.reentry = () =>
    reentryCheck(
      plan,
      session,
      recentSignal,
      now,
      plan.fastReentryContext?.slot === Math.floor(now / 300000) * 300000,
    );
  firstEntryQuotes.delete(plan);
  const syncResult = await syncSelectedBrokerPosition(
    plan,
    snapshot,
    quotes,
    now,
  );
  if (["blocked", "market-exit-pending", "adopted"].includes(syncResult))
    return;
  if (plan.pendingMarketExitIds?.length) return;
  const currentPosition = positionFor(
    snapshot.positions,
    plan.entryOrderSymbol ||
      (plan.entrySide ? plan.contract[plan.entrySide].symbol : ""),
  );
  const currentSlot = Math.floor(now / 300000) * 300000;
  const partialCe = partialCandle(
    ce,
    quoteFor(quotes, ids[0]),
    currentSlot,
    ids[0],
  );
  const partialPe = partialCandle(
    pe,
    quoteFor(quotes, ids[1]),
    currentSlot,
    ids[1],
  );
  const source = (bar) =>
    !bar
      ? "waiting for candle or continuous ticks"
      : bar.observedAt
        ? "live ticks (no volume)"
        : "SAHI candle";
  check.message +=
    " · Forming CE: " + source(partialCe) + " · PE: " + source(partialPe);
  plan.fastReentryContext =
    result.runtime && partialCe && partialPe
      ? {
          runtime: result.runtime,
          bars: { CE: partialCe, PE: partialPe },
          quotes,
          slot: currentSlot,
          refreshedAt: Date.now(),
        }
      : null;

  if (plan.entryOrderId) {
    if (
      [
        "PROTECTION_SUBMISSION_PENDING",
        "PROTECTION_FAILED",
        "BROKER_RECONCILIATION_REQUIRED",
      ].includes(plan.state)
    )
      return;
    const order = snapshot.orders.find(
      (row) => String(row.order_id) === String(plan.entryOrderId),
    );
    const signalIndex = events.findIndex(
      (event) => keyFor(event) === plan.signalKey,
    );
    const cancellation =
      signalIndex >= 0 &&
      events
        .slice(signalIndex + 1)
        .find((event) =>
          [
            "SIGNAL_INVALIDATED",
            "ENTRY_SKIPPED",
            "ENTRY_BLOCKED",
            "REENTRY_LEVEL_WAIT",
          ].includes(event.type),
        );
    const breakQuote = quoteFor(quotes, plan.contract[plan.breakSide].id);
    const breakLtp = quoteLtpPaise(breakQuote);
    const breakLow = Number(
      plan.config.legs?.[plan.breakSide]?.lowPaise ?? plan.config.lowPaise,
    );
    const recoveryPaise = Number(
      plan.config.oppositeRecoveryPaise ??
        strategyEngine.DEFAULTS.oppositeRecoveryPaise,
    );
    const quoteInvalidated = breakLtp > 0 && breakLtp >= breakLow + recoveryPaise;
    const entryQuote = quoteFor(quotes, plan.contract[plan.entrySide].id);
    const entryLtp = quoteLtpPaise(entryQuote);
    const entryLow = Number(
      plan.config.legs?.[plan.entrySide]?.lowPaise ?? plan.config.lowPaise,
    );
    const entryHigh = Number(
      plan.config.legs?.[plan.entrySide]?.highPaise ?? plan.config.highPaise,
    );
    const entryLegAtOrBelowLow = entryLtp > 0 && entryLtp <= entryLow;
    const reentryCutoff =
      Boolean(plan.entryIsReentry) &&
      strategyEngine.isReentryCutoffReached(plan.market, now);
    const partialFill = Number(
      order?.filled_qty ?? order?.filled_quantity ?? order?.filledQty ?? 0,
    );
    const entryTargetsPaise =
      plan.config.legs?.[plan.entrySide]?.targetsPaise ||
      plan.config.targetsPaise ||
      [];
    const canEvaluateEntryAdjustment =
      Boolean(order && isActive(order)) &&
      partialFill === 0 &&
      !cancellation &&
      !quoteInvalidated &&
      !entryLegAtOrBelowLow &&
      !reentryCutoff &&
      Number(plan.triggerPaise || 0) > entryHigh &&
      entryLtp > 0;
    const minBreak = Number(strategyEngine.DEFAULTS.minimumBreakBelowLowPaise);
    const formingEntryBarForTrail =
      canEvaluateEntryAdjustment && midRangeEnabled() && pendingEntryTrailEnabled()
        ? liveStreams.formingCandle(
            plan.contract[plan.entrySide].id,
            Math.floor(now / 300000) * 300000,
          )
        : null;
    const trailDecision = canEvaluateEntryAdjustment
      ? evaluatePendingEntryTrailDown({
          entryLtp,
          entryHigh,
          entryLow,
          pendingTriggerPaise: plan.triggerPaise,
          targetsPaise: entryTargetsPaise,
          tickSizePaise: Number(plan.config.tickSizePaise || 5),
          breakLtp,
          breakLow,
          minimumBreakPaise: minBreak,
          midRangeEnabled: midRangeEnabled() && pendingEntryTrailEnabled(),
          midRangeArgs:
            midRangeEnabled() && pendingEntryTrailEnabled()
              ? {
                  entryBars: plan.latestStrategyHistory?.[plan.entrySide] || [],
                  breakBars: plan.latestStrategyHistory?.[plan.breakSide] || [],
                  entryQuote,
                  breakQuote,
                  entryLtp,
                  breakLtp,
                  entryHighPaise: entryHigh,
                  breakLowPaise: breakLow,
                  minimumBreakPaise: minBreak,
                  targetsAboveHigh: entryTargetsPaise
                    .map(Number)
                    .filter((value) => Number.isFinite(value) && value > entryHigh)
                    .sort((a, b) => a - b),
                  formingEntryBar: formingEntryBarForTrail,
                }
              : null,
          now,
          lastEntryTrailDownAt: plan.lastEntryTrailDownAt || 0,
        })
      : { action: "HOLD" };
    if (trailDecision.midRangeScore) {
      plan.lastMidRangeScore = {
        ...trailDecision.midRangeScore,
        side: plan.entrySide,
      };
    }
    const resetToHigh = trailDecision.action === "RESET_BELOW_HIGH";
    if (
      pendingEntryTrailEnabled() &&
      (trailDecision.action === "TRAIL_NEAR_HIGH" ||
        trailDecision.action === "TRAIL_MID_RANGE")
    ) {
      const lowered = await modifyPendingEntrySafe(
        plan,
        order,
        trailDecision,
        quotes,
        now,
      );
      if (lowered) return;
    }
    if (resetToHigh) {
      const resetEntrySide = plan.entrySide;
      const resetBreakSide = plan.breakSide;
      await cancelAndVerify(plan.entryOrderId);
      const fresh = await getBrokerSnapshot();
      await trackedEntryStatus(plan, fresh);
      if (plan.entryOrderId) return;
      const minBreak = Number(strategyEngine.DEFAULTS.minimumBreakBelowLowPaise);
      const oppConfirmed = breakLtp > 0 && breakLtp < breakLow - minBreak;
      if (oppConfirmed && entryLtp > entryLow && resetEntrySide && resetBreakSide) {
        const session = strategyEngine.createSession(plan.config);
        const tickPaise = Number(plan.config.tickSizePaise || 5);
        const highTrigger = Math.ceil(entryHigh / tickPaise) * tickPaise;
        const stopPaise = strategyEngine.structureStop(
          session,
          plan.latestStrategyHistory || { CE: [], PE: [] },
          resetEntrySide,
          highTrigger,
        );
        if (stopPaise > 0 && stopPaise < highTrigger) {
          const resetSignal = {
            type: "REENTRY_RESET_TO_HIGH",
            intrabarLiveReentry: true,
            timestamp: Math.floor(now / 300000) * 300000,
            entrySide: resetEntrySide,
            breakSide: resetBreakSide,
            quantity: session.risk.quantity,
            triggerPaise: highTrigger,
            stopPaise,
            isReentry: true,
            orderReady: true,
            entryReason: "Price fell below High while higher order was pending; cancelled and re-entered at High",
          };
          await persist(plan, {
            state: "MONITORING",
            entryOrderId: null,
            entryIsReentry: false,
            message: `Price fell below High (₹${paiseToRupees(entryLtp).toFixed(2)} < ₹${paiseToRupees(entryHigh).toFixed(2)}); cancelled pending higher order and resetting to High ₹${paiseToRupees(highTrigger).toFixed(2)}.`,
          });
          await sendEntry(plan, resetSignal, quotes);
          return;
        }
      }
      await persist(plan, {
        state: "MONITORING",
        entryOrderId: null,
        entryIsReentry: false,
        message: `Price fell below High (₹${paiseToRupees(entryLtp).toFixed(2)} < ₹${paiseToRupees(entryHigh).toFixed(2)}); cancelled pending higher order. Watching for a fresh confirmed High setup.`,
      });
      return;
    }
    if (order && partialFill > 0) {
      if (isActive(order)) await cancelAndVerify(plan.entryOrderId);
      await protectFilled(
        plan,
        order,
        {},
        positionFor(snapshot.positions, plan.entryOrderSymbol),
      );
      return;
    }
    if (
      (cancellation ||
        quoteInvalidated ||
        entryLegAtOrBelowLow ||
        reentryCutoff) &&
      order &&
      isActive(order)
    ) {
      const cancelled = await cancelAndVerify(plan.entryOrderId);
      const fresh = await getBrokerSnapshot();
      await trackedEntryStatus(plan, fresh);
      if (plan.entryOrderId) return;
      const reason = entryLegAtOrBelowLow
        ? "Entry contract touched or fell below its configured Low; pending SAHI entry cancellation submitted immediately."
        : reentryCutoff
          ? "Unfilled NIFTY re-entry was cancelled at the 3:15 pm IST cutoff."
          : quoteInvalidated
            ? `Break leg recovered to Low + ₹${paiseToRupees(recoveryPaise).toFixed(2)}; pending SAHI entry cancellation submitted immediately.`
            : `${cancellation.type}: pending SAHI entry cancellation submitted.`;
      await persist(plan, {
        state: reentryCutoff ? "REENTRY_CUTOFF" : "SIGNAL_CANCELLED",
        entryOrderId: null,
        entryIsReentry: false,
        message: reason,
      });
      return;
    }
    if (order && (isFilled(order) || partialFill > 0)) {
      if (partialFill > 0 && isActive(order))
        await cancelAndVerify(plan.entryOrderId);
      await protectFilled(
        plan,
        order,
        {},
        positionFor(snapshot.positions, plan.entryOrderSymbol),
      );
      return;
    }
    if (order && !isActive(order)) {
      await trackedEntryStatus(plan, snapshot);
      return;
    }
    if (!order)
      throw new Error(
        "Submitted entry order is missing from SAHI order book; automatic retries are disabled until reconciliation.",
      );
    await persist(plan, {
      state: "ENTRY_ORDER_PENDING",
      message: `SAHI entry order ${plan.entryOrderId} is ${normStatus(order) || "pending"}.`,
    });
    return;
  }

  if (plan.state === "STOP_MODIFICATION_PENDING") {
    const stopOrder = snapshot.orders.find(
      (row) => String(row.order_id) === String(plan.stopOrderId),
    );
    const brokerTriggerPaise = Number(
      stopOrder?.trigger_price ?? stopOrder?.triggerPrice ?? 0,
    );
    if (!stopOrder || !isActive(stopOrder)) {
      await persist(plan, {
        state: "RECONCILE_REQUIRED",
        message: `SAHI did not show protective stop ${plan.stopOrderId} active while a trailing update was pending. Check the open position and broker orders immediately.`,
      });
      return;
    }
    const requestedTriggerPaise = Number(plan.pendingStopPaise || 0);
    if (
      brokerTriggerPaise >= requestedTriggerPaise &&
      requestedTriggerPaise > 0
    ) {
      await persist(plan, {
        state: "POSITION_PROTECTED",
        pendingStopPaise: null,
        activeStopPaise: brokerTriggerPaise,
        lastStopModifyAt: Date.now(),
        message: `SAHI order book confirmed the trailed protective stop at ₹${paiseToRupees(brokerTriggerPaise).toFixed(2)}.`,
      });
      return;
    }
    if (!(requestedTriggerPaise > 0)) {
      await persist(plan, {
        state: "RECONCILE_REQUIRED",
        message:
          "A stop update was pending without a valid requested trigger. Check SAHI and reconcile the protective stop before continuing.",
      });
      return;
    }
    const pendingEntryLtp = plan.entrySide
      ? quoteLtpPaise(quoteFor(quotes, plan.contract[plan.entrySide].id))
      : 0;
    if (pendingEntryLtp > 0 && requestedTriggerPaise >= pendingEntryLtp) {
      await persist(plan, {
        state: "STOP_MODIFICATION_PENDING",
        message: `Pending stop update (₹${paiseToRupees(requestedTriggerPaise).toFixed(2)}) paused because live LTP (₹${paiseToRupees(pendingEntryLtp).toFixed(2)}) is at or below the requested trigger. Existing broker stop remains active at ₹${paiseToRupees(brokerTriggerPaise).toFixed(2)}.`,
      });
      return;
    }
    const prices = stopPrices(requestedTriggerPaise, plan.config.tickSizePaise);
    const updatedStopId = await modifyStopSafe(plan, plan.stopOrderId, prices);
    plan.stopOrderId = updatedStopId;
    const confirm = await confirmActiveStop(updatedStopId, prices.trigger);
    if (!confirm.ok)
      throw new Error(`SAHI did not confirm the pending trailing-stop update ${updatedStopId} (${confirm.details}).`);
    const confirmedTriggerPaise = confirm.confirmedTriggerPaise;
    await persist(plan, {
      state: "POSITION_PROTECTED",
      pendingStopPaise: null,
      activeStopPaise: confirmedTriggerPaise,
      lastStopModifyAt: Date.now(),
      message: `Recovered pending trail; SAHI confirmed the protective stop at ₹${paiseToRupees(confirmedTriggerPaise).toFixed(2)}.`,
    });
    return;
  }

  if (
    plan.state === "TARGET_RECONCILE_REQUIRED" ||
    (plan.state === "BROKER_RECONCILIATION_REQUIRED" &&
      plan.syncConflictOrders?.length)
  ) {
    if (!confirmedBracket(plan, snapshot)) return;
    const stop = snapshot.orders.find(
      (row) => String(row.order_id) === String(plan.stopOrderId),
    );
    await persist(plan, {
      state: "POSITION_PROTECTED",
      syncConflictOrders: [],
      activeStopPaise: Number(stop.trigger_price),
      message:
        "SAHI confirmed the position, stop and target. Automatic trailing resumed.",
    });
  }
  if (
    [
      "ENTRY_SUBMISSION_PENDING",
      "PROTECTION_SUBMISSION_PENDING",
      "PROTECTION_FAILED",
      "TARGET_RECONCILE_REQUIRED",
      "EXIT_SUBMISSION_PENDING",
      "RECONCILE_REQUIRED",
    ].includes(plan.state)
  )
    return;

  if (
    plan.state === "POSITION_PROTECTED" ||
    plan.state === "EXIT_PENDING" ||
    plan.state === "BRACKET_FILL_RECONCILING"
  ) {
    if (!currentPosition || currentPosition.qty === 0) {
      if (plan.exitOrderId) {
        const pendingExit = snapshot.orders.find(
          (row) => String(row.order_id) === String(plan.exitOrderId),
        );
        if (pendingExit && isActive(pendingExit))
          await cancelAndVerify(plan.exitOrderId);
      }
      if (plan.stopOrderId) {
        const protective = snapshot.orders.find(
          (row) => String(row.order_id) === String(plan.stopOrderId),
        );
        if (protective && isActive(protective))
          await cancelAndVerify(plan.stopOrderId);
      }
      if (plan.targetOrderId) {
        const target = snapshot.orders.find(
          (row) => String(row.order_id) === String(plan.targetOrderId),
        );
        if (target && isActive(target))
          await cancelAndVerify(plan.targetOrderId);
      }
      const stopRow = plan.stopOrderId
        ? snapshot.orders.find((row) => String(row.order_id) === String(plan.stopOrderId))
        : null;
      const exitMeta = recordLiveExitMeta(
        plan,
        Number(stopRow?.avg_price || stopRow?.average_price || plan.activeStopPaise || quoteLtpPaise(quoteFor(quotes, plan.contract[plan.entrySide]?.id)) || 0),
        Date.now(),
      );
      await persist(plan, {
        ...exitMeta,
        state: "POSITION_CLOSED",
        lastClosedAtSlot: currentSlot,
        fastReentryContext: null,
        stopOrderId: null,
        targetOrderId: null,
        exitOrderId: null,
        entryOrderSymbol: null,
        entrySide: null,
        breakSide: null,
        filledQty: null,
        fillPricePaise: null,
        activeStopPaise: null,
        effectiveTargetsPaise: null,
        highWatermarkPaise: null,
        targetHits: 0,
        nextTargetPaise: null,
        pendingStopPaise: null,
        entryIsReentry: false,
        syncedFromBroker: false,
        message:
          "SAHI reports no open position; any remaining bracket order was cancelled and the shared-engine re-entry scan continues.",
      });
      return;
    }
    if (plan.state === "EXIT_PENDING") {
      const exitOrder = snapshot.orders.find(
        (row) => String(row.order_id) === String(plan.exitOrderId),
      );
      if (exitOrder && isActive(exitOrder)) {
        const filled = Number(
          exitOrder.filled_qty ?? exitOrder.filled_quantity ?? 0,
        );
        if (filled > 0 && plan.stopOrderId) {
          const protectedOrder = snapshot.orders.find(
            (row) => String(row.order_id) === String(plan.stopOrderId),
          );
          const covered = Number(
            protectedOrder?.qty ?? protectedOrder?.quantity ?? 0,
          );
          if (
            protectedOrder &&
            isActive(protectedOrder) &&
            covered !== Math.abs(currentPosition.qty)
          ) {
            await persist(plan, {
              state: "STOP_MODIFICATION_PENDING",
              message:
                "Partial exit confirmed; adjusting the active stop to the remaining open quantity.",
            });
            await sahiOrders.modifyOrder(plan.stopOrderId, {
              qty: Math.abs(currentPosition.qty),
            });
            const confirmedOrders = extractOrders(await sahiOrders.orders());
            const confirmedStop = confirmedOrders?.find(
              (row) => String(row.order_id) === String(plan.stopOrderId),
            );
            if (
              !confirmedStop ||
              !isActive(confirmedStop) ||
              Number(confirmedStop.qty ?? confirmedStop.quantity ?? 0) !==
                Math.abs(currentPosition.qty)
            )
              throw new Error(
                "SAHI did not confirm the protective-stop quantity update.",
              );
            await persist(plan, {
              state: "EXIT_PENDING",
              message: `Partial exit confirmed; SAHI stop quantity now covers ${Math.abs(currentPosition.qty)} remaining units.`,
            });
          }
        }
        return;
      }
      if (plan.stopOrderId) {
        const existingStop = snapshot.orders.find(
          (row) => String(row.order_id) === String(plan.stopOrderId),
        );
        if (existingStop && isActive(existingStop)) {
          const covered = Number(
            existingStop.qty ?? existingStop.quantity ?? 0,
          );
          if (covered !== Math.abs(currentPosition.qty)) {
            await persist(plan, {
              state: "STOP_MODIFICATION_PENDING",
              message:
                "Exit order completed/expired with units remaining; reconciling protective stop quantity.",
            });
            await sahiOrders.modifyOrder(plan.stopOrderId, {
              qty: Math.abs(currentPosition.qty),
            });
            const confirmedOrders = extractOrders(await sahiOrders.orders());
            const confirmedStop = confirmedOrders?.find(
              (row) => String(row.order_id) === String(plan.stopOrderId),
            );
            if (
              !confirmedStop ||
              !isActive(confirmedStop) ||
              Number(confirmedStop.qty ?? confirmedStop.quantity ?? 0) !==
                Math.abs(currentPosition.qty)
            )
              throw new Error(
                "SAHI did not confirm the protective-stop quantity update.",
              );
          }
          await persist(plan, {
            state: "POSITION_PROTECTED",
            exitOrderId: null,
            message: `Exit order completed/expired; remaining ${Math.abs(currentPosition.qty)} units are still covered by SAHI stop ${plan.stopOrderId}.`,
          });
          return;
        }
      }
      const stop = stopPrices(plan.activeStopPaise, plan.config.tickSizePaise);
      const replacement = await sahiOrders.placeOrder({
        exchange_segment: plan.market === "NIFTY" ? "NFO" : "MCX",
        symbol: plan.entryOrderSymbol,
        txn_type: "S",
        qty: Math.abs(currentPosition.qty),
        order_type: "SL-LMT",
        product: orderProduct(currentPosition, plan.positionProduct),
        validity: "DAY",
        price: stop.limit,
        trigger_price: stop.trigger,
      });
      const ids = Array.isArray(replacement?.order_ids)
        ? replacement.order_ids.map(String)
        : replacement?.order_id
          ? [String(replacement.order_id)]
          : [];
      if (ids.length !== 1)
        throw new Error(
          "The IOC exit did not close the position and a replacement protective stop was not confirmed. Check SAHI immediately.",
        );
      await persist(plan, {
        state: "POSITION_PROTECTED",
        stopOrderId: ids[0],
        exitOrderId: null,
        message: `Exit IOC completed/cancelled with units remaining; replacement stop ${ids[0]} was submitted for the open quantity.`,
      });
      return;
    }
    const stopOrder = snapshot.orders.find(
      (row) => String(row.order_id) === String(plan.stopOrderId),
    );
    const targetOrder = snapshot.orders.find(
      (row) => String(row.order_id) === String(plan.targetOrderId),
    );
    const stopFilled = stopOrder && isFilled(stopOrder);
    const targetFilled = targetOrder && isFilled(targetOrder);
    if (stopFilled || targetFilled) {
      const siblingId = stopFilled ? plan.targetOrderId : plan.stopOrderId;
      const sibling =
        siblingId &&
        snapshot.orders.find(
          (row) => String(row.order_id) === String(siblingId),
        );
      if (sibling && isActive(sibling)) await cancelAndVerify(siblingId);
      await persist(plan, {
        state: "RECONCILE_REQUIRED",
        message: `${stopFilled ? "Protective stop" : "T7 take-profit"} reports filled while SAHI still reports ${Math.abs(currentPosition.qty)} open unit(s). The OCO sibling was cancelled; reconcile the remaining position before the app resumes.`,
      });
      return;
    }
    for (const [kind, order, id] of [
      ["stop", stopOrder, plan.stopOrderId],
      ["target", targetOrder, plan.targetOrderId],
    ]) {
      if (!order || !isActive(order)) continue;
      const filled = Number(
        order.filled_qty ?? order.filled_quantity ?? order.filledQty ?? 0,
      );
      const expectedQty = filled + Math.abs(currentPosition.qty);
      const orderQty = Number(order.qty ?? order.quantity ?? 0);
      if (expectedQty > 0 && orderQty !== expectedQty) {
        await sahiOrders.modifyOrder(id, { qty: expectedQty });
        const confirmedOrders = extractOrders(await sahiOrders.orders());
        const confirmed = confirmedOrders?.find(
          (row) => String(row.order_id) === String(id),
        );
        if (
          !confirmed ||
          !isActive(confirmed) ||
          Number(confirmed.qty ?? confirmed.quantity ?? 0) !== expectedQty
        )
          throw new Error(
            `SAHI did not confirm the ${kind} bracket quantity adjustment.`,
          );
      }
    }
    const side = plan.entrySide;
    const entryQuote = quoteFor(quotes, plan.contract[side].id);
    const entryLtp = quoteLtpPaise(entryQuote);
    const entryLow = Number(
      plan.config.legs?.[side]?.lowPaise ?? plan.config.lowPaise,
    );
    if (entryLtp > 0 && entryLtp <= entryLow) {
      await closePosition(
        plan,
        currentPosition,
        entryQuote,
        "ENTRY_LEG_LOW_BREACH",
        snapshot,
      );
      return;
    }
    const finalTargetPaise = plan.effectiveTargetsPaise?.at(-1) || null;
    if (!plan.targetOrderId && finalTargetPaise && entryLtp >= finalTargetPaise) {
      await closePosition(
        plan,
        currentPosition,
        entryQuote,
        "FINAL_TARGET",
        snapshot,
      );
      return;
    }
    const oppositeQuote = quoteFor(quotes, plan.contract[plan.breakSide].id);
    const breakLegLtp = quoteLtpPaise(oppositeQuote);
    const lowPaise = Number(
      plan.config.legs?.[plan.breakSide]?.lowPaise ?? plan.config.lowPaise,
    );
    const recoveryPaise = Number(
      plan.config.oppositeRecoveryPaise ??
        strategyEngine.DEFAULTS.oppositeRecoveryPaise,
    );
    if (breakLegLtp >= lowPaise + recoveryPaise) {
      await closePosition(
        plan,
        currentPosition,
        quoteFor(quotes, plan.contract[side].id),
        "OPPOSITE_LEG_RECOVERY",
        snapshot,
      );
      return;
    }
    const entryEventIndex = events.findIndex(
      (event) =>
        event.type === "ENTRY" &&
        event.side === side &&
        event.timestamp >= Number(plan.signalTimestamp || 0),
    );
    const engineExit =
      entryEventIndex >= 0
        ? events
            .slice(entryEventIndex + 1)
            .find(
              (event) =>
                event.type === "EXIT" &&
                event.exitReason !== "REPLAY_END" &&
                event.timestamp >= events[entryEventIndex].timestamp,
            )
        : null;
    if (engineExit && plan.state !== "EXIT_PENDING") {
      await closePosition(
        plan,
        currentPosition,
        quoteFor(quotes, plan.contract[side].id),
        engineExit.exitReason || "SHARED_STRATEGY_EXIT",
        snapshot,
      );
      return;
    }
    if (liveNearTargetWickEnabled() && plan.state !== "EXIT_PENDING") {
      const liveTargets = Array.isArray(plan.effectiveTargetsPaise)
        ? plan.effectiveTargetsPaise
        : effectiveTargetsFor(plan);
      const latestCompletedBar = plan.latestStrategyHistory?.[side]?.at(-1) || null;
      const wickExit = evaluateLiveNearTargetWickRejection({
        candle: latestCompletedBar,
        targetsPaise: liveTargets,
        fillPricePaise: Number(plan.fillPricePaise || 0),
        now,
        lastWickBarTs: Number(plan.lastLiveWickBarTs || 0),
      });
      if (wickExit) {
        plan.lastLiveWickBarTs = wickExit.timestamp;
        recordCheck(plan, "Wick exit", wickExit.label);
        await closePosition(
          plan,
          currentPosition,
          quoteFor(quotes, plan.contract[side].id),
          wickExit.reason,
          snapshot,
        );
        return;
      }
    }
    const quoteAge = Date.now() - Number(entryQuote?.last_trade_time);
    if (
      quoteAge >= 0 &&
      quoteAge <= 10000 &&
      stopOrder &&
      isActive(stopOrder) &&
      Number(stopOrder.trigger_price) === Number(plan.activeStopPaise) &&
      currentPosition.qty === Number(plan.filledQty)
    ) {
      const before = plan.activeStopPaise;
      await trailStopOnLiveTick(plan, {
        ...entryQuote,
        instrument_id: plan.contract[side].id,
      });
      if (before !== plan.activeStopPaise) return;
    }
    const trailEvents =
      entryEventIndex >= 0
        ? events
            .slice(entryEventIndex + 1)
            .filter(
              (event) =>
                event.type === "TRAIL" &&
                event.stopPaise > Number(plan.activeStopPaise || 0),
            )
        : [];
    const trail = trailEvents.at(-1);
    if (trail && plan.stopOrderId) {
      const prices = stopPrices(trail.stopPaise, plan.config.tickSizePaise);
      if (!(entryLtp > 0 && prices.trigger >= entryLtp)) {
        const targets = Array.isArray(plan.effectiveTargetsPaise)
          ? plan.effectiveTargetsPaise
          : effectiveTargetsFor(plan);
        const milestones = targets.slice(0, -1);
        const highWatermarkPaise = Math.max(
          Number(plan.highWatermarkPaise || plan.fillPricePaise || 0),
          entryLtp > 0 ? entryLtp : 0,
        );
        const targetHits = Math.max(
          Number(plan.targetHits || 0),
          milestones.filter((value) => highWatermarkPaise >= value).length,
        );
        await persist(plan, {
          state: "STOP_MODIFICATION_PENDING",
          pendingStopPaise: prices.trigger,
          targetHits,
          highWatermarkPaise,
          message: `Modifying the SAHI protective stop to ₹${paiseToRupees(prices.trigger).toFixed(2)}.`,
        });
        const updatedStopId = await modifyStopSafe(plan, plan.stopOrderId, prices);
        plan.stopOrderId = updatedStopId;
        const confirm = await confirmActiveStop(updatedStopId, prices.trigger);
        if (!confirm.ok)
          throw new Error(`SAHI did not confirm the trailed protective stop ${updatedStopId} (${confirm.details}).`);
        const confirmedTriggerPaise = confirm.confirmedTriggerPaise;
        await persist(plan, {
          state: "POSITION_PROTECTED",
          pendingStopPaise: null,
          targetHits,
          highWatermarkPaise,
          activeStopPaise: confirmedTriggerPaise,
          lastStopModifyAt: Date.now(),
          nextTargetPaise: targets[targetHits] || targets.at(-1) || null,
          message: `Shared strategy trailing stop advanced to ₹${paiseToRupees(confirmedTriggerPaise).toFixed(2)}.`,
        });
        return;
      }
    }
    await persist(plan, {
      state: "POSITION_PROTECTED",
      message: plan.syncedFromBroker
        ? `Synced SAHI position is covered by stop ${plan.stopOrderId}; shared-engine exit checks and live trailing are active.`
        : `Open ${side} position is covered by SAHI stop ${plan.stopOrderId}; shared-engine and opposite-leg exit checks active.`,
    });
    return;
  }

  if (plan.state === "WAITING_FOR_ENTRY_RETEST" && !recentSignal) {
    if (await tryFastReentry(plan)) return;
    await persist(plan, {
      state: "SIGNAL_CANCELLED",
      signalKey: null,
      message:
        "The shared strategy no longer has a valid pending setup. No entry order was submitted.",
    });
    return;
  }
  if (
    recentSignal?.isReentry &&
    strategyEngine.isReentryCutoffReached(plan.market, now)
  ) {
    await persist(plan, {
      state: "REENTRY_CUTOFF",
      signalKey: keyFor(recentSignal),
      lastSignalKey: keyFor(recentSignal),
      message:
        "NIFTY re-entry watch stopped at 3:15 pm IST. No re-entry order was submitted; open-position protection remains active.",
    });
    return;
  }
  if (
    recentSignal &&
    (keyFor(recentSignal) !== plan.lastSignalKey ||
      plan.state === "WAITING_FOR_ENTRY_RETEST")
  ) {
    const breakQuote = quoteFor(
      quotes,
      plan.contract[recentSignal.breakSide].id,
    );
    const breakLtp = quoteLtpPaise(breakQuote);
    const breakLow = Number(
      plan.config.legs?.[recentSignal.breakSide]?.lowPaise ??
        plan.config.lowPaise,
    );
    const recoveryPaise = Number(
      plan.config.oppositeRecoveryPaise ??
        strategyEngine.DEFAULTS.oppositeRecoveryPaise,
    );
    if (
      plan.state === "WAITING_FOR_ENTRY_RETEST" &&
      breakLtp >= breakLow + recoveryPaise
    ) {
      await persist(plan, {
        state: "SIGNAL_CANCELLED",
        signalKey: null,
        message: `Break leg recovered to Low + ₹${paiseToRupees(recoveryPaise).toFixed(2)} while awaiting entry retest; setup cancelled.`,
      });
      return;
    }
    const symbols = new Set([
      plan.contract.CE.symbol.toUpperCase(),
      plan.contract.PE.symbol.toUpperCase(),
    ]);
    const unrelatedOpen = snapshot.positions.filter(
      (item) =>
        Math.abs(Number(item.net_qty ?? item.quantity ?? item.qty ?? 0)) > 0 &&
        symbols.has(
          String(item.symbol || item.trading_symbol || "").toUpperCase(),
        ),
    );
    const unrelatedPending = snapshot.orders.filter(
      (item) =>
        symbols.has(
          String(item.symbol || item.trading_symbol || "").toUpperCase(),
        ) && isActive(item),
    );
    if (unrelatedOpen.length || unrelatedPending.length) {
      await persist(plan, {
        state: "BROKER_RECONCILIATION_REQUIRED",
        message:
          "SAHI already shows an open position or active order for this option pair. No duplicate entry was submitted; reconcile the broker state first.",
      });
      return;
    }
    const recentEntryLtp = quoteLtpPaise(
      quoteFor(quotes, plan.contract[recentSignal.entrySide].id),
    );
    if (
      recentSignal.isReentry &&
      recentEntryLtp >= Number(recentSignal.triggerPaise)
    ) {
      recordCheck(
        plan,
        "Entry deferred",
        `Re-entry rung already crossed (LTP ₹${paiseToRupees(recentEntryLtp).toFixed(2)} >= trigger ₹${paiseToRupees(recentSignal.triggerPaise).toFixed(2)}); skipping below-market SL-LMT.`,
      );
      return;
    }
    const quotesNow = quotes;
    await sendEntry(plan, recentSignal, quotesNow);
    return;
  }
  if (
    !recentSignal &&
    !plan.entrySide &&
    !plan.lastSignalKey &&
    !result.runtime?.session?.tradesStarted
  ) {
    firstEntryQuotes.set(plan, quotes);
    if (await tryFirstEntry(plan)) return;
    const prices = ids.map((id) => quoteLtpPaise(quoteFor(quotes, id)));
    const format = (p) => (p > 0 ? "₹" + (p / 100).toFixed(2) : "unavailable");
    await persist(plan, {
      state: "MONITORING",
      message:
        "Live first-entry scan · CE " +
        format(prices[0]) +
        " · PE " +
        format(prices[1]) +
        " · Requires fresh prices and one leg more than ₹10 below Low. No candle close required.",
    });
    return;
  }
  if (
    (!currentPosition || currentPosition.qty === 0) &&
    !recentSignal &&
    (await tryFastReentry(plan))
  )
    return;
  await persist(plan, {
    state: recentSignal ? "SIGNAL_ALREADY_HANDLED" : "MONITORING",
    message: recentSignal
      ? "Signal already handled; waiting for broker reconciliation or a new shared-engine setup."
      : "Armed and monitoring the current shared strategy for a fresh NIFTY/GOLDM setup.",
  });
}

function launch(plan) {
  if (activeLoops.has(plan.market)) return;
  let busy = false;
  let pollRequested = false;
  let lastWasPoll = false;
  const queuedTicks = new Map();
  let run;
  const drain = () => {
    if (busy || syncing.has(plan)) return;
    // Alternate under sustained load so neither quotes nor polls starve.
    if (pollRequested && (!lastWasPoll || !queuedTicks.size)) {
      pollRequested = false;
      run();
      return;
    }
    const next = queuedTicks.entries().next();
    if (!next.done) {
      const [instrumentId, tick] = next.value;
      queuedTicks.delete(instrumentId);
      lastWasPoll = false;
      busy = true;
      const tickAllowed =
        plan.enabled &&
        liveArm.status(plan.date).armed &&
        sahiOrders.status().writeEnabled;
      (tickAllowed ? trailStopOnLiveTick(plan, tick) : Promise.resolve())
        .then(async () => {
          updateTickTracking(plan, tick);
          if (!tickAllowed) return;
          if (!(await tryFirstEntry(plan, tick)))
            await tryFastReentry(plan, tick);
        })
        .catch((error) => {
          console.error(
            `${plan.market} live tick handler failed: ${error.message}`,
          );
          if (
            ["ENTRY_SUBMISSION_PENDING", "RECONCILE_REQUIRED"].includes(
              plan.state,
            )
          )
            return;
          const safeState = [
            "POSITION_PROTECTED",
            "STOP_MODIFICATION_PENDING",
          ].includes(plan.state)
            ? plan.state
            : "EXECUTION_ERROR";
          persist(plan, {
            state: safeState,
            message: `${error.message} Tick-based stop update needs broker reconciliation.`,
          }).catch(() => {});
        })
        .finally(() => {
          busy = false;
          drain();
        });
      return;
    }
  };
  run = async () => {
    if (busy || syncing.has(plan)) {
      pollRequested = true;
      return;
    }
    lastWasPoll = true;
    busy = true;
    const check = {};
    try {
      await pollPlan(plan, check);
      const currentTrack = tracking.get(plan);
      if (currentTrack) {
        const refreshed = computeNextMove(
          plan,
          currentTrack,
          {
            reentryEligible: currentTrack.sessionReentryEligible,
            cooldownUntilTimestamp: currentTrack.sessionCooldownUntil,
            pending: currentTrack.sessionPending,
            position: currentTrack.sessionPosition ? {} : null,
          },
          Date.now(),
        );
        currentTrack.mode = refreshed.mode;
        currentTrack.nextMove = refreshed.nextMove;
      }
      recordCheck(
        plan,
        check.message ? "Poll" : "Skipped",
        check.message
          ? check.message +
              " · " +
              plan.state +
              " · Re-entry: " +
              check.reentry()
          : "Check daily arm and order access.",
      );
    } catch (error) {
      recordCheck(
        plan,
        "Poll failed",
        "Check market data and broker status. See backend logs.",
      );
      const uncertain = [
        "ENTRY_SUBMISSION_PENDING",
        "PROTECTION_SUBMISSION_PENDING",
        "PROTECTION_FAILED",
        "TARGET_RECONCILE_REQUIRED",
        "EXIT_SUBMISSION_PENDING",
        "RECONCILE_REQUIRED",
        "STOP_MODIFICATION_PENDING",
      ].includes(plan.state);
      if (
        !uncertain &&
        !["BROKER_RECONCILIATION_REQUIRED", "POSITION_PROTECTED"].includes(
          plan.state,
        )
      )
        await persist(plan, {
          state: "EXECUTION_ERROR",
          message: `${error.message} No broker write is pending; monitoring will retry the data check.`,
        }).catch(() => {});
      console.error(
        `${plan.market} live executor ${uncertain ? "requires broker reconciliation" : "poll error"}: ${error.message}`,
      );
    } finally {
      busy = false;
      drain();
    }
  };
  const timer = setInterval(run, TICK_MS);
  timer.unref?.();
  let releaseTicks;
  const bindTicks = (pair) => {
    const next = liveStreams.subscribeTicks(
      [pair.CE.id, pair.PE.id],
      (tick) => {
        queuedTicks.set(String(tick.instrument_id), tick);
        drain();
      },
    );
    releaseTicks?.();
    queuedTicks.clear();
    releaseTicks = next;
  };
  bindTicks(plan.contract);
  const unsubscribeTicks = () => releaseTicks?.();
  const unsubscribeOrders = liveStreams.subscribeOrderUpdates((order) => {
    const tracked = [
      plan.entryOrderId,
      plan.stopOrderId,
      plan.targetOrderId,
      plan.exitOrderId,
    ]
      .filter(Boolean)
      .map(String);
    if (!tracked.includes(String(order.order_id))) return;
    if (plan.state === "POSITION_PROTECTED" && isFilled(order)) {
      const orderId = String(order.order_id);
      const siblingId =
        orderId === String(plan.stopOrderId)
          ? plan.targetOrderId
          : orderId === String(plan.targetOrderId)
            ? plan.stopOrderId
            : null;
      if (siblingId) {
        getBrokerSnapshot()
          .then(({ orders }) => {
            const sibling = orders.find(
              (item) => String(item.order_id) === String(siblingId),
            );
            return sibling && isActive(sibling)
              ? cancelAndVerify(siblingId)
              : undefined;
          })
          .catch((error) =>
            console.error(
              `${plan.market} OCO sibling cancellation requires reconciliation: ${error.message}`,
            ),
          )
          .finally(run);
      } else run();
      return;
    }
    run();
  });
  activeLoops.set(plan.market, {
    timer,
    run,
    plan,
    bindTicks,
    unsubscribeTicks,
    unsubscribeOrders,
    isBusy: () => busy,
    drain,
  });
  run();
}

async function syncBrokerOrders(marketInput = "NIFTY") {
  const market = String(marketInput || "").toUpperCase();
  if (market !== "NIFTY")
    throw new Error(
      "Broker position sync is available for the armed NIFTY execution plan. GoldM remains signal-only.",
    );
  if (!liveArm.status(mongoStore.todayIST()).armed)
    throw Object.assign(
      new Error(
        "Arm today’s NIFTY live plan before syncing or modifying SAHI orders.",
      ),
      { status: 403 },
    );
  if (!sahiOrders.status().writeEnabled)
    throw Object.assign(
      new Error(
        "SAHI order-write access and the daily arm key must be active before the app can protect or trail an existing position.",
      ),
      { status: 503 },
    );
  const active = activeLoops.get(market);
  if (!active?.plan?.enabled)
    throw Object.assign(
      new Error(
        "Start or arm the NIFTY live monitor for the selected contract before syncing SAHI orders.",
      ),
      { status: 409, code: "SAHI_PLAN_INACTIVE" },
    );
  const plan = active.plan;
  if (active.isBusy() || syncing.has(plan))
    throw Object.assign(
      Error("Live monitoring or sync in progress. Retry shortly."),
      { status: 409, code: "SAHI_SYNC_BUSY" },
    );
  syncing.add(plan);
  try {
    const result = await syncPlan(plan, market);
    recordCheck(plan, "Sync", result.message);
    return result;
  } catch (error) {
    recordCheck(plan, "Sync failed", error.code || "Check broker status");
    throw error;
  } finally {
    syncing.delete(plan);
    active.drain();
  }
}

function missingPositionError(plan, snapshot) {
  const legs = [plan.contract.CE, plan.contract.PE];
  const symbols = legs.map((leg) => leg.symbol.toUpperCase());
  const symbolOf = (row) =>
    String(row.symbol || row.trading_symbol || "")
      .trim()
      .toUpperCase();
  const qty = (row) => Number(row.net_qty ?? row.quantity ?? row.qty);
  const relevant = snapshot.positions.filter(
    (row) =>
      symbolOf(row).startsWith("NIFTY") ||
      legs.some(
        (leg) => leg.id != null && String(row.instrument_id) === String(leg.id),
      ),
  );
  const open = relevant
    .filter((row) => qty(row) !== 0)
    .map(
      (row) =>
        `${symbolOf(row) || row.instrument_id} (${row.product || "?"}, net ${Number.isFinite(qty(row)) ? qty(row) : "unknown"})`,
    );
  const pending = snapshot.orders.filter(
    (row) => symbols.includes(symbolOf(row)) && isActive(row),
  );
  const flat = relevant.filter(
    (row) => symbols.includes(symbolOf(row)) && qty(row) === 0,
  );
  const reason = flat.length
    ? `SAHI reports zero net quantity for ${flat.map(symbolOf).join(", ")}.`
    : "No matching open position returned by SAHI.";
  const message = [
    reason,
    `Monitoring ${symbols.join(" / ")}.`,
    open.length ? `Other or unmatched NIFTY rows: ${open.join(", ")}.` : "",
    pending.length
      ? `Check ${pending.length} active order(s) on this pair in SAHI immediately.`
      : "",
    "No orders changed. Trailing not confirmed.",
  ]
    .filter(Boolean)
    .join(" ");
  return Object.assign(new Error(message), {
    status: 409,
    code: pending.length
      ? "SAHI_POSITION_MISSING_WITH_ORDERS"
      : open.length
        ? "SAHI_POSITION_MISMATCH"
        : "SAHI_NO_OPEN_POSITION",
    details: {
      symbols,
      open,
      activeOrderIds: pending.map((row) => String(row.order_id)),
    },
  });
}

function noPositionSyncResult(plan, snapshot) {
  const error = missingPositionError(plan, snapshot);
  if (error.code !== "SAHI_NO_OPEN_POSITION") throw error;
  const idle = [
    "ARMED",
    "MONITORING",
    "POSITION_CLOSED",
  ].includes(plan.state);
  const tracking =
    plan.entryOrderId ||
    plan.stopOrderId ||
    plan.targetOrderId ||
    plan.exitOrderId ||
    plan.pendingStopPaise ||
    plan.syncConflictOrders?.length ||
    (plan.entrySide && plan.state !== "POSITION_CLOSED");
  if (!idle || tracking)
    throw Object.assign(error, { code: "SAHI_TRACKED_POSITION_MISSING" });
  return {
    market: plan.market,
    state: plan.state,
    synced: false,
    code: error.code,
    message:
      "No open position or active order reported for " +
      error.details.symbols.join(" / ") +
      ". Nothing to sync. No orders changed or trailing started.",
  };
}

async function trackedEntryStatus(plan, snapshot) {
  const id = String(plan.entryOrderId);
  const order = snapshot.orders.find((row) => String(row.order_id) === id);
  const block = async (message) => {
    await persist(plan, { state: "BROKER_RECONCILIATION_REQUIRED", message });
    throw Object.assign(new Error(message), {
      status: 409,
      code: "SAHI_RECONCILIATION_REQUIRED",
    });
  };
  if (!order)
    return block(`Entry ${id} is missing from SAHI. No order was resent.`);
  const symbol = String(plan.entryOrderSymbol || "").toUpperCase();
  const symbolOf = (row) =>
    String(row.symbol || row.trading_symbol || "").toUpperCase();
  const sideOf = (row) =>
    String(row.txn_type || row.transaction_type || "").toUpperCase();
  if (!symbol || symbolOf(order) !== symbol || sideOf(order) !== "B")
    return block("Tracked entry identity does not match the broker order.");
  const filled = Number(
    order.filled_qty ?? order.filled_quantity ?? order.filledQty ?? NaN,
  );
  const qty = Number(order.qty ?? order.quantity ?? NaN);
  if (
    !Number.isSafeInteger(filled) ||
    !Number.isSafeInteger(qty) ||
    qty <= 0 ||
    filled < 0 ||
    filled > qty
  )
    return block("Broker entry quantities are not confirmed.");
  const rows = snapshot.positions.filter((row) => symbolOf(row) === symbol);
  const net =
    rows.length === 1
      ? Number(rows[0].net_qty ?? rows[0].quantity ?? rows[0].qty)
      : rows.length
        ? NaN
        : 0;
  if (!Number.isSafeInteger(net) || net < 0)
    return block("Broker position quantity is ambiguous or short.");
  const otherOrders = snapshot.orders.filter(
    (row) =>
      symbolOf(row) === symbol && String(row.order_id) !== id && isActive(row),
  );
  const result = (code, synced) => ({
    market: plan.market,
    state: plan.state,
    code,
    synced,
    entryOrderId: plan.entryOrderId,
    message: plan.message,
  });
  if (isActive(order)) {
    if (filled || net)
      return block(
        "Entry has a partial fill or open position while still active. Verify remaining buy quantity and protection in SAHI.",
      );
    if (otherOrders.length)
      return block("Other active orders exist for the pending entry contract.");
    await persist(plan, {
      state: "ENTRY_ORDER_PENDING",
      message: `SAHI entry ${id} is ${normStatus(order)}; zero fill confirmed. Monitoring continues.`,
    });
    return result("SAHI_ENTRY_PENDING", false);
  }
  if (
    ["CANCELLED", "CANCELED", "REJECTED", "EXPIRED"].includes(
      normStatus(order),
    ) &&
    filled === 0 &&
    net === 0 &&
    !otherOrders.length &&
    !plan.stopOrderId &&
    !plan.targetOrderId &&
    !plan.exitOrderId
  ) {
    await persist(plan, {
      state: "ENTRY_ORDER_CLOSED",
      entryOrderId: null,
      entrySide: null,
      breakSide: null,
      entryOrderSymbol: null,
      entryIsReentry: false,
      message: `SAHI entry ${id} closed without fill. Original signal remains reserved.`,
    });
    return result("SAHI_ENTRY_CLOSED", true);
  }
  if (
    isFilled(order) ||
    (["CANCELLED", "CANCELED", "EXPIRED"].includes(normStatus(order)) &&
      filled > 0)
  ) {
    return block(
      `Entry ${id} reports ${filled}/${qty} filled; broker net quantity ${net}. Verify existing stop and target in SAHI before resuming. No duplicate protection was sent.`,
    );
  }
  return block(
    `Entry ${id} has an unconfirmed terminal state: ${normStatus(order)}.`,
  );
}

async function syncPlan(plan, market) {
  const initialSnapshot = await getBrokerSnapshot();
  if (await pauseForMarketExits(plan, initialSnapshot))
    return {
      market,
      state: plan.state,
      synced: false,
      code: "SAHI_MARKET_EXIT_PENDING",
      message: plan.message,
    };
  if (plan.entryOrderId) {
    const trackedId = String(plan.entryOrderId);
    const trackedOrder = initialSnapshot.orders.find(
      (row) => String(row.order_id) === trackedId,
    );
    const symbolOf = (row) =>
      String(row.symbol || row.trading_symbol || "").toUpperCase();
    const sideOf = (row) =>
      String(row.txn_type || row.transaction_type || "").toUpperCase();
    const trackedSym = String(plan.entryOrderSymbol || "").toUpperCase();
    const filled = Number(
      trackedOrder?.filled_qty ??
        trackedOrder?.filled_quantity ??
        trackedOrder?.filledQty ??
        NaN,
    );
    const qty = Number(trackedOrder?.qty ?? trackedOrder?.quantity ?? NaN);
    const posRows = initialSnapshot.positions.filter(
      (row) => symbolOf(row) === trackedSym,
    );
    const net =
      posRows.length === 1
        ? Number(posRows[0].net_qty ?? posRows[0].quantity ?? posRows[0].qty)
        : posRows.length
          ? NaN
          : 0;
    const cleanlyFilled =
      trackedOrder &&
      !isActive(trackedOrder) &&
      isFilled(trackedOrder) &&
      Boolean(trackedSym) &&
      symbolOf(trackedOrder) === trackedSym &&
      sideOf(trackedOrder) === "B" &&
      Number.isSafeInteger(filled) &&
      Number.isSafeInteger(qty) &&
      filled > 0 &&
      filled === qty &&
      net === filled;
    if (!cleanlyFilled) return trackedEntryStatus(plan, initialSnapshot);
    // Clean, unambiguous fill: release the stuck entryOrderId so
    // syncSelectedBrokerPosition reconciles existing stops/positions
    // without deadlocking forever on "No duplicate protection was sent".
    await persist(plan, {
      entryOrderId: null,
      brokerEntryOrderIds: Array.from(
        new Set([...(plan.brokerEntryOrderIds || []), trackedId]),
      ),
    });
  }
  const now = Date.now();
  const from = Date.parse(`${plan.date}T00:00:00+05:30`);
  const ids = [plan.contract.CE.id, plan.contract.PE.id];
  const [ce, pe, quotes, snapshot] = await Promise.all([
    marketData.candles({ instrumentId: ids[0], size: "5m", from, to: now }),
    marketData.candles({ instrumentId: ids[1], size: "5m", from, to: now }),
    marketData.quotes(ids),
    getBrokerSnapshot(),
  ]);
  const complete = (rows) =>
    (rows.candles || []).filter(
      (row) => Array.isArray(row) && Number(row[0]) + 300000 <= now,
    );
  const ceRows = complete(ce);
  const peRows = complete(pe);
  if (ceRows.length && peRows.length) {
    const result = runBacktest({
      date: plan.date,
      config: plan.config,
      ceCandles: ceRows,
      peCandles: peRows,
      source: "SAHI_LIVE",
      includeRuntime: true,
    });
    plan.latestStrategyHistory =
      result.runtime?.history || plan.latestStrategyHistory;
  }
  const result = await syncSelectedBrokerPosition(
    plan,
    snapshot,
    quotes,
    now,
    true,
  );
  if (result === "market-exit-pending")
    return {
      market,
      state: plan.state,
      synced: false,
      code: "SAHI_MARKET_EXIT_PENDING",
      message: plan.message,
    };
  if (result === "adopted") await persist(plan, { pendingMarketExitIds: [] });
  if (result === "tracked") return trackedEntryStatus(plan, snapshot);
  if (result === "none") return noPositionSyncResult(plan, snapshot);
  if (result === "blocked")
    throw Object.assign(
      new Error(plan.message || "SAHI orders need reconciliation before sync."),
      {
        status: 409,
        code: plan.syncConflictOrders?.length
          ? "SAHI_EXIT_CONFLICT"
          : "SAHI_RECONCILIATION_REQUIRED",
        details: { conflictOrders: plan.syncConflictOrders || [] },
      },
    );
  return {
    market,
    state: plan.state,
    message: plan.message,
    entryOrderIds: plan.brokerEntryOrderIds || [],
    stopOrderId: plan.stopOrderId || null,
    targetOrderId: plan.targetOrderId || null,
    activeStopPaise: plan.activeStopPaise || null,
    filledQty: plan.filledQty || null,
  };
}

async function armMarket(input) {
  const market = String(input?.market || "").toUpperCase();
  if (!["NIFTY", "GOLDM"].includes(market))
    throw new Error("Market must be NIFTY or GOLDM.");
  if (market === "GOLDM")
    throw new Error(
      "GOLDM is signal-only. Review live signals and place orders manually in SAHI.",
    );
  const date = mongoStore.todayIST();
  const config = input?.config;
  const existing = activeLoops.get(market);
  if (existing) {
    if (existing.plan.date === date)
      throw Error(
        "A live plan already exists for today. Reconcile and disarm it before replacing it.",
      );
    clearInterval(existing.timer);
    existing.unsubscribeTicks();
    existing.unsubscribeOrders();
    activeLoops.delete(market);
  }
  const contract = input?.contract;
  if (
    !config ||
    String(config.market).toUpperCase() !== market ||
    !contract?.CE?.id ||
    !contract?.PE?.id ||
    !contract?.CE?.symbol ||
    !contract?.PE?.symbol
  )
    throw new Error(
      "Select a current paired SAHI option contract and valid strategy inputs before arming.",
    );
  if (String(config.candleSize || "5m") !== "5m")
    throw new Error(
      "Automatic live execution currently uses the shared 5-minute strategy interval.",
    );
  if (Number(config.tickSizePaise) <= 0 || Number(config.lots) < 1)
    throw new Error("Valid contract tick size and positive lots are required.");
  const plan = {
    market,
    date,
    enabled: true,
    config: { ...config },
    contract: {
      CE: { id: Number(contract.CE.id), symbol: String(contract.CE.symbol) },
      PE: { id: Number(contract.PE.id), symbol: String(contract.PE.symbol) },
    },
    state: "ARMED",
    signalKey: null,
    lastSignalKey: null,
    entryOrderId: null,
    stopOrderId: null,
    entryOrderSymbol: null,
    createdAt: Date.now(),
    message: "Live plan armed; monitoring the shared strategy.",
  };
  plan.lastClosedAtSlot = 0;
  await mongoStore.saveLivePlan(plan);
  launch(plan);
  return {
    market,
    date,
    armed: true,
    state: plan.state,
    message: plan.message,
  };
}

function resumeArmedPlans() {
  // Arms are deliberately process-local and must be entered again after restart.
  if (!liveArm.status(mongoStore.todayIST()).armed) return;
  mongoStore
    .activeLivePlans(mongoStore.todayIST())
    .then((plans) =>
      plans.filter((plan) => plan.market === "NIFTY").forEach(launch),
    )
    .catch((error) =>
      console.error(`Could not restore armed live plans: ${error.message}`),
    );
}
function status() {
  return [...activeLoops.values()].map(({ plan }) => ({
    market: plan.market,
    date: plan.date,
    enabled: plan.enabled,
    state: plan.state,
    message: plan.message,
    updatedAt: plan.updatedAt || null,
    entryOrderId: plan.entryOrderId || null,
    stopOrderId: plan.stopOrderId || null,
    targetOrderId: plan.targetOrderId || null,
    nextTargetPaise: plan.nextTargetPaise || null,
    activeStopPaise: plan.activeStopPaise || null,
    checks: activity.get(plan) || [],
    pollIntervalMs: TICK_MS,
    monitoredPair: plan.contract,
    liveTracking: tracking.get(plan) || null,
  }));
}
async function disarm() {
  const activePlans = [...activeLoops.values()].map(({ plan }) => plan);
  for (const {
    timer,
    unsubscribeTicks,
    unsubscribeOrders,
  } of activeLoops.values()) {
    clearInterval(timer);
    unsubscribeTicks?.();
    unsubscribeOrders?.();
  }
  activeLoops.clear();
  const storedPlans = await mongoStore.activeLivePlans(mongoStore.todayIST());
  const byMarket = new Map(
    [...storedPlans, ...activePlans].map((plan) => [plan.market, plan]),
  );
  const plans = [...byMarket.values()];
  for (const plan of plans) {
    if (
      !plan.entryOrderId &&
      !["ENTRY_SUBMISSION_PENDING", "RECONCILE_REQUIRED"].includes(plan.state)
    )
      continue;
    try {
      const snapshot = await getBrokerSnapshot();
      const order = plan.entryOrderId
        ? snapshot.orders.find(
            (row) => String(row.order_id) === String(plan.entryOrderId),
          )
        : snapshot.orders.find(
            (row) =>
              String(row.symbol || "").toUpperCase() ===
                String(plan.entryOrderSymbol || "").toUpperCase() &&
              String(
                row.txn_type || row.transaction_type || "",
              ).toUpperCase() === "B" &&
              isActive(row),
          );
      const filled = Number(
        order?.filled_qty ?? order?.filled_quantity ?? order?.filledQty ?? 0,
      );
      if (order && (isFilled(order) || filled > 0)) {
        if (isActive(order)) await cancelAndVerify(String(order.order_id));
        const protectedPosition = await protectFilled(
          plan,
          order,
          {},
          positionFor(
            snapshot.positions,
            plan.entryOrderSymbol || order.symbol,
          ),
        );
        if (protectedPosition === false) {
          await persist(plan, {
            enabled: false,
            state: "DISARMED_RECONCILE",
            message:
              "Entry fill was reported, but SAHI has not confirmed the open position quantity. No protective sell was sent; inspect the position and add/confirm protection in SAHI.",
          });
        } else {
          await persist(plan, {
            enabled: false,
            state: "DISARMED_POSITION_PROTECTED",
            message:
              "Disarmed as the entry filled; a protective SAHI stop and target were reconciled and left active.",
          });
        }
      } else {
        if (order) await cancelAndVerify(String(order.order_id));
        await persist(plan, {
          enabled: false,
          state: order ? "DISARMED" : "DISARMED_RECONCILE",
          entryOrderId: null,
          message: order
            ? "Disarmed; pending entry cancellation submitted. Existing protective stops are left active."
            : "Disarmed, but the entry submission outcome could not be matched in SAHI. Reconcile the order book now.",
        });
      }
    } catch (error) {
      await persist(plan, {
        enabled: false,
        state: "DISARMED_RECONCILE",
        message: `Disarmed but pending-entry cancellation failed: ${error.message}. Check SAHI.`,
      });
    }
  }
  await mongoStore.disableLivePlans(mongoStore.todayIST());
  return { stopped: true };
}

module.exports = {
  armMarket,
  resumeArmedPlans,
  status,
  disarm,
  syncBrokerOrders,
  extractOrders,
  confirmedBracket,
  missingPositionError,
};

module.exports.trailStopOnLiveTick = trailStopOnLiveTick;
module.exports.noPositionSyncResult = noPositionSyncResult;
module.exports.reentryCheck = reentryCheck;
if (process.env.NODE_TEST_CONTEXT)
  Object.assign(module.exports, {
    submitEntry,
    sendEntry,
    tryFastReentry,
    intrabarReentryReady,
    partialCandle,
    syncPlan,
    buildLiveTracking,
    pauseForMarketExits,
    liveReentrySignal,
    closePosition,
    protectFilled,
    orderProduct,
    isSahiUnplacedOcoLeg,
    evaluatePendingEntryTrailDown,
    modifyPendingEntrySafe,
    midStepTrailStop,
    evaluateLiveNearTargetWickRejection,
    confirmActiveStop,
    profitGivebackTrailStop,
    recordLiveExitMeta,
    checkLiveCapitalProtection,
    deadTradeTightenStop,
  });
