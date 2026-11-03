// Platform administration: what the founder can and cannot see or do.
process.env.JWT_SECRET = 'x'.repeat(48);
process.env.FRONTEND_URL = 'https://app.farmflow.test';
process.env.SIGNUP_OPEN = 'false';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signFarmToken, signAdminToken } = require('../src/lib/tokens');
const { makeDb } = require('./_fakeDb');

const PW = 'Strong@Pass1';
const DAY = 86_400_000;
const ago = (days) => new Date(Date.now() - days * DAY);
const farm = (id, status, createdAt) => ({ id, name: `Farm ${id}`, location: 'Kiambu', status, milkTarget: 0, standardRate: 60, kccRate: 45, createdAt });
const person = (id, farmId, role, extra = {}) => ({ id, farmId, role, name: id, login: `${id.toLowerCase()}@mail.test`, email: `${id.toLowerCase()}@mail.test`, active: true, password: 'SECRET-HASH', emailVerifiedAt: null, createdAt: new Date(), ...extra });

const db = makeDb({
  platformAdmin: [{ id: 'root', email: 'founder@example.com', name: 'Founder', password: 'x' }],
  farm: [farm('A', 'ACTIVE', ago(40)), farm('B', 'ACTIVE', new Date()), farm('S', 'SUSPENDED', ago(100))],
  user: [person('ownerA', 'A', 'OWNER', { emailVerifiedAt: new Date() }), person('staffA', 'A', 'STAFF'), person('ownerB', 'B', 'OWNER'), person('ownerS', 'S', 'OWNER')],
  subscription: [
    { id: 'sa', farmId: 'A', plan: 'TRIAL', status: 'TRIALING', trialEndsAt: new Date(Date.now() + 3 * DAY), currentPeriodEnd: null },
    { id: 'sb', farmId: 'B', plan: 'BASIC', status: 'ACTIVE', trialEndsAt: null, currentPeriodEnd: null },
    { id: 'ss', farmId: 'S', plan: 'BASIC', status: 'SUSPENDED', trialEndsAt: null, currentPeriodEnd: null },
  ],
  cow: [
    { id: 'cowA', farmId: 'A', tag: 'T1', name: 'Wanjiku-Secret', type: 'MILKING', status: 'ACTIVE', dailyAverage: 8, lastCalving: null, notes: null, createdAt: new Date(1) },
    { id: 'cowB', farmId: 'B', tag: 'T1', name: 'Njeri-Secret', type: 'MILKING', status: 'ACTIVE', dailyAverage: 9, lastCalving: null, notes: null, createdAt: new Date(2) },
  ],
});

