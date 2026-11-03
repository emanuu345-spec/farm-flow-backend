// Per-farm Till setup and the Daraja callback. Payments must land in the farm that owns the URL, once.
process.env.JWT_SECRET = 'x'.repeat(48);
process.env.API_PUBLIC_URL = 'https://api.farmflow.test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signFarmToken } = require('../src/lib/tokens');
const { makeDb } = require('./_fakeDb');

const farm = (id) => ({ id, name: `Farm ${id}`, location: '', status: 'ACTIVE', milkTarget: 0, standardRate: 60, kccRate: 45 });
const user = (id, farmId, role) => ({ id, farmId, role, name: id, login: id.toLowerCase(), active: true, password: 'x' });

const db = makeDb({
  farm: [farm('A'), farm('B')],
  user: [user('ownerA', 'A', 'OWNER'), user('staffA', 'A', 'STAFF'), user('ownerB', 'B', 'OWNER')],
});

let server;
let base;
test.before(async () => {
  server = createApp({ prisma: db, probeLimit: 1000 }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const call = (method, path, { as, body } = {}) =>
  fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(as ? { Authorization: `Bearer ${signFarmToken({ id: as })}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const setup = async (as, body = {}) => {
  const res = await call('POST', '/api/till-settings', { as, body });
  assert.equal(res.status, 201);
  const data = await res.json();
  return { ...data, token: data.confirmationPath.split('/confirmation/')[1] };
};
const payload = (over = {}) => ({ TransactionType: 'Pay Bill', TransID: 'QJK4M9P2', TransTime: '20261103081500', TransAmount: '600.00', BusinessShortCode: '174379', MSISDN: '254700000001', FirstName: 'Jane', LastName: 'Wanjiru', ...over });
const confirm = (token, body) => call('POST', `/api/till/confirmation/${token}`, { body });
const paymentsOf = (farmId) => db._tables.mpesaPayment.filter((p) => p.farmId === farmId);

let tillA;
let tillB;

test('the owner sets up the farm Till; the URL is shown once and only its hash is stored', async () => {
  tillA = await setup('ownerA', { shortcode: '174379' });
  assert.match(tillA.token, /^[0-9a-f]{64}$/);
  assert.equal(tillA.confirmationUrl, `https://api.farmflow.test/api/till/confirmation/${tillA.token}`);
  assert.ok(!/mpesa|safaricom|sql|exe|cmd/i.test(tillA.confirmationUrl), 'Daraja would reject this URL');
  const row = db._tables.tillConfig.find((t) => t.farmId === 'A');
  assert.equal(row.shortcode, '174379');
  assert.notEqual(row.callbackToken, tillA.token);
  assert.ok(!JSON.stringify(row).includes(tillA.token), 'the token itself was stored');

  const status = await (await call('GET', '/api/till-settings', { as: 'ownerA' })).json();
  assert.deepEqual(status, { configured: true, shortcode: '174379', active: true });
  assert.ok(!JSON.stringify(status).includes(tillA.token));

  tillB = await setup('ownerB', { shortcode: '555000' });
  assert.notEqual(tillA.token, tillB.token);
});

test('staff cannot set up or change the Till', async () => {
  assert.equal((await call('POST', '/api/till-settings', { as: 'staffA', body: {} })).status, 403);
  assert.equal((await call('GET', '/api/till-settings', { as: 'staffA' })).status, 403);
  assert.equal((await call('PATCH', '/api/till-settings', { as: 'staffA', body: { active: false } })).status, 403);
});

test("a payment to Farm A's URL is booked to Farm A only", async () => {
  const res = await confirm(tillA.token, payload());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ResultCode: 0, ResultDesc: 'Accepted' });

  assert.equal(paymentsOf('A').length, 1);
  assert.equal(paymentsOf('B').length, 0);
  const p = paymentsOf('A')[0];
  assert.equal(p.transactionId, 'QJK4M9P2');
  assert.equal(p.amount, 600);
  assert.equal(p.customer, 'Jane Wanjiru');
  assert.equal(p.litres, 10); // 600 / 60 per litre
  assert.equal(p.status, 'REVIEW');
  assert.equal(p.receivedAt.toISOString(), '2026-11-03T05:15:00.000Z'); // 08:15 Kenyan time

  const seenByA = await (await call('GET', '/api/payments', { as: 'ownerA' })).json();
  const seenByB = await (await call('GET', '/api/payments', { as: 'ownerB' })).json();
  assert.equal(seenByA.length, 1);
  assert.equal(seenByB.length, 0);
  assert.ok(db._tables.activity.some((a) => a.farmId === 'A' && a.title === 'Payment needs review'));
  assert.ok(!db._tables.activity.some((a) => a.farmId === 'B'));
});

test('a Safaricom retry of the same payment is acknowledged but not duplicated', async () => {
  const activityBefore = db._tables.activity.length;
  for (let i = 0; i < 3; i += 1) assert.equal((await confirm(tillA.token, payload())).status, 200);
  assert.equal(paymentsOf('A').length, 1);
  assert.equal(db._tables.activity.length, activityBefore, 'a duplicate callback added activity');
});

test('the same M-Pesa code can be recorded by two different farms', async () => {
  assert.equal((await confirm(tillB.token, payload({ BusinessShortCode: '555000' }))).status, 200);
  assert.equal(paymentsOf('B').length, 1);
  assert.equal(paymentsOf('A').length, 1);
});

test('the farm comes from the URL, never from the payload', async () => {
  const res = await confirm(tillA.token, payload({ TransID: 'FARMID01', farmId: 'B', FarmId: 'B' }));
  assert.equal(res.status, 200);
  assert.ok(paymentsOf('A').some((p) => p.transactionId === 'FARMID01'));
  assert.ok(!paymentsOf('B').some((p) => p.transactionId === 'FARMID01'));
});

test('a wrong or malformed token is a 404 and records nothing', async () => {
  const before = db._tables.mpesaPayment.length;
  assert.equal((await confirm('f'.repeat(64), payload({ TransID: 'NOPE0001' }))).status, 404);
  assert.equal((await confirm('short', payload({ TransID: 'NOPE0002' }))).status, 404);
  assert.equal((await confirm('x'.repeat(64), payload({ TransID: 'NOPE0003' }))).status, 404);
  assert.equal(db._tables.mpesaPayment.length, before);
});

test("a payment for another Till number is rejected, not booked to this farm", async () => {
  const before = paymentsOf('A').length;
  const res = await confirm(tillA.token, payload({ TransID: 'WRONGTILL1', BusinessShortCode: '555000' }));
  assert.equal(res.status, 400);
  assert.equal((await res.json()).ResultCode, 'C2B00016');
  assert.equal(paymentsOf('A').length, before);
});

test('unreadable payloads are rejected', async () => {
  assert.equal((await confirm(tillA.token, {})).status, 400);
  assert.equal((await confirm(tillA.token, payload({ TransAmount: '-5', TransID: 'NEG1' }))).status, 400);
  assert.equal((await confirm(tillA.token, payload({ TransAmount: 'abc', TransID: 'NAN1' }))).status, 400);
});

test('a payment whose code and amount match a recorded sale is matched automatically', async () => {
  db._tables.sale.push({ id: 'sA', farmId: 'A', date: new Date(), customer: 'School', category: 'SCHOOL', litres: 12, rate: 50, amount: 600, status: 'PENDING', paymentRef: 'MATCH0001', createdAt: new Date() });
  assert.equal((await confirm(tillA.token, payload({ TransID: 'match0001' }))).status, 200);
  const p = paymentsOf('A').find((x) => x.transactionId === 'MATCH0001');
  assert.equal(p.status, 'MATCHED');
  assert.equal(p.litres, 12);
  // Same code but a different amount stays for review.
  db._tables.sale.push({ id: 'sA2', farmId: 'A', date: new Date(), customer: 'Shop', category: 'LOCAL', litres: 5, rate: 50, amount: 250, status: 'PENDING', paymentRef: 'MATCH0002', createdAt: new Date() });
  await confirm(tillA.token, payload({ TransID: 'MATCH0002', TransAmount: '300' }));
  assert.equal(paymentsOf('A').find((x) => x.transactionId === 'MATCH0002').status, 'REVIEW');
});

test("another farm's sale never matches this farm's payment", async () => {
  db._tables.sale.push({ id: 'sB', farmId: 'B', date: new Date(), customer: 'B Shop', category: 'LOCAL', litres: 10, rate: 60, amount: 600, status: 'PENDING', paymentRef: 'CROSS0001', createdAt: new Date() });
  await confirm(tillA.token, payload({ TransID: 'CROSS0001' }));
  assert.equal(paymentsOf('A').find((x) => x.transactionId === 'CROSS0001').status, 'REVIEW');
});

test('the validation URL answers for an active Till and 404s otherwise', async () => {
  const ok = await call('POST', `/api/till/validation/${tillA.token}`, { body: payload() });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).ResultCode, 0);
  assert.equal((await call('POST', `/api/till/validation/${'a'.repeat(64)}`, { body: payload() })).status, 404);
});

