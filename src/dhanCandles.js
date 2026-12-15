'use strict';

const dhan = require('./dhanApi');

// The shared strategy consumes [timestamp, OHLC in paise, volume, OI].
function normalizeCandles(raw) {
  const data = raw?.data || raw || {};
  const times = data.timestamp || data.timestamps || [];
  const oi = data.open_interest || data.openInterest || data.oi || [];
  return times.map((value, index) => {
    let stamp = Number(value);
    if (!Number.isFinite(stamp)) stamp = Date.parse(value);
    else if (stamp < 1e12) stamp *= 1000;
    return [stamp, ...['open', 'high', 'low', 'close'].map(key => Math.round(Number(data[key]?.[index]) * 100)), Number(data.volume?.[index] || 0), Number(oi[index] || 0)];
  }).filter(row => row.every(Number.isFinite) && row[0] > 0).sort((a, b) => a[0] - b[0]);
}

async function goldmPair(pair, fromDate, toDate) {
  if (pair?.underlying !== 'GOLDM' || pair.exchangeSegment !== 'MCX_COMM') throw new Error('Expected a Dhan MCX GOLDM option pair.');
  const fetchLeg = side => dhan.historicalCandles({ securityId: pair[side].securityId, exchangeSegment: 'MCX_COMM', instrument: 'OPTFUT', fromDate, toDate, interval: '5', oi: true });
  const [ce, pe] = await Promise.all([fetchLeg('CE'), fetchLeg('PE')]);
  return { ce: normalizeCandles(ce), pe: normalizeCandles(pe) };
}

function completedBoundaryIST(now = Date.now()) {
  const boundary = Math.floor(now / 300000) * 300000;
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(boundary)).replace('T', ' ');
}

// Both live evaluation and today's replay must use the selected lot count,
// contract tick size and price multiplier. Older saved plans stored lots as 1.
function goldmStrategyInputs(levels, pair) {
  if (pair?.underlying !== 'GOLDM' || pair.exchangeSegment !== 'MCX_COMM') throw new Error('Expected a Dhan MCX GOLDM option pair.');
  if (Number(levels.lotSize) !== Number(pair.lotSize)) throw new Error(`GOLDM units per lot must match the Dhan contract master (${pair.lotSize}).`);
  return {
    levels: { ...levels, priceMultiplier: pair.priceMultiplier, checkpointOnly: true },
    instruments: { ce: pair.CE, pe: pair.PE, tickSize: pair.tickSize, priceMultiplier: pair.priceMultiplier }
  };
}

module.exports = { normalizeCandles, goldmPair, completedBoundaryIST, goldmStrategyInputs };
