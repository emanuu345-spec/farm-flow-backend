// Breeding: stages and due dates, herd record kept in step, calves added at calving, and the reminders feed.
process.env.JWT_SECRET = 'x'.repeat(48);

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signFarmToken } = require('../src/lib/tokens');
const { localDate, dayStart, addDays } = require('../src/lib/dates');
const { breedingState, breedingReminders } = require('../src/lib/breeding');
const { makeDb } = require('./_fakeDb');

const today = localDate();
const user = (id, farmId, role) => ({ id, farmId, role, name: id, login: id, email: null, active: true, password: 'x', createdAt: new Date() });
const cow = (id, farmId, name, extra = {}) => ({ id, farmId, tag: id.toUpperCase(), name, type: 'MILKING', status: 'ACTIVE', lastCalving: null, createdAt: new Date(), ...extra });
const ev = (cowId, kind, iso, extra = {}) => ({ id: `${cowId}-${kind}-${iso}`, farmId: 'A', cowId, kind, date: dayStart(iso), createdAt: new Date(), ...extra });

const db = makeDb({
  farm: [{ id: 'A', name: 'Farm A', location: '', status: 'ACTIVE', milkTarget: 0, standardRate: 60, kccRate: 45 }, { id: 'B', name: 'Farm B', location: '', status: 'ACTIVE', milkTarget: 0, standardRate: 60, kccRate: 45 }],
  user: [user('owner', 'A', 'OWNER'), user('milker', 'A', 'MILKER'), user('staff', 'A', 'STAFF'), user('ownerB', 'B', 'OWNER')],
  cow: [cow('c1', 'A', 'Daisy', { lastCalving: dayStart(addDays(today, -80)) }), cow('c2', 'A', 'Bella', { type: 'HEIFER' }), cow('c3', 'A', 'Rosa'), cow('b1', 'B', 'Other')],
  healthEvent: [{ id: 'h1', farmId: 'A', cowId: 'c3', date: dayStart(addDays(today, -90)), kind: 'DEWORMING', drug: 'Albendazole', nextDue: dayStart(addDays(today, 2)), milkWithdrawalDays: 0, createdAt: new Date() }],
});

