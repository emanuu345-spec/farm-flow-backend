// Milk cannot be sold or used beyond what was milked that day unless a reason is given,
// and a payment can be recorded by pasting the M-Pesa message.
process.env.JWT_SECRET = 'x'.repeat(48);

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signFarmToken } = require('../src/lib/tokens');
const { localDate, dayStart } = require('../src/lib/dates');
const { parseMpesaSms } = require('../src/lib/mpesaSms');
const { makeDb } = require('./_fakeDb');

const today = localDate();
const db = makeDb({
  farm: [{ id: 'A', name: 'Farm A', location: '', status: 'ACTIVE', milkTarget: 0, standardRate: 60, kccRate: 45 }],
  user: [{ id: 'owner', farmId: 'A', role: 'OWNER', name: 'o', login: 'o', email: null, active: true, password: 'x', createdAt: new Date() }],
  milkEntry: [{ id: 'm1', farmId: 'A', cowId: 'c', date: dayStart(today), shift: 'MORNING', litres: 40, createdAt: new Date() }],
});

let server; let base;
test.before(async () => { server = createApp({ prisma: db }).listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => server.close());
const call = (method, path, body) => fetch(base + path, { method, headers: { Authorization: `Bearer ${signFarmToken({ id: 'owner' })}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
const sale = (litres, extra = {}) => ({ date: today, customer: 'School', category: 'school', litres, rate: 60, status: 'paid', ...extra });

test('a sale within the milk of the day is accepted and the summary shows sold and remaining', async () => {
  assert.equal((await call('POST', '/api/sales', sale(25))).status, 201);
  const s = await (await call('GET', '/api/farm/summary')).json();
  assert.equal(s.soldLitres, 25);
  assert.equal(s.remainingLitres, 15);
});

test('selling more than is left is refused with a clear message', async () => {
  const res = await call('POST', '/api/sales', sale(16));
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.code, 'OVER_ALLOCATED');
  assert.equal(body.remaining, 15);
  assert.equal((await call('POST', '/api/sales', sale(16, { overrideReason: 'abc' }))).status, 409, 'a reason must be meaningful');
});

test('a reason lets the sale through and is kept on the sale', async () => {
  const res = await call('POST', '/api/sales', sale(20, { overrideReason: 'Bought 20 L from a neighbour' }));
  assert.equal(res.status, 201);
  assert.equal((await res.json()).overrideReason, 'Bought 20 L from a neighbour');
});

test('another day with no milk cannot be sold from', async () => {
  const res = await call('POST', '/api/sales', { ...sale(5), date: '2020-01-01' });
  assert.equal(res.status, 409);
});

test('the M-Pesa message reader understands common messages', () => {
  const a = parseMpesaSms('UEI7X8Y9Z0 Confirmed. Ksh840.00 received from JOHN KAMAU 0712345678 on 4/11/26 at 7:15 PM. New balance is Ksh 1,000.');
  assert.equal(a.transactionId, 'UEI7X8Y9Z0');
  assert.equal(a.amount, 840);
  assert.equal(a.customer, 'JOHN KAMAU');
  assert.equal(a.phone, '0712345678');
  assert.equal(a.receivedAt.toISOString(), '2026-11-04T16:15:00.000Z');
  const b = parseMpesaSms('SK12AB34CD Confirmed. You have received Ksh1,250.50 from MARY 0722***456 on 5/11/26 at 6:05 AM');
  assert.equal(b.amount, 1251);
  assert.equal(parseMpesaSms('hello there, call me later'), null);
});

test('pasting a message records a payment once', async () => {
  const msg = 'QWE4R5T6Y7 Confirmed. Ksh500.00 received from PETER NJOROGE 0733123456 on 4/11/26 at 8:00 AM.';
  const first = await call('POST', '/api/payments/paste', { message: msg });
  assert.equal(first.status, 201);
  const body = await first.json();
  assert.equal(body.amount, 500);
  assert.equal(body.status, 'review');
  assert.equal((await call('POST', '/api/payments/paste', { message: msg })).status, 409);
  assert.equal((await call('POST', '/api/payments/paste', { message: 'not an mpesa message at all' })).status, 422);
});
