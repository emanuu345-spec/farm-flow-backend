// Supplier bills: what the farm owes, part payments, and how payments reach cost reports.
process.env.JWT_SECRET = 'x'.repeat(48);

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signFarmToken } = require('../src/lib/tokens');
const { localDate, dayStart, addDays } = require('../src/lib/dates');
const { billState, summarize } = require('../src/lib/bills');
const { makeDb } = require('./_fakeDb');

const today = localDate();
const user = (id, farmId, role) => ({ id, farmId, role, name: id, login: id, email: null, active: true, password: 'x', createdAt: new Date() });
const db = makeDb({
  farm: [
    { id: 'A', name: 'Kahawa Ridge', location: 'Kiambu', status: 'ACTIVE', milkTarget: 0, standardRate: 60, kccRate: 45 },
    { id: 'B', name: 'Farm B', location: '', status: 'ACTIVE', milkTarget: 0, standardRate: 60, kccRate: 45 },
  ],
  user: [user('owner', 'A', 'OWNER'), user('staff', 'A', 'STAFF'), user('milker', 'A', 'MILKER'), user('viewer', 'A', 'VIEWER'), user('ownerB', 'B', 'OWNER')],
  supplier: [
    { id: 'sup1', farmId: 'A', name: 'Unga Feeds Ltd', role: 'Feed', phone: '0711000000', status: 'ACTIVE', createdAt: new Date() },
    { id: 'supB', farmId: 'B', name: 'Farm B feeds', role: 'Feed', phone: '', status: 'ACTIVE', createdAt: new Date() },
  ],
  expense: [
    { id: 'credit1', farmId: 'A', date: dayStart(addDays(today, -5)), category: 'HAY', supplier: 'Unga Feeds Ltd', description: '40 bales', amount: 12000, paymentStatus: 'CREDIT', createdAt: new Date() },
    { id: 'paid1', farmId: 'A', date: dayStart(today), category: 'LABOR', supplier: 'Juma', description: 'Weekly wage', amount: 3000, paymentStatus: 'PAID', createdAt: new Date() },
  ],
});

