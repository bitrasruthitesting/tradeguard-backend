'use strict';

const tradeRisk = require('./tradeRisk');

const round = value => Math.round(Number(value) * 100) / 100;

function rsiSeries(closes, period = 14) {
  const result = Array(closes.length).fill(null);
  if (closes.length <= period) return result;
  let gains = 0; let losses = 0;
  for (let index = 1; index <= period; index += 1) {
    const change = closes[index] - closes[index - 1];
    gains += Math.max(0, change); losses += Math.max(0, -change);
  }
  let averageGain = gains / period; let averageLoss = losses / period;
  result[period] = averageLoss === 0 ? 100 : 100 - 100 / (1 + averageGain / averageLoss);
  for (let index = period + 1; index < closes.length; index += 1) {
    const change = closes[index] - closes[index - 1];
    averageGain = (averageGain * (period - 1) + Math.max(0, change)) / period;
    averageLoss = (averageLoss * (period - 1) + Math.max(0, -change)) / period;
    result[index] = averageLoss === 0 ? 100 : 100 - 100 / (1 + averageGain / averageLoss);
  }
  return result;
}

function vwapAt(candles, index) {
  let weighted = 0; let volume = 0;
  for (let cursor = 0; cursor <= index; cursor += 1) {
    const bar = candles[cursor];
    if (!bar || !(bar.volume > 0)) continue;
    weighted += ((bar.high + bar.low + bar.close) / 3) * bar.volume;
    volume += bar.volume;
  }
  return volume > 0 ? weighted / volume : null;
}

