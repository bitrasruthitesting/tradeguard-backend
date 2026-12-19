'use strict';

function assertFinitePositive(value, name) {
  if (!Number.isFinite(Number(value)) || Number(value) <= 0) throw new Error(`${name} must be a positive number.`);
  return Number(value);
}

function validateRiskConfig(input = {}) {
  const market = String(input.market || '').toUpperCase();
  if (!['NIFTY', 'GOLDM'].includes(market)) throw new Error('Market must be NIFTY or GOLDM.');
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
    market
  };
}

function assertTick(pricePaise, tickSizePaise, label) {
  if (!Number.isSafeInteger(pricePaise) || pricePaise <= 0) throw new Error(`${label} must be a positive integer number of paise.`);
  if (pricePaise % tickSizePaise !== 0) throw new Error(`${label} must align to the contract tick size of ${tickSizePaise} paise.`);
}

function executionPriceInr(pricePaise, risk) {
  return (pricePaise * risk.quantity * risk.priceMultiplier) / 100;
}

module.exports = { validateRiskConfig, assertTick, executionPriceInr };
