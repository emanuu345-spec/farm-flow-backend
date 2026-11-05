// Linking M-Pesa payments to unpaid milk: automatic by phone only, suggestions by name, unallocated money,
// and a parent paying for a child (remembered payer numbers).
process.env.JWT_SECRET = 'x'.repeat(48);

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signFarmToken } = require('../src/lib/tokens');
const { localDate, dayStart } = require('../src/lib/dates');
const { sameName } = require('../src/lib/matching');
const { makeDb } = require('./_fakeDb');

const today = localDate();
const sale = (id, customer, amount, extra = {}) => ({ id, farmId: 'A', date: dayStart(today), customer, category: 'LOCAL', litres: amount / 60, rate: 60, amount, status: 'PENDING', paymentRef: null, overrideReason: null, customerId: null, onAccount: false, invoiceId: null, createdAt: new Date(), ...extra });
const db = makeDb({
  farm: [{ id: 'A', name: 'Farm A', location: '', status: 'ACTIVE', milkTarget: 0, standardRate: 60, kccRate: 45 }],
  user: [{ id: 'owner', farmId: 'A', role: 'OWNER', name: 'o', login: 'o', email: null, active: true, password: 'x', createdAt: new Date() }, { id: 'staff', farmId: 'A', role: 'STAFF', name: 's', login: 's', email: null, active: true, password: 'x', createdAt: new Date() }],
  customer: [
    { id: 'nora1', farmId: 'A', name: 'Nora Wanjiku', kind: 'CREDIT', phone: '0712000001', createdAt: new Date() },
    { id: 'nora2', farmId: 'A', name: 'Nora Achieng', kind: 'CREDIT', phone: '0712000002', createdAt: new Date() },
    { id: 'kid', farmId: 'A', name: 'Brian Kamau', kind: 'CREDIT', phone: '', createdAt: new Date() },
  ],
  sale: [
    sale('s1', 'Nora Wanjiku', 900, { customerId: 'nora1', onAccount: true }),
    sale('s2', 'Nora Achieng', 480, { customerId: 'nora2', onAccount: true }),
    sale('s3', 'Brian Kamau', 120, { customerId: 'kid', onAccount: true }),
    sale('s4', 'NORA', 600),
    sale('s5', 'Peter', 300, { status: 'PAID' }),
  ],
});

let server; let base;
test.before(async () => { server = createApp({ prisma: db }).listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => { server.closeAllConnections(); server.close(); });
const call = async (method, path, body, who = 'owner') => {
  const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${signFarmToken({ id: who })}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
};
const paste = (code, amount, name, phone) => call('POST', '/api/payments/paste', { message: `${code} Confirmed. Ksh${amount}.00 received from ${name} ${phone} on 5/11/26 at 9:00 AM.` });

test('names', () => {
  assert.ok(sameName('NORA WANJIKU', 'Nora'));
  assert.ok(sameName('Mama Nora', 'NORA'));
  assert.ok(!sameName('NORA WANJIKU', 'Nora Achieng'));
});

test('revenue counts paid milk only; unpaid is shown apart', async () => {
  const s = (await call('GET', '/api/farm/summary')).body;
  assert.equal(s.todayRevenue, 300);
  assert.equal(s.todayUnpaid, 2100);
});

test('a payer whose phone belongs to one customer is linked automatically', async () => {
  const r = await paste('AAA1111111', 900, 'NORA WANJIKU', '0712000001');
  assert.equal(r.status, 201);
  assert.equal(r.body.matched.customer, 'Nora Wanjiku');
  assert.equal(r.body.status, 'matched');
  assert.equal((await call('GET', '/api/sales')).body.find((s) => s.id === 's1').status, 'paid');
  assert.equal((await call('GET', '/api/sales')).body.find((s) => s.id === 's2').status, 'pending', 'the other Nora is untouched');
});

test('a name alone is never linked: the payment waits as unallocated money with suggestions', async () => {
  const r = await paste('BBB2222222', 600, 'NORA KIPLAGAT', '0799000999');
  assert.equal(r.body.matched, null);
  assert.equal(r.body.status, 'review');
  const p = (await call('GET', '/api/payments')).body.find((x) => x.transactionId === 'BBB2222222');
  assert.equal(p.unallocated, 600);
  const names = p.suggestions.map((s) => s.name);
  assert.ok(names.includes('NORA'), 'a sale written just as NORA could be hers');
  assert.ok(!names.includes('Nora Achieng'), 'a different surname is not suggested');
  assert.equal(p.suggestions[0].name, 'NORA', 'the one whose amount matches comes first');
  assert.equal(p.suggestions[0].amountMatches, true);

  assert.equal((await call('POST', `/api/payments/${p.id}/settle-sales`, { saleIds: ['s4'] }, 'staff')).status, 403, 'only money roles confirm');
  const ok = await call('POST', `/api/payments/${p.id}/settle-sales`, { saleIds: ['s4'] });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.status, 'matched');
  const s4 = (await call('GET', '/api/sales')).body.find((s) => s.id === 's4');
  assert.equal(s4.status, 'paid');
  assert.equal(s4.paymentRef, 'BBB2222222');
  assert.equal((await call('GET', '/api/farm/summary')).body.todayRevenue, 1800, 'now counted as revenue');
});

