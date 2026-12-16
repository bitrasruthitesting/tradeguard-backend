'use strict';

// Shared NIFTY early-loss guard. Keep the live manager and paper replay on the
// same thresholds and candle-close confirmation rules.
const RULES = Object.freeze({
  adverseMoveBps: 5,
  lossCapFraction: 0.5,
  peerConfirmations: 2,
  failedSetupBars: 2,
  giftFreshMs: 90_000
});

function closeOf(candle) {
  return Number(candle?.close);
}

function directionIsAdverse(candle, entrySide) {
  const open = Number(candle?.open);
  const close = closeOf(candle);
  return Number.isFinite(open) && Number.isFinite(close)
    && (entrySide === 'CE' ? close < open : close > open);
}

function candleMap(series = []) {
  return new Map(series.map(candle => [Number(candle.time ?? candle.timestamp), candle]));
}

function fromSahi(candles = []) {
  return candles.map(candle => ({
    time: Number(candle[0]), open: Number(candle[1]) / 100,
    high: Number(candle[2]) / 100, low: Number(candle[3]) / 100,
    close: Number(candle[4]) / 100, volume: Number(candle[5] || 0)
  }));
}

function fromGiftCsv(candles = []) {
  return candles.map(candle => ({
    time: Number(candle[0]), open: Number(candle[1]),
    high: Number(candle[2]), low: Number(candle[3]),
    close: Number(candle[4]), volume: Number(candle[5] || 0)
  }));
}

