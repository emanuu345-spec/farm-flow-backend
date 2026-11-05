// Health records, milk withdrawal (saleable milk) and vaccination/deworming reminders.
process.env.JWT_SECRET = 'x'.repeat(48);

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signFarmToken } = require('../src/lib/tokens');
const { localDate, dayStart, addDays } = require('../src/lib/dates');
const { holdsOn, dueList } = require('../src/lib/health');
const { makeDb } = require('./_fakeDb');

const today = localDate();
const user = (id, farmId, role) => ({ id, farmId, role, name: id, login: id, email: null, active: true, password: 'x', createdAt: new Date() });
const cow = (id, farmId, name) => ({ id, farmId, tag: id.toUpperCase(), name, type: 'MILKING', status: 'ACTIVE', createdAt: new Date() });
const db = makeDb({
  farm: [{ id: 'A', name: 'Farm A', location: '', status: 'ACTIVE', milkTarget: 0, standardRate: 60, kccRate: 45 }, { id: 'B', name: 'Farm B', location: '', status: 'ACTIVE', milkTarget: 0, standardRate: 60, kccRate: 45 }],
  user: [user('owner', 'A', 'OWNER'), user('milker', 'A', 'MILKER'), user('staff', 'A', 'STAFF'), user('accountant', 'A', 'ACCOUNTANT'), user('ownerB', 'B', 'OWNER')],
  cow: [cow('c1', 'A', 'Daisy'), cow('c2', 'A', 'Bella'), cow('b1', 'B', 'Other')],
  milkEntry: [
    { id: 'm1', farmId: 'A', cowId: 'c1', date: dayStart(today), shift: 'MORNING', litres: 10, createdAt: new Date() },
    { id: 'm2', farmId: 'A', cowId: 'c2', date: dayStart(today), shift: 'MORNING', litres: 12, createdAt: new Date() },
  ],
});

