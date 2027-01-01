'use strict';

const roundToTick = (value, tick, direction = 'nearest') => {
  const units = Number(value) / Number(tick);
  const rounded = direction === 'up' ? Math.ceil(units - 1e-8) : direction === 'down' ? Math.floor(units + 1e-8) : Math.round(units);
  return Number((rounded * Number(tick)).toFixed(2));
};

const TRIGGER_LIMIT_GAP_INR = 0.5;
const defaultStopLimitGapInr = () => {
  const configured = Number(process.env.LIVE_STOP_LIMIT_GAP_INR ?? 2);
  return Number.isFinite(configured) && configured >= TRIGGER_LIMIT_GAP_INR ? configured : 2;
};
const bufferTicks = () => {
  const configured = Number(process.env.LIVE_LIMIT_BUFFER_TICKS || 2);
  return Number.isFinite(configured) && configured >= 1 ? Math.floor(configured) : 2;
};

function buyTriggerLimitPrices(trigger, tick) {
  const minimum = Number(tick);
  if (!Number.isFinite(minimum) || minimum <= 0) throw new Error('A valid contract tick size is required to price the entry trigger order.');
  const triggerPrice = roundToTick(Number(trigger), minimum, 'up');
  const limitPrice = roundToTick(triggerPrice + TRIGGER_LIMIT_GAP_INR, minimum, 'up');
  if (Math.abs(limitPrice - triggerPrice - TRIGGER_LIMIT_GAP_INR) > 1e-7) throw new Error('The contract tick size cannot represent the required ₹0.50 trigger-to-limit gap.');
  return { triggerPrice, limitPrice };
}

function sellStopLimitPrice(trigger, tick, gapOverride = undefined) {
  const minimum = Number(tick);
  if (!Number.isFinite(minimum) || minimum <= 0) throw new Error('A valid contract tick size is required to price the protective stop-limit.');
  const gap = gapOverride == null ? defaultStopLimitGapInr() : Number(gapOverride);
  if (!Number.isFinite(gap) || gap < minimum) throw new Error('A valid protective stop limit gap is required.');
  const triggerPrice = roundToTick(Number(trigger.price), minimum);
  if (triggerPrice <= gap) return roundToTick(Math.max(minimum, triggerPrice - minimum), minimum, 'down');
  const limitPrice = roundToTick(triggerPrice - gap, minimum, 'down');
  if (Math.abs(triggerPrice - limitPrice - gap) > 1e-7) throw new Error(`The contract tick size cannot represent the required ₹${gap.toFixed(2)} protective stop gap.`);
  return limitPrice;
}

function sellExitLimitPrice(quote, tick) {
  const minimum = Number(tick);
  if (!Number.isFinite(minimum) || minimum <= 0) throw new Error('A valid contract tick size is required to price the limit exit.');
  const bidPaise = Number(quote?.best_buys?.[0]?.price || 0);
  const ltpPaise = Number(quote?.last_trade_price || 0);
  const dprLowerPaise = Number(quote?.dpr_lower || 0);
  const reference = bidPaise > 0 ? bidPaise / 100 : ltpPaise > 0 ? (ltpPaise / 100) - minimum * bufferTicks() : 0;
  const floor = dprLowerPaise > 0 ? Math.max(minimum, dprLowerPaise / 100) : minimum;
  if (!reference) throw new Error('SAHI did not provide a usable bid or last-traded price for the limit exit.');
  return roundToTick(Math.max(floor, reference), minimum, 'down');
}

module.exports = { roundToTick, buyTriggerLimitPrices, sellStopLimitPrice, sellExitLimitPrice };
