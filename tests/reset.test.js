// Password reset: emailed code, owner link for workers without email, and what a reset ends.
process.env.JWT_SECRET = 'x'.repeat(48);
process.env.FRONTEND_URL = 'https://app.farmflow.test';

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { createApp } = require('../src/app');
const { signFarmToken } = require('../src/lib/tokens');
const { makeDb } = require('./_fakeDb');

const OLD = 'OldPass@123';
const NEW = 'BrandNew@456';
const oldHash = bcrypt.hashSync(OLD, 4);
const farm = (id, status = 'ACTIVE') => ({ id, name: `Farm ${id}`, location: '', status, milkTarget: 0, standardRate: 60, kccRate: 45 });
const person = (id, farmId, role, extra = {}) => ({ id, farmId, role, name: id, login: `${id.toLowerCase()}@mail.test`, email: `${id.toLowerCase()}@mail.test`, active: true, password: oldHash, createdAt: new Date(), ...extra });

const db = makeDb({
  farm: [farm('A'), farm('B'), farm('S', 'SUSPENDED')],
  user: [
    person('ownerA', 'A', 'OWNER'),
    person('staffMail', 'A', 'STAFF'),
    person('staffNoMail', 'A', 'STAFF', { login: 'wanjiku', email: null }),
    person('off', 'A', 'STAFF', { active: false }),
    person('ownerB', 'B', 'OWNER'),
    person('ownerS', 'S', 'OWNER'),
    person('fresh', 'A', 'STAFF'),
  ],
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
const open = async (options = {}) => {
  const s = createApp({ prisma: db, mailer, loginLimit: 1000, forgotLimit: 1000, resetVerifyLimit: 1000, resendCooldownMs: 0, ...options }).listen(0);
  await new Promise((r) => s.once('listening', r));
  return { s, url: `http://127.0.0.1:${s.address().port}` };
};
test.before(async () => {
  const opened = await open();
  server = opened.s;
  base = opened.url;
});
test.after(() => server.close());

const post = (path, body, token, url = base) => fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body ?? {}) });
const get = (path, token) => fetch(base + path, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
const forgot = (email) => post('/api/auth/forgot/start', { email });
const verify = (email, code, password = NEW) => post('/api/auth/forgot/verify', { email, code, password });
const row = (id) => db._tables.user.find((u) => u.id === id);
const resetsOf = (userId) => db._tables.passwordReset.filter((r) => r.userId === userId);
const settle = () => new Promise((r) => setTimeout(r, 20)); // the email is sent without making the caller wait
const oldSession = (userId) => jwt.sign({ kind: 'farm', iat: Math.floor(Date.now() / 1000) - 3600 }, process.env.JWT_SECRET, { subject: userId, algorithm: 'HS256', expiresIn: '30d' });
const loginWith = (login, password) => post('/api/auth/login', { login, password });

// ── Email code ────────────────────────────────────────────────────────────────

test('asking for a code emails it, stores only a hash, and answers the same for every address', async () => {
  const known = await forgot('ownerA@mail.test');
  await settle();
  assert.equal(known.status, 200);
  assert.equal(inbox.at(-1).to, 'ownera@mail.test');
  assert.match(inbox.at(-1).subject, /\d{6}/);
  const stored = resetsOf('ownerA')[0];
  assert.equal(stored.method, 'EMAIL_CODE');
  assert.ok(!JSON.stringify(stored).includes(lastCode('ownera@mail.test')), 'the code itself was stored');

  const before = inbox.length;
  const unknown = await forgot('nobody@mail.test');
  await settle();
  assert.equal(unknown.status, 200);
  assert.deepEqual(await unknown.json(), await known.json(), 'the answer reveals whether the account exists');
  assert.equal(inbox.length, before, 'an email was sent to an address with no account');
});

test('no code is made for a worker without email, a switched-off user, or a suspended farm', async () => {
  const before = inbox.length;
  for (const email of ['wanjiku', 'off@mail.test', 'owners@mail.test']) {
    assert.equal((await forgot(email.includes('@') ? email : `${email}@mail.test`)).status, 200);
  }
  await settle();
  assert.equal(inbox.length, before);
  assert.equal(resetsOf('staffNoMail').length + resetsOf('off').length + resetsOf('ownerS').length, 0);
  assert.equal((await forgot('not-an-email')).status, 400);
});

test('the right code sets the new password, signs in, ends old sessions and is audited', async () => {
  await forgot('staffMail@mail.test');
  await settle();
  const code = lastCode('staffmail@mail.test');
  const stale = oldSession('staffMail');
  assert.equal((await get('/api/me', stale)).status, 200, 'the old session should work before the reset');

  const res = await verify('staffMail@mail.test', code);
  assert.equal(res.status, 200);
  const { token, user } = await res.json();
  assert.equal(user.role, 'STAFF');
  assert.equal((await get('/api/me', token)).status, 200, 'the new session should work');
  assert.equal((await get('/api/me', stale)).status, 401, 'an old session survived the reset');

  assert.equal((await loginWith('staffmail@mail.test', OLD)).status, 401, 'the old password still works');
  assert.equal((await loginWith('staffmail@mail.test', NEW)).status, 200);
  assert.ok(row('staffMail').password.startsWith('$2'));
  const entry = db._tables.auditLog.find((a) => a.action === 'password.reset' && a.actorId === 'staffMail');
  assert.equal(entry.farmId, 'A');
  assert.ok(!JSON.stringify(entry).includes(NEW) && !JSON.stringify(entry).includes(code));
});

test('a code works once only', async () => {
  await forgot('ownerB@mail.test');
  await settle();
  const code = lastCode('ownerb@mail.test');
  assert.equal((await verify('ownerB@mail.test', code)).status, 200);
  assert.equal((await verify('ownerB@mail.test', code, 'AnotherOne@789')).status, 400);
  assert.equal((await loginWith('ownerb@mail.test', 'AnotherOne@789')).status, 401);
});

test('wrong codes are refused and 5 wrong guesses lock the code', async () => {
  await forgot('ownerA@mail.test');
  await settle();
  const right = lastCode('ownera@mail.test');
  const wrong = right === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i += 1) assert.equal((await verify('ownerA@mail.test', wrong)).status, 400);
  assert.equal((await verify('ownerA@mail.test', right)).status, 429, 'the right code worked after 5 wrong guesses');
  assert.ok(await bcrypt.compare(OLD, row('ownerA').password), 'the password changed anyway');
});

