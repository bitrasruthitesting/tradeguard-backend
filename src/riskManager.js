'use strict';

const TRADE_CAP_INR = Object.freeze({ NIFTY: 3000, GOLDM: 1000 });
const DAILY_CAP_INR = 5000;
const UNITS_PER_LOT = Object.freeze({ NIFTY: 65, GOLDM: 100 });

function positive(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${name} must be a positive number.`);
  return number;
}

function validateRiskConfig(input = {}) {
  const market = String(input.market || '').toUpperCase();
  if (!['NIFTY', 'GOLDM'].includes(market)) throw new Error('Market must be NIFTY or GOLDM.');
  const lotSize = UNITS_PER_LOT[market];
  const requestedLots = positive(input.lots, 'Lots');
  if (!Number.isInteger(lotSize) || !Number.isInteger(requestedLots)) throw new Error('Lot size and lot count must be whole numbers.');
  const tickSizePaise = positive(input.tickSizePaise ?? 5, 'Instrument tick size (paise)');
  if (!Number.isInteger(tickSizePaise)) throw new Error('Instrument tick size must be an integer number of paise.');
  const priceMultiplier = positive(input.priceMultiplier ?? 1, 'Contract price multiplier');
  const estimatedRoundTripCostsInr = Number(input.estimatedRoundTripCostsInr ?? 0);
  const slippagePaisePerUnit = Number(input.slippagePaisePerUnit ?? 0);
  const spreadPaisePerUnit = Number(input.spreadPaisePerUnit ?? 0);
  if (!Number.isFinite(estimatedRoundTripCostsInr) || estimatedRoundTripCostsInr < 0) throw new Error('Estimated round-trip charges cannot be negative.');
  if (!Number.isFinite(slippagePaisePerUnit) || slippagePaisePerUnit < 0) throw new Error('Slippage estimate cannot be negative.');
  if (!Number.isFinite(spreadPaisePerUnit) || spreadPaisePerUnit < 0) throw new Error('Spread estimate cannot be negative.');
  const requestedTradeCap = Number(input.tradeLossCapInr ?? TRADE_CAP_INR[market]);
  const requestedDailyCap = Number(input.dailyLossCapInr ?? DAILY_CAP_INR);
  if (!Number.isFinite(requestedTradeCap) || requestedTradeCap <= 0 || !Number.isFinite(requestedDailyCap) || requestedDailyCap <= 0) throw new Error('Risk caps must be positive numbers.');
  return { market, requestedLots, lots: requestedLots, lotSize, quantity: requestedLots * lotSize, tickSizePaise, priceMultiplier, estimatedRoundTripCostsInr, slippagePaisePerUnit,
    spreadPaisePerUnit,
    tradeLossCapInr: Math.min(requestedTradeCap, TRADE_CAP_INR[market]), dailyLossCapInr: Math.min(requestedDailyCap, DAILY_CAP_INR),
    dailyLossSoFarInr: Math.max(0, Number(input.dailyLossSoFarInr || 0)), maxExecutedOrdersPerDay: Math.max(1, Math.floor(Number(input.maxExecutedOrdersPerDay || 30))), executedOrdersToday: Math.max(0, Math.floor(Number(input.executedOrdersToday || 0))) };
}

function assertTick(pricePaise, tickSizePaise, label) {
  if (!Number.isSafeInteger(pricePaise) || pricePaise <= 0) throw new Error(`${label} must be a positive integer number of paise.`);
  if (pricePaise % tickSizePaise !== 0) throw new Error(`${label} must align to the contract tick size of ${tickSizePaise} paise.`);
}
function executionPriceInr(pricePaise, risk) { return (pricePaise * risk.quantity * risk.priceMultiplier) / 100; }
function ceilTick(price, tick) { return Math.ceil(price / tick) * tick; }
function floorTick(price, tick) { return Math.floor(price / tick) * tick; }
function estimatedCostsInr(risk, quantity) { return risk.estimatedRoundTripCostsInr + (risk.spreadPaisePerUnit + 2 * risk.slippagePaisePerUnit) * quantity * risk.priceMultiplier / 100; }

function sizeForStop(risk, entryPaise, stopPaise, remainingDailyLossInr = Infinity) {
  const riskPerUnit = Math.max(0, entryPaise - stopPaise + 2 * risk.slippagePaisePerUnit) * risk.priceMultiplier / 100;
  const maxAllowedInr = Math.min(risk.tradeLossCapInr, remainingDailyLossInr);
  const costPerLot = risk.estimatedRoundTripCostsInr + (risk.spreadPaisePerUnit + 2 * risk.slippagePaisePerUnit) * risk.lotSize * risk.priceMultiplier / 100 + riskPerUnit * risk.lotSize;
  const lots = Math.min(risk.requestedLots, Math.floor(maxAllowedInr / costPerLot));
  if (lots < 1) return { ok: false, reason: 'RISK_CAP', lots: 0, estimatedRiskInr: costPerLot, maxAllowedInr };
  return { ok: true, lots, quantity: lots * risk.lotSize, estimatedRiskInr: risk.estimatedRoundTripCostsInr + (risk.spreadPaisePerUnit + 2 * risk.slippagePaisePerUnit) * lots * risk.lotSize * risk.priceMultiplier / 100 + riskPerUnit * lots * risk.lotSize, maxAllowedInr };
}

module.exports = { TRADE_CAP_INR, DAILY_CAP_INR, UNITS_PER_LOT, validateRiskConfig, assertTick, executionPriceInr, ceilTick, floorTick, estimatedCostsInr, sizeForStop };
