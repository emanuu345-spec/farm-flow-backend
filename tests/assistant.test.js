// Astro: it can do what the signed-in role can do, and nothing more.
process.env.JWT_SECRET = 'x'.repeat(48);
delete process.env.GEMINI_API_KEY;

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signFarmToken } = require('../src/lib/tokens');
const { localDate } = require('../src/lib/dates');
const { makeDb } = require('./_fakeDb');

const today = localDate();
const user = (id, role) => ({ id, farmId: 'A', role, name: id, login: id, email: null, active: true, password: 'x', createdAt: new Date() });
const db = makeDb({
  farm: [{ id: 'A', name: 'Farm A', location: '', status: 'ACTIVE', milkTarget: 0, standardRate: 60, kccRate: 45 }],
  user: [user('owner', 'OWNER'), user('milker', 'MILKER')],
  cow: [{ id: 'c1', farmId: 'A', tag: 'T1', name: 'Daisy', type: 'MILKING', status: 'ACTIVE', createdAt: new Date() }],
});

// A pretend Gemini: each call pops the next scripted turn and records what it was sent.
let script = [];
const seen = [];
const gemini = async (body) => { seen.push(body); const next = script.shift(); return { candidates: [{ content: { role: 'model', parts: next } }] }; };
const call = (name, args) => [{ functionCall: { name, args } }];
const say = (text) => [{ text }];

let server; let base;
test.before(async () => { server = createApp({ prisma: db, gemini, assistantLimit: (_q, _s, next) => next() }).listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => server.close());
const ask = (text, as = 'owner') => fetch(base + '/api/assistant', { method: 'POST', headers: { Authorization: `Bearer ${signFarmToken({ id: as })}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', text }] }) });
const get = (path, as = 'owner') => fetch(base + path, { headers: { Authorization: `Bearer ${signFarmToken({ id: as })}` } }).then((r) => r.json());

test('Astro can record milk for the owner, through the normal rules', async () => {
  script = [call('record_milk', { cow: 'daisy', litres: 12, shift: 'morning' }), say('Done: 12 L from Daisy.')];
  const res = await ask('Record 12 litres from Daisy this morning');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.reply, 'Done: 12 L from Daisy.');
  assert.equal(body.changed, true);
  assert.match(body.actions[0].summary, /12 L from Daisy/);
  const entries = await get('/api/milk/entries?range=today');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].litres, 12);
});

test('a milker is never offered money or sales tools', async () => {
  seen.length = 0;
  script = [say('Hello')];
  await ask('hi', 'milker');
  const names = seen[0].tools[0].functionDeclarations.map((t) => t.name);
  assert.ok(names.includes('record_milk'));
  for (const hidden of ['record_sale', 'record_expense', 'list_sales', 'list_expenses', 'list_payments', 'add_cow']) assert.ok(!names.includes(hidden), hidden);
  assert.match(seen[0].systemInstruction.parts[0].text, /Milker/);
});

test('even if the model tries a forbidden tool, the role blocks it and nothing is saved', async () => {
  script = [call('record_sale', { customer: 'Sneaky', litres: 1, rate: 50 }), say('I am not allowed to do that.')];
  const body = await (await ask('sell milk', 'milker')).json();
  assert.equal(body.changed, false);
  assert.equal(body.actions[0].ok, false);
  assert.equal((await get('/api/sales')).length, 0);
});

test('a sale above the milk recorded is refused through Astro too', async () => {
  script = [call('record_sale', { customer: 'School', litres: 50, rate: 60, category: 'school' }), say('That is more than the milk recorded.')];
  const body = await (await ask('sell 50 L to the school')).json();
  assert.equal(body.changed, false);
  assert.match(body.actions[0].summary, /left/);
  assert.equal((await get('/api/sales')).length, 0);
});

test('an unknown cow is reported back, not invented', async () => {
  script = [call('record_milk', { cow: 'Nobody', litres: 5, shift: 'evening' }), say('I could not find that cow.')];
  const body = await (await ask('record 5 L from Nobody')).json();
  assert.equal(body.changed, false);
  assert.equal((await get('/api/milk/entries?range=today')).length, 1, 'still only the first entry');
});

test('without a Gemini key Astro says it is not switched on', async () => {
  const bare = createApp({ prisma: db, assistantLimit: (_q, _s, next) => next() }).listen(0);
  await new Promise((r) => bare.once('listening', r));
  const res = await fetch(`http://127.0.0.1:${bare.address().port}/api/assistant`, { method: 'POST', headers: { Authorization: `Bearer ${signFarmToken({ id: 'owner' })}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', text: 'hi' }] }) });
  assert.equal(res.status, 503);
  bare.close();
});

test('bad input is refused and signed-out callers get nothing', async () => {
  const bad = await fetch(base + '/api/assistant', { method: 'POST', headers: { Authorization: `Bearer ${signFarmToken({ id: 'owner' })}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [] }) });
  assert.equal(bad.status, 400);
  const anon = await fetch(base + '/api/assistant', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', text: 'hi' }] }) });
  assert.equal(anon.status, 401);
});
