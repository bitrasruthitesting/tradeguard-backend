'use strict';

// Early deep-break signals are confirmed only from aligned completed candles.
// A live quote or an intrabar wick crossing the threshold is not a signal.
function assessEarlyBreak({ ceBar, peBar, low, threshold, previousSide = null }) {
  if (!(ceBar && peBar && low > 0 && threshold > 0)) return { state: 'UNAVAILABLE' };
  const ceDeep = Number(ceBar.volume) > 0 && Number(ceBar.close) <= low - threshold;
  const peDeep = Number(peBar.volume) > 0 && Number(peBar.close) <= low - threshold;
  if (ceDeep && peDeep) return { state: 'AMBIGUOUS' };
  let side = previousSide;
  if (side && Number(side === 'CE' ? ceBar.close : peBar.close) >= low) return { state: 'INVALIDATED' };
  if (!side) side = ceDeep ? 'CE' : peDeep ? 'PE' : null;
  if (!side) return { state: 'WAITING' };
  const entrySide = side === 'CE' ? 'PE' : 'CE';
  return { state: 'CONFIRMED', breakSide: side, entrySide, close: Number(side === 'CE' ? ceBar.close : peBar.close) };
}

module.exports = { assessEarlyBreak };
