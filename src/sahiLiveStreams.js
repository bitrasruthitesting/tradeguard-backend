'use strict';

const WebSocket = require('ws');
const marketData = require('./sahiMarketData');
const sahiOrders = require('./sahiOrders');

const tickListeners = new Map();
const orderListeners = new Set();
const latestTicks = new Map();
const forming = new Map();
// Keep extrema before the executor coalesces queued ticks. Require a live
// observation across the slot boundary; a mid-bar snapshot cannot prove OHLC.
function observeTick(tick) {
  const key = String(tick.instrument_id);
  const time = tick.last_trade_time;
  const price = tick.last_trade_price;
  if (!Number.isSafeInteger(time) || time > tick.receivedAt || tick.receivedAt-time > 10000) {
    forming.delete(key);
    return;
  }
  const slot = Math.floor(time/300000)*300000;
  const previous = forming.get(key);
  const continuous = previous && time >= previous.time && time-previous.time <= 10000;
  if (!continuous || previous.bar.timestamp !== slot) {
    forming.set(key, {time, covered:Boolean(continuous && previous.time < slot),
      bar:{timestamp:slot,open:price,high:price,low:price,close:price,volume:0}});
    return;
  }
  previous.time = time;
  previous.bar.high = Math.max(previous.bar.high,price);
  previous.bar.low = Math.min(previous.bar.low,price);
  previous.bar.close = price;
}
function formingCandle(id,slot,now=Date.now()) {
  const item=forming.get(String(id));
  if (!item?.covered || item.bar.timestamp!==slot || now<item.time || now-item.time>10000) return null;
  return {...item.bar, observedAt:item.time};
}
const latestOrders = new Map();
const tickState = { socket: null, timer: null, delay: 1000, connecting: false, stopped: true, forceToken: false };
const orderState = { socket: null, timer: null, delay: 1000, connecting: false, stopped: true, forceToken: false };

function varint(value) {
  let number = BigInt(value);
  const bytes = [];
  while (number > 127n) { bytes.push(Number(number & 127n) | 128); number >>= 7n; }
  bytes.push(Number(number));
  return Buffer.from(bytes);
}
function readVarint(buffer, cursor) {
  let value = 0n;
  let shift = 0n;
  while (cursor.offset < buffer.length) {
    const byte = buffer[cursor.offset++];
    value |= BigInt(byte & 127) << shift;
    if (!(byte & 128)) return Number(value);
    shift += 7n;
    if (shift > 63n) throw new Error('Invalid protobuf varint.');
  }
  throw new Error('Truncated protobuf varint.');
}
function fieldBytes(field, payload) { return Buffer.concat([varint((field << 3) | 2), varint(payload.length), payload]); }
function encodeSubscribe(instrumentIds) {
  const packedIds = Buffer.concat(instrumentIds.map(id => varint(Number(id))));
  const subscribe = Buffer.concat([varint(8), varint(1), fieldBytes(2, packedIds)]); // MODE_LTP
  return fieldBytes(1, subscribe); // ClientMessage.subscribe
}
function skipField(buffer, cursor, wireType, field) {
  if (wireType === 0) { readVarint(buffer, cursor); return; }
  if (wireType === 1) { cursor.offset += 8; if (cursor.offset > buffer.length) throw new Error('Truncated protobuf fixed64 field.'); return; }
  if (wireType === 2) {
    // readVarint itself advances the offset past the length prefix.
    const length = readVarint(buffer, cursor);
    if (length > buffer.length - cursor.offset) throw new Error('Truncated protobuf length-delimited field.');
    cursor.offset += length;
    return;
  }
  if (wireType === 3) {
    while (cursor.offset < buffer.length) {
      const key = readVarint(buffer, cursor);
      const nestedField = key >>> 3;
      const nestedWireType = key & 7;
      if (nestedWireType === 4) {
        if (nestedField !== field) throw new Error('Mismatched protobuf end-group field.');
        return;
      }
      skipField(buffer, cursor, nestedWireType, nestedField);
    }
    throw new Error('Unterminated protobuf group field.');
  }
  if (wireType === 4) throw new Error('Unexpected protobuf end-group field.');
  if (wireType === 5) { cursor.offset += 4; if (cursor.offset > buffer.length) throw new Error('Truncated protobuf fixed32 field.'); return; }
  throw new Error(`Unsupported protobuf wire type ${wireType}.`);
}
function decodeTickPayload(buffer) {
  const cursor = { offset: 0 };
  const tick = {};
  while (cursor.offset < buffer.length) {
    const key = readVarint(buffer, cursor);
    const field = key >>> 3;
    const wireType = key & 7;
    if (wireType === 0 && [1, 4, 5].includes(field)) {
      const value = readVarint(buffer, cursor);
      if (field === 1) tick.instrument_id = value;
      if (field === 4) tick.last_trade_price = value;
      if (field === 5) tick.last_trade_time = value;
    } else skipField(buffer, cursor, wireType, field);
  }
  return tick;
}
function decodeServerFrame(data) {
  const buffer = Buffer.from(data);
  const cursor = { offset: 0 };
  while (cursor.offset < buffer.length) {
    const key = readVarint(buffer, cursor);
    const field = key >>> 3;
    const wireType = key & 7;
    if ([2, 3, 4].includes(field) && wireType === 2) {
      const length = readVarint(buffer, cursor);
      if (length > buffer.length - cursor.offset) throw new Error('Truncated protobuf tick payload.');
      const payload = buffer.subarray(cursor.offset, cursor.offset + length);
      cursor.offset += length;
      return decodeTickPayload(payload);
    }
    skipField(buffer, cursor, wireType, field);
  }
  return null;
}

