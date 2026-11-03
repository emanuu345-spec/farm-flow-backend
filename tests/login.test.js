process.env.JWT_SECRET = 'x'.repeat(48);

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { createApp } = require('../src/app');
const { validatePassword } = require('../src/lib/passwords');

const PW = 'Strong@Pass1';
const hash = bcrypt.hashSync(PW, 4); // low cost so the tests stay fast

const farms = { A: { id: 'A', status: 'ACTIVE' }, S: { id: 'S', status: 'SUSPENDED' } };
const users = [
  { id: 'ownerA', login: 'owner@a.com', name: 'Owner A', role: 'OWNER', farmId: 'A', active: true, password: hash },
  { id: 'staffA', login: 'wanjiku', name: 'Staff A', role: 'STAFF', farmId: 'A', active: true, password: hash },
  { id: 'off', login: 'off@a.com', name: 'Disabled', role: 'STAFF', farmId: 'A', active: false, password: hash },
  { id: 'ownerS', login: 'owner@s.com', name: 'Owner S', role: 'OWNER', farmId: 'S', active: true, password: hash },
];
const admins = [{ id: 'root', email: 'founder@example.com', name: 'Founder', password: hash }];
const prisma = {
  user: {
    findUnique: async ({ where }) => {
      const u = users.find((x) => x.login === where.login || x.id === where.id);
      return u ? { ...u, farm: farms[u.farmId] } : null;
    },
  },
  platformAdmin: { findUnique: async ({ where }) => admins.find((a) => a.email === where.email || a.id === where.id) || null },
};

let server;
let base;
test.before(async () => {
  server = createApp({ prisma, loginLimit: 1000 }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const me = (path, token) => fetch(base + path, { headers: { Authorization: `Bearer ${token}` } });

test('platform administrator can log in, and the token opens platform routes', async () => {
  const res = await post('/api/platform/auth/login', { login: 'Founder@Example.com', password: PW });
  assert.equal(res.status, 200);
  const { token } = await res.json();
  assert.equal((await me('/api/platform/me', token)).status, 200);
});

test('farm owner and farm staff can log in', async () => {
  for (const login of ['owner@a.com', 'WANJIKU']) {
    const res = await post('/api/auth/login', { login, password: PW });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.user.farmId, 'A');
    assert.equal((await me('/api/me', body.token)).status, 200);
  }
});

test('wrong password and unknown login look identical', async () => {
  const wrong = await post('/api/auth/login', { login: 'owner@a.com', password: 'nope' });
  const unknown = await post('/api/auth/login', { login: 'ghost@a.com', password: PW });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.deepEqual(await wrong.json(), await unknown.json());
});

test('a disabled user and a suspended farm cannot log in', async () => {
  assert.equal((await post('/api/auth/login', { login: 'off@a.com', password: PW })).status, 401);
  assert.equal((await post('/api/auth/login', { login: 'owner@s.com', password: PW })).status, 403);
});

test('a farm login cannot get a platform token, and the admin login rejects farm users', async () => {
  assert.equal((await post('/api/platform/auth/login', { login: 'owner@a.com', password: PW })).status, 401);
  const { token } = await (await post('/api/auth/login', { login: 'owner@a.com', password: PW })).json();
  assert.equal((await me('/api/platform/me', token)).status, 403);
});

test('malformed login bodies are rejected, not crashed', async () => {
  assert.equal((await post('/api/auth/login', {})).status, 401);
  assert.equal((await post('/api/auth/login', { login: { $ne: 1 }, password: ['x'] })).status, 401);
});

test('repeated failed logins are rate limited', async () => {
  const limited = createApp({ prisma, loginLimit: 3 }).listen(0);
  await new Promise((r) => limited.once('listening', r));
  const url = `http://127.0.0.1:${limited.address().port}/api/auth/login`;
  const statuses = [];
  for (let i = 0; i < 5; i += 1) {
    statuses.push((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login: 'owner@a.com', password: 'bad' }) })).status);
  }
  limited.close();
  assert.deepEqual(statuses, [401, 401, 401, 429, 429]);
});

test('password rules', () => {
  assert.deepEqual(validatePassword(PW), []);
  assert.ok(validatePassword('short').length > 0);
  assert.ok(validatePassword('password').length > 0);
});
