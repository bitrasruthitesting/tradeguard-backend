'use strict';

// All geometry is in traded-contract paise. History ends immediately before bar.
function indicators(rows) {
  let atr = null, gain = null, loss = null, positive = null, negative = null, adx = null;
  let fast = null, slow = null;
  const dx = [], series = [];
  const smooth = (previous, value, n) => previous == null ? value / n : previous + value / n;
  for (const [i, bar] of rows.entries()) {
    const prev = rows[i - 1];
    const ema = (old, n) => i + 1 < n ? null : i + 1 === n
      ? rows.slice(0,n).reduce((sum,b) => sum + b.close,0) / n
      : old + 2 * (bar.close - old) / (n + 1);
    fast = ema(fast,9);
    slow = ema(slow,21);
    let plus = null, minus = null;
    if (prev) {
      const up = bar.high - prev.high, down = prev.low - bar.low;
      const change = bar.close - prev.close;
      const update = (old, value) => i <= 14 ? smooth(old,value,14) : (13 * old + value) / 14;
      atr = update(atr, Math.max(bar.high-bar.low, up + prev.high-prev.close, prev.close-bar.low));
      gain = update(gain, Math.max(0,change));
      loss = update(loss, Math.max(0,-change));
      positive = update(positive, up > down && up > 0 ? up : 0);
      negative = update(negative, down > up && down > 0 ? down : 0);
      if (i >= 14 && atr > 0) {
        plus = 100 * positive / atr;
        minus = 100 * negative / atr;
        dx.push(plus + minus ? 100 * Math.abs(plus-minus)/(plus+minus) : 0);
        if (dx.length === 14) adx = dx.reduce((a,b)=>a+b,0)/14;
        if (dx.length > 14) adx = (13*adx + dx.at(-1))/14;
      }
    }
    const previousAtr = series.at(-1)?.atr;
    series.push({ atr: i >= 14 ? atr : null, fast, slow, plus, minus,
      adx: i >= 99 ? adx : null, rsi: i < 14 ? null : loss ? 100*gain/(gain+loss) : gain ? 100 : 50,
      velocity: previousAtr > 0 ? (bar.close-rows[i-3].close)/(3*previousAtr) : null });
  }
  return series;
}

function pivots(rows, key) {
  const result = [];
  const sign = key === 'high' ? 1 : -1;
  for (let i=2; i<rows.length-2; i++) {
    if ([-2,-1,1,2].every(j => sign*(rows[i][key]-rows[i+j][key]) > 0)) result.push(i);
  }
  return result;
}

function rejection(bar, atr, tick, upper) {
  const range = bar.high-bar.low, body = Math.abs(bar.close-bar.open);
  if (!(atr > 0 && tick > 0 && range >= tick && range >= 0.8*atr)
    || Math.min(bar.open,bar.close)<bar.low || Math.max(bar.open,bar.close)>bar.high) return false;
  const wick = upper ? bar.high-Math.max(bar.open,bar.close) : Math.min(bar.open,bar.close)-bar.low;
  return wick >= range/2 && wick >= 2*Math.max(body,tick)
    && (upper ? bar.close-bar.low : bar.high-bar.close) <= 0.45*range;
}

// Higher timeframe confirmation uses complete, contiguous IST session buckets.
function adverseContext(rows, level) {
  const size = rows.at(-1).timestamp - rows.at(-2).timestamp;
  if (![60000,180000,300000].includes(size)) return null;
  const count = 900000/size;
  const first = rows.findIndex(b=>b.timestamp%900000===0);
  if (first<0) return null;
  const completed = Math.floor((rows.length-first)/count);
  if (completed<2) return null;
  const end = first + completed*count;
  const window = rows.slice(end-2*count,end);
  if (window.some((b,i)=>b.timestamp!==window[0].timestamp+i*size)) return null;
  return [window.slice(0,count),window.slice(count)].every(group=>
    group.at(-1).close < level && group.at(-1).close < group[0].open);
}

