// Daily, weekly and monthly reports: who may open them, when the monthly one is ready, and the numbers.
process.env.JWT_SECRET = 'x'.repeat(48);

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signFarmToken } = require('../src/lib/tokens');
const { localDate, dayStart, addDays } = require('../src/lib/dates');
const { lastDayOfMonth } = require('../src/lib/reportBuilder');
const { makeDb } = require('./_fakeDb');

const today = localDate();
const prevMonth = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7);
const user = (id, farmId, role) => ({ id, farmId, role, name: id, login: id, email: null, active: true, password: 'x', createdAt: new Date() });
const milk = (id, farmId, iso, litres, shift = 'MORNING', cowId = 'c1') => ({ id, farmId, cowId, date: dayStart(iso), shift, litres, createdAt: new Date() });

const db = makeDb({
  farm: [{ id: 'A', name: 'Farm A', location: 'Kiambu', status: 'ACTIVE', milkTarget: 0, standardRate: 60, kccRate: 45 }, { id: 'B', name: 'Farm B', location: '', status: 'ACTIVE', milkTarget: 0, standardRate: 60, kccRate: 45 }],
  user: [user('owner', 'A', 'OWNER'), user('milker', 'A', 'MILKER'), user('manager', 'A', 'MANAGER'), user('ownerB', 'B', 'OWNER')],
  cow: [
    { id: 'c1', farmId: 'A', tag: 'T1', name: 'Daisy', type: 'MILKING', status: 'ACTIVE', createdAt: new Date() },
    { id: 'c2', farmId: 'A', tag: 'T2', name: 'Bella', type: 'MILKING', status: 'ACTIVE', createdAt: new Date() },
  ],
  milkEntry: [
    milk('m1', 'A', today, 10), milk('m2', 'A', today, 6, 'EVENING'), milk('m3', 'A', addDays(today, -1), 8),
    milk('m4', 'A', `${prevMonth}-10`, 40), milk('m5', 'A', `${prevMonth}-11`, 30, 'EVENING'), milk('b1', 'B', today, 99, 'MORNING', 'x'),
  ],
  sale: [
    { id: 's1', farmId: 'A', date: dayStart(today), customer: 'School', category: 'SCHOOL', litres: 10, rate: 60, amount: 600, status: 'PAID', paymentRef: null, overrideReason: null, createdAt: new Date() },
    { id: 's2', farmId: 'A', date: dayStart(today), customer: 'KCC', category: 'KCC', litres: 10, rate: 45, amount: 450, status: 'PENDING', paymentRef: null, overrideReason: 'Bought in', createdAt: new Date() },
    { id: 's3', farmId: 'A', date: dayStart(`${prevMonth}-10`), customer: 'KCC', category: 'KCC', litres: 50, rate: 45, amount: 2250, status: 'PAID', paymentRef: null, overrideReason: null, createdAt: new Date() },
  ],
  expense: [
    { id: 'e1', farmId: 'A', date: dayStart(today), category: 'FEED', supplier: 'Feeds', description: 'Dairy meal', amount: 300, paymentStatus: 'CREDIT', createdAt: new Date() },
  ],
});

let server; let base;
test.before(async () => { server = createApp({ prisma: db }).listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => server.close());
const get = (path, as = 'owner') => fetch(base + path, { headers: { Authorization: `Bearer ${signFarmToken({ id: as })}` } });

test('the daily report covers production, sales, costs and profit', async () => {
  const r = await (await get('/api/reports?period=daily')).json();
  assert.equal(r.production.totalLitres, 16);
  assert.equal(r.production.byShift.morning, 10);
  assert.equal(r.production.byShift.evening, 6);
  assert.equal(r.sales.revenue, 1050);
  assert.equal(r.sales.waiting, 450);
  assert.equal(r.costs.total, 300);
  assert.equal(r.costs.onCredit, 300);
  assert.equal(r.profit.net, 750);
  assert.equal(r.sales.overAllocated.length, 1);
  assert.equal(r.production.cowsWithNoMilk[0].name, 'Bella');
  assert.equal(r.allocation.unallocated, -4, 'sold 4 L more than was milked');
});

test('the weekly report has a point for every day', async () => {
  const r = await (await get('/api/reports?period=weekly')).json();
  assert.equal(r.production.daily.length, 7);
  assert.equal(r.production.totalLitres, 24);
  assert.equal(r.production.best.litres, 16);
});

test('a milker gets production only, never money', async () => {
  const r = await (await get('/api/reports?period=daily', 'milker')).json();
  assert.equal(r.production.totalLitres, 16);
  assert.equal(r.sales, undefined);
  assert.equal(r.profit, undefined);
  assert.equal(r.costs, undefined);
});

test('only the owner can open the monthly report', async () => {
  assert.equal((await get(`/api/reports?period=monthly&month=${prevMonth}`, 'manager')).status, 403);
  assert.equal((await get('/api/reports/months', 'manager')).status, 403);
  assert.equal((await get(`/api/reports?period=monthly&month=${prevMonth}`, 'milker')).status, 403);
});

test('the monthly report is ready once the month has ended, with full detail', async () => {
  const r = await (await get(`/api/reports?period=monthly&month=${prevMonth}`)).json();
  assert.equal(r.production.totalLitres, 70);
  assert.equal(r.production.daily.length, Number(lastDayOfMonth(prevMonth).slice(8)));
  assert.equal(r.sales.revenue, 2250);
  assert.equal(r.production.cows[0].name, 'Daisy');
  assert.ok(r.highlights.length > 0);
});

test('the current month is not ready before its last day', async () => {
  const thisMonth = today.slice(0, 7);
  const res = await get(`/api/reports?period=monthly&month=${thisMonth}`);
  if (today < lastDayOfMonth(thisMonth)) {
    assert.equal(res.status, 409);
    assert.equal((await res.json()).availableOn, lastDayOfMonth(thisMonth));
  } else {
    assert.equal(res.status, 200);
  }
  const months = await (await get('/api/reports/months')).json();
  assert.equal(months.length, 12);
  assert.equal(months[0].month, thisMonth);
  assert.equal(months[1].available, true);
});

test('farms never see each other in a report', async () => {
  const r = await (await get('/api/reports?period=daily', 'ownerB')).json();
  assert.equal(r.production.totalLitres, 99, 'only Farm B milk');
  assert.equal(r.sales.revenue, 0);
});

test('the dashboard summary carries yesterday and month revenue', async () => {
  const s = await (await get('/api/farm/summary')).json();
  assert.equal(s.todayRevenue, 600, 'revenue is paid sales only');
  assert.equal(s.todayUnpaid, 450, 'unpaid milk is shown apart');
  assert.equal(s.yesterdayRevenue, 0);
  assert.ok(s.monthRevenue >= 600);
});