test('an expired code, an unknown email and a suspended farm all get the same refusal', async () => {
  await forgot('ownerA@mail.test');
  await settle();
  const code = lastCode('ownera@mail.test');
  resetsOf('ownerA').forEach((r) => { r.expiresAt = new Date(Date.now() - 1000); });
  const answers = [];
  for (const [email, c] of [['ownerA@mail.test', code], ['nobody@mail.test', '123456'], ['ownerS@mail.test', '123456']]) {
    const r = await verify(email, c);
    answers.push({ status: r.status, body: await r.json() });
  }
  assert.ok(answers.every((a) => a.status === 400), 'a refusal was not a 400');
  assert.equal(new Set(answers.map((a) => JSON.stringify(a.body))).size, 1, 'the refusals differ, which reveals which accounts exist');
});

test('a weak new password is refused without using up the code', async () => {
  await forgot('ownerA@mail.test');
  await settle();
  const code = lastCode('ownera@mail.test');
  assert.equal((await verify('ownerA@mail.test', code, 'password')).status, 400);
  assert.equal((await verify('ownerA@mail.test', code, NEW)).status, 200);
});

test('a new code cancels the old one', async () => {
  await forgot('ownerB@mail.test');
  await settle();
  const first = lastCode('ownerb@mail.test');
  await forgot('ownerB@mail.test');
  await settle();
  const second = lastCode('ownerb@mail.test');
  if (first !== second) assert.equal((await verify('ownerB@mail.test', first)).status, 400);
  assert.equal((await verify('ownerB@mail.test', second)).status, 200);
});

test('asking again too quickly is ignored quietly', async () => {
  const slow = await open({ resendCooldownMs: 60_000 });
  try {
    const before = inbox.length;
    for (let i = 0; i < 3; i += 1) assert.equal((await post('/api/auth/forgot/start', { email: 'fresh@mail.test' }, null, slow.url)).status, 200);
    await settle();
    assert.equal(inbox.length - before, 1, 'more than one email in under a minute');
  } finally {
    slow.s.close();
  }
});

test('a failing email service does not change the answer', async () => {
  mailFails = true;
  try {
    const res = await forgot('ownerB@mail.test');
    await settle();
    assert.equal(res.status, 200, 'a mail failure changed the answer');
  } finally {
    mailFails = false;
  }
});

test('requests for a code are rate limited', async () => {
  const limited = await open({ forgotLimit: 2 });
  const statuses = [];
  try {
    for (let i = 0; i < 4; i += 1) statuses.push((await post('/api/auth/forgot/start', { email: 'x@mail.test' }, null, limited.url)).status);
  } finally {
    limited.s.close();
  }
  assert.deepEqual(statuses, [200, 200, 429, 429]);
});

