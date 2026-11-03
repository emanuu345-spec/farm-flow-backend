// Farm routes and tenant isolation. Two farms (A and B) hold data; every test
// signs in as a user of one farm and tries to see or change the other's.
process.env.JWT_SECRET = 'x'.repeat(48);

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signFarmToken } = require('../src/lib/tokens');
const { localDate, dayStart } = require('../src/lib/dates');
const { makeDb } = require('./_fakeDb');

const today = localDate();
const farm = (id, status = 'ACTIVE') => ({ id, name: `Farm ${id}`, location: '', status, milkTarget: 100, standardRate: 60, kccRate: 45 });
const user = (id, farmId, role) => ({ id, farmId, role, name: id, login: id, active: true, password: 'x' });

const db = makeDb({
  farm: [farm('A'), farm('B'), farm('S', 'SUSPENDED')],
  user: [user('ownerA', 'A', 'OWNER'), user('staffA', 'A', 'STAFF'), user('ownerB', 'B', 'OWNER'), user('staffB', 'B', 'STAFF'), user('ownerS', 'S', 'OWNER')],
  cow: [
    { id: 'cowA', farmId: 'A', tag: 'T1', name: 'Wanjiku', type: 'MILKING', status: 'ACTIVE', dailyAverage: 8, lastCalving: null, notes: null, createdAt: new Date(1) },
    { id: 'cowB', farmId: 'B', tag: 'T1', name: 'Njeri', type: 'MILKING', status: 'ACTIVE', dailyAverage: 9, lastCalving: null, notes: null, createdAt: new Date(2) },
  ],
  milkEntry: [
    { id: 'milkB', farmId: 'B', cowId: 'cowB', date: dayStart(today), shift: 'MORNING', litres: 12, notes: null, createdAt: new Date(3) },
  ],
  sale: [{ id: 'saleB', farmId: 'B', date: dayStart(today), customer: 'B Dairy', category: 'KCC', litres: 50, rate: 45, amount: 2250, status: 'PAID', paymentRef: null, createdAt: new Date(4) }],
  expense: [{ id: 'expB', farmId: 'B', date: dayStart(today), category: 'FEED', supplier: 'B Feeds', description: 'Dairy meal', amount: 5000, paymentStatus: 'PAID', createdAt: new Date(5) }],
  supplier: [{ id: 'supB', farmId: 'B', name: 'Dr B', role: 'Vet', phone: '0700', status: 'ACTIVE', notes: null, createdAt: new Date(6) }],
  mpesaPayment: [{ id: 'payB', farmId: 'B', transactionId: 'QB1', amount: 2250, phone: '2547', customer: 'B Customer', litres: 50, status: 'REVIEW', receivedAt: new Date(7), createdAt: new Date(7) }],
  activity: [{ id: 'actB', farmId: 'B', type: 'MILK', title: 'B secret activity', detail: 'x', createdAt: new Date() }],
});