test('a mother pays for her child: linked by the owner, then remembered for next time', async () => {
  const first = await paste('CCC3333333', 200, 'MARY WANJIRU', '0711222333');
  assert.equal(first.body.matched, null);
  const p = (await call('GET', '/api/payments')).body.find((x) => x.transactionId === 'CCC3333333');
  assert.equal(p.suggestions.length, 0, 'different names: nothing to suggest');
  // The owner links it to the child's milk (KES 120) and remembers the mother's number.
  const linked = await call('POST', `/api/payments/${p.id}/settle-sales`, { saleIds: ['s3'], rememberFor: 'kid' });
  assert.equal(linked.status, 200);
  assert.equal(linked.body.status, 'review', 'KES 80 is still unallocated');
  const after = (await call('GET', '/api/payments')).body.find((x) => x.transactionId === 'CCC3333333');
  assert.equal(after.unallocated, 80);
  assert.equal((await call('GET', '/api/sales')).body.find((s) => s.id === 's3').status, 'paid');
  const kid = (await call('GET', '/api/billing/customers/kid')).body.customer;
  assert.deepEqual(kid.payerPhones, ['0711222333']);
  assert.equal(kid.balance, 0);

  // The next time the child takes milk on credit, the mother's payment goes straight to him.
  await call('POST', '/api/sales', { date: today, customer: 'x', customerId: 'kid', category: 'local', litres: 2, rate: 60, status: 'pending', overrideReason: 'Bought in from neighbour' });
  const next = await paste('DDD4444444', 120, 'MARY WANJIRU', '0711222333');
  assert.equal(next.body.matched.customer, 'Brian Kamau');
  assert.equal((await call('GET', '/api/billing/customers/kid')).body.customer.balance, 0);
});

test('more than is left of a payment is refused; already-paid milk is refused', async () => {
  const r = await paste('EEE5555555', 100, 'NORA ACHIENG', '0799111222');
  const p = (await call('GET', '/api/payments')).body.find((x) => x.transactionId === 'EEE5555555');
  const tooMuch = await call('POST', `/api/payments/${p.id}/settle-sales`, { saleIds: ['s2'] });
  assert.equal(tooMuch.status, 409);
  assert.match(tooMuch.body.error, /only KES 100/);
  assert.equal((await call('POST', `/api/payments/${p.id}/settle-sales`, { saleIds: ['s5'] })).status, 409);
  assert.equal(r.status, 201);
});

test('an unpaid sale can be marked paid by hand', async () => {
  const s2 = (await call('GET', '/api/sales')).body.find((s) => s.id === 's2');
  const res = await call('PATCH', `/api/sales/${s2.id}`, { status: 'paid', paymentRef: 'CASH' });
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'paid');
  assert.equal(res.body.onAccount, false);
  assert.equal((await call('GET', '/api/billing/customers/nora2')).body.customer.balance, 0, 'the account no longer owes it');
});