function chartContext(rows, highs, lows, atr) {
  const close = rows.at(-1).close;
  const patterns = {};
  for (const sign of [1,-1]) {
    const indices = sign===1 ? highs : lows;
    const extreme = b=>sign===1 ? b.high : -b.low;
    const opposite = b=>sign===1 ? b.low : -b.high;
    const key = sign===1 ? 'doubleTop' : 'doubleBottom';
    const end = indices.at(-1);
    if (end==null || rows.length-1-end>20) continue;
    for (const first of indices.slice(0,-1).reverse()) {
      if (end-first>20) break;
      if (end-first<3) continue;
      const a = extreme(rows[first]), b = extreme(rows[end]);
      const neck = Math.min(...rows.slice(first+1,end).map(opposite));
      if (Math.abs(a-b)>0.35*atr || Math.min(a,b)-neck<0.8*atr) continue;
      if (rows.slice(end+1).some(row=>sign*row.close>Math.max(a,b)+0.1*atr)) break;
      patterns[key] = {first:rows[first].timestamp,second:rows[end].timestamp,neckline:sign*neck,
        confirmed:sign*close<neck-0.1*atr && sign*rows.at(-2).close<neck-0.1*atr};
      break;
    }
  }
  return patterns;
}

function evidence(rows, tick, level, penetration, volumeReliable) {
  const series = indicators(rows);
  const bar = rows.at(-1), prev = rows.at(-2), current = series.at(-1), prior = series.at(-2);
  const atr = prior?.atr;
  const lows = pivots(rows,'low'), highs = pivots(rows,'high');
  const support = rows[lows.at(-1)]?.low;
  if (!(atr > 0) || bar.high-bar.low < tick) return {available:false, support};
  const rising = highs.length>=2 && lows.length>=2 && rows[highs.at(-1)].high > rows[highs.at(-2)].high
    && support > rows[lows.at(-2)].low;
  const upper = rejection(bar,atr,tick,true), lower = rejection(bar,atr,tick,false);
  const repeated = upper && rows.slice(-5,-1).some((b,i) => rejection(b,series.at(i-6)?.atr,tick,true) && Math.abs(b.high-bar.high)<=0.3*atr);
  const body = bar.open-bar.close;
  const displacement = body>=1.2*atr && bar.close-bar.low<=0.25*(bar.high-bar.low) && bar.close<level-0.1*atr;
  const engulfing = prev.close>prev.open && bar.open>=prev.close-tick && bar.close<=prev.open+tick
    && body>=Math.max(1.1*(prev.close-prev.open),0.5*atr);
  const broken = bar.close < level-0.1*atr;
  const previousAtr = series.at(-3)?.atr;
  const defended = rows[lows.filter(i=>i<=rows.length-4).at(-1)]?.low;
  const patterns = chartContext(rows, highs, lows, atr);
  const reversal = !!patterns.doubleTop?.confirmed || previousAtr>0 && Number.isFinite(defended)
    && prev.close < defended-0.1*previousAtr && bar.close < defended-0.1*atr;
  const sweep = lower && bar.low < level-penetration*atr && bar.close>=level;
  const failed = rows.slice(-5,-2).some((b,i)=>series.at(i-6).atr>0 && b.close>level+0.1*series.at(i-6).atr)
    && prev.close<level && bar.close<level;
  const context = adverseContext(rows,level);
  const volume = rows.slice(-21,-1).map(b=>b.volume).sort((a,b)=>a-b);
  const median = volume.length===20 ? (volume[9]+volume[10])/2 : null;
  const expansion = volumeReliable && median>0 && bar.volume>=1.5*median && body>0;
  const momentum = current.velocity<0 && (broken || failed || repeated);
  const weak = (broken || failed || repeated) && (current.fast<prior.fast || current.minus>current.plus);
  const strong = rising && !broken && current.adx>=25 && current.plus>current.minus && current.fast>current.slow;
  return {available:true, support, upper, lower, repeated, displacement, engulfing, broken, reversal,
    sweep, failed, expansion, momentum, context, regime: weak?'weak':strong?'strong':'normal',
    patterns, ...current, atr};
}
module.exports = { indicators, pivots, rejection, evidence };