let server; let base;
test.before(async () => {
  server = createApp({ prisma: db }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.closeAllConnections(); server.close(); });
const call = async (method, path, body, who = 'owner') => {
  const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${signFarmToken({ id: who })}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
};
const costsTotal = async () => (await call('GET', '/api/expenses')).body.reduce((s, e) => s + e.amount, 0);

let feedBill; let vetBill;

test('status: unpaid, part paid, paid, overdue', () => {
  const bill = (total, amountPaid, due) => ({ total, amountPaid, dueDate: dayStart(due) });
  assert.equal(billState(bill(1000, 0, addDays(today, 3)), today).status, 'unpaid');
  assert.equal(billState(bill(1000, 0, addDays(today, 3)), today).dueSoon, true);
  assert.equal(billState(bill(1000, 400, addDays(today, 20)), today).status, 'partial');
  assert.equal(billState(bill(1000, 1000, addDays(today, -20)), today).status, 'paid');
  const late = billState(bill(1000, 400, addDays(today, -10)), today);
  assert.equal(late.status, 'overdue');
  assert.equal(late.daysOverdue, 10);
  assert.equal(late.balance, 600);
  const sum = summarize([
    { category: 'FEED', billDate: dayStart(today), supplierName: 'A', supplierId: null, total: 1000, amountPaid: 0, dueDate: dayStart(addDays(today, -45)) },
    { category: 'FEED', billDate: dayStart(today), supplierName: 'a ', supplierId: null, total: 500, amountPaid: 0, dueDate: dayStart(addDays(today, 2)) },
    { category: 'FEED', billDate: dayStart(today), supplierName: 'B', supplierId: 'x', total: 300, amountPaid: 300, dueDate: dayStart(addDays(today, -2)) },
  ], today);
  assert.equal(sum.owed, 1500);
  assert.equal(sum.overdue, 1000);
  assert.equal(sum.dueSoon, 500);
  assert.equal(sum.aging.days31to60, 1000);
  assert.equal(sum.aging.notDue, 500);
  assert.equal(sum.bySupplier.length, 1, 'same typed name is one supplier; paid bills drop out');
});

test('add bills from a contact or a typed name, with lines or a total', async () => {
  const a = await call('POST', '/api/bills', {
    supplierId: 'sup1', number: 'UF-2231', billDate: addDays(today, -40), dueDate: addDays(today, -10), category: 'feed', description: 'Dairy meal',
    lines: [{ description: 'Dairy meal 70kg', quantity: 10, unitPrice: 2800 }, { description: 'Mineral lick', quantity: 2, unitPrice: 450 }],
  });
  assert.equal(a.status, 201, JSON.stringify(a.body));
  feedBill = a.body;
  assert.equal(feedBill.total, 28900, 'total is the sum of the lines');
  assert.equal(feedBill.supplier, 'Unga Feeds Ltd');
  assert.equal(feedBill.status, 'overdue');
  assert.equal(feedBill.lines[1].amount, 900);

  const b = await call('POST', '/api/bills', { supplier: 'Dr. Otieno (vet)', billDate: today, category: 'veterinary', total: 4500 }, 'staff');
  assert.equal(b.status, 201);
  vetBill = b.body;
  assert.equal(vetBill.supplierId, null);
  assert.equal(vetBill.dueDate, addDays(today, 30), 'due in 30 days by default');
  assert.equal(vetBill.status, 'unpaid');

  assert.equal((await call('POST', '/api/bills', { billDate: today, category: 'feed', total: 10 })).status, 400, 'needs a supplier');
  assert.equal((await call('POST', '/api/bills', { supplier: 'X', billDate: today, category: 'feed' })).status, 400, 'needs a total');
  assert.equal((await call('POST', '/api/bills', { supplier: 'X', billDate: today, dueDate: addDays(today, -1), category: 'feed', total: 5 })).status, 400);
  assert.equal((await call('POST', '/api/bills', { supplierId: 'supB', billDate: today, category: 'feed', total: 5 })).status, 404, "another farm's contact");
});

test('bills are private to the farm and hidden from roles without costs', async () => {
  assert.equal((await call('GET', '/api/bills', null, 'ownerB')).body.length, 0);
  assert.equal((await call('GET', `/api/bills/${feedBill.id}`, null, 'ownerB')).status, 404);
  assert.equal((await call('POST', `/api/bills/${feedBill.id}/payments`, { amount: 10, method: 'cash' }, 'ownerB')).status, 404);
  assert.equal((await call('GET', '/api/bills', null, 'milker')).status, 403);
  assert.equal((await call('GET', '/api/bills/summary', null, 'viewer')).status, 200);
  assert.equal((await call('POST', '/api/bills', { supplier: 'X', billDate: today, category: 'feed', total: 5 }, 'viewer')).status, 403);
});

test('part payments create paid costs; the bill itself is not a cost', async () => {
  const before = await costsTotal();
  assert.equal(before, 15000, 'adding bills changed no costs');

  const bad = await call('POST', `/api/bills/${feedBill.id}/payments`, { amount: 10000, method: 'mpesa', reference: 'nope' });
  assert.equal(bad.status, 400, 'M-Pesa needs its code');
  assert.equal((await call('POST', `/api/bills/${feedBill.id}/payments`, { amount: 30000, method: 'cash' })).status, 400, 'more than owed');

  const p1 = await call('POST', `/api/bills/${feedBill.id}/payments`, { amount: 10000, method: 'mpesa', reference: 'ska1b2c3d4' }, 'staff');
  assert.equal(p1.status, 201, JSON.stringify(p1.body));
  assert.equal(p1.body.payment.reference, 'SKA1B2C3D4');
  assert.equal(p1.body.bill.amountPaid, 10000);
  assert.equal(p1.body.bill.balance, 18900);
  assert.equal(p1.body.bill.status, 'overdue', 'part paid but past due');
  assert.equal(await costsTotal(), before + 10000);

  const expenses = (await call('GET', '/api/expenses')).body;
  const made = expenses.find((e) => e.id === p1.body.payment.expenseId);
  assert.equal(made.paymentStatus, 'paid');
  assert.equal(made.category, 'feed');
  assert.equal(made.supplier, 'Unga Feeds Ltd');
  assert.equal(made.fromBill, true);
  assert.match(made.description, /UF-2231.*part payment/);
  assert.equal((await call('DELETE', `/api/expenses/${made.id}`)).status, 409, 'bill costs are undone from the bill');
  assert.equal((await call('PATCH', `/api/expenses/${made.id}`, { amount: 1 })).status, 409);

  const p2 = await call('POST', `/api/bills/${feedBill.id}/payments`, { amount: 18900, method: 'bank', reference: 'EFT 0092' });
  assert.equal(p2.body.bill.status, 'paid');
  assert.equal((await call('POST', `/api/bills/${feedBill.id}/payments`, { amount: 1, method: 'cash' })).status, 409, 'already paid');
  assert.equal(await costsTotal(), before + 28900, 'counted once, in full');

  const detail = await call('GET', `/api/bills/${feedBill.id}`);
  assert.equal(detail.body.payments.length, 2);

  // Undo the second payment: the bill is owed again and its cost goes.
  assert.equal((await call('DELETE', `/api/bills/payments/${p2.body.payment.id}`, null, 'staff')).status, 403, 'staff cannot delete');
  const undone = await call('DELETE', `/api/bills/payments/${p2.body.payment.id}`);
  assert.equal(undone.status, 200);
  assert.equal(undone.body.balance, 18900);
  assert.equal(await costsTotal(), before + 10000);
});

test('what we owe: by supplier, by age, and due soon', async () => {
  const s = (await call('GET', '/api/bills/summary')).body;
  assert.equal(s.owed, 18900 + 4500);
  assert.equal(s.overdue, 18900);
  assert.equal(s.aging.days1to30, 18900);
  assert.equal(s.aging.notDue, 4500);
  assert.equal(s.bySupplier[0].supplier, 'Unga Feeds Ltd', 'most overdue first');
  assert.equal(s.upcoming.length, 1, 'only the overdue bill; the vet bill is due in 30 days');
  assert.equal((await call('GET', '/api/bills?status=overdue')).body.length, 1);
  assert.equal((await call('GET', '/api/bills?status=open')).body.length, 2);
  assert.equal((await call('GET', '/api/bills?supplier=sup1')).body.length, 1);
});

test('editing a bill keeps its costs in step and cannot go below what was paid', async () => {
  assert.equal((await call('PATCH', `/api/bills/${feedBill.id}`, { lines: null, total: 5000 })).status, 400);
  const r = await call('PATCH', `/api/bills/${feedBill.id}`, { category: 'hay', dueDate: addDays(today, 5) });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'partial');
  assert.equal(r.body.dueSoon, true);
  const cost = (await call('GET', '/api/expenses')).body.find((e) => e.fromBill);
  assert.equal(cost.category, 'hay');
  assert.equal((await call('DELETE', `/api/bills/${feedBill.id}`)).status, 409, 'has payments');
});

