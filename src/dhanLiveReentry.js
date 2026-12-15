'use strict';

const { assessContinuation } = require('./continuationRules');

// Evaluate the latest aligned, completed bars, as the SAHI live monitor does.
// The broker quote determines the limit allowance after confirmation.
function assessGoldmReentry({ context, ce, pe, ceQuote, peQuote, levels, tickSize, quantity, multiplier, maxRisk }) {
  if (!context || !['CE', 'PE'].includes(context.entrySide)) return { state: 'NONE' };
  const entrySide = context.entrySide;
  const oppositeSide = entrySide === 'CE' ? 'PE' : 'CE';
  const entryQuote = entrySide === 'CE' ? ceQuote : peQuote;
  const oppositeQuote = entrySide === 'CE' ? peQuote : ceQuote;
  const wait = reason => ({ state: 'WAIT', reason });
  if (!(entryQuote > 0 && oppositeQuote > 0)) return wait('Fresh quotes for both option legs are required.');
  if (oppositeQuote >= levels.low) return { state: 'INVALIDATED', reason: `${oppositeSide} recovered to Low.` };
  const entryBars = entrySide === 'CE' ? ce : pe;
  const oppositeBars = entrySide === 'CE' ? pe : ce;
  const index = entryBars.length - 1;
  const oppositeBar = oppositeBars[index];
  if (!oppositeBar || entryBars[index]?.timestamp !== oppositeBar.timestamp) return wait('Waiting for aligned completed candles.');
  if (context.kind === 'TARGET' && entryBars[index].timestamp < Number(context.exitCandle || 0)) return wait('Waiting for a completed candle after the exit.');
  const targetReclaim = context.kind === 'TARGET';
  const reference = targetReclaim ? Number(levels.targets[context.targetIndex]) : Number(levels.high);
  if (!Number.isFinite(reference)) return wait('No valid target reference remains.');
  if (!targetReclaim && entryQuote < levels.high) return wait(`Waiting for ${entrySide} to reach High ₹${Number(levels.high).toFixed(2)}.`);
  const confirmation = assessContinuation({ candles: entryBars, oppositeCandles: oppositeBars, entrySide, index, oppositeBar,
    low: levels.low, reference, targets: levels.targets, entryOffset: 20, tickSize,
    fixedStop: targetReclaim ? context.stop : levels.low, targetReclaim, maxRiskInr: maxRisk, quantity, multiplier });
  if (confirmation.invalidated) return { state: 'INVALIDATED', reason: confirmation.reason };
  if (!confirmation.ok) return wait(confirmation.reason);
  const limit = Number((Math.ceil((entryQuote + 20) / tickSize - 1e-8) * tickSize).toFixed(2));
  if (!Number.isFinite(limit) || limit >= Number(levels.targets[4])) return wait('GOLDM entry would reach T5. No order is eligible.');
  const targetIndex = levels.targets.findIndex(target => Number(target) > limit);
  if (targetIndex < 0 || !(Number(levels.takeProfit) > limit)) return wait('No target or fixed TP remains above the live entry limit.');
  return { state: 'READY', entrySide, limit, targetIndex, confirmation };
}

function candleObjects(rows) {
  return rows.map(row => ({ timestamp: row[0], open: row[1] / 100, high: row[2] / 100, low: row[3] / 100,
    close: row[4] / 100, volume: row[5], openInterest: row[6] || null }));
}
module.exports = { assessGoldmReentry, candleObjects };
