'use strict';

// Shared market settings for replay and live strategy evaluation.
const profiles = Object.freeze({
  NIFTY: Object.freeze({ entryOffset: 5, deepBreak: 20, oppositeLegRecoveryPoints: 1, entryCutoff: '15:25:00', cutoffLabel: '3:25 pm', cutoffMinute: 15 * 60 + 25 }),
  GOLDM: Object.freeze({ entryOffset: 20, deepBreak: 100, oppositeLegRecoveryPoints: 1, entryCutoff: '23:15:00', cutoffLabel: '11:15 pm', cutoffMinute: 23 * 60 + 15 })
});

function strategyProfile(market) {
  const profile = profiles[String(market || 'NIFTY').toUpperCase()];
  if (!profile) throw new Error('Choose NIFTY or GOLDM.');
  return profile;
}

function oppositeLegRecoveryThreshold(low, market = 'NIFTY') {
  const points = Number(strategyProfile(market).oppositeLegRecoveryPoints || 0);
  return Number((Number(low) + points).toFixed(2));
}

// Shared, strict breakout test for live NIFTY and paper replay. A normal break
// needs the whole completed candle below Low; the early break needs its close
// at least the market-specific distance below Low.
function breakCandleType(bar, low, market = 'NIFTY') {
  if (!bar || !(Number(bar.volume) > 0) || !Number.isFinite(Number(low))) return null;
  const profile = strategyProfile(market);
  if (Number(bar.close) <= Number(low) - profile.deepBreak) return 'EARLY_DEEP_BREAK';
  if (Number(bar.high) < Number(low)) return 'FULL_RANGE_BREAK';
  return null;
}

module.exports = { strategyProfile, breakCandleType, oppositeLegRecoveryThreshold };