function scheduleReconnect(state, connect) {
  if (state.stopped || state.timer || state.connecting) return;
  const wait = state.delay;
  state.delay = Math.min(30000, state.delay * 2);
  state.timer = setTimeout(() => { state.timer = null; connect(); }, wait);
  state.timer.unref?.();
}
function marketTickUrl() { return marketData.websocketUrl('/stream/marketdata'); }
function orderStreamUrl() { return sahiOrders.websocketUrl('/stream/orders'); }

async function connectTicks() {
  if (tickState.stopped || tickState.connecting || tickState.socket || !tickListeners.size) return;
  tickState.connecting = true;
  try {
    const token = await sahiOrders.accessToken(tickState.forceToken);
    tickState.forceToken = false;
    if (tickState.stopped || !tickListeners.size) return;
    const socket = new WebSocket(marketTickUrl(), { headers: { authorization: `Bearer ${token}` } });
    tickState.socket = socket;
    socket.on('open', () => {
      tickState.delay = 1000;
      const ids = [...tickListeners.keys()];
      if (ids.length) socket.send(encodeSubscribe(ids));
    });
    socket.on('message', data => {
      try {
        const tick = decodeServerFrame(data);
        if (!tick || !Number.isSafeInteger(tick.instrument_id) || !Number.isSafeInteger(tick.last_trade_price) || tick.last_trade_price <= 0) return;
        tick.receivedAt = Date.now();
        if (tickListeners.has(String(tick.instrument_id))) observeTick(tick);
        latestTicks.set(String(tick.instrument_id), tick);
        for (const listener of tickListeners.get(String(tick.instrument_id)) || []) listener(tick);
      } catch (error) { forming.clear(); console.error(`SAHI tick decode failed: ${error.message}`); }
    });
    socket.on('close', code => {
      forming.clear();
      if (tickState.socket === socket) tickState.socket = null;
      if (code === 4401) tickState.forceToken = true;
      scheduleReconnect(tickState, connectTicks);
    });
    socket.on('error', error => console.error(`SAHI market tick stream error: ${error.message}`));
  } catch (error) {
    console.error(`SAHI market tick stream connect failed: ${error.message}`);
    scheduleReconnect(tickState, connectTicks);
  } finally { tickState.connecting = false; }
}

