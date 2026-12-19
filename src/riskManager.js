'use strict';

const TRADE_LOSS_CAP_INR = Object.freeze({ NIFTY: 3000, GOLDM: 1000 });
const DAILY_LOSS_CAP_INR = 5000;

function assertFinitePositive(value, name) {
  if (!Number.isFinite(Number(value)) || Number(value) <= 0) throw new Error(`${name} must be a positive number.`);
  return Number(value);
}

function validateRiskConfig(input = {}) {
  const market = String(input.market || '').toUpperCase();
  if (!Object.hasOwn(TRADE_LOSS_CAP_INR, market)) throw new Error('Market must be NIFTY or GOLDM.');
  const lotSize = assertFinitePositive(input.lotSize, 'Lot size');
  const lots = assertFinitePositive(input.lots, 'Lots');
  if (!Number.isInteger(lotSize) || !Number.isInteger(lots)) throw new Error('Lot size and lot count must be whole numbers.');
  const tickSizePaise = assertFinitePositive(input.tickSizePaise, 'Instrument tick size (paise)');
  if (!Number.isInteger(tickSizePaise)) throw new Error('Instrument tick size must be an integer number of paise.');
  const priceMultiplier = assertFinitePositive(input.priceMultiplier ?? 1, 'Contract price multiplier');
  const estimatedRoundTripCostsInr = Number(input.estimatedRoundTripCostsInr ?? 0);
  if (!Number.isFinite(estimatedRoundTripCostsInr) || estimatedRoundTripCostsInr < 0) throw new Error('Estimated round-trip charges cannot be negative.');
  const slippagePaisePerUnit = Number(input.slippagePaisePerUnit ?? 0);
  if (!Number.isFinite(slippagePaisePerUnit) || slippagePaisePerUnit < 0) throw new Error('Slippage estimate cannot be negative.');
  return {
    market,
    lots,
    lotSize,
    quantity: lots * lotSize,
    tickSizePaise,
    priceMultiplier,
    estimatedRoundTripCostsInr,
    slippagePaisePerUnit,
    maxTradeLossInr: TRADE_LOSS_CAP_INR[market],
    maxDailyLossInr: DAILY_LOSS_CAP_INR
  };
}

function assertTick(pricePaise, tickSizePaise, label) {
  if (!Number.isSafeInteger(pricePaise) || pricePaise <= 0) throw new Error(`${label} must be a positive integer number of paise.`);
  if (pricePaise % tickSizePaise !== 0) throw new Error(`${label} must align to the contract tick size of ${tickSizePaise} paise.`);
}

function estimateMaxLossInr({ entryPaise, stopPaise, risk, costsInr = risk.estimatedRoundTripCostsInr }) {
  if (!Number.isSafeInteger(entryPaise) || !Number.isSafeInteger(stopPaise) || entryPaise <= stopPaise) return Infinity;
  const priceRisk = ((entryPaise - stopPaise + risk.slippagePaisePerUnit) * risk.quantity * risk.priceMultiplier) / 100;
  return priceRisk + costsInr;
}

function checkEntryRisk({ entryPaise, stopPaise, risk, dayRealizedPnlInr = 0 }) {
  const maxLossInr = estimateMaxLossInr({ entryPaise, stopPaise, risk });
  const reasons = [];
  if (maxLossInr > risk.maxTradeLossInr) reasons.push(`Estimated trade loss ₹${maxLossInr.toFixed(2)} exceeds the ${risk.market} cap ₹${risk.maxTradeLossInr}.`);
  if (dayRealizedPnlInr <= -risk.maxDailyLossInr || dayRealizedPnlInr - maxLossInr < -risk.maxDailyLossInr) reasons.push(`This trade could exceed the remaining daily loss limit for this replay of ₹${risk.maxDailyLossInr}.`);
  return { allowed: reasons.length === 0, maxLossInr, reasons };
}

function executionPriceInr(pricePaise, risk) {
  return (pricePaise * risk.quantity * risk.priceMultiplier) / 100;
}

module.exports = { TRADE_LOSS_CAP_INR, DAILY_LOSS_CAP_INR, validateRiskConfig, assertTick, estimateMaxLossInr, checkEntryRisk, executionPriceInr };
