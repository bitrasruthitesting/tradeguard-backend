'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCsv, marketOptions, findUnderlyingInstrument, istSessionStart } = require('../src/sahiMarketData');

test('parses RFC 4180 escaped commas, quotes and CRLF lines', () => {
  const rows = parseCsv('id,symbol,segment,company_name\r\n1,"NIFTY, 50",NSE,"Index ""sample"""\r\n');
  assert.deepEqual(rows, [{ id: '1', symbol: 'NIFTY, 50', segment: 'NSE', company_name: 'Index "sample"' }]);
});

test('pairs only matching CE and PE contracts and returns exact instrument metadata', () => {
  const master = { date: '2026-12-18', loadedAt: 123, instruments: [
    { id: 11, symbol: 'NIFTYCE', underlying: 'NIFTY', exchange: 'NSE', segment: 'NFO', type: 'OPTIDX', optionType: 'CE', expiry: '2026-12-22', strike: 25000, lotSize: 65, tickSizePaise: 5, priceMultiplier: 1 },
    { id: 12, symbol: 'NIFTYPE', underlying: 'NIFTY', exchange: 'NSE', segment: 'NFO', type: 'OPTIDX', optionType: 'PE', expiry: '2026-12-22', strike: 25000, lotSize: 65, tickSizePaise: 5, priceMultiplier: 1 },
    { id: 13, symbol: 'NIFTYCEONLY', underlying: 'NIFTY', exchange: 'NSE', segment: 'NFO', type: 'OPTIDX', optionType: 'CE', expiry: '2026-12-22', strike: 25100, lotSize: 65, tickSizePaise: 5, priceMultiplier: 1 }
  ] };
  const found = marketOptions(master, 'NIFTY');
  assert.deepEqual(found.expiries, ['2026-12-22']);
  assert.equal(found.contracts.length, 1);
  assert.equal(found.contracts[0].CE.id, 11);
  assert.equal(found.contracts[0].PE.id, 12);
  assert.throws(() => marketOptions(master, 'BANKNIFTY'), /Market must be NIFTY or GOLDM/);
});

test('finds the NIFTY index and nearest GOLDM future as ATM anchors', () => {
  const master = { instruments: [
    { id: 10, type: 'IDX', exchange: 'NSE', symbol: '', companyName: 'Nifty 50' },
    { id: 20, type: 'FUTBAS', underlying: 'GOLDM', expiry: '2027-01-05', optionType: '' },
    { id: 21, type: 'FUTBAS', underlying: 'GOLDM', expiry: '2027-02-02', optionType: '' },
    { id: 30, type: 'OPTFUT', underlying: 'GOLDM', expiry: '2027-01-05', optionType: 'CE' }
  ] };
  assert.equal(findUnderlyingInstrument(master, 'NIFTY').id, 10);
  assert.equal(findUnderlyingInstrument(master, 'GOLDM').id, 20);
});

test('uses the first completed session candle open for each market ATM anchor', () => {
  assert.equal(new Date(istSessionStart('2026-12-22', 'NIFTY')).toISOString(), '2026-12-22T03:45:00.000Z');
  assert.equal(new Date(istSessionStart('2026-12-22', 'GOLDM')).toISOString(), '2026-12-22T03:30:00.000Z');
});