function assessContinuation({ candles, index, oppositeBar, oppositeCandles = null, entrySide = null, low, reference, targets, entryOffset = 0, tickSize = 0.05, fixedStop = null, targetReclaim = false, maxRiskInr = null, quantity = 1, multiplier = 1 }) {
  const bar = candles[index];
  if (!bar || !(bar.volume > 0)) return { ok: false, reason: 'No completed, traded candle is available.' };
  if (!oppositeBar || !(oppositeBar.volume > 0)) return { ok: false, reason: 'The aligned opposite-leg candle is unavailable.' };
  if (oppositeBar.close >= low) return { ok: false, invalidated: true, reason: `The opposite option's completed candle closed at or above Low ₹${Number(low).toFixed(2)}.` };
  if (!(bar.close > reference)) return { ok: false, reason: `The selected option has not closed back above ₹${Number(reference).toFixed(2)}.` };
  if (!(bar.close >= bar.open)) return { ok: false, reason: 'The reclaim candle closed red; waiting for a positive premium candle.' };
  if (targetReclaim) {
    const candleRange = Math.max(Number(tickSize) || 0.05, bar.high - bar.low);
    const bodyRatio = (bar.close - bar.open) / candleRange;
    const closeLocation = (bar.close - bar.low) / candleRange;
    if (bodyRatio < 0.5 || closeLocation < 0.7) return { ok: false, reason: 'Target-reclaim candle lacks strong body/close near its high; waiting for a stronger reclaim.' };
  }

  const closes = candles.slice(0, index + 1).map(item => Number(item?.close)).filter(Number.isFinite);
  const rsis = rsiSeries(closes);
  const rsi = rsis[index]; const priorRsi = rsis[index - 1];
  if (rsi == null || priorRsi == null) return { ok: false, reason: 'Waiting for enough completed candles to calculate RSI(14).' };
  if (targetReclaim ? (rsi < 55 || (rsi < 60 && rsi < priorRsi)) : (rsi < 50 || rsi < priorRsi)) {
    return { ok: false, reason: targetReclaim
      ? `Target-reclaim RSI(14) ${rsi.toFixed(1)} needs to be at least 55 and rising, or at least 60.`
      : `RSI(14) ${rsi.toFixed(1)} is not above 50 and rising.` };
  }

  const vwap = vwapAt(candles, index);
  if (!(vwap > 0) || bar.close <= vwap) return { ok: false, reason: vwap ? `Premium ₹${bar.close.toFixed(2)} is not above session VWAP ₹${vwap.toFixed(2)}.` : 'Session VWAP is unavailable.' };

  const lookback = candles.slice(Math.max(0, index - 10), index).filter(item => item?.volume > 0);
  if (lookback.length < 5) return { ok: false, reason: 'Waiting for five traded candles to establish the recent volume baseline.' };
  const averageVolume = lookback.reduce((sum, item) => sum + Number(item.volume), 0) / lookback.length;
  const volumeRatio = averageVolume > 0 ? Number(bar.volume) / averageVolume : 0;
  const minimumVolumeRatio = targetReclaim ? 1.2 : 0.8;
  if (volumeRatio < minimumVolumeRatio) return { ok: false, reason: `${targetReclaim ? 'Strong target-reclaim' : 'Reclaim'} volume is only ${volumeRatio.toFixed(2)}× the recent average; waiting for participation.` };

  let oiStatus = 'unavailable'; let oiSkew = null;
  const opposite = oppositeCandles?.[index];
  const baselineIndex = Math.max(0, index - 3);
  const priorEntryOi = Number(candles[baselineIndex]?.openInterest);
  const priorOppositeOi = Number(oppositeCandles?.[baselineIndex]?.openInterest);
  const currentEntryOi = Number(bar.openInterest);
  const currentOppositeOi = Number(opposite?.openInterest);
  if (entrySide && priorEntryOi > 0 && priorOppositeOi > 0 && currentEntryOi > 0 && currentOppositeOi > 0) {
    const entryOiChange = (currentEntryOi - priorEntryOi) / priorEntryOi;
    const oppositeOiChange = (currentOppositeOi - priorOppositeOi) / priorOppositeOi;
    // A rising put/call OI ratio is used only as a broad directional context
    // filter; require it not to be materially adverse, never treat OI alone as
    // a directional order signal.
    oiSkew = oppositeOiChange - entryOiChange;
    oiStatus = oiSkew >= 0.05 ? 'supportive' : oiSkew >= -0.05 ? 'neutral' : 'adverse';
    if (oiStatus === 'adverse') return { ok: false, reason: `Paired CE/PE open-interest changes are materially against the ${entrySide} continuation (${(oiSkew * 100).toFixed(1)} percentage-point skew).` };
  }

  const price = round(bar.close + entryOffset);
  const targetIndex = targets.findIndex(target => Number(target) > price);
  if (targetIndex < 0) return { ok: false, reason: 'No configured target remains above the proposed entry.' };
  const recentLows = candles.slice(Math.max(0, index - 2), index + 1).filter(item => item?.volume > 0).map(item => Number(item.low));
  const volatility = Math.max(Number(tickSize) * 2, ((bar.high - bar.low) * 0.2));
  const structuralStop = round(Math.min(...recentLows) - volatility);
  // Preserve an explicitly configured strategy stop exactly. A pre-entry
  // risk check may reject an oversized trade, but must never tighten that stop
  // merely to make the risk estimate fit a cap.
  const stop = fixedStop == null ? structuralStop : round(Number(fixedStop));
  let riskStop = stop;
  let risk = round(price - stop);
  if (targetReclaim && Number(maxRiskInr) > 0) {
    const maxRiskStop = tradeRisk.limitStopAtRisk({ entryPrice: price, referenceStop: stop, quantity, multiplier, maxLoss: Number(maxRiskInr), tickSize, exitBufferPrice: 0.5 });
    if (maxRiskStop) {
      riskStop = maxRiskStop.stop;
      risk = round(price - riskStop + 0.5);
    }
  }
  const reward = round(Number(targets[targetIndex]) - price);
  if (!(risk > 0)) return { ok: false, reason: 'The structural stop is not below the proposed entry.' };
  const nextTargetRoom = targetIndex + 1 < targets.length ? round(Number(targets[targetIndex + 1]) - price) : 0;
  if (reward < risk && (!targetReclaim || nextTargetRoom < risk)) {
    const priceContext = ` Proposed entry ₹${price.toFixed(2)}, T${targetIndex + 1} ₹${Number(targets[targetIndex]).toFixed(2)}, ${targetReclaim ? 'risk-check' : 'structural'} stop ₹${riskStop.toFixed(2)}. Distances are option premium points per unit.`;
    return { ok: false, reason: targetReclaim
      ? `Neither the next target (₹${reward.toFixed(2)} room) nor the following target (₹${nextTargetRoom.toFixed(2)} room) offers 1:1 against risk ₹${risk.toFixed(2)}.${priceContext}`
      : `Next target room ₹${reward.toFixed(2)} is below structural risk ₹${risk.toFixed(2)} (less than 1:1).${priceContext}` };
  }

  return { ok: true, index, price, stop, riskStop, targetIndex, runnerTargetIndex: reward < risk ? targetIndex + 1 : targetIndex, targetReclaim, rsi: Number(rsi.toFixed(1)), vwap: round(vwap), volumeRatio: Number(volumeRatio.toFixed(2)), risk, reward, oi: oiStatus, oiSkew: oiSkew == null ? null : Number((oiSkew * 100).toFixed(1)) };
}

module.exports = { assessContinuation, rsiSeries, vwapAt };
