// Run with: npm test   (uses Node's built-in test runner; no database needed)
process.env.JWT_SECRET = 'x'.repeat(48);

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signFarmToken, signAdminToken } = require('../src/lib/tokens');
const { scoped, withFarm } = require('../src/lib/tenant');

// A tiny fake database: two farms, one suspended, one platform admin.
const farms = {
  A: { id: 'A', status: 'ACTIVE' },
  B: { id: 'B', status: 'ACTIVE' },
  S: { id: 'S', status: 'SUSPENDED' },
};
const users = {
  ownerA: { id: 'ownerA', name: 'Owner A', role: 'OWNER', farmId: 'A', active: true },
  staffA: { id: 'staffA', name: 'Staff A', role: 'STAFF', farmId: 'A', active: true },
  ownerB: { id: 'ownerB', name: 'Owner B', role: 'OWNER', farmId: 'B', active: true },
  ownerS: { id: 'ownerS', name: 'Owner S', role: 'OWNER', farmId: 'S', active: true },
  gone: { id: 'gone', name: 'Removed', role: 'STAFF', farmId: 'A', active: false },
};
const admins = { root: { id: 'root', name: 'Founder', email: 'founder@example.com' } };
const prisma = {
  user: { findUnique: async ({ where }) => (users[where.id] ? { ...users[where.id], farm: farms[users[where.id].farmId] } : null) },
  platformAdmin: { findUnique: async ({ where }) => admins[where.id] || null },
};

let server;
let base;
test.before(async () => {
  server = createApp({ prisma }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const get = (path, token) => fetch(base + path, { headers: token ? { Authorization: `Bearer ${token}` } : {} });

test('no token is rejected on farm and platform routes', async () => {
  assert.equal((await get('/api/me')).status, 401);
  assert.equal((await get('/api/platform/me')).status, 401);
});

test('a forged token is rejected', async () => {
  assert.equal((await get('/api/me', 'not.a.token')).status, 401);
});

test('farm owner and staff can sign in to their own farm', async () => {
  for (const id of ['ownerA', 'staffA']) {
    const res = await get('/api/me', signFarmToken(users[id]));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).farmId, 'A');
  }
});

test('the farm comes from the database, not the request', async () => {
  const res = await fetch(`${base}/api/me?farmId=B`, {
    headers: { Authorization: `Bearer ${signFarmToken(users.ownerA)}`, 'x-farm-id': 'B' },
  });
  assert.equal((await res.json()).farmId, 'A');
});

test('a farm token cannot open platform administration', async () => {
  assert.equal((await get('/api/platform/me', signFarmToken(users.ownerA))).status, 403);
});

test('an admin token cannot act as a farm user', async () => {
  assert.equal((await get('/api/me', signAdminToken(admins.root))).status, 403);
});

test('the platform admin can reach platform routes', async () => {
  const res = await get('/api/platform/me', signAdminToken(admins.root));
  assert.equal(res.status, 200);
});

test('a removed user loses access at once', async () => {
  assert.equal((await get('/api/me', signFarmToken(users.gone))).status, 401);
});

test('a suspended farm is locked out', async () => {
  assert.equal((await get('/api/me', signFarmToken(users.ownerS))).status, 403);
});

test('scoped() always adds the farm and cannot be overridden', () => {
  assert.deepEqual(scoped({ farmId: 'A' }, { status: 'ACTIVE' }), { status: 'ACTIVE', farmId: 'A' });
  assert.equal(scoped({ farmId: 'A' }, { farmId: 'B' }).farmId, 'A');
  assert.equal(withFarm({ farmId: 'A' }, { farmId: 'B', tag: 'x' }).farmId, 'A');
});

test('scoped() throws instead of returning an empty filter', () => {
  assert.throws(() => scoped({}), /no farmId/);
  assert.throws(() => scoped({ farmId: undefined }), /no farmId/);
  assert.throws(() => scoped({ farmId: '' }), /no farmId/);
});
