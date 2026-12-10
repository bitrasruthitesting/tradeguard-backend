const roundToTick = (value, tick, direction = 'nearest') => {
  const units = Number(value) / Number(tick);
  const rounded = direction === 'up' ? Math.ceil(units - 1e-8) : direction === 'down' ? Math.floor(units + 1e-8) : Math.round(units);
  return Number((rounded * Number(tick)).toFixed(2));
};

const bufferTicks = () => {
  const configured = Number(process.env.LIVE_LIMIT_BUFFER_TICKS || 2);
  return Number.isFinite(configured) && configured >= 1 ? Math.floor(configured) : 2;
};

function sellStopLimitPrice(trigger, tick) {
  const minimum = Number(tick);
  if (!Number.isFinite(minimum) || minimum <= 0) throw new Error('A valid contract tick size is required to price the protective stop-limit.');
  const dprLower = Number(trigger.dprLower || 0);
  const floor = dprLower > 0 ? Math.max(minimum, dprLower) : minimum;
  const price = Math.max(floor, Number(trigger.price) - minimum * bufferTicks());
  return roundToTick(price, minimum, 'down');
}

function sellExitLimitPrice(quote, tick) {
  const minimum = Number(tick);
  if (!Number.isFinite(minimum) || minimum <= 0) throw new Error('A valid contract tick size is required to price the limit exit.');
  const bidPaise = Number(quote?.best_buys?.[0]?.price || 0);
  const ltpPaise = Number(quote?.last_trade_price || 0);
  const dprLowerPaise = Number(quote?.dpr_lower || 0);
  const reference = bidPaise > 0 ? bidPaise / 100 : ltpPaise > 0 ? (ltpPaise / 100) - minimum * bufferTicks() : 0;
  const floor = dprLowerPaise > 0 ? Math.max(minimum, dprLowerPaise / 100) : minimum;
  if (!reference) throw new Error('SAHI did not provide a usable bid or last-traded price for the limit exit.');
  return roundToTick(Math.max(floor, reference), minimum, 'down');
}

module.exports = { roundToTick, sellStopLimitPrice, sellExitLimitPrice };
