'use strict';

// Shared market settings for replay and live strategy evaluation.
const profiles = Object.freeze({
  NIFTY: Object.freeze({ entryOffset: 5, deepBreak: 20, entryCutoff: '15:25:00', cutoffLabel: '3:25 pm', cutoffMinute: 15 * 60 + 25 }),
  GOLDM: Object.freeze({ entryOffset: 20, deepBreak: 100, entryCutoff: '23:15:00', cutoffLabel: '11:15 pm', cutoffMinute: 23 * 60 + 15 })
});

function strategyProfile(market) {
  const profile = profiles[String(market || 'NIFTY').toUpperCase()];
  if (!profile) throw new Error('Choose NIFTY or GOLDM.');
  return profile;
}

module.exports = { strategyProfile };