let server; let base;
test.before(async () => { server = createApp({ prisma: db }).listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => { server.closeAllConnections(); server.close(); });
const call = async (method, path, body, who = 'owner') => {
  const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${signFarmToken({ id: who })}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
};

test('withdrawal windows: on hold from the treatment day until date + days', () => {
  const ev = [{ cowId: 'x', date: dayStart('2026-11-01'), milkWithdrawalDays: 3, drug: 'Penicillin' }];
  assert.equal(holdsOn(ev, '2026-10-31').size, 0);
  assert.equal(holdsOn(ev, '2026-11-01').get('x').clearOn, '2026-11-04');
  assert.ok(holdsOn(ev, '2026-11-03').has('x'));
  assert.equal(holdsOn(ev, '2026-11-04').size, 0, 'clear on the clear-on day');
  const due = dueList([
    { id: '1', cowId: 'x', kind: 'VACCINATION', date: dayStart('2026-01-01'), nextDue: dayStart('2026-07-01') },
    { id: '2', cowId: 'x', kind: 'VACCINATION', date: dayStart('2026-07-02'), nextDue: dayStart('2027-01-01') },
  ], '2026-11-05');
  assert.equal(due.length, 0, 'a later vaccination replaces the earlier reminder');
});

test('a treatment puts the cow on hold and today’s saleable milk drops', async () => {
  const res = await call('POST', '/api/health', { cowId: 'c1', date: today, kind: 'treatment', condition: 'Mastitis', drug: 'Mastijet', vet: 'Dr. Akinyi', cost: 1500, milkWithdrawalDays: 4, meatWithdrawalDays: 7, recordExpense: true });
  assert.equal(res.status, 201);
  assert.equal(res.body.milkClearOn, addDays(today, 4));
  assert.ok(res.body.expenseId, 'recorded as a vet expense');
  const expenses = (await call('GET', '/api/expenses')).body;
  assert.equal(expenses[0].category, 'veterinary');
  assert.equal(expenses[0].amount, 1500);

  const summary = (await call('GET', '/api/farm/summary')).body;
  assert.equal(summary.withheldLitres, 10);
  assert.equal(summary.saleableLitres, 12);
  assert.equal(summary.cowsOnHold, 1);

  const status = (await call('GET', '/api/health/status')).body;
  assert.equal(status.milkOnHold[0].cowName, 'Daisy');
  assert.equal(status.milkOnHold[0].litresToday, 10);
  assert.equal(status.meatOnHold[0].clearOn, addDays(today, 7));
  assert.equal(status.saleableToday, 12);
});

test('recording milk from a cow on hold says so, and over-selling warns', async () => {
  const milk = await call('POST', '/api/milk/entries', { date: today, time: 'evening', cowId: 'c1', litres: 3 });
  assert.equal(milk.status, 201);
  assert.equal(milk.body.onHold.clearOn, addDays(today, 4));
  const ok = await call('POST', '/api/milk/entries', { date: today, time: 'evening', cowId: 'c2', litres: 2 });
  assert.equal(ok.body.onHold, null);
  // milked 27, withheld 13, saleable 14
  const fine = await call('POST', '/api/sales', { date: today, customer: 'School', category: 'school', litres: 14, rate: 60, status: 'paid' });
  assert.equal(fine.body.withdrawalWarning, null);
  const over = await call('POST', '/api/sales', { date: today, customer: 'KCC', category: 'kcc', litres: 5, rate: 45, status: 'paid' });
  assert.equal(over.status, 201, 'a warning, not a refusal');
  assert.match(over.body.withdrawalWarning, /under treatment/);
});

test('reminders for vaccinations and deworming that are due', async () => {
  await call('POST', '/api/health', { cowId: 'c2', date: addDays(today, -170), kind: 'vaccination', drug: 'LSD vaccine', nextDue: addDays(today, 5) });
  await call('POST', '/api/health', { cowId: 'c2', date: addDays(today, -95), kind: 'deworming', drug: 'Albendazole', nextDue: addDays(today, -5) });
  await call('POST', '/api/health', { cowId: 'c1', date: today, kind: 'vaccination', drug: 'FMD', nextDue: addDays(today, 180) });
  const due = (await call('GET', '/api/health/status')).body.due;
  assert.deepEqual(due.map((d) => [d.cowName, d.kind, d.overdue]), [['Bella', 'deworming', true], ['Bella', 'vaccination', false]]);
});

test('roles: milkers see health without money and cannot record; staff can record; farms are separate', async () => {
  const seen = await call('GET', '/api/health', null, 'milker');
  assert.equal(seen.status, 200);
  assert.ok(seen.body.every((e) => e.cost === null), 'no money for a milker');
  assert.equal((await call('POST', '/api/health', { cowId: 'c1', date: today, kind: 'illness' }, 'milker')).status, 403);
  assert.equal((await call('POST', '/api/health', { cowId: 'c1', date: today, kind: 'illness', condition: 'Limping' }, 'staff')).status, 201);
  assert.equal((await call('POST', '/api/health', { cowId: 'c1', date: today, kind: 'illness' }, 'accountant')).status, 403);
  assert.equal((await call('GET', '/api/health', null, 'ownerB')).body.length, 0);
  assert.equal((await call('POST', '/api/health', { cowId: 'c1', date: today, kind: 'illness' }, 'ownerB')).status, 400, 'another farm’s cow is not found');
  const one = (await call('GET', '/api/health?cowId=c2')).body;
  assert.ok(one.length >= 2 && one.every((e) => e.cowId === 'c2'));
});

test('editing a record keeps fields it was not sent, and records can be deleted', async () => {
  const list = (await call('GET', '/api/health?cowId=c1')).body;
  const treat = list.find((e) => e.kind === 'treatment');
  const edited = await call('PATCH', `/api/health/${treat.id}`, { milkWithdrawalDays: 2 });
  assert.equal(edited.body.milkClearOn, addDays(today, 2));
  assert.equal(edited.body.drug, 'Mastijet');
  assert.equal((await call('DELETE', `/api/health/${treat.id}`, null, 'staff')).status, 403, 'farm hands cannot delete');
  assert.equal((await call('DELETE', `/api/health/${treat.id}`)).status, 204);
  assert.equal((await call('GET', '/api/farm/summary')).body.withheldLitres, 0);
});
