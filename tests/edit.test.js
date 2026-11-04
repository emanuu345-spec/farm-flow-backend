// Editing and deleting records, and removing team members.
process.env.JWT_SECRET = 'x'.repeat(48);
process.env.FRONTEND_URL = 'https://app.farmflow.test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signFarmToken } = require('../src/lib/tokens');
const { makeDb } = require('./_fakeDb');

const farm = (id) => ({ id, name: `Farm ${id}`, location: '', status: 'ACTIVE', milkTarget: 50, standardRate: 60, kccRate: 45 });
const user = (id, farmId, role) => ({ id, farmId, role, name: id, login: id.toLowerCase(), email: null, active: true, password: 'x', createdAt: new Date() });
const day = new Date('2026-11-04T00:00:00Z');

const db = makeDb({
  farm: [farm('A'), farm('B')],
  user: [user('ownerA', 'A', 'OWNER'), user('manager', 'A', 'MANAGER'), user('staff', 'A', 'STAFF'), user('milker', 'A', 'MILKER'), user('viewer', 'A', 'VIEWER'), user('ownerB', 'B', 'OWNER'), user('staffB', 'B', 'STAFF')],
  cow: [{ id: 'cowA', farmId: 'A', name: 'Daisy', tag: 'T1', type: 'MILKING', status: 'ACTIVE', createdAt: new Date() }],
  milkEntry: [{ id: 'mA', farmId: 'A', cowId: 'cowA', date: day, shift: 'MORNING', litres: 8, createdAt: new Date() }, { id: 'mB', farmId: 'B', cowId: 'cowB', date: day, shift: 'MORNING', litres: 3, createdAt: new Date() }, { id: 'mA2', farmId: 'A', cowId: 'cowA', date: day, shift: 'EVENING', litres: 30, createdAt: new Date() }],
  sale: [{ id: 'sA', farmId: 'A', date: day, customer: 'KCC', category: 'KCC', litres: 10, rate: 45, amount: 450, status: 'PENDING', paymentRef: null, createdAt: new Date() }],
  expense: [{ id: 'eA', farmId: 'A', date: day, category: 'FEED', supplier: 'Feeds', description: 'Meal', amount: 1000, paymentStatus: 'CREDIT', createdAt: new Date() }],
  supplier: [{ id: 'spA', farmId: 'A', name: 'Dr Akinyi', role: 'Vet', phone: '0712', status: 'ACTIVE', notes: null, createdAt: new Date() }],
});

let server;
let base;
test.before(async () => {
  server = createApp({ prisma: db }).listen(0);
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

test('a milk entry can be corrected', async () => {
  const res = await call('PATCH', '/api/milk/entries/mA', { as: 'staff', body: { litres: 9.5, notes: 'recount' } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.litres, 9.5);
  assert.equal(body.notes, 'recount');
  assert.equal(body.time, 'morning');
});

test('editing a sale recalculates the amount', async () => {
  const res = await call('PATCH', '/api/sales/sA', { as: 'staff', body: { litres: 20, status: 'paid' } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.amount, 900);
  assert.equal(body.status, 'paid');
});

test('an expense and a contact can be edited', async () => {
  const e = await call('PATCH', '/api/expenses/eA', { as: 'manager', body: { amount: 1200, paymentStatus: 'paid' } });
  assert.equal(e.status, 200);
  assert.equal((await e.json()).amount, 1200);
  const s = await call('PATCH', '/api/suppliers/spA', { as: 'manager', body: { phone: '0799', notes: 'Call after 5' } });
  assert.equal(s.status, 200);
  assert.equal((await s.json()).notes, 'Call after 5');
});

test('bad edits are refused and other farms cannot be edited', async () => {
  assert.equal((await call('PATCH', '/api/milk/entries/mA', { as: 'staff', body: { litres: -4 } })).status, 400);
  assert.equal((await call('PATCH', '/api/milk/entries/mB', { as: 'staff', body: { litres: 1 } })).status, 404);
  assert.equal((await call('PATCH', '/api/sales/nope', { as: 'staff', body: { litres: 1 } })).status, 404);
});

test('who may edit and who may delete', async () => {
  assert.equal((await call('PATCH', '/api/milk/entries/mA', { as: 'viewer', body: { litres: 1 } })).status, 403);
  assert.equal((await call('PATCH', '/api/suppliers/spA', { as: 'milker', body: { phone: '1' } })).status, 403);
  assert.equal((await call('DELETE', '/api/suppliers/spA', { as: 'staff' })).status, 403);
  assert.equal((await call('DELETE', '/api/suppliers/spA', { as: 'manager' })).status, 204);
  assert.equal((await call('DELETE', '/api/expenses/eA', { as: 'ownerA' })).status, 204);
});

test('the owner can rename a team member', async () => {
  assert.equal((await call('PATCH', '/api/staff/milker', { as: 'ownerA', body: { name: 'Peter Otieno' } })).status, 204);
  const list = await (await call('GET', '/api/staff', { as: 'ownerA' })).json();
  assert.equal(list.find((p) => p.id === 'milker').name, 'Peter Otieno');
  assert.equal((await call('PATCH', '/api/staff/milker', { as: 'manager', body: { name: 'X' } })).status, 403);
});

test('removing a team member deletes the account, never the owner or another farm', async () => {
  assert.equal((await call('DELETE', '/api/staff/viewer', { as: 'manager' })).status, 403);
  assert.equal((await call('DELETE', '/api/staff/ownerA', { as: 'ownerA' })).status, 404);
  assert.equal((await call('DELETE', '/api/staff/staffB', { as: 'ownerA' })).status, 404);
  assert.equal((await call('DELETE', '/api/staff/viewer', { as: 'ownerA' })).status, 204);
  // their token stops working at once
  assert.equal((await call('GET', '/api/cows', { as: 'viewer' })).status, 401);
  const list = await (await call('GET', '/api/staff', { as: 'ownerA' })).json();
  assert.ok(!list.some((p) => p.id === 'viewer'));
  // the records they could have entered remain
  assert.equal((await call('GET', '/api/milk/entries', { as: 'ownerA' })).status, 200);
});