// ── Owner link for a worker with no email ─────────────────────────────────────

const newLink = async (as = 'ownerA', workerId = 'staffNoMail', body = {}) => {
  const res = await post(`/api/staff/${workerId}/reset-link`, body, signFarmToken({ id: as }));
  return { res, data: res.status === 201 ? await res.clone().json() : null };
};
const tokenOf = (data) => data.link.split('/reset/')[1];

test('the owner makes a single-use reset link for a worker, with a WhatsApp share URL; only a hash is stored', async () => {
  const { res, data } = await newLink('ownerA', 'staffNoMail', { phone: '0712 345 678' });
  assert.equal(res.status, 201);
  assert.ok(data.link.startsWith('https://app.farmflow.test/reset/'));
  assert.ok(data.whatsappUrl.startsWith('https://wa.me/254712345678?text='));
  assert.ok(data.message.includes('staffNoMail'));
  const stored = resetsOf('staffNoMail').find((r) => r.method === 'OWNER_LINK' && !r.usedAt);
  assert.ok(!JSON.stringify(stored).includes(tokenOf(data)), 'the link token was stored');
  assert.ok(db._tables.auditLog.some((a) => a.action === 'password.reset_link_created' && a.actorId === 'ownerA'));
  assert.equal((await post('/api/staff/staffNoMail/reset-link', { phone: '123' }, signFarmToken({ id: 'ownerA' }))).status, 400);
});

test('only the owner, only for staff of their own farm', async () => {
  assert.equal((await newLink('staffMail', 'staffNoMail')).res.status, 403);
  assert.equal((await post('/api/staff/staffNoMail/reset-link', {})).status, 401);
  assert.equal((await newLink('ownerB', 'staffNoMail')).res.status, 404, "Farm B's owner reset Farm A's worker");
  assert.equal((await newLink('ownerA', 'ownerA')).res.status, 404, 'an owner was reset through the worker route');
  assert.equal((await newLink('ownerA', 'ownerB')).res.status, 404, "an owner of another farm was reached");
  assert.equal((await newLink('ownerA', 'nobody')).res.status, 404);
});

test('the worker opens the link, sees only their name and farm, sets a password and is signed in', async () => {
  const { data } = await newLink();
  const token = tokenOf(data);
  const check = await get(`/api/reset/${token}`);
  assert.equal(check.status, 200);
  assert.deepEqual(await check.json(), { name: 'staffNoMail', farmName: 'Farm A' });

  const stale = oldSession('staffNoMail');
  assert.equal((await post(`/api/reset/${token}`, { password: 'weak' })).status, 400);
  assert.equal((await get(`/api/reset/${token}`)).status, 200, 'a weak password used up the link');

  const res = await post(`/api/reset/${token}`, { password: NEW });
  assert.equal(res.status, 200);
  const session = await res.json();
  assert.equal(session.user.farmId, 'A');
  assert.equal((await get('/api/me', session.token)).status, 200);
  assert.equal((await get('/api/me', stale)).status, 401, 'an old session survived the reset');
  assert.equal((await loginWith('wanjiku', OLD)).status, 401);
  assert.equal((await loginWith('wanjiku', NEW)).status, 200);

  assert.equal((await post(`/api/reset/${token}`, { password: 'Another@789' })).status, 404, 'a link worked twice');
  assert.equal((await get(`/api/reset/${token}`)).status, 404);
});

test('a new link cancels the old one, and expired or invalid links are refused', async () => {
  const first = tokenOf((await newLink()).data);
  const second = tokenOf((await newLink()).data);
  assert.equal((await get(`/api/reset/${first}`)).status, 404);
  assert.equal((await get(`/api/reset/${second}`)).status, 200);
  resetsOf('staffNoMail').forEach((r) => { r.expiresAt = new Date(Date.now() - 1000); });
  assert.equal((await get(`/api/reset/${second}`)).status, 404);
  assert.equal((await get('/api/reset/short')).status, 404);
  assert.equal((await get(`/api/reset/${'z'.repeat(43)}`)).status, 404);
});

test("an owner's reset link does not work once the worker's farm is suspended", async () => {
  const { data } = await newLink();
  const token = tokenOf(data);
  db._tables.farm.find((f) => f.id === 'A').status = 'SUSPENDED';
  assert.equal((await get(`/api/reset/${token}`)).status, 404);
  db._tables.farm.find((f) => f.id === 'A').status = 'ACTIVE';
  assert.equal((await get(`/api/reset/${token}`)).status, 200);
});