let server; let base;
test.before(async () => { server = createApp({ prisma: db }).listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => { server.closeAllConnections(); server.close(); });
const call = async (method, path, body, who = 'owner') => {
  const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${signFarmToken({ id: who })}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
};

test('the cycle maths', () => {
  const c = { id: 'x', status: 'ACTIVE', lastCalving: dayStart('2026-06-01') };
  assert.equal(breedingState(c, [], '2026-11-05').stage, 'open');
  assert.equal(breedingState(c, [], '2026-11-05').readyToServeFrom, '2026-07-16');
  const served = [ev('x', 'AI', '2026-09-01', { bull: 'ABS Holstein' })];
  const s = breedingState(c, served, '2026-09-10');
  assert.equal(s.stage, 'served');
  assert.equal(s.nextHeat, '2026-09-22');
  assert.equal(s.pregnancyCheckDue, '2026-10-16');
  assert.equal(s.expectedCalving, '2027-06-11');
  const preg = breedingState(c, [...served, ev('x', 'PREGNANCY_CHECK', '2026-10-20', { result: 'positive' })], '2026-11-05');
  assert.equal(preg.stage, 'pregnant');
  assert.equal(preg.dryOffDue, '2027-04-12');
  assert.equal(preg.daysOpen, 92);
  const neg = breedingState(c, [...served, ev('x', 'PREGNANCY_CHECK', '2026-10-20', { result: 'negative' })], '2026-11-05');
  assert.equal(neg.stage, 'open');
  assert.equal(neg.nextHeat, '2026-11-03', 'every 21 days from the failed service; 3 Nov is still within the heat window on 5 Nov');
  assert.equal(breedingState(c, [...served, ev('x', 'PREGNANCY_CHECK', '2026-10-20', { result: 'negative' })], '2026-11-08').nextHeat, '2026-11-24', 'then rolls forward');
  const heatOnly = breedingState(c, [ev('x', 'HEAT', '2026-10-30')], '2026-11-05');
  assert.equal(heatOnly.nextHeat, '2026-11-20');
  // a calving starts a new cycle
  const after = breedingState(c, [...served, ev('x', 'PREGNANCY_CHECK', '2026-10-20', { result: 'positive' }), ev('x', 'CALVING', '2027-06-10')], '2027-06-20');
  assert.equal(after.stage, 'open');
  assert.equal(after.lastCalving, '2027-06-10');
  assert.equal(after.daysInMilk, 10);
  const rows = breedingReminders([c], [...served], '2026-10-10', '2026-10-20', '2026-10-10');
  assert.deepEqual(rows.map((r) => r.kind), ['pregnancy_check']);
});

test('recording service, pregnancy check, drying off and calving keeps the herd in step', async () => {
  const ai = await call('POST', '/api/breeding', { cowId: 'c1', date: addDays(today, -50), kind: 'ai', bull: 'Holstein · straw 1234', technician: 'KAGRC Kiambu', cost: 1500 });
  assert.equal(ai.status, 201);
  assert.equal(ai.body.state.stage, 'served');
  assert.equal(ai.body.state.pregnancyCheckDue, addDays(today, -5));

  assert.equal((await call('POST', '/api/breeding', { cowId: 'c1', date: today, kind: 'pregnancy_check' })).status, 400, 'a check needs a result');
  const pd = await call('POST', '/api/breeding', { cowId: 'c1', date: today, kind: 'pregnancy_check', result: 'positive' });
  assert.equal(pd.body.state.stage, 'pregnant');
  assert.equal(pd.body.state.expectedCalving, addDays(today, 233));
  assert.equal((await call('GET', '/api/cows')).body.find((c) => c.id === 'c1').status, 'pregnant');

  await call('POST', '/api/breeding', { cowId: 'c1', date: today, kind: 'dry_off' });
  assert.equal((await call('GET', '/api/cows')).body.find((c) => c.id === 'c1').status, 'dry');

  const calving = await call('POST', '/api/breeding', { cowId: 'c2', date: today, kind: 'calving', calfSex: 'female', calfTag: 'C-100', calfName: 'Neema', bull: 'Friesian' });
  assert.equal(calving.status, 201);
  const herd = (await call('GET', '/api/cows')).body;
  const bella = herd.find((c) => c.id === 'c2');
  assert.equal(bella.type, 'milking', 'a heifer becomes a milking cow at first calving');
  assert.equal(bella.lastCalving, today);
  const calf = herd.find((c) => c.tag === 'C-100');
  assert.equal(calf.type, 'calf');
  assert.equal(calf.name, 'Neema');
  assert.equal((await call('POST', '/api/breeding', { cowId: 'c3', date: today, kind: 'calving', calfTag: 'C-100' })).status, 409, 'a used tag is refused');
});

test('the herd view and reminders', async () => {
  await call('POST', '/api/breeding', { cowId: 'c3', date: addDays(today, -19), kind: 'heat' });
  const herd = (await call('GET', '/api/breeding/herd')).body;
  assert.ok(!herd.some((c) => c.cowTag === 'C-100'), 'calves are left out');
  assert.equal(herd.find((c) => c.cowId === 'c1').stage, 'dry');
  assert.equal(herd.find((c) => c.cowId === 'c3').nextHeat, addDays(today, 2));

  const week = (await call('GET', '/api/reminders')).body;
  assert.equal(week.from, today);
  const kinds = week.items.map((i) => `${i.cowName}:${i.kind}`);
  assert.ok(kinds.includes('Rosa:heat'), 'heat expected in 2 days');
  assert.ok(kinds.includes('Rosa:health'), 'deworming due is merged in');
  const milkerWeek = (await call('GET', '/api/reminders', null, 'milker')).body;
  assert.ok(milkerWeek.items.some((i) => i.kind === 'health'), 'milkers can see health, so they get health reminders');

  const calving = (await call('GET', `/api/reminders?from=${addDays(today, 200)}&to=${addDays(today, 240)}`)).body.items;
  assert.ok(calving.some((i) => i.cowName === 'Daisy' && i.kind === 'calving'));
  assert.equal((await call('GET', `/api/reminders?from=${today}&to=${addDays(today, 100)}`)).status, 400);
});

test('roles and farms', async () => {
  assert.equal((await call('GET', '/api/breeding', null, 'milker')).status, 200, 'milkers can see breeding');
  assert.ok((await call('GET', '/api/breeding', null, 'milker')).body.every((e) => e.cost === null), 'but not costs');
  assert.equal((await call('POST', '/api/breeding', { cowId: 'c3', date: today, kind: 'heat' }, 'milker')).status, 403);
  assert.equal((await call('POST', '/api/breeding', { cowId: 'c3', date: today, kind: 'heat' }, 'staff')).status, 201);
  assert.equal((await call('GET', '/api/breeding', null, 'ownerB')).body.length, 0);
  assert.equal((await call('POST', '/api/breeding', { cowId: 'c3', date: today, kind: 'heat' }, 'ownerB')).status, 400);
  const one = (await call('GET', '/api/breeding?cowId=c1')).body;
  assert.ok(one.length === 3 && one.every((e) => e.cowId === 'c1'));
  const edited = await call('PATCH', `/api/breeding/${one.find((e) => e.kind === 'ai').id}`, { bull: 'Ayrshire · straw 99' });
  assert.equal(edited.body.bull, 'Ayrshire · straw 99');
  assert.equal(edited.body.technician, 'KAGRC Kiambu', 'other fields kept');
  assert.equal((await call('DELETE', `/api/breeding/${one[0].id}`, null, 'staff')).status, 403);
  assert.equal((await call('DELETE', `/api/breeding/${one[0].id}`)).status, 204);
});
