'use strict';

// A live quote can establish a deep break before a five-minute candle closes.
// The opposite leg must still be below Low when the entry is considered.
function assessEarlyBreak({ ce, pe, low, high, threshold, previousSide = null }) {
  if (!(ce > 0 && pe > 0 && low > 0 && high > low && threshold > 0)) return { state: 'UNAVAILABLE' };
  const ceDeep = ce < low - threshold;
  const peDeep = pe < low - threshold;
  if (ceDeep && peDeep) return { state: 'AMBIGUOUS' };
  let side = previousSide;
  if (side && (side === 'CE' ? ce : pe) >= low) return { state: 'INVALIDATED' };
  if (!side) side = ceDeep ? 'CE' : peDeep ? 'PE' : null;
  if (!side) return { state: 'WAITING' };
  const entrySide = side === 'CE' ? 'PE' : 'CE';
  const entryQuote = entrySide === 'CE' ? ce : pe;
  return { state: entryQuote >= high ? 'TRIGGERED' : 'WAITING_HIGH', breakSide: side, entrySide, entryQuote };
}

module.exports = { assessEarlyBreak };