async function connectOrders() {
  if (orderState.stopped || orderState.connecting || orderState.socket || !orderListeners.size) return;
  orderState.connecting = true;
  try {
    const token = await sahiOrders.accessToken(orderState.forceToken);
    orderState.forceToken = false;
    if (orderState.stopped || !orderListeners.size) return;
    const socket = new WebSocket(orderStreamUrl(), { headers: { authorization: `Bearer ${token}` } });
    orderState.socket = socket;
    socket.on('open', () => { orderState.delay = 1000; });
    socket.on('message', data => {
      try {
        const order = JSON.parse(String(data));
        if (!order?.order_id) return;
        const id = String(order.order_id);
        const seen = latestOrders.get(id);
        if (seen && Number(seen.last_modified_at || 0) > Number(order.last_modified_at || 0)) return;
        latestOrders.set(id, order);
        for (const listener of orderListeners) listener(order);
      } catch (error) { console.error(`SAHI order update decode failed: ${error.message}`); }
    });
    socket.on('close', code => {
      if (orderState.socket === socket) orderState.socket = null;
      if (code === 4401) orderState.forceToken = true;
      scheduleReconnect(orderState, connectOrders);
    });
    socket.on('error', error => console.error(`SAHI order stream error: ${error.message}`));
  } catch (error) {
    console.error(`SAHI order stream connect failed: ${error.message}`);
    scheduleReconnect(orderState, connectOrders);
  } finally { orderState.connecting = false; }
}

function subscribeTicks(instrumentIds, listener) {
  const ids = [...new Set((instrumentIds || []).map(Number).filter(Number.isSafeInteger))];
  for (const id of ids) {
    const key = String(id);
    if (!tickListeners.has(key)) {
      tickListeners.set(key, new Set());
      if (tickState.socket?.readyState === WebSocket.OPEN) tickState.socket.send(encodeSubscribe([id]));
    }
    tickListeners.get(key).add(listener);
  }
  tickState.stopped = false;
  connectTicks();
  return () => {
    for (const id of ids) {
      const key = String(id);
      const listeners = tickListeners.get(key);
      listeners?.delete(listener);
      if (listeners?.size === 0) { tickListeners.delete(key); forming.delete(key); }
    }
    if (!tickListeners.size) {
      tickState.stopped = true;
      clearTimeout(tickState.timer); tickState.timer = null;
      tickState.socket?.close(1000, 'No active market listeners');
    }
  };
}
function subscribeOrderUpdates(listener) {
  orderListeners.add(listener);
  orderState.stopped = false;
  connectOrders();
  return () => {
    orderListeners.delete(listener);
    if (!orderListeners.size) {
      orderState.stopped = true;
      clearTimeout(orderState.timer); orderState.timer = null;
      orderState.socket?.close(1000, 'No active order listeners');
    }
  };
}
function tickSnapshot(instrumentIds) {
  const result = {};
  for (const id of instrumentIds || []) {
    const tick = latestTicks.get(String(id));
    if (tick) result[String(id)] = { ...tick, last_trade_time: tick.last_trade_time, best_buys: [], best_sells: [] };
  }
  return result;
}
function orderOverlay() { return [...latestOrders.values()]; }
function status() {
  return {
    market: { connected: tickState.socket?.readyState === WebSocket.OPEN, instruments: [...tickListeners.keys()], lastTicks: [...latestTicks.values()].map(({ instrument_id, receivedAt }) => ({ instrument_id, receivedAt })) },
    orders: { connected: orderState.socket?.readyState === WebSocket.OPEN, trackedOrderUpdates: latestOrders.size }
  };
}

module.exports = { subscribeTicks, subscribeOrderUpdates, tickSnapshot, orderOverlay, status, decodeServerFrame, formingCandle };
if (process.env.NODE_TEST_CONTEXT) module.exports.observeTick = observeTick;
