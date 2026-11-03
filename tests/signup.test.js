// Email-code sign-up. A fake mailer captures the emails; no real email is sent.
process.env.JWT_SECRET = 'x'.repeat(48);

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { makeDb } = require('./_fakeDb');

const PW = 'Strong@Pass1';
const db = makeDb({
  farm: [{ id: 'A', name: 'Farm A', location: '', status: 'ACTIVE', milkTarget: 0, standardRate: 60, kccRate: 45 }],
  user: [{ id: 'ownerA', farmId: 'A', role: 'OWNER', name: 'Owner A', login: 'owner@a.com', email: 'owner@a.com', active: true, password: 'x' }],
});

const inbox = [];
let mailFails = false;
const mailer = async (msg) => {
  if (mailFails) throw new Error('Brevo down');
  inbox.push(msg);
};
const lastCode = (to) => [...inbox].reverse().find((m) => m.to === to).html.match(/>(\d{6})</)[1];

let server;
let base;
test.before(async () => {
  process.env.SIGNUP_OPEN = 'true';
  server = createApp({ prisma: db, mailer, signupLimit: 1000, verifyLimit: 1000, resendCooldownMs: 0 }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => {
  delete process.env.SIGNUP_OPEN;
  server.close();
});

const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const start = (over = {}) => post('/api/auth/signup/start', { name: 'Joseph', farmName: 'Kahawa Ridge', email: 'joseph@gmail.com', password: PW, ...over });
const verify = (email, code) => post('/api/auth/signup/verify', { email, code });

test('sign-up is closed unless SIGNUP_OPEN=true', async () => {
  process.env.SIGNUP_OPEN = 'false';
  assert.equal((await start()).status, 403);
  assert.equal((await verify('joseph@gmail.com', '123456')).status, 403);
  process.env.SIGNUP_OPEN = 'true';
});

test('start emails a code and creates nothing else; the password is stored hashed', async () => {
  const res = await start({ email: 'amina@gmail.com', name: 'Amina' });
  assert.equal(res.status, 200);
  assert.equal(inbox.at(-1).to, 'amina@gmail.com');
  assert.match(inbox.at(-1).subject, /\d{6}/);
  assert.ok(!db._tables.user.some((u) => u.login === 'amina@gmail.com'), 'a user was created before the code was entered');
  assert.equal(db._tables.farm.length, 1, 'a farm was created before the code was entered');
  const pending = db._tables.emailVerification.find((v) => v.email === 'amina@gmail.com');
  assert.ok(pending.passwordHash.startsWith('$2'), 'password is not a bcrypt hash');
  assert.ok(!JSON.stringify(pending).includes(PW), 'plaintext password stored');
  assert.ok(!JSON.stringify(pending).includes(lastCode('amina@gmail.com')), 'the code itself is stored in plain text');
});

test('the right code creates a farm, its owner and a trial subscription, and signs them in', async () => {
  await start();
  const res = await verify('joseph@gmail.com', lastCode('joseph@gmail.com'));
  assert.equal(res.status, 201);
  const { token, user } = await res.json();
  assert.equal(user.role, 'OWNER');

  const farm = db._tables.farm.find((f) => f.id === user.farmId);
  assert.equal(farm.name, 'Kahawa Ridge');
  assert.notEqual(farm.id, 'A');
  const sub = db._tables.subscription.find((s) => s.farmId === farm.id);
  assert.equal(sub.plan, 'TRIAL');
  assert.equal(sub.status, 'TRIALING');
  assert.ok(sub.trialEndsAt > new Date());
  assert.ok(db._tables.user.find((u) => u.id === user.id).emailVerifiedAt, 'email not marked verified');
  assert.ok(db._tables.auditLog.some((a) => a.farmId === farm.id && a.action === 'farm.registered'));

  const me = await fetch(base + '/api/me', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal((await me.json()).farmId, farm.id);
});

test('a code works once only', async () => {
  await start({ email: 'once@gmail.com' });
  const code = lastCode('once@gmail.com');
  assert.equal((await verify('once@gmail.com', code)).status, 201);
  assert.equal((await verify('once@gmail.com', code)).status, 400);
});

test('a wrong code is refused, and 5 wrong guesses lock that code', async () => {
  await start({ email: 'guess@gmail.com' });
  const right = lastCode('guess@gmail.com');
  const wrong = right === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i += 1) assert.equal((await verify('guess@gmail.com', wrong)).status, 400);
  assert.equal((await verify('guess@gmail.com', right)).status, 429, 'the right code still worked after 5 wrong guesses');
  assert.ok(!db._tables.user.some((u) => u.login === 'guess@gmail.com'));
});

test('an expired code is refused', async () => {
  await start({ email: 'late@gmail.com' });
  db._tables.emailVerification.filter((v) => v.email === 'late@gmail.com').forEach((v) => { v.expiresAt = new Date(Date.now() - 1000); });
  assert.equal((await verify('late@gmail.com', lastCode('late@gmail.com'))).status, 400);
});

test('asking for a new code cancels the old one', async () => {
  await start({ email: 'twice@gmail.com' });
  const first = lastCode('twice@gmail.com');
  await start({ email: 'twice@gmail.com' });
  const second = lastCode('twice@gmail.com');
  if (first !== second) assert.equal((await verify('twice@gmail.com', first)).status, 400);
  assert.equal((await verify('twice@gmail.com', second)).status, 201);
});

test('disposable email addresses are refused', async () => {
  assert.equal((await start({ email: 'x@mailinator.com' })).status, 400);
  assert.equal((await start({ email: 'x@sub.mailinator.com' })).status, 400);
});

test('weak passwords and bad emails are refused', async () => {
  assert.equal((await start({ email: 'weak@gmail.com', password: 'password' })).status, 400);
  assert.equal((await start({ email: 'not-an-email' })).status, 400);
});

test('an email that already has an account is told to sign in', async () => {
  assert.equal((await start({ email: 'owner@a.com' })).status, 409);
});

test('the resend cooldown is enforced', async () => {
  const limited = createApp({ prisma: db, mailer, signupLimit: 1000, resendCooldownMs: 60_000 }).listen(0);
  await new Promise((r) => limited.once('listening', r));
  const url = `http://127.0.0.1:${limited.address().port}/api/auth/signup/start`;
  const body = JSON.stringify({ name: 'Fast', farmName: 'F', email: 'fast@gmail.com', password: PW });
  const send = () => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 429);
  limited.close();
});

test('if the email cannot be sent, nothing is left behind', async () => {
  mailFails = true;
  const res = await start({ email: 'nomail@gmail.com' });
  mailFails = false;
  assert.equal(res.status, 503);
  assert.ok(!db._tables.emailVerification.some((v) => v.email === 'nomail@gmail.com'));
});

test('a sign-up cannot choose its role or farm', async () => {
  await start({ email: 'sneaky@gmail.com', role: 'STAFF', farmId: 'A', platformRole: 'ADMIN' });
  const { user } = await (await verify('sneaky@gmail.com', lastCode('sneaky@gmail.com'))).json();
  assert.equal(user.role, 'OWNER');
  assert.notEqual(user.farmId, 'A');
  assert.ok(!db._tables.platformAdmin.length, 'a platform admin appeared');
});

test('if creating the owner fails, the farm and subscription are rolled back', async () => {
  await start({ email: 'race@gmail.com' });
  const code = lastCode('race@gmail.com');
  const farms = db._tables.farm.length;
  const subs = db._tables.subscription.length;
  const realCreate = db.user.create;
  db.user.create = async () => { throw Object.assign(new Error('boom'), { code: 'P9999' }); };
  const res = await verify('race@gmail.com', code);
  db.user.create = realCreate;
  assert.equal(res.status, 500);
  assert.equal(db._tables.farm.length, farms, 'an orphan farm was left behind');
  assert.equal(db._tables.subscription.length, subs, 'an orphan subscription was left behind');
  // The code was not burned by the failed attempt, so the farmer can retry.
  assert.equal((await verify('race@gmail.com', code)).status, 201);
});

test('two sign-ups become two independent farms', async () => {
  for (const [email, farmName] of [['one@gmail.com', 'Farm One'], ['two@gmail.com', 'Farm Two']]) {
    await start({ email, farmName });
  }
  const one = await (await verify('one@gmail.com', lastCode('one@gmail.com'))).json();
  const two = await (await verify('two@gmail.com', lastCode('two@gmail.com'))).json();
  assert.notEqual(one.user.farmId, two.user.farmId);

  const as = (t, method, path, body) => fetch(base + path, { method, headers: { 'content-type': 'application/json', Authorization: `Bearer ${t}` }, body: body && JSON.stringify(body) });
  assert.equal((await as(one.token, 'POST', '/api/cows', { tag: 'X1', name: 'Only One', type: 'milking', status: 'active' })).status, 201);
  assert.deepEqual(await (await as(two.token, 'GET', '/api/cows')).json(), []);
  assert.equal((await (await as(one.token, 'GET', '/api/cows')).json()).length, 1);
});
