// Finding records by day, week, month and year: each day stays its own day, nothing is skipped,
// and one farm never sees another farm's totals.
process.env.JWT_SECRET = 'x'.repeat(48);

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signFarmToken } = require('../src/lib/tokens');
const { localDate, addDays, dayStart } = require('../src/lib/dates');
const { makeDb } = require('./_fakeDb');

const today = localDate();
const farm = (id) => ({ id, name: `Farm ${id}`, location: '', status: 'ACTIVE', milkTarget: 0, standardRate: 60, kccRate: 45 });
const user = (id, farmId, role) => ({ id, farmId, role, name: id, login: id, email: null, active: true, password: 'x', createdAt: new Date() });
const entry = (id, farmId, iso, litres, shift = 'MORNING') => ({ id, farmId, cowId: farmId === 'A' ? 'cA' : 'cB', date: dayStart(iso), shift, litres, createdAt: new Date() });
const monthsAgo = (n) => {
  const [y, m] = today.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 - n, 15)).toISOString().slice(0, 10);
};

const db = makeDb({
  farm: [farm('A'), farm('B')],
  user: [user('ownerA', 'A', 'OWNER'), user('ownerB', 'B', 'OWNER')],
  cow: [{ id: 'cA', farmId: 'A', tag: 'T1', name: 'Daisy', type: 'MILKING', status: 'ACTIVE', createdAt: new Date() }, { id: 'cB', farmId: 'B', tag: 'T1', name: 'Other', type: 'MILKING', status: 'ACTIVE', createdAt: new Date() }],
  milkEntry: [
    entry('m1', 'A', today, 10),
    entry('m2', 'A', today, 5, 'EVENING'),
    entry('m3', 'A', addDays(today, -1), 7),
    entry('m4', 'A', addDays(today, -3), 4),
    entry('m5', 'A', addDays(today, -20), 6),
    entry('m6', 'A', monthsAgo(3), 100),
    entry('m7', 'A', monthsAgo(14), 999),
    entry('b1', 'B', today, 50),
  ],
});

let server;
let base;
test.before(async () => {
  server = createApp({ prisma: db }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());
const get = (path, as = 'ownerA') => fetch(base + path, { headers: { Authorization: `Bearer ${signFarmToken({ id: as })}` } });

test('today, yesterday and last week stay separate', async () => {
  const todays = await (await get('/api/milk/entries?range=today')).json();
  assert.deepEqual(todays.map((e) => e.id).sort(), ['m1', 'm2']);
  const yesterday = await (await get(`/api/milk/entries?from=${addDays(today, -1)}`)).json();
  assert.deepEqual(yesterday.map((e) => e.id), ['m3']);
  const week = await (await get('/api/milk/entries?range=week')).json();
  assert.deepEqual(week.map((e) => e.id).sort(), ['m1', 'm2', 'm3', 'm4']);
});

test('a custom period and a whole year can be browsed', async () => {
  const window = await (await get(`/api/milk/entries?from=${addDays(today, -25)}&to=${addDays(today, -2)}`)).json();
  assert.deepEqual(window.map((e) => e.id).sort(), ['m4', 'm5']);
  const year = await (await get('/api/milk/entries?range=year')).json();
  assert.ok(year.some((e) => e.id === 'm6'));
  assert.ok(!year.some((e) => e.id === 'm7'), 'an entry from 14 months ago is outside the year');
});

test('bad periods are refused', async () => {
  assert.equal((await get(`/api/milk/entries?from=${today}&to=${addDays(today, -5)}`)).status, 400);
  assert.equal((await get(`/api/milk/entries?from=${addDays(today, -500)}&to=${today}`)).status, 400);
  assert.equal((await get('/api/milk/entries?from=yesterday')).status, 400);
});

test('weekly totals have one point for every day, including days with no milk', async () => {
  const body = await (await get('/api/milk/totals?range=week')).json();
  assert.equal(body.unit, 'day');
  assert.equal(body.points.length, 7);
  assert.equal(body.points.at(-1).key, today);
  assert.equal(body.points.at(-1).litres, 15);
  assert.equal(body.points.at(-2).litres, 7);
  assert.equal(body.points.at(-3).litres, 0);
  assert.equal(body.points.at(-4).litres, 4);
  assert.equal(body.total, 26);
});

test('monthly totals cover 30 days and yearly totals are per month', async () => {
  const month = await (await get('/api/milk/totals?range=month')).json();
  assert.equal(month.points.length, 30);
  assert.equal(month.total, 32);
  const year = await (await get('/api/milk/totals?range=year')).json();
  assert.equal(year.unit, 'month');
  assert.equal(year.points.length, 12);
  assert.equal(year.points.at(-1).key, today.slice(0, 7));
  assert.equal(year.points.find((p) => p.key === monthsAgo(3).slice(0, 7)).litres, 100);
  assert.ok(year.total >= 132 && year.total < 999);
});

test('one farm never sees another farm in the totals', async () => {
  const a = await (await get('/api/milk/totals?range=week', 'ownerA')).json();
  const b = await (await get('/api/milk/totals?range=week', 'ownerB')).json();
  assert.equal(a.points.at(-1).litres, 15);
  assert.equal(b.points.at(-1).litres, 50);
  assert.equal(b.total, 50);
});