function evaluate({
  entrySide,
  entryTime,
  entryPrice,
  entryReference,
  optionCandles = [],
  marketCandles = {},
  giftCandles = [],
  giftEntryPrice = null,
  giftCurrentPrice = null,
  giftQuoteAgeMs = null,
  quantity,
  multiplier = 1,
  riskCap
}) {
  const times = Object.keys(marketCandles).length
    ? Object.values(marketCandles).flat().map(candle => Number(candle.time ?? candle.timestamp))
    : [];
  const optionByTime = candleMap(optionCandles);
  const marketMaps = Object.fromEntries(Object.entries(marketCandles).map(([name, series]) => [name, candleMap(series)]));
  const common = times.filter(time => time > Number(entryTime || 0) && optionByTime.has(time)
    && optionByTime.get(time)?.volume !== 0
    && marketMaps.NIFTY?.has(time))
    .filter(time => Number.isFinite(time))
    .sort((a, b) => a - b);
  const checked = common.slice(-RULES.failedSetupBars);
  const gift = { applied: false, status: 'UNAVAILABLE', moveBps: null };
  const giftMap = candleMap(giftCandles);
  const latestRiskTime = checked.at(-1);
  const giftSeries = [...giftMap.values()].filter(candle => Number(candle.time) > Number(entryTime || 0) && Number(candle.time) <= Number(latestRiskTime || 0));
  if (checked.length === RULES.failedSetupBars && checked.every(time => giftMap.has(time))) {
    const referenceGift = giftMap.get(Number(entryTime)) || giftSeries[0];
    const start = closeOf(referenceGift) || Number(referenceGift?.open);
    const latest = closeOf(giftMap.get(latestRiskTime));
    if (start > 0 && latest > 0) {
      const moveBps = (latest - start) / start * 10_000;
      gift.moveBps = Number(moveBps.toFixed(2));
      gift.applied = true;
      gift.status = (entrySide === 'CE' ? moveBps < 0 : moveBps > 0) ? 'ADVERSE' : 'NOT_ADVERSE';
    }
  }
  const age = Number(giftQuoteAgeMs);
  if (Number.isFinite(Number(giftEntryPrice)) && Number(giftEntryPrice) > 0
      && Number.isFinite(Number(giftCurrentPrice)) && Number(giftCurrentPrice) > 0
      && Number.isFinite(age) && age <= RULES.giftFreshMs) {
    const moveBps = (Number(giftCurrentPrice) - Number(giftEntryPrice)) / Number(giftEntryPrice) * 10_000;
    gift.moveBps = Number(moveBps.toFixed(2));
    gift.applied = true;
    gift.status = (entrySide === 'CE' ? moveBps < 0 : moveBps > 0) ? 'ADVERSE' : 'NOT_ADVERSE';
  }
  if (checked.length < RULES.failedSetupBars) return { triggered: false, reason: 'WAITING_FOR_ALIGNED_COMPLETED_BARS', checkedBars: checked.length, requiredBars: RULES.failedSetupBars, gift };

  const bars = checked.map(time => ({
    time,
    option: optionByTime.get(time),
    nifty: marketMaps.NIFTY.get(time),
    bank: marketMaps.BANKNIFTY?.get(time),
    fin: marketMaps.FINNIFTY?.get(time),
    sensex: marketMaps.SENSEX?.get(time)
  }));
  const failed = bars.every(({ option }) => closeOf(option) < Number(entryReference));
  if (!failed) return { triggered: false, reason: 'OPTION_SETUP_NOT_FAILED', checkedBars: bars.length, gift, bars };

  const base = marketMaps.NIFTY.get(Number(entryTime));
  const firstNifty = bars[0].nifty;
  const baseClose = Number.isFinite(closeOf(base)) ? closeOf(base) : Number(firstNifty?.open);
  const latestNiftyClose = closeOf(bars.at(-1).nifty);
  const niftyMoveBps = baseClose > 0 ? (latestNiftyClose - baseClose) / baseClose * 10_000 : null;
  const niftyAdverse = Number.isFinite(niftyMoveBps)
    && (entrySide === 'CE' ? niftyMoveBps <= -RULES.adverseMoveBps : niftyMoveBps >= RULES.adverseMoveBps);
  if (!niftyAdverse) return { triggered: false, reason: 'NIFTY_SPOT_HAS_NOT_CONFIRMED_ADVERSE_MOVE', checkedBars: bars.length, niftyMoveBps, gift, bars };

  const peers = [
    ['BANKNIFTY', bars.map(item => item.bank)],
    ['FINNIFTY', bars.map(item => item.fin)],
    ['SENSEX', bars.map(item => item.sensex)]
  ];
  const confirmations = peers.filter(([, series]) => series.every(candle => directionIsAdverse(candle, entrySide))).map(([name]) => name);
  if (confirmations.length < RULES.peerConfirmations) {
    return { triggered: false, reason: 'PEER_MARKETS_NOT_CONFIRMED', checkedBars: bars.length, niftyMoveBps, peerConfirmations: confirmations, availablePeers: peers.filter(([, series]) => series.every(Boolean)).map(([name]) => name), gift, bars };
  }
  const lastOptionClose = closeOf(bars.at(-1).option);
  const markLoss = Math.max(0, (Number(entryPrice) - lastOptionClose) * Number(quantity) * Number(multiplier));
  const lossThreshold = Number(riskCap) * RULES.lossCapFraction;
  if (!(lossThreshold > 0) || markLoss < lossThreshold) {
    return { triggered: false, reason: 'LOSS_THRESHOLD_NOT_REACHED', checkedBars: bars.length, niftyMoveBps, peerConfirmations: confirmations, markLoss, lossThreshold, gift, bars };
  }
  if (gift.applied && gift.status !== 'ADVERSE') {
    return { triggered: false, reason: 'FRESH_GIFT_NOT_CONFIRMING', checkedBars: bars.length, niftyMoveBps, peerConfirmations: confirmations, markLoss, lossThreshold, gift, bars };
  }

  return {
    triggered: true,
    reason: 'NIFTY_SETUP_AND_PEERS_FAILED',
    timestamp: bars.at(-1).time,
    optionClose: lastOptionClose,
    markLoss: Number(markLoss.toFixed(2)),
    lossThreshold: Number(lossThreshold.toFixed(2)),
    niftyMoveBps: Number(niftyMoveBps.toFixed(2)),
    peerConfirmations: confirmations,
    gift,
    bars
  };
}

module.exports = { RULES, fromSahi, fromGiftCsv, evaluate };