let server;
let base;
test.before(async () => {
  server = createApp({ prisma: db }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const as = (userId, method, path, body) =>
  fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${signFarmToken({ id: userId })}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const json = async (res) => res.json();

// ── Farm A can only see its own data ──────────────────────────────────────────

test('Farm A sees only its own rows on every list', async () => {
  for (const path of ['/api/cows', '/api/milk/entries?range=month', '/api/sales', '/api/expenses', '/api/suppliers', '/api/payments', '/api/activity']) {
    const rows = await json(await as('ownerA', 'GET', path));
    assert.ok(Array.isArray(rows), path);
    assert.ok(!JSON.stringify(rows).includes('B '), `${path} leaked Farm B data`);
    assert.ok(!JSON.stringify(rows).includes('cowB') && !JSON.stringify(rows).includes('Njeri'), `${path} leaked Farm B data`);
  }
  const cows = await json(await as('ownerA', 'GET', '/api/cows'));
  assert.deepEqual(cows.map((c) => c.id), ['cowA']);
});

test("Farm A's dashboard summary does not include Farm B's milk or sales", async () => {
  const summary = await json(await as('ownerA', 'GET', '/api/farm/summary'));
  assert.equal(summary.todayLitres, 0);
  assert.equal(summary.todayRevenue, 0);
  assert.equal(summary.activeCows, 1);
  const b = await json(await as('ownerB', 'GET', '/api/farm/summary'));
  assert.equal(b.todayLitres, 12);
  assert.equal(b.todayRevenue, 2250);
});

test('settings are per farm', async () => {
  assert.equal((await json(await as('ownerA', 'GET', '/api/settings'))).farmName, 'Farm A');
  assert.equal((await json(await as('ownerB', 'GET', '/api/settings'))).farmName, 'Farm B');
});

// ── Farm A cannot touch Farm B's records by id ────────────────────────────────

test("Farm A cannot edit or delete Farm B's records", async () => {
  assert.equal((await as('ownerA', 'PATCH', '/api/cows/cowB', { name: 'Hacked' })).status, 404);
  assert.equal((await as('ownerA', 'DELETE', '/api/cows/cowB')).status, 404);
  assert.equal((await as('ownerA', 'DELETE', '/api/milk/entries/milkB')).status, 404);
  assert.equal((await as('ownerA', 'DELETE', '/api/sales/saleB')).status, 404);
  assert.equal((await as('ownerA', 'DELETE', '/api/expenses/expB')).status, 404);
  assert.equal((await as('ownerA', 'DELETE', '/api/suppliers/supB')).status, 404);
  assert.equal((await as('ownerA', 'PATCH', '/api/payments/payB', { status: 'matched' })).status, 404);
  // ...and nothing of Farm B changed.
  assert.equal(db._tables.cow.find((c) => c.id === 'cowB').name, 'Njeri');
  for (const [table, id] of [['milkEntry', 'milkB'], ['sale', 'saleB'], ['expense', 'expB'], ['supplier', 'supB']]) {
    assert.ok(db._tables[table].some((r) => r.id === id), `${table} ${id} was deleted`);
  }
  assert.equal(db._tables.mpesaPayment.find((p) => p.id === 'payB').status, 'REVIEW');
});

test("Farm A cannot record milk against Farm B's cow", async () => {
  const res = await as('ownerA', 'POST', '/api/milk/entries', { date: today, time: 'morning', cowId: 'cowB', litres: 5 });
  assert.equal(res.status, 400);
});

test('a farmId in the request body is ignored; records land in the signed-in farm', async () => {
  const res = await as('ownerA', 'POST', '/api/cows', { tag: 'A-NEW', name: 'Fresh', type: 'heifer', status: 'active', farmId: 'B' });
  assert.equal(res.status, 201);
  const created = db._tables.cow.find((c) => c.tag === 'A-NEW');
  assert.equal(created.farmId, 'A');
});

// ── What each farm CAN do ─────────────────────────────────────────────────────

test('owner and staff of Farm A can record milk, sales, expenses and contacts', async () => {
  const cow = { date: today, time: 'evening', cowId: 'cowA', litres: 7.5 };
  const milk = await as('staffA', 'POST', '/api/milk/entries', cow);
  assert.equal(milk.status, 201);
  assert.equal((await json(milk)).cowName, 'Wanjiku');
  assert.equal((await as('staffA', 'POST', '/api/sales', { date: today, customer: 'School', category: 'school', litres: 20, rate: 60, status: 'paid' })).status, 201);
  assert.equal((await as('staffA', 'POST', '/api/expenses', { date: today, category: 'feed', supplier: 'Feeds', description: 'Meal', amount: 1500, paymentStatus: 'paid' })).status, 201);
  assert.equal((await as('ownerA', 'POST', '/api/suppliers', { name: 'Dr A', role: 'Vet', phone: '0711', status: 'active' })).status, 201);

  const summary = await json(await as('ownerA', 'GET', '/api/farm/summary'));
  assert.equal(summary.todayLitres, 7.5);
  assert.equal(summary.todayRevenue, 1200);
});

test('the same cow tag can exist in two farms but not twice in one farm', async () => {
  // cowA and cowB are both "T1" already (two farms). A second T1 in Farm A is refused.
  const res = await as('ownerA', 'POST', '/api/cows', { tag: 'T1', name: 'Dup', type: 'milking', status: 'active' });
  assert.equal(res.status, 409);
});

test('a cow with milk records cannot be deleted', async () => {
  assert.equal((await as('ownerA', 'DELETE', '/api/cows/cowA')).status, 409);
});

test('bad input is rejected with 400', async () => {
  assert.equal((await as('ownerA', 'POST', '/api/cows', { tag: '', name: 'x', type: 'dog', status: 'active' })).status, 400);
  assert.equal((await as('ownerA', 'POST', '/api/sales', { date: '2026-13-45', customer: 'x', category: 'school', litres: 1, rate: 1, status: 'paid' })).status, 400);
});

// ── Roles ─────────────────────────────────────────────────────────────────────

test('staff cannot change settings, delete records or confirm payments', async () => {
  assert.equal((await as('staffA', 'PUT', '/api/settings', { farmName: 'Mine now', location: '', milkTarget: 1, standardRate: 1, kccRate: 1 })).status, 403);
  assert.equal((await as('staffA', 'DELETE', '/api/sales/anything')).status, 403);
  assert.equal((await as('staffA', 'DELETE', '/api/suppliers/anything')).status, 403);
  assert.equal((await as('staffB', 'PATCH', '/api/payments/payB', { status: 'matched' })).status, 403);
});

test('the owner can update their own farm settings, and only theirs', async () => {
  const res = await as('ownerA', 'PUT', '/api/settings', { farmName: 'Kahawa Ridge', location: 'Kiambu', milkTarget: 150, standardRate: 62, kccRate: 46 });
  assert.equal(res.status, 200);
  assert.equal((await json(res)).farmName, 'Kahawa Ridge');
  assert.equal(db._tables.farm.find((f) => f.id === 'B').name, 'Farm B');
});

test('the owner can confirm a payment of their own farm', async () => {
  const res = await as('ownerB', 'PATCH', '/api/payments/payB', { status: 'matched' });
  assert.equal(res.status, 200);
  assert.equal((await json(res)).status, 'matched');
});

test('there is no manual or simulated payment route', async () => {
  assert.equal((await as('ownerA', 'POST', '/api/payments', { transactionId: 'FAKE1', amount: 100 })).status, 404);
  assert.equal((await as('ownerA', 'POST', '/api/payments/mpesa/callback', {})).status, 404);
});

test('a suspended farm and a missing token are locked out of everything', async () => {
  for (const path of ['/api/cows', '/api/sales', '/api/payments', '/api/farm/summary']) {
    assert.equal((await as('ownerS', 'GET', path)).status, 403, path);
    assert.equal((await fetch(base + path)).status, 401, path);
  }
});
