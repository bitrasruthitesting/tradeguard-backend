'use strict';

const MODIFIABLE_STATES = new Set(['OPEN', 'OPENPARTIAL']);
const orderStatus = order => String(order?.status || order?.order_status || '').toUpperCase().replaceAll('_', '').replaceAll(' ', '');
const isInvalidOrderState = error => error?.code === 'INVALID_ORDER_STATE' || /not in a modifiable state|invalid order state/i.test(String(error?.message || ''));

async function modifyProtectiveStop({ sahi, market, plan, orderId, trigger, limit, setState, guardian }) {
  const id = String(orderId || '');
  const symbol = String(plan?.entrySymbol || 'the selected contract');
  const fields = { price: Math.round(Number(limit) * 100), trigger_price: Math.round(Number(trigger) * 100) };

  const readOrder = async () => {
    const orders = await sahi.orders();
    return orders.find(item => String(item.order_id || item.orderId || '') === id) || null;
  };
  const reconcile = current => {
    const state = orderStatus(current) || 'not found';
    const message = `SAHI will not modify protective stop ${id} for ${symbol}: its latest status is ${state}. The live plan is paused; check the open position and stop in SAHI, then restore protection or resume only after reconciling them.`;
    plan.paused = true;
    setState('PROTECTION_RECONCILIATION', message, { lastEvent: { type: 'STOP_MODIFY_RECONCILIATION', at: Date.now(), orderId: id, orderStatus: state, trigger, limit } });
    guardian.pushAlert({ type: 'SYSTEM', priority: 'P0', title: `${market} protective stop needs review`, message, action: `Check the ${market} position and protective order ${id} directly in SAHI now.` });
  };

  // SAHI only permits PUT modifications for Open/OpenPartial orders. Refresh
  // the order book immediately before the write to avoid acting on the stale
  // snapshot fetched earlier in the monitor tick.
  let current = await readOrder();
  if (!current || !MODIFIABLE_STATES.has(orderStatus(current))) {
    reconcile(current);
    return false;
  }

  try {
    // The SL-LMT type is already set. Send only the changed price fields.
    await sahi.modifyOrder(id, fields);
    return true;
  } catch (error) {
    if (!isInvalidOrderState(error)) throw error;

    // A fill/cancel can race the order-book read. Reconcile once, and retry
    // the idempotent price update only if SAHI still reports it modifiable.
    current = await readOrder();
    if (current && MODIFIABLE_STATES.has(orderStatus(current))) {
      try {
        await sahi.modifyOrder(id, fields);
        return true;
      } catch (retryError) {
        if (!isInvalidOrderState(retryError)) throw retryError;
        current = await readOrder();
      }
    }
    reconcile(current);
    return false;
  }
}

module.exports = { modifyProtectiveStop };
