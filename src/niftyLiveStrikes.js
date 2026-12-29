'use strict';

const clamp = n => Math.min(1, Math.max(0, n));
const fresh = (leg, now) => Number.isSafeInteger(leg?.last_trade_price) && leg.last_trade_price > 0 &&
  Number.isSafeInteger(leg.last_trade_time) && now >= leg.last_trade_time && now - leg.last_trade_time <= 10000;

// SAHI chain prices/strikes are paise, instrument-master strikes are rupees.
// Anchor on the full chain before excluding incomplete or illiquid legs.
function rank({ chain, pairs }, config, signal, now) {
  const side = signal.entrySide, other = signal.breakSide;
  const direction = side === 'CE' ? 1 : -1;
  const spot = chain.last_price;
  if (!Number.isSafeInteger(spot) || spot <= 0 || !chain.strikes.length) return [];
  const rows = [...chain.strikes].sort((a,b) => a.strike-b.strike);
  if (rows.some((r,i) => !Number.isSafeInteger(r.strike) || r.strike <= 0 || r.strike === rows[i-1]?.strike)) return [];
  const atm = rows.reduce((best,r,i) => Math.abs(r.strike-spot)<Math.abs(rows[best].strike-spot)?i:best,0);
  const candidates = [];
  for (let depth=0; depth<=2; depth++) {
    const row = rows[atm-direction*depth];
    if (!row?.ce || !row.pe) continue;
    const pair = pairs.find(p => p.CE.id === row.ce.instrument_id && p.PE.id === row.pe.instrument_id);
    if (!pair || pair.expiry !== chain.expiry || Math.round(pair.strike*100)!==row.strike) continue;
    if (![pair.CE,pair.PE].every(l => l.symbol && l.lotSize===Number(config.lotSize) &&
      l.tickSizePaise===Number(config.tickSizePaise) && l.priceMultiplier===Number(config.priceMultiplier))) continue;
    if (signal.quantity!==pair[side].lotSize*Number(config.lots) ||
        (pair[side].freezeQuantity>0 && signal.quantity>pair[side].freezeQuantity)) continue;
    const leg = row[side.toLowerCase()], opposite = row[other.toLowerCase()];
    if (!fresh(leg,now) || !fresh(opposite,now) ||
        opposite.last_trade_price >= (config.legs?.[other]?.lowPaise ?? config.lowPaise) ||
        leg.last_trade_price <= (config.legs?.[side]?.lowPaise ?? config.lowPaise)) continue;
    const {delta,gamma,theta,vega} = leg.greeks || {};
    const bid=leg.top_bid_price, ask=leg.top_ask_price;
    if (![delta,gamma,theta,vega,bid,ask,leg.top_ask_qty,leg.top_bid_qty,leg.volume_today].every(Number.isFinite) ||
        delta*direction<=0 || Math.abs(delta)>1 || gamma<0 || vega<0 || bid<=0 || ask<bid ||
        leg.top_ask_qty<=0 || leg.top_bid_qty<=0 || leg.volume_today<=0) continue;
    const spread=(ask-bid)/ask;
    const momentum=leg.average_price>0 ? (leg.last_trade_price-leg.average_price)/leg.average_price : 0;
    const depthCoverage=clamp(Math.min(leg.top_ask_qty,leg.top_bid_qty)/signal.quantity);
    // Heuristic, not a return forecast. Prefer responsiveness per premium paid,
    // liquid books and positive intraday momentum. Penalize decay and IV exposure.
    const premium=ask/100;
    const sensitivity=(Math.abs(delta)+0.5*gamma)/premium;
    const carry=(Math.abs(theta)/375+vega*0.01)/premium;
    candidates.push({pair,leg,opposite,depth,sensitivity,carry,spread,momentum,depthCoverage});
  }
  const max = key => Math.max(...candidates.map(c=>c[key]),1e-9);
  for (const c of candidates) {
    c.score=30*c.sensitivity/max('sensitivity')+15*(1-c.carry/max('carry'))+
      20*clamp(.5+2*c.momentum)+15*c.depthCoverage+10*clamp(1-c.spread/.01)+
      10*c.leg.volume_today/Math.max(...candidates.map(v=>v.leg.volume_today));
  }
  return candidates.sort((a,b)=>b.score-a.score);
}

module.exports={rank};
