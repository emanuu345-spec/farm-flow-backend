// Role-based access: what each kind of farm worker can and cannot do.
process.env.JWT_SECRET = 'x'.repeat(48);
process.env.FRONTEND_URL = 'https://app.farmflow.test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signFarmToken } = require('../src/lib/tokens');
const { can, MATRIX } = require('../src/lib/permissions');
const { makeDb } = require('./_fakeDb');

const farm = (id) => ({ id, name: `Farm ${id}`, location: '', status: 'ACTIVE', milkTarget: 50, standardRate: 60, kccRate: 45 });
const user = (id, farmId, role) => ({ id, farmId, role, name: id, login: id.toLowerCase(), email: null, active: true, password: 'x', createdAt: new Date() });
const ROLES = ['owner', 'manager', 'staff', 'milker', 'accountant', 'viewer'];

const db = makeDb({
  farm: [farm('A'), farm('B')],
  user: [...ROLES.map((r) => user(r, 'A', r.toUpperCase())), user('ownerB', 'B', 'OWNER')],
  cow: [{ id: 'cow1', farmId: 'A', name: 'Daisy', tag: 'T1', type: 'LACTATING', status: 'ACTIVE', breed: 'Friesian', createdAt: new Date() }],
});

let server;
let base;
test.before(async () => {
  server = createApp({ prisma: db, joinLimit: 1000 }).listen(0);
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
const status = async (...args) => (await call(...args)).status;
const milkBody = { date: '2026-11-04', time: 'morning', cowId: 'cow1', litres: 8 };

test('the permission table: only the owner has the owner powers', () => {
  for (const role of ROLES.filter((r) => r !== 'owner')) assert.equal(can(role.toUpperCase(), 'team:manage'), false, role);
  assert.equal(can('OWNER', 'anything:at-all'), true);
  assert.ok(MATRIX.MILKER.includes('milk:write'));
});

test('a milker can record milk and see the herd, and nothing else', async () => {
  assert.equal(await status('GET', '/api/cows', { as: 'milker' }), 200);
  assert.equal(await status('GET', '/api/milk/entries', { as: 'milker' }), 200);
  assert.equal(await status('POST', '/api/milk/entries', { as: 'milker', body: milkBody }), 201);
  assert.equal(await status('POST', '/api/cows', { as: 'milker', body: {} }), 403);
  for (const path of ['/api/sales', '/api/expenses', '/api/suppliers', '/api/payments', '/api/staff']) assert.equal(await status('GET', path, { as: 'milker' }), 403, path);
});

test('a milker sees no money on the dashboard, settings or activity feed', async () => {
  const summary = await (await call('GET', '/api/farm/summary', { as: 'milker' })).json();
  assert.equal(summary.todayRevenue, 0);
  const settings = await (await call('GET', '/api/settings', { as: 'milker' })).json();
  assert.equal(settings.standardRate, 0);
  assert.equal(settings.milkTarget, 50);
  const feed = await (await call('GET', '/api/activity', { as: 'milker' })).json();
  assert.ok(feed.every((a) => a.type !== 'payment' && a.type !== 'expense'));
});

test('a viewer can read everything but change nothing', async () => {
  for (const path of ['/api/cows', '/api/milk/entries', '/api/sales', '/api/expenses', '/api/suppliers', '/api/payments']) assert.equal(await status('GET', path, { as: 'viewer' }), 200, path);
  assert.equal(await status('POST', '/api/milk/entries', { as: 'viewer', body: milkBody }), 403);
  assert.equal(await status('DELETE', '/api/cows/cow1', { as: 'viewer' }), 403);
  assert.equal(await status('PUT', '/api/settings', { as: 'viewer', body: {} }), 403);
});

test('an accountant handles money but cannot record milk or change the herd', async () => {
  assert.equal(await status('GET', '/api/sales', { as: 'accountant' }), 200);
  assert.equal(await status('GET', '/api/payments', { as: 'accountant' }), 200);
  assert.equal(await status('GET', '/api/milk/entries', { as: 'accountant' }), 200);
  assert.equal(await status('POST', '/api/milk/entries', { as: 'accountant', body: milkBody }), 403);
  assert.equal(await status('POST', '/api/cows', { as: 'accountant', body: {} }), 403);
});

test('a farm hand records but cannot delete; a manager can delete', async () => {
  const made = await call('POST', '/api/milk/entries', { as: 'staff', body: { ...milkBody, time: 'evening' } });
  assert.equal(made.status, 201);
  const { id } = await made.json();
  assert.equal(await status('DELETE', `/api/milk/entries/${id}`, { as: 'staff' }), 403);
  assert.equal(await status('DELETE', `/api/milk/entries/${id}`, { as: 'manager' }), 204);
});

test('only the owner manages the team, settings and spreadsheets', async () => {
  for (const role of ['manager', 'staff', 'accountant']) {
    assert.equal(await status('GET', '/api/staff', { as: role }), 403, role);
    assert.equal(await status('POST', '/api/invites', { as: role, body: {} }), 403, role);
    assert.equal(await status('GET', '/api/exports/milk', { as: role }), 403, role);
    assert.equal(await status('PUT', '/api/settings', { as: role, body: {} }), 403, role);
  }
  assert.equal(await status('GET', '/api/staff', { as: 'owner' }), 200);
});

test('an invite carries a role and the new account gets it', async () => {
  const res = await call('POST', '/api/invites', { as: 'owner', body: { label: 'Wanjiku', role: 'MILKER' } });
  assert.equal(res.status, 201);
  const invite = await res.json();
  assert.equal(invite.role, 'milker');
  assert.match(invite.whatsappUrl, /^https:\/\/wa\.me\//);
  const token = invite.link.split('/join/')[1];
  const info = await (await call('GET', `/api/join/${token}`)).json();
  assert.equal(info.role, 'milker');
  const joined = await call('POST', `/api/join/${token}`, { body: { name: 'Wanjiku', login: 'wanjiku.k', password: 'Strong@Pass1' } });
  assert.equal(joined.status, 201);
  assert.equal((await joined.json()).user.role, 'MILKER');
});

test('an owner cannot invite another owner', async () => {
  assert.equal(await status('POST', '/api/invites', { as: 'owner', body: { role: 'OWNER' } }), 400);
});

test('revoking access works on the very next request; changing the role too', async () => {
  assert.equal(await status('GET', '/api/cows', { as: 'viewer' }), 200);
  assert.equal(await status('PATCH', '/api/staff/viewer', { as: 'owner', body: { active: false } }), 204);
  assert.equal(await status('GET', '/api/cows', { as: 'viewer' }), 401);
  assert.equal(await status('PATCH', '/api/staff/viewer', { as: 'owner', body: { active: true, role: 'MILKER' } }), 204);
  assert.equal(await status('GET', '/api/sales', { as: 'viewer' }), 403);
  assert.equal(await status('GET', '/api/cows', { as: 'viewer' }), 200);
});

test('the owner cannot be changed or revoked, and other farms are untouchable', async () => {
  assert.equal(await status('PATCH', '/api/staff/owner', { as: 'owner', body: { active: false } }), 404);
  assert.equal(await status('PATCH', '/api/staff/ownerB', { as: 'owner', body: { active: false } }), 404);
  assert.equal(await status('POST', '/api/staff/ownerB/reset-link', { as: 'owner', body: {} }), 404);
});

test('the owner can make a password reset link for any worker role', async () => {
  const res = await call('POST', '/api/staff/accountant/reset-link', { as: 'owner', body: { phone: '0712345678' } });
  assert.equal(res.status, 201);
  assert.match((await res.json()).whatsappUrl, /wa\.me\/254712345678/);
});