test('credit costs move into bills without counting twice', async () => {
  const before = await costsTotal();
  const list = (await call('GET', '/api/bills/credit-costs')).body;
  assert.deepEqual(list.map((e) => e.id), ['credit1']);
  assert.equal((await call('POST', '/api/bills/from-expense/paid1', {})).status, 409, 'only credit costs');
  const moved = await call('POST', '/api/bills/from-expense/credit1', { dueDate: addDays(today, 10) });
  assert.equal(moved.status, 201);
  assert.equal(moved.body.total, 12000);
  assert.equal(moved.body.supplierId, 'sup1', 'matched the contact by name');
  assert.equal(moved.body.category, 'hay');
  assert.equal(await costsTotal(), before - 12000, 'the credit cost is gone until the bill is paid');
  await call('POST', `/api/bills/${moved.body.id}/payments`, { amount: 12000, method: 'cash' });
  assert.equal(await costsTotal(), before, 'paid: counted once again');
  assert.equal((await call('GET', '/api/bills/credit-costs')).body.length, 0);
});

test('a photo or PDF of the paper bill', async () => {
  const data = Buffer.from('%PDF-1.4 fake').toString('base64');
  const up = await call('PUT', `/api/bills/${vetBill.id}/file`, { name: 'vet.pdf', type: 'application/pdf', data });
  assert.equal(up.status, 200);
  assert.deepEqual(up.body.attachment, { name: 'vet.pdf', type: 'application/pdf' });
  const got = await call('GET', `/api/bills/${vetBill.id}/file`);
  assert.equal(got.body.data, data);
  assert.equal((await call('GET', `/api/bills/${vetBill.id}/file`, null, 'ownerB')).status, 404);
  assert.equal((await call('PUT', `/api/bills/${vetBill.id}/file`, { name: 'x.exe', type: 'application/x-msdownload', data })).status, 400);
  const big = Buffer.alloc(720 * 1024, 1).toString('base64');
  assert.equal((await call('PUT', `/api/bills/${vetBill.id}/file`, { name: 'big.jpg', type: 'image/jpeg', data: big })).status, 413);
  assert.equal((await call('DELETE', `/api/bills/${vetBill.id}`)).status, 204, 'a bill with no payments can be deleted');
  assert.equal(db._tables.supplierBillFile.length, 0, 'its file goes too');
});