test('switching the Till off stops payments; switching it on restores them', async () => {
  assert.equal((await call('PATCH', '/api/till-settings', { as: 'ownerA', body: { active: false } })).status, 200);
  assert.equal((await confirm(tillA.token, payload({ TransID: 'OFF0001' }))).status, 404);
  assert.ok(!paymentsOf('A').some((p) => p.transactionId === 'OFF0001'));
  await call('PATCH', '/api/till-settings', { as: 'ownerA', body: { active: true } });
  assert.equal((await confirm(tillA.token, payload({ TransID: 'ON0001' }))).status, 200);
});

test('setting up again rotates the URL: the old one stops working at once', async () => {
  const fresh = await setup('ownerA');
  assert.notEqual(fresh.token, tillA.token);
  assert.equal((await confirm(tillA.token, payload({ TransID: 'OLD0001' }))).status, 404);
  assert.equal((await confirm(fresh.token, payload({ TransID: 'NEW0001' }))).status, 200);
  assert.equal(db._tables.tillConfig.filter((t) => t.farmId === 'A').length, 1);
  tillA = fresh;
  // Rotating Farm A's URL did not touch Farm B's.
  assert.equal((await confirm(tillB.token, payload({ TransID: 'BSTILL1', BusinessShortCode: '555000' }))).status, 200);
});

test('a Till number can belong to only one farm', async () => {
  assert.equal((await call('PATCH', '/api/till-settings', { as: 'ownerA', body: { shortcode: '555000' } })).status, 409);
  assert.equal(db._tables.tillConfig.find((t) => t.farmId === 'A').shortcode, '174379');
  assert.equal((await call('PATCH', '/api/till-settings', { as: 'ownerA', body: { shortcode: 'abc' } })).status, 400);
});

test('guessing tokens is rate limited', async () => {
  const limited = createApp({ prisma: db, probeLimit: 3 }).listen(0);
  await new Promise((r) => limited.once('listening', r));
  const url = `http://127.0.0.1:${limited.address().port}/api/till/confirmation/${'0'.repeat(64)}`;
  const statuses = [];
  for (let i = 0; i < 5; i += 1) statuses.push((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status);
  limited.close();
  assert.deepEqual(statuses, [404, 404, 404, 429, 429]);
});
