'use strict';
const {indicators,evidence,pivots,rejection} = require('./evidence');

function aggregate(rows,n) {
  const result=[];
  for(let i=0;i+n<=rows.length;i++) {
    if(rows[i].timestamp%(n*60000)) continue;
    const group=rows.slice(i,i+n);
    if(group.at(-1).timestamp-rows[i].timestamp!==(n-1)*60000) continue;
    result.push({timestamp:rows[i].timestamp,open:rows[i].open,close:group.at(-1).close,
      low:Math.min(...group.map(b=>b.low)),high:Math.max(...group.map(b=>b.high)),
      volume:group.reduce((sum,b)=>sum+b.volume,0)});
  }
  return result;
}

function flag(rows,atr,d) {
  for(let n=3;n<=10;n++) for(let m=3;m<=8;m++) {
    if(rows.length<n+m+1) continue;
    const impulse=rows.slice(-n-m-1,-n-1), rest=rows.slice(-n-1,-1);
    const origin=d*impulse[0].open;
    const peak=Math.max(...impulse.map(b=>d===1?b.high:-b.low));
    const size=peak-origin;
    if(size<2*atr) continue;
    const floor=Math.min(...rest.map(b=>d===1?b.low:-b.high));
    const ceiling=Math.max(...rest.map(b=>d===1?b.high:-b.low));
    const slope=rest.reduce((s,b,i)=>s+d*b.close*(i-(n-1)/2),0)*12/(n*(n*n-1));
    if((peak-floor)/size<.15 || (peak-floor)/size>.5 || slope>0 || -slope>=size/(2*m)) continue;
    const close=d*rows.at(-1).close;
    return close>ceiling+.1*atr?'confirmed':close<floor?'invalid':'forming';
  }
  return null;
}

function structure(rows) {
  const five=aggregate(rows,5);
  const [h,l]=['high','low'].map(key=>pivots(five,key).map(i=>five[i][key]));
  return {support:l.at(-1),resistance:h.at(-1),
    rising:h.at(-1)>h.at(-2)&&l.at(-1)>l.at(-2),
    falling:h.at(-1)<h.at(-2)&&l.at(-1)<l.at(-2)};
}

function analyze(rows,tick,level,volume,state) {
  const b=rows.at(-1), p=rows.at(-2);
  const e=evidence(rows,tick,level,.1,volume);
  if(!e.available) {state.recent=[];state.previous=null;state.sweep=null;return e;}
  const {atr}=e, series=indicators(rows), prior=series.at(-2);
  const s=structure(rows);
  const three=aggregate(rows,3).at(-1);
  const range=b.high-b.low, body=Math.abs(b.open-b.close);
  const upper=b.high-Math.max(b.open,b.close), lower=Math.min(b.open,b.close)-b.low;
  const highs=pivots(rows,'high'), last=highs.at(-1), prev=highs.at(-2);
  const divergence=last-prev>=5 && last-prev<=30 && rows[last].high>rows[prev].high &&
    series[prev].rsi!=null && series[last].rsi!=null && series[prev].rsi-series[last].rsi>=5;
  const v=series.slice(-6).map(i=>i.velocity);
  const velocityWarning=v.every(Number.isFinite) && Math.max(...v.slice(0,-1))-v.at(-1)>=.3 &&
    v.at(-1)<v.at(-2)&&v.at(-2)<v.at(-3);
  const broken=b.close<level-.1*atr, pivotBreak=b.close<s.support-.1*atr;
  const confirmed=three && three.close<three.open && three.close<level;
  const failed=rows.slice(-5,-2).some((r,i)=>series.at(i-6).atr>0 && r.close>level+.1*series.at(i-6).atr)
    && p.close<level && b.close<level && (b.high>=level || b.close<p.close);
  const consecutive=b.open-b.close>=.6*atr && p.open-p.close>=.6*series.at(-3).atr && b.close<p.close;
  const reversal=e.reversal || (pivotBreak && p.close<s.support-.1*series.at(-3).atr);
  const structureLost=pivotBreak || reversal || (broken && confirmed);
  const reclaimed=[level,s.support].find(x=>e.lower && b.low<x-.1*atr && b.close>=x);
  const sweepConfirmed=state.sweep && b.close>=state.sweep.level && b.low>=state.sweep.low;
  state.sweep=reclaimed?{level:reclaimed,low:b.low}:null;
  const bodies=rows.slice(-4,-1).map(r=>Math.abs(r.open-r.close));
  const exhaustion=bodies[0]>bodies[1] && bodies[1]>bodies[2] && b.close<b.open &&
    p.close-rows.at(-4).open>=2*atr;
  const tags={shootingStar:s.rising&&e.upper&&body<=.35*range&&lower<=.15*range,
    hammer:s.falling&&e.lower&&body<=.35*range&&upper<=.15*range,
    hangingMan:s.rising&&rejection(p,series.at(-3).atr,tick,false)&&p.high-Math.max(p.open,p.close)<=.15*(p.high-p.low)&&b.close<p.low,
    invertedHammer:s.falling&&rejection(p,series.at(-3).atr,tick,true)&&Math.min(p.open,p.close)-p.low<=.15*(p.high-p.low)&&b.close>p.high,
    bullishEngulfing:p.close<p.open&&b.close>b.open&&b.open<=p.close+tick&&b.close>=p.open-tick&&body>=Math.max(.5*atr,1.1*(p.open-p.close)),
    bearishEngulfing:e.engulfing,doji:body<=.1*range,inside:b.high<=p.high&&b.low>=p.low,
    outside:b.high>p.high&&b.low<p.low,exhaustion,velocityWarning,divergence,
    bullishBOS:b.close>s.resistance+.1*atr,bearishBOS:pivotBreak,upperRejection:e.upper,lowerRejection:e.lower,
    sweepConfirmed,confirmation3m:confirmed,HH_HL:s.rising,LH_LL:s.falling};
  // Supporting evidence acts within the existing score groups, never as a separate sell order.
  const patterns={...e.patterns,bullFlag:flag(rows,atr,1),bearFlag:flag(rows,atr,-1)};
  const adverseFlag=patterns.bearFlag==='confirmed' && broken;
  const recent={failed,structure:structureLost||adverseFlag,upper:e.upper||e.engulfing||tags.hangingMan,
    consecutive:consecutive||exhaustion,divergence,
    expansion:e.expansion,context:e.context,repeated:e.repeated,momentum:e.velocity<0&&(broken||pivotBreak||failed||reversal)};
  state.recent=[...(state.recent||[]),recent].slice(-3);
  const groups=Object.fromEntries(Object.keys(recent).map(k=>[k,state.recent.some(r=>r[k])]));
  const weak=structureLost && (e.fast<prior.fast || e.minus>e.plus || (e.adx!=null&&prior.adx!=null&&e.adx<prior.adx));
  const regime=weak?'weak':s.rising&&!structureLost&&e.adx>=25&&e.plus>e.minus&&e.fast>e.slow?'strong':'normal';
  if(reversal || state.previous===regime) state.regime=reversal?'weak':regime;
  state.previous=regime;
  return {...e,...groups,regime,broken,reversal,support:s.support,
    sweep:Boolean(reclaimed||sweepConfirmed),acceleration:v.at(-1)-v.at(-2),
    tags:Object.keys(tags).filter(k=>tags[k]),patterns};
}
module.exports={aggregate,structure,analyze};