let server;
let base;
test.before(async () => {
  server = createApp({ prisma: db, joinLimit: 1000 }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const ADMIN = signAdminToken({ id: 'root' });
const call = (method, path, { as, admin = true, body } = {}) => {
  const token = as ? signFarmToken({ id: as }) : admin === true ? ADMIN : admin || null;
  return fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
};
const anon = (method, path, body) => call(method, path, { admin: false, body });
const auditActions = (farmId) => db._tables.auditLog.filter((a) => a.farmId === farmId).map((a) => a.action);

// ── Access control ────────────────────────────────────────────────────────────

test('every platform route needs the platform admin; farm users and strangers are refused', async () => {
  const paths = ['/overview', '/farms', '/farms/A', '/owners', '/audit', '/config', '/health', '/owner-invites', '/farms/A/support-requests', '/farms/A/records/cows'];
  for (const path of paths) {
    assert.equal((await anon('GET', `/api/platform${path}`)).status, 401, `${path} open to strangers`);
    assert.equal((await call('GET', `/api/platform${path}`, { as: 'ownerA' })).status, 403, `${path} open to a farm owner`);
    assert.equal((await call('GET', `/api/platform${path}`, { as: 'staffA' })).status, 403, `${path} open to farm staff`);
  }
  assert.equal((await call('PATCH', '/api/platform/farms/A/status', { as: 'ownerA', body: { status: 'SUSPENDED' } })).status, 403);
  assert.equal(db._tables.farm.find((f) => f.id === 'A').status, 'ACTIVE');
});

test('the platform admin is not a farm user: farm routes refuse the admin token', async () => {
  for (const path of ['/api/cows', '/api/sales', '/api/payments', '/api/settings', '/api/staff', '/api/invites']) {
    assert.equal((await call('GET', path)).status, 403, `${path} accepted an admin token`);
  }
});

// ── Overview and farm list ────────────────────────────────────────────────────

test('overview shows platform totals', async () => {
  const o = await (await call('GET', '/api/platform/overview')).json();
  assert.deepEqual(o.farms, { total: 3, active: 2, suspended: 1, deactivated: 0, new7Days: 1, new30Days: 1 });
  assert.deepEqual(o.people, { owners: 3, staff: 1 });
  assert.deepEqual(o.subscriptions.byStatus, { TRIALING: 1, ACTIVE: 1, EXPIRED: 0, SUSPENDED: 1 });
  assert.deepEqual(o.subscriptions.byPlan, { TRIAL: 1, BASIC: 2, PREMIUM: 0 });
  assert.equal(o.subscriptions.trialsEndingWithin7Days, 1);
  assert.equal(o.usage.cows, 2);
  assert.ok(!JSON.stringify(o).includes('Secret'), 'record contents leaked into the overview');
});

test('the farm list shows registration info, owner and subscription, and never password hashes', async () => {
  const res = await (await call('GET', '/api/platform/farms')).json();
  assert.equal(res.total, 3);
  const a = res.farms.find((f) => f.id === 'A');
  assert.equal(a.owner.login, 'ownera@mail.test');
  assert.equal(a.owner.emailVerified, true);
  assert.equal(a.staffCount, 1);
  assert.equal(a.subscription.plan, 'TRIAL');
  assert.ok(a.createdAt);
  assert.ok(!JSON.stringify(res).includes('SECRET-HASH') && !JSON.stringify(res).includes('password'), 'a password leaked');

  assert.deepEqual((await (await call('GET', '/api/platform/farms?status=SUSPENDED')).json()).farms.map((f) => f.id), ['S']);
  assert.deepEqual((await (await call('GET', '/api/platform/farms?q=farm%20b')).json()).farms.map((f) => f.id), ['B']);
  assert.equal((await call('GET', '/api/platform/farms?status=NOPE')).status, 400);
  assert.equal((await (await call('GET', '/api/platform/farms?pageSize=1&page=2')).json()).farms.length, 1);
});

test('a farm page shows counts only, never the records', async () => {
  const res = await call('GET', '/api/platform/farms/A');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.usage.cows, 1);
  assert.equal(body.people.length, 2);
  assert.equal(body.till.configured, false);
  assert.ok(!JSON.stringify(body).includes('Wanjiku-Secret'), 'a cow name leaked');
  assert.ok(!JSON.stringify(body).includes('SECRET-HASH'));
  assert.equal((await call('GET', '/api/platform/farms/nope')).status, 404);
});

test('the owners list shows each owner with their farm and status', async () => {
  const owners = await (await call('GET', '/api/platform/owners')).json();
  assert.equal(owners.length, 3);
  assert.ok(owners.every((o) => o.farm && o.login && !('password' in o)));
});

// ── Account status and subscriptions ──────────────────────────────────────────

test('suspending a farm locks its people out at once, is audited, and can be undone', async () => {
  const res = await call('PATCH', '/api/platform/farms/B/status', { body: { status: 'SUSPENDED', reason: 'Non-payment' } });
  assert.equal(res.status, 200);
  assert.equal((await call('GET', '/api/me', { as: 'ownerB' })).status, 403);
  const entry = db._tables.auditLog.find((a) => a.farmId === 'B' && a.action === 'farm.status_changed');
  assert.equal(entry.actorType, 'PLATFORM_ADMIN');
  assert.equal(entry.actorId, 'root');
  assert.deepEqual(entry.detail, { from: 'ACTIVE', to: 'SUSPENDED', reason: 'Non-payment' });

  assert.equal((await call('PATCH', '/api/platform/farms/B/status', { body: { status: 'SUSPENDED' } })).status, 409);
  assert.equal((await call('PATCH', '/api/platform/farms/B/status', { body: { status: 'GONE' } })).status, 400);
  assert.equal((await call('PATCH', '/api/platform/farms/nope/status', { body: { status: 'ACTIVE' } })).status, 404);

  assert.equal((await call('PATCH', '/api/platform/farms/B/status', { body: { status: 'ACTIVE' } })).status, 200);
  assert.equal((await call('GET', '/api/me', { as: 'ownerB' })).status, 200);
});

test('subscription changes are validated and audited', async () => {
  const ok = await call('PATCH', '/api/platform/farms/A/subscription', { body: { plan: 'PREMIUM', status: 'ACTIVE', trialEndsAt: null } });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.plan, 'PREMIUM');
  assert.equal(body.trialEndsAt, null);
  const entry = db._tables.auditLog.find((a) => a.farmId === 'A' && a.action === 'subscription.changed');
  assert.equal(entry.detail.before.plan, 'TRIAL');
  assert.equal(entry.detail.after.plan, 'PREMIUM');

  assert.equal((await call('PATCH', '/api/platform/farms/A/subscription', { body: { plan: 'GOLD' } })).status, 400);
  assert.equal((await call('PATCH', '/api/platform/farms/A/subscription', { body: {} })).status, 400);
  assert.equal((await call('PATCH', '/api/platform/farms/A/subscription', { body: { currentPeriodEnd: 'tomorrow' } })).status, 400);
  assert.equal((await call('PATCH', '/api/platform/farms/nope/subscription', { body: { plan: 'BASIC' } })).status, 404);
  // Subscription state is separate from account status: the farm can still sign in.
  assert.equal((await call('GET', '/api/me', { as: 'ownerA' })).status, 200);
});

test('the admin can switch a single account off and on, with an audit trail', async () => {
  assert.equal((await call('PATCH', '/api/platform/users/staffA', { body: { active: false } })).status, 204);
  assert.equal((await call('GET', '/api/me', { as: 'staffA' })).status, 401);
  assert.ok(auditActions('A').includes('user.disabled'));
  assert.equal((await call('PATCH', '/api/platform/users/staffA', { body: { active: true } })).status, 204);
  assert.equal((await call('GET', '/api/me', { as: 'staffA' })).status, 200);
  assert.equal((await call('PATCH', '/api/platform/users/nope', { body: { active: false } })).status, 404);
});

// ── Support access: the admin cannot see records without the owner's approval ─

test('without an approved grant the admin cannot read any farm records', async () => {
  for (const kind of ['cows', 'milk', 'sales', 'expenses', 'suppliers', 'payments']) {
    assert.equal((await call('GET', `/api/platform/farms/A/records/${kind}`)).status, 403, kind);
  }
  assert.equal((await call('GET', '/api/platform/farms/A/records/passwords')).status, 404);
});

test('support access: request, owner approval, audited read-only access, expiry and cancellation', async () => {
  // The admin asks.
  assert.equal((await call('POST', '/api/platform/farms/A/support-requests', { body: { reason: 'ab' } })).status, 400);
  const asked = await call('POST', '/api/platform/farms/A/support-requests', { body: { reason: 'Owner cannot see milk entries', minutes: 30 } });
  assert.equal(asked.status, 201);
  const grant = await asked.json();
  assert.equal(grant.status, 'pending');
  assert.equal((await call('POST', '/api/platform/farms/A/support-requests', { body: { reason: 'Asking twice please' } })).status, 409);
  assert.equal((await call('GET', '/api/platform/farms/A/records/cows')).status, 403, 'a pending request gave access');

  // Only the owner of THAT farm can see and approve it.
  const mine = await (await call('GET', '/api/support-access', { as: 'ownerA' })).json();
  assert.equal(mine.length, 1);
  assert.equal(mine[0].reason, 'Owner cannot see milk entries');
  assert.equal((await call('GET', '/api/support-access', { as: 'staffA' })).status, 403);
  assert.deepEqual(await (await call('GET', '/api/support-access', { as: 'ownerB' })).json(), []);
  assert.equal((await call('POST', `/api/support-access/${grant.id}/approve`, { as: 'ownerB' })).status, 404);
  assert.equal((await call('POST', `/api/support-access/${grant.id}/approve`, { as: 'staffA' })).status, 403);
  assert.equal((await call('GET', '/api/platform/farms/A/records/cows')).status, 403);

  // The owner approves: access runs for the requested 30 minutes.
  const approved = await call('POST', `/api/support-access/${grant.id}/approve`, { as: 'ownerA' });
  assert.equal(approved.status, 200);
  const live = await approved.json();
  assert.equal(live.status, 'active');
  const minutesLeft = (new Date(live.expiresAt) - Date.now()) / 60_000;
  assert.ok(minutesLeft > 29 && minutesLeft <= 30, `access lasts ${minutesLeft} minutes`);
  assert.equal((await call('POST', `/api/support-access/${grant.id}/approve`, { as: 'ownerA' })).status, 404, 'a grant was approved twice');

  // The admin can now READ that farm, and only that farm.
  const cows = await (await call('GET', '/api/platform/farms/A/records/cows')).json();
  assert.deepEqual(cows.map((c) => c.id), ['cowA']);
  assert.equal((await call('GET', '/api/platform/farms/B/records/cows')).status, 403, "Farm A's grant opened Farm B");
  assert.equal((await call('GET', '/api/platform/farms/A/records/milk')).status, 200);
  assert.equal((await call('POST', '/api/platform/farms/A/records/cows', { body: { tag: 'X', name: 'X', type: 'milking', status: 'active' } })).status, 404, 'support access is not read-only');
  assert.equal((await call('DELETE', '/api/platform/farms/A/records/cows')).status, 404);

  // Every read is audited, without the record contents.
  const reads = db._tables.auditLog.filter((a) => a.action === 'support.read' && a.farmId === 'A');
  assert.equal(reads.length, 2);
  assert.equal(reads[0].detail.kind, 'cows');
  assert.equal(reads[0].detail.grantId, grant.id);
  assert.equal(reads[0].actorId, 'root');
  assert.ok(!JSON.stringify(reads).includes('Wanjiku-Secret'), 'record contents were written to the audit log');
  for (const action of ['support.requested', 'support.approved']) assert.ok(auditActions('A').includes(action), action);

  // Access ends by itself.
  db._tables.supportAccessGrant.find((g) => g.id === grant.id).expiresAt = new Date(Date.now() - 1000);
  assert.equal((await call('GET', '/api/platform/farms/A/records/cows')).status, 403, 'an expired grant still works');

  // A new request can be approved and then cancelled by the owner at any time.
  const second = await (await call('POST', '/api/platform/farms/A/support-requests', { body: { reason: 'Second look needed' } })).json();
  await call('POST', `/api/support-access/${second.id}/approve`, { as: 'ownerA' });
  assert.equal((await call('GET', '/api/platform/farms/A/records/cows')).status, 200);
  assert.equal((await call('DELETE', `/api/support-access/${second.id}`, { as: 'ownerB' })).status, 404);
  assert.equal((await call('GET', '/api/platform/farms/A/records/cows')).status, 200, "another farm's owner cancelled the grant");
  assert.equal((await call('DELETE', `/api/support-access/${second.id}`, { as: 'ownerA' })).status, 204);
  assert.equal((await call('GET', '/api/platform/farms/A/records/cows')).status, 403, 'a cancelled grant still works');
  assert.ok(auditActions('A').includes('support.revoked'));
});

test('an owner can deny a pending request', async () => {
  const req = await (await call('POST', '/api/platform/farms/A/support-requests', { body: { reason: 'Please let me check' } })).json();
  assert.equal((await call('DELETE', `/api/support-access/${req.id}`, { as: 'ownerA' })).status, 204);
  assert.equal((await call('POST', `/api/support-access/${req.id}/approve`, { as: 'ownerA' })).status, 404);
  assert.equal((await call('GET', '/api/platform/farms/A/records/cows')).status, 403);
});

// ── Onboarding a farmer (owner invites) ───────────────────────────────────────

const newOwnerInvite = async (body = { farmName: 'Green Acres', label: 'Mary', phone: '0722 333 444' }) => {
  const res = await call('POST', '/api/platform/owner-invites', { body });
  assert.equal(res.status, 201);
  const data = await res.json();
  return { ...data, token: data.link.split('/start/')[1] };
};
const accept = (token, body) => anon('POST', `/api/owner-join/${token}`, body);

test('only the admin can create owner invites; the link carries a WhatsApp share URL; only the hash is stored', async () => {
  assert.equal((await call('POST', '/api/platform/owner-invites', { as: 'ownerA', body: { farmName: 'X' } })).status, 403);
  assert.equal((await anon('POST', '/api/platform/owner-invites', { farmName: 'X' })).status, 401);

  const invite = await newOwnerInvite();
  assert.ok(invite.link.startsWith('https://app.farmflow.test/start/'));
  assert.ok(invite.whatsappUrl.startsWith('https://wa.me/254722333444?text='));
  assert.ok(invite.message.includes('Green Acres'));
  const row = db._tables.ownerInvite.find((i) => i.id === invite.id);
  assert.ok(!JSON.stringify(row).includes(invite.token), 'the token itself was stored');
  assert.ok(!db._tables.farm.some((f) => f.name === 'Green Acres'), 'a farm exists before the farmer accepted');
});

test('the farmer accepts: a farm, its owner and a trial are created together, and they are signed in', async () => {
  const invite = await newOwnerInvite({ farmName: 'Hillside Dairy' });
  const check = await anon('GET', `/api/owner-join/${invite.token}`);
  assert.equal((await check.json()).farmName, 'Hillside Dairy');

  const res = await accept(invite.token, { name: 'Mary', email: 'Mary@Gmail.com', password: PW, role: 'STAFF', farmId: 'A' });
  assert.equal(res.status, 201);
  const { token, user } = await res.json();
  assert.equal(user.role, 'OWNER');
  assert.notEqual(user.farmId, 'A');
  const created = db._tables.farm.find((f) => f.id === user.farmId);
  assert.equal(created.name, 'Hillside Dairy');
  const sub = db._tables.subscription.find((s) => s.farmId === created.id);
  assert.deepEqual([sub.plan, sub.status], ['TRIAL', 'TRIALING']);
  assert.equal(db._tables.user.find((u) => u.id === user.id).login, 'mary@gmail.com');
  assert.ok(db._tables.user.find((u) => u.id === user.id).password.startsWith('$2'));
  assert.ok(db._tables.ownerInvite.find((i) => i.id === invite.id).usedFarmId === created.id);
  assert.ok(auditActions(created.id).includes('farm.registered'));
  assert.equal((await (await fetch(base + '/api/me', { headers: { Authorization: `Bearer ${token}` } })).json()).farmId, created.id);

  assert.equal((await accept(invite.token, { name: 'Again', email: 'again@gmail.com', password: PW })).status, 404, 'a link worked twice');
});

test('expired, revoked, weak, temporary and duplicate sign-ups through an owner invite are handled', async () => {
  const expired = await newOwnerInvite({ farmName: 'Late Farm' });
  db._tables.ownerInvite.find((i) => i.id === expired.id).expiresAt = new Date(Date.now() - 1000);
  assert.equal((await anon('GET', `/api/owner-join/${expired.token}`)).status, 404);
  assert.equal((await accept(expired.token, { name: 'L', email: 'late@gmail.com', password: PW })).status, 404);

  const revoked = await newOwnerInvite({ farmName: 'Revoked Farm' });
  assert.equal((await call('DELETE', `/api/platform/owner-invites/${revoked.id}`, { as: 'ownerA' })).status, 403);
  assert.equal((await call('DELETE', `/api/platform/owner-invites/${revoked.id}`)).status, 204);
  assert.equal((await accept(revoked.token, { name: 'R', email: 'rev@gmail.com', password: PW })).status, 404);

  const fresh = await newOwnerInvite({ farmName: 'Careful Farm' });
  assert.equal((await accept(fresh.token, { name: 'C', email: 'care@gmail.com', password: 'password' })).status, 400);
  assert.equal((await accept(fresh.token, { name: 'C', email: 'x@mailinator.com', password: PW })).status, 400);
  assert.equal((await accept(fresh.token, { name: 'C', email: 'not-an-email', password: PW })).status, 400);
  assert.equal((await accept(fresh.token, { name: 'C', email: 'ownera@mail.test', password: PW })).status, 409);
  assert.equal((await anon('GET', `/api/owner-join/${fresh.token}`)).status, 200, 'refused attempts used up the invite');
  assert.ok(!db._tables.farm.some((f) => f.name === 'Careful Farm'), 'a failed sign-up left a farm behind');
  assert.equal((await accept(fresh.token, { name: 'C', email: 'care@gmail.com', password: PW })).status, 201);
  assert.equal((await anon('GET', '/api/owner-join/short')).status, 404);
});

test('the invite list shows statuses and no tokens', async () => {
  const list = await (await call('GET', '/api/platform/owner-invites')).json();
  assert.ok(list.length >= 4);
  assert.ok(list.every((i) => ['pending', 'used', 'expired', 'revoked'].includes(i.status)));
  assert.ok(list.some((i) => i.status === 'used') && list.some((i) => i.status === 'revoked') && list.some((i) => i.status === 'expired'));
  assert.ok(!JSON.stringify(list).toLowerCase().includes('token'));
});

// ── Audit, config, health ─────────────────────────────────────────────────────

test('the audit log can be filtered by farm and action', async () => {
  const forA = await (await call('GET', '/api/platform/audit?farmId=A')).json();
  assert.ok(forA.length > 0 && forA.every((a) => a.farmId === 'A'));
  const reads = await (await call('GET', '/api/platform/audit?action=support.read')).json();
  assert.ok(reads.length > 0 && reads.every((a) => a.action === 'support.read'));
});

test('config and health report state, never secrets', async () => {
  const config = await (await call('GET', '/api/platform/config')).json();
  assert.deepEqual(Object.keys(config).sort(), ['apiPublicUrlSet', 'emailConfigured', 'inviteHours', 'signupOpen', 'trialDays']);
  assert.equal(config.signupOpen, false);
  const health = await call('GET', '/api/platform/health');
  assert.equal(health.status, 200);
  const body = await health.json();
  assert.equal(body.database, 'ok');
  assert.ok(!/postgres|secret|key/i.test(JSON.stringify(body)));
});
