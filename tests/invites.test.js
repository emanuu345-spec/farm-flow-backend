// Staff invites (WhatsApp links) and staff management.
process.env.JWT_SECRET = 'x'.repeat(48);
process.env.FRONTEND_URL = 'https://app.farmflow.test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signFarmToken } = require('../src/lib/tokens');
const { makeDb } = require('./_fakeDb');

const PW = 'Strong@Pass1';
const farm = (id, status = 'ACTIVE') => ({ id, name: `Farm ${id}`, location: '', status, milkTarget: 0, standardRate: 60, kccRate: 45 });
const user = (id, farmId, role) => ({ id, farmId, role, name: id, login: id.toLowerCase(), email: null, active: true, password: 'x', createdAt: new Date() });

const db = makeDb({
  farm: [farm('A'), farm('B'), farm('S', 'SUSPENDED')],
  user: [user('ownerA', 'A', 'OWNER'), user('staffA', 'A', 'STAFF'), user('ownerB', 'B', 'OWNER'), user('staffB', 'B', 'STAFF'), user('ownerS', 'S', 'OWNER')],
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
const newInvite = async (as = 'ownerA', body = {}) => {
  const res = await call('POST', '/api/invites', { as, body });
  assert.equal(res.status, 201);
  const data = await res.json();
  return { ...data, token: data.link.split('/join/')[1] };
};

test('the owner creates a link with a WhatsApp button; only the hash is stored', async () => {
  const invite = await newInvite('ownerA', { label: 'Wanjiku' });
  assert.ok(invite.link.startsWith('https://app.farmflow.test/join/'));
  assert.ok(invite.whatsappUrl.startsWith('https://wa.me/?text='));
  assert.ok(decodeURIComponent(invite.whatsappUrl).includes(invite.link));
  assert.ok(invite.message.includes('Farm A') && invite.message.startsWith('Hi Wanjiku'));
  const row = db._tables.staffInvite.find((i) => i.id === invite.id);
  assert.equal(row.farmId, 'A');
  assert.notEqual(row.tokenHash, invite.token);
  assert.ok(!JSON.stringify(row).includes(invite.token), 'the token itself was stored');
  assert.ok(row.expiresAt > new Date());
});

test('a phone number goes straight into the WhatsApp link', async () => {
  const invite = await newInvite('ownerA', { phone: '0712 345 678' });
  assert.ok(invite.whatsappUrl.startsWith('https://wa.me/254712345678?text='));
  assert.equal((await call('POST', '/api/invites', { as: 'ownerA', body: { phone: '12345' } })).status, 400);
});

test('staff cannot create, list or revoke invites, or list staff', async () => {
  assert.equal((await call('POST', '/api/invites', { as: 'staffA', body: {} })).status, 403);
  assert.equal((await call('GET', '/api/invites', { as: 'staffA' })).status, 403);
  assert.equal((await call('DELETE', '/api/invites/x', { as: 'staffA' })).status, 403);
  assert.equal((await call('GET', '/api/staff', { as: 'staffA' })).status, 403);
  assert.equal((await call('POST', '/api/invites', {})).status, 401);
});

test('anyone with the link can check it, and sees only the farm name', async () => {
  const invite = await newInvite('ownerA', { label: 'Joseph' });
  const res = await call('GET', `/api/join/${invite.token}`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(Object.keys(body).sort(), ['expiresAt', 'farmName', 'label', 'role', 'roleLabel']);
  assert.equal(body.farmName, 'Farm A');
  assert.equal((await call('GET', '/api/join/' + 'z'.repeat(43))).status, 404);
  assert.equal((await call('GET', '/api/join/short')).status, 404);
});

test('accepting creates a STAFF account in the inviting farm, and signs them in', async () => {
  const invite = await newInvite('ownerA');
  const res = await call('POST', `/api/join/${invite.token}`, { body: { name: 'Wanjiku', login: 'Wanjiku.K', password: PW, role: 'OWNER', farmId: 'B' } });
  assert.equal(res.status, 201);
  const { token, user: staff } = await res.json();
  assert.equal(staff.role, 'STAFF');
  assert.equal(staff.farmId, 'A');

  const me = await (await call('GET', '/api/me', { as: staff.id })).json();
  assert.equal(me.farmId, 'A');
  const row = db._tables.user.find((u) => u.id === staff.id);
  assert.equal(row.login, 'wanjiku.k');
  assert.ok(row.password.startsWith('$2'));
  assert.ok(db._tables.staffInvite.find((i) => i.id === invite.id).usedAt, 'invite not marked used');
  assert.equal(db._tables.staffInvite.find((i) => i.id === invite.id).usedById, staff.id);

  // A staff account cannot do owner things.
  const put = await fetch(base + '/api/settings', { method: 'PUT', headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ farmName: 'Mine', location: '', milkTarget: 1, standardRate: 1, kccRate: 1 }) });
  assert.equal(put.status, 403);
});

test('a link works once', async () => {
  const invite = await newInvite();
  assert.equal((await call('POST', `/api/join/${invite.token}`, { body: { name: 'One', login: 'once-user', password: PW } })).status, 201);
  assert.equal((await call('POST', `/api/join/${invite.token}`, { body: { name: 'Two', login: 'twice-user', password: PW } })).status, 404);
  assert.equal((await call('GET', `/api/join/${invite.token}`)).status, 404);
});

test('an expired link is refused', async () => {
  const invite = await newInvite();
  db._tables.staffInvite.find((i) => i.id === invite.id).expiresAt = new Date(Date.now() - 1000);
  assert.equal((await call('GET', `/api/join/${invite.token}`)).status, 404);
  assert.equal((await call('POST', `/api/join/${invite.token}`, { body: { name: 'Late', login: 'late-user', password: PW } })).status, 404);
});

test('the owner can revoke an unused invite; another farm cannot', async () => {
  const invite = await newInvite();
  assert.equal((await call('DELETE', `/api/invites/${invite.id}`, { as: 'ownerB' })).status, 404);
  assert.equal((await call('GET', `/api/join/${invite.token}`)).status, 200);
  assert.equal((await call('DELETE', `/api/invites/${invite.id}`, { as: 'ownerA' })).status, 204);
  assert.equal((await call('GET', `/api/join/${invite.token}`)).status, 404);
  assert.equal((await call('POST', `/api/join/${invite.token}`, { body: { name: 'No', login: 'revoked-user', password: PW } })).status, 404);
});

test('the invite list shows only this farm, with status and no token', async () => {
  const mineB = await newInvite('ownerB', { label: 'B only' });
  const list = await (await call('GET', '/api/invites', { as: 'ownerA' })).json();
  assert.ok(list.length > 0);
  assert.ok(!list.some((i) => i.id === mineB.id), "Farm B's invite leaked into Farm A's list");
  assert.ok(list.every((i) => ['pending', 'used', 'expired', 'revoked'].includes(i.status)));
  assert.ok(!JSON.stringify(list).includes('token'), 'a token field is in the list');
  assert.ok(list.some((i) => i.status === 'used') && list.some((i) => i.status === 'revoked'));
});

test('a taken login is refused without burning the invite', async () => {
  const invite = await newInvite();
  const res = await call('POST', `/api/join/${invite.token}`, { body: { name: 'Dup', login: 'ownera', password: PW } });
  assert.equal(res.status, 409);
  assert.equal((await call('GET', `/api/join/${invite.token}`)).status, 200, 'the invite was used up by a failed attempt');
  assert.equal((await call('POST', `/api/join/${invite.token}`, { body: { name: 'Dup', login: 'another-name', password: PW } })).status, 201);
});

test('weak passwords, bad logins and temporary emails are refused', async () => {
  const invite = await newInvite();
  const join = (body) => call('POST', `/api/join/${invite.token}`, { body: { name: 'X', password: PW, login: 'fresh-login', ...body } });
  assert.equal((await join({ password: 'password' })).status, 400);
  assert.equal((await join({ login: 'has spaces' })).status, 400);
  assert.equal((await join({ login: 'ab' })).status, 400);
  assert.equal((await join({ login: 'x@mailinator.com' })).status, 400);
  assert.equal((await call('GET', `/api/join/${invite.token}`)).status, 200, 'refused attempts used up the invite');
});

test('an invite to a suspended farm is refused', async () => {
  const invite = await newInvite('ownerA');
  db._tables.staffInvite.find((i) => i.id === invite.id).farmId = 'S';
  assert.equal((await call('GET', `/api/join/${invite.token}`)).status, 404);
});

test('an owner cannot have more than 20 unused invites', async () => {
  const before = db._tables.staffInvite.filter((i) => i.farmId === 'B' && !i.usedAt && !i.revokedAt && i.expiresAt > new Date()).length;
  for (let i = before; i < 20; i += 1) assert.equal((await call('POST', '/api/invites', { as: 'ownerB', body: {} })).status, 201);
  assert.equal((await call('POST', '/api/invites', { as: 'ownerB', body: {} })).status, 400);
});

test('the owner sees their own staff, and can switch one off and on', async () => {
  const list = await (await call('GET', '/api/staff', { as: 'ownerA' })).json();
  assert.ok(list.every((u) => !('password' in u)));
  assert.ok(!list.some((u) => u.id === 'ownerB' || u.id === 'staffB'), "Farm B's people leaked into Farm A's staff list");
  assert.ok(list.some((u) => u.id === 'staffA'));

  assert.equal((await call('PATCH', '/api/staff/staffA', { as: 'ownerA', body: { active: false } })).status, 204);
  assert.equal((await call('GET', '/api/me', { as: 'staffA' })).status, 401, 'a switched-off staff member can still use the app');
  assert.equal((await call('PATCH', '/api/staff/staffA', { as: 'ownerA', body: { active: true } })).status, 204);
  assert.equal((await call('GET', '/api/me', { as: 'staffA' })).status, 200);
});

test("an owner cannot switch off another farm's staff, or any owner", async () => {
  assert.equal((await call('PATCH', '/api/staff/staffB', { as: 'ownerA', body: { active: false } })).status, 404);
  assert.equal(db._tables.user.find((u) => u.id === 'staffB').active, true);
  assert.equal((await call('PATCH', '/api/staff/ownerA', { as: 'ownerA', body: { active: false } })).status, 404);
  assert.equal(db._tables.user.find((u) => u.id === 'ownerA').active, true);
});
