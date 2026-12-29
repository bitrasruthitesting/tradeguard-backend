'use strict';
const strategy=require('../strategyEngine');

const clamp=x=>Math.max(0,Math.min(1,x));
const mean=values=>values.reduce((a,b)=>a+b,0)/values.length;

// Fit each premium separately using only five closes BEFORE the signal bar.
// Freeze the projected ladder from signal through exit.
function project(reference,pair,levels,i,tick){
  const legs={};
  for(const side of ['CE','PE']){
    const ratios=pair[side].slice(i-5,i).map((b,j)=>b.close/reference[side][i-5+j].close);
    const scale=ratios.sort((a,b)=>a-b)[2];
    const convert=p=>pair===reference?p:Math.round(p*scale/tick)*tick;
    const {highPaise,lowPaise,targetsPaise}=levels[side];
    const points=[lowPaise,highPaise,...targetsPaise].map(convert);
    if(points.some((p,k)=>p<=0||(k&&p<=points[k-1]))) return null;
    legs[side]={lowPaise:points[0],highPaise:points[1],targetsPaise:points.slice(2)};
  }
  return legs;
}

// A historical sensitivity estimate, not an option-chain Greek. All inputs end
// at the signal close, and the shared engine requires a later fill.
function score(rows,spot,i,side){
  const bars=rows.slice(i-14,i+1),last=bars.at(-1);
  const change=bars.slice(1).map((b,k)=>b.close-bars[k].close);
  const moves=spot.slice(i-13,i+1).map((b,k)=>b.close-spot[i-14+k].close);
  const avg=mean(moves),variance=moves.reduce((v,m)=>v+(m-avg)**2,0);
  const sensitivity=variance?change.reduce((s,c,k)=>s+c*(moves[k]-avg),0)/variance:null;
  const recent=bars.slice(-3),baseVolume=mean(bars.slice(0,-3).map(b=>b.volume));
  const volume=baseVolume?mean(recent.map(b=>b.volume))/baseVolume:null;
  const range=mean(bars.map(b=>b.high-b.low))||1;
  const momentum=(last.close-bars.at(-4).close)/range;
  const structure=mean(recent.map((b,k)=>Number(b.high>bars[k+11].high&&b.low>bars[k+11].low)));
  const strength=(last.close-last.low)/Math.max(1,last.high-last.low);
  const directional=side==='CE'?1:-1;
  const score=35*clamp(.5+momentum/4)+20*clamp((volume??1)/2)+15*structure+10*strength+
    20*(sensitivity==null ? 0.5 : clamp(sensitivity*directional));
  return {score:Math.round(score*10)/10,momentum,volume,sensitivity,structure};
}

function select(chain,reference,levels,spot,i,session,mode){
  const close=spot[i].close/100;
  const center=chain.reduce((a,b,k)=>Math.abs(b.contract.strike-close)<Math.abs(chain[a].contract.strike-close)?k:a,0);
  const breaks=['CE','PE'].filter(s=>strategy.isFullyBelowLow(reference[s][i],levels[s].lowPaise,session.minimumBreakBelowLowPaise));
  if(breaks.length!==1)return null;
  const opposite=breaks[0],side=opposite==='CE'?'PE':'CE';
  const ranks=[];
  for(let depth=0;depth<=2;depth++){
    if(mode!=='auto'&&depth!==mode)continue;
    const pair=chain[center+depth*(side==='CE'?-1:1)];
    if(!pair)continue;
    const legs=project(reference,pair,levels,i,session.risk.tickSizePaise);
    if(!legs||!strategy.isFullyBelowLow(pair[opposite][i],legs[opposite].lowPaise,session.minimumBreakBelowLowPaise)
      ||strategy.isFullyBelowLow(pair[side][i],legs[side].lowPaise,session.minimumBreakBelowLowPaise))continue;
    ranks.push({pair,legs,side,label:depth?depth+' ITM':'ATM',strike:pair.contract.strike,...score(pair[side],spot,i,side)});
  }
  ranks.sort((a,b)=>b.score-a.score);
  if(!ranks.length)return {unavailable:true};
  const {pair,legs,...winner}=ranks[0];
  return {pair,legs,selection:{...winner,spot:close,legs,candidates:ranks.map(({strike,label,score})=>({strike,label,score}))}};
}
module.exports={select};
