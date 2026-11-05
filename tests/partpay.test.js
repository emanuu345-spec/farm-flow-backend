// Part payments on unpaid milk: a walk-in buyer gets a credit account so the rest stays owed.
process.env.JWT_SECRET = 'x'.repeat(48);

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signFarmToken } = require('../src/lib/tokens');
const { localDate, dayStart } = require('../src/lib/dates');
const { makeDb } = require('./_fakeDb');

const today = localDate();
const sale = (id, customer, amount, extra = {}) => ({ id, farmId: 'A', date: dayStart(today), customer, category: 'LOCAL', litres: amount / 60, rate: 60, amount, status: 'PENDING', paymentRef: null, overrideReason: null, customerId: null, onAccount: false, invoiceId: null, createdAt: new Date(), ...extra });
const db = makeDb({
  farm: [{ id: 'A', name: 'Farm A', location: '', status: 'ACTIVE', milkTarget: 0, standardRate: 60, kccRate: 45 }],
  user: [{ id: 'owner', farmId: 'A', role: 'OWNER', name: 'o', login: 'o', email: null, active: true, password: 'x', createdAt: new Date() }, { id: 'milker', farmId: 'A', role: 'MILKER', name: 'm', login: 'm', email: null, active: true, password: 'x', createdAt: new Date() }],
  customer: [{ id: 'jj', farmId: 'A', name: 'Juma', kind: 'CREDIT', phone: '', createdAt: new Date() }],
  sale: [sale('nora', 'NORA', 900), sale('juma', 'Juma', 600), sale('felix', 'Felix', 480), sale('acct', 'Juma', 300, { customerId: 'jj', onAccount: true })],
  mpesaPayment: [{ id: 'mp1', farmId: 'A', transactionId: 'TKX1', amount: 200, phone: '0700000000', customer: 'FELIX MOM', litres: 0, status: 'REVIEW', receivedAt: new Date(), createdAt: new Date() }],
});

let server; let base;
test.before(async () => { server = createApp({ prisma: db }).listen(0); await new Promise((r) => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => { server.closeAllConnections(); server.close(); });
const call = async (method, path, body, who = 'owner') => {
  const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${signFarmToken({ id: who })}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
};

test('a walk-in buyer pays part: an account is opened and the rest stays owed', async () => {
  const r = await call('POST', '/api/sales/nora/part-payment', { amount: 500, method: 'cash', phone: '0712 000 111' });
  assert.equal(r.status, 201);
  assert.equal(r.body.customer, 'NORA');
  assert.equal(r.body.stillOwed, 400);
  assert.equal(r.body.sale.status, 'pending', 'still unpaid until the rest comes');
  assert.equal(r.body.sale.onAccount, true);
  const nora = (await call('GET', `/api/billing/customers/${r.body.customerId}`)).body.customer;
  assert.equal(nora.balance, 400);
  assert.equal(nora.phone, '0712 000 111');
  const s = (await call('GET', '/api/farm/summary')).body;
  assert.equal(s.todayUnpaid, 400 + 600 + 480 + 300, 'only the unpaid part is still unpaid');

  // The rest arrives later and the sale is paid.
  await call('POST', '/api/billing/payments', { customerId: r.body.customerId, amount: 400, method: 'cash' });
  assert.equal((await call('GET', '/api/sales')).body.find((x) => x.id === 'nora').status, 'paid');
});

test('the whole amount is refused (use Mark paid); paid milk is refused; milkers cannot', async () => {
  assert.equal((await call('POST', '/api/sales/felix/part-payment', { amount: 480, method: 'cash' })).status, 400);
  assert.equal((await call('POST', '/api/sales/nora/part-payment', { amount: 10, method: 'cash' })).status, 409);
  assert.equal((await call('POST', '/api/sales/felix/part-payment', { amount: 100, method: 'cash' }, 'milker')).status, 403);
});

test('a name already used by an account is never merged by guesswork', async () => {
  const clash = await call('POST', '/api/sales/juma/part-payment', { amount: 100, method: 'cash' });
  assert.equal(clash.status, 409);
  assert.equal(clash.body.code, 'NAME_TAKEN');
  const chosen = await call('POST', '/api/sales/juma/part-payment', { amount: 100, method: 'cash', customerId: 'jj' });
  assert.equal(chosen.status, 201);
  assert.equal(chosen.body.customer, 'Juma');
  assert.equal(chosen.body.balance, 600 + 300 - 100, 'paid on the chosen account, oldest milk first');
});

test('part of a sale can be paid from an unallocated M-Pesa payment', async () => {
  const r = await call('POST', '/api/sales/felix/part-payment', { method: 'mpesa', mpesaPaymentId: 'mp1' });
  assert.equal(r.status, 201);
  assert.equal(r.body.paid, 200, 'the whole unallocated amount by default');
  assert.equal(r.body.stillOwed, 280);
  const p = (await call('GET', '/api/payments')).body.find((x) => x.id === 'mp1');
  assert.equal(p.status, 'matched');
  assert.equal((await call('POST', '/api/sales/felix/part-payment', { method: 'mpesa', mpesaPaymentId: 'mp1' })).status, 409, 'nothing left of it');
});
