// Customer accounts, invoices, payments, emails and SMS reminders.
process.env.JWT_SECRET = 'x'.repeat(48);
process.env.BILLING_CRON_SECRET = 'c'.repeat(32);
process.env.SMS_TOPUP_CALLBACK_SECRET = 's'.repeat(32);

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signFarmToken } = require('../src/lib/tokens');
const { localDate, dayStart, addDays } = require('../src/lib/dates');
const { reminderText, lastPeriod } = require('../src/lib/billing');
const { kenyanPhone } = require('../src/lib/sms');
const { makeDb } = require('./_fakeDb');

const today = localDate();
const user = (id, farmId, role) => ({ id, farmId, role, name: id, login: id, email: null, active: true, password: 'x', createdAt: new Date() });
const db = makeDb({
  farm: [
    { id: 'A', name: 'Kahawa Ridge', location: 'Kiambu', status: 'ACTIVE', milkTarget: 0, standardRate: 60, kccRate: 45, mpesaTill: '123456', smsCredits: 1 },
    { id: 'B', name: 'Farm B', location: '', status: 'ACTIVE', milkTarget: 0, standardRate: 60, kccRate: 45 },
  ],
  platformAdmin: [{ id: 'admin1', email: 'f@x.test', name: 'Founder', password: 'x' }],
  user: [user('owner', 'A', 'OWNER'), user('staff', 'A', 'STAFF'), user('milker', 'A', 'MILKER'), user('ownerB', 'B', 'OWNER')],
  cow: [{ id: 'c1', farmId: 'A', tag: 'T1', name: 'Daisy', type: 'MILKING', status: 'ACTIVE', createdAt: new Date() }],
  milkEntry: [-40, -10, -2, 0].map((d, i) => ({ id: `m${i}`, farmId: 'A', cowId: 'c1', date: dayStart(addDays(today, d)), shift: 'MORNING', litres: 100, createdAt: new Date() })),
});

const mails = [];
const texts = [];
const pushes = [];
let pushCount = 0;
// A stand-in for M-Pesa STK push: records the prompt; a status query says it was paid.
// queryAfterMs: ask at once (the fake DB stamps new rows a few ms in the future).
const stk = { queryAfterMs: -60_000, push: async (p) => { pushes.push(p); pushCount += 1; return { checkoutRequestId: `ws_${pushCount}`, merchantRequestId: 'm' }; }, query: async () => ({ done: true, paid: true, resultDesc: 'Paid' }) };
let server; let base;
test.before(async () => {
  server = createApp({ prisma: db, mailer: async (m) => mails.push(m), sms: async (m) => texts.push(m), stk }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.closeAllConnections(); server.close(); });
const call = async (method, path, body, who = 'owner') => {
  const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${signFarmToken({ id: who })}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
};

let school; let mama; let invoice;

test('phone numbers and the SMS text', () => {
  assert.equal(kenyanPhone('0712 345 678'), '+254712345678');
  assert.equal(kenyanPhone('254110000000'), '+254110000000');
  assert.equal(kenyanPhone('12345'), null);
  const farm = { name: 'Kahawa Ridge Dairy Farm Limited Kiambu', mpesaTill: '', mpesaPaybill: '400200', paybillAccount: '' };
  const msg = reminderText({ farm, customer: { name: 'Mama Wanjiku Kamau', language: 'en' }, amount: 12450, oldest: '2026-10-03', account: 'INV-2026-0001' });
  assert.ok(msg.length <= 160, msg);
  assert.match(msg, /KES 12,450/);
  assert.match(msg, /Paybill 400200, Acc INV-2026-0001/);
  assert.match(reminderText({ farm, customer: { name: 'Juma', language: 'sw' }, amount: 300, oldest: null }), /^Habari Juma/);
  assert.deepEqual(lastPeriod('MONTHLY', '2026-11-05'), { from: '2026-10-01', to: '2026-10-31' });
  assert.deepEqual(lastPeriod('WEEKLY', '2026-11-05'), { from: '2026-10-26', to: '2026-11-01' });
});

test('customers are created per farm and validated', async () => {
  const a = await call('POST', '/api/billing/customers', { name: 'Kanunga Primary School', kind: 'account', category: 'school', email: 'bursar@school.test', phone: '0722000111', rate: 55, termsDays: 14 });
  assert.equal(a.status, 201);
  school = a.body;
  assert.equal(school.balance, 0);
  const b = await call('POST', '/api/billing/customers', { name: 'Mama Wanjiku', kind: 'credit', phone: '0712345678', creditLimit: 1000, autoRemind: true });
  assert.equal(b.status, 201);
  mama = b.body;
  assert.equal((await call('POST', '/api/billing/customers', { name: 'Mama Wanjiku', kind: 'credit' })).status, 409);
  assert.equal((await call('POST', '/api/billing/customers', { name: 'X', kind: 'credit', phone: '999' })).status, 400);
  assert.equal((await call('GET', '/api/billing/customers', null, 'ownerB')).body.length, 0, 'another farm sees none');
  assert.equal((await call('GET', '/api/billing/customers', null, 'milker')).status, 403, 'a milker sees no money');
});

test('credit sales add to the balance and warn above the credit limit', async () => {
  const sale = (customerId, date, litres, rate, status = 'pending') => call('POST', '/api/sales', { date, customer: 'ignored', customerId, category: 'school', litres, rate, status });
  for (const d of [-40, -10, -2]) assert.equal((await sale(school.id, addDays(today, d), 20, 55)).status, 201);
  const cash = await sale(school.id, today, 5, 55, 'paid');
  assert.equal(cash.body.onAccount, false, 'a paid sale is not owed');
  const first = await sale(mama.id, addDays(today, -10), 10, 60);
  assert.equal(first.body.customer, 'Mama Wanjiku');
  assert.equal(first.body.onAccount, true);
  assert.equal(first.body.creditWarning, null);
  const second = await sale(mama.id, today, 10, 60);
  assert.match(second.body.creditWarning, /above their credit limit/);
  const list = (await call('GET', '/api/billing/customers')).body;
  const s = list.find((c) => c.id === school.id);
  assert.equal(s.balance, 3300);
  assert.equal(s.aging.days31to60, 1100);
  const m = list.find((c) => c.id === mama.id);
  assert.equal(m.balance, 1200);
  assert.equal(m.overLimit, true);
  assert.equal(m.overdue, 600, 'credit milk older than the terms is overdue');
});

test('an invoice bundles unbilled milk and locks those sales', async () => {
  const res = await call('POST', '/api/billing/invoices', { customerId: school.id, from: addDays(today, -45), to: addDays(today, -1) });
  assert.equal(res.status, 201);
  invoice = res.body.invoice;
  assert.equal(invoice.number, `INV-${today.slice(0, 4)}-0001`);
  assert.equal(invoice.total, 3300);
  assert.equal(invoice.status, 'draft');
  assert.equal((await call('POST', '/api/billing/invoices', { customerId: school.id, from: addDays(today, -45), to: addDays(today, -1) })).status, 409, 'nothing left to bill');
  const detail = (await call('GET', `/api/billing/invoices/${invoice.id}`)).body;
  assert.equal(detail.lines.length, 3);
  assert.equal(detail.farm.mpesaTill, '123456');
  const locked = await call('DELETE', `/api/sales/${detail.lines[0].id}`);
  assert.equal(locked.status, 409);
  assert.equal(locked.body.code, 'INVOICED');
  assert.equal((await call('GET', `/api/billing/invoices/${invoice.id}`, null, 'ownerB')).status, 404, 'another farm cannot open it');
});

test('emailing an invoice marks it sent and logs it', async () => {
  const res = await call('POST', `/api/billing/invoices/${invoice.id}/send`, {});
  assert.equal(res.status, 200);
  assert.equal(res.body.delivered, true);
  assert.equal(mails.at(-1).to, 'bursar@school.test');
  assert.match(mails.at(-1).subject, /INV-\d{4}-0001/);
  assert.match(mails.at(-1).html, /Till 123456/);
  assert.equal((await call('GET', `/api/billing/invoices/${invoice.id}`)).body.invoice.status, 'sent');
  assert.equal((await call('POST', `/api/billing/invoices/${invoice.id}/send`, {}, 'staff')).status, 403, 'farm hands cannot send');
});

test('partial and full payments settle the invoice and its sales, including from M-Pesa', async () => {
  const part = await call('POST', '/api/billing/payments', { customerId: school.id, invoiceId: invoice.id, amount: 1000, method: 'cash' });
  assert.equal(part.status, 201);
  assert.equal(part.body.customer.balance, 2300);
  assert.equal((await call('GET', `/api/billing/invoices/${invoice.id}`)).body.invoice.status, 'partial');

  // Paid from the bursar's own phone, not the school's number on the account: stays unallocated until applied.
  const msg = 'QWE4R5T6Y7 Confirmed. Ksh2,500.00 received from KANUNGA SCHOOL 0733999888 on 4/11/26 at 8:00 AM.';
  const pasted = await call('POST', '/api/payments/paste', { message: msg });
  assert.equal(pasted.status, 201);
  const open = (await call('GET', '/api/billing/mpesa-open')).body;
  const mp = open.find((p) => p.transactionId === 'QWE4R5T6Y7');
  assert.equal(mp.suggestedCustomerId, null, 'no account has this phone');
  assert.equal((await call('POST', '/api/billing/payments', { customerId: school.id, mpesaPaymentId: mp.id, amount: 9999, method: 'mpesa' })).status, 409);
  const full = await call('POST', '/api/billing/payments', { customerId: school.id, invoiceId: invoice.id, mpesaPaymentId: mp.id, method: 'mpesa' });
  assert.equal(full.status, 201);
  assert.equal(full.body.payment.reference, 'QWE4R5T6Y7');
  assert.equal(full.body.customer.balance, -200, 'overpayment becomes credit');
  assert.equal(full.body.customer.credit, 200);
  assert.equal((await call('GET', `/api/billing/invoices/${invoice.id}`)).body.invoice.status, 'paid');
  const sales = (await call('GET', '/api/sales')).body.filter((s) => s.invoiceId === invoice.id);
  assert.ok(sales.every((s) => s.status === 'paid'), 'invoiced sales are marked paid');
  assert.equal((await call('GET', '/api/payments')).body.find((p) => p.id === mp.id).status, 'matched');
  assert.equal((await call('GET', '/api/billing/mpesa-open')).body.some((p) => p.id === mp.id), false, 'fully applied');
});

test('SMS reminders: simulated or sent, opt-out respected, history kept', async () => {
  const sent = await call('POST', `/api/billing/customers/${mama.id}/remind`);
  assert.equal(sent.status, 200);
  assert.equal(sent.body.delivered, true);
  assert.equal(texts.at(-1).to, '+254712345678');
  assert.match(texts.at(-1).message, /KES 1,200/);
  assert.equal((await call('PATCH', `/api/billing/customers/${mama.id}`, { smsOptOut: true })).status, 200);
  const skipped = await call('POST', `/api/billing/customers/${mama.id}/remind`);
  assert.equal(skipped.status, 409);
  const log = (await call('GET', '/api/billing/reminders')).body;
  assert.deepEqual(log.slice(0, 3).map((r) => r.status), ['skipped', 'sent', 'sent']);
  assert.equal((await call('POST', `/api/billing/customers/${school.id}/remind`)).status, 409, 'owes nothing');
});

test('without email or SMS set up, sends are simulated and logged', async () => {
  const plain = createApp({ prisma: db }).listen(0);
  await new Promise((r) => plain.once('listening', r));
  const url = `http://127.0.0.1:${plain.address().port}`;
  const h = { Authorization: `Bearer ${signFarmToken({ id: 'owner' })}`, 'Content-Type': 'application/json' };
  await call('PATCH', `/api/billing/customers/${mama.id}`, { smsOptOut: false });
  const r = await (await fetch(`${url}/api/billing/customers/${mama.id}/remind`, { method: "POST", headers: h })).json();
  assert.equal(r.simulated, true);
  assert.match(r.text, /Hi Mama/);
  plain.closeAllConnections(); plain.close();
  assert.equal((await call('GET', '/api/billing/reminders')).body[0].status, 'simulated');
});

test('voiding an invoice frees its milk and keeps the payments on account', async () => {
  const v = await call('POST', `/api/billing/invoices/${invoice.id}/void`);
  assert.equal(v.body.status, 'void');
  const c = (await call('GET', `/api/billing/customers/${school.id}`)).body;
  assert.equal(c.customer.balance, -200);
  assert.ok(c.sales.filter((s) => s.onAccount).every((s) => !s.invoiceId));
  assert.equal((await call('POST', `/api/billing/invoices/${invoice.id}/void`, null, 'staff')).status, 403);
});

test('link-sales attaches earlier sales typed with the same name', async () => {
  await call('POST', '/api/sales', { date: today, customer: 'juma otieno', category: 'local', litres: 2, rate: 60, status: 'pending' });
  const juma = (await call('POST', '/api/billing/customers', { name: 'Juma Otieno', kind: 'credit' })).body;
  const linked = await call('POST', `/api/billing/customers/${juma.id}/link-sales`);
  assert.equal(linked.body.linked, 1);
  assert.equal(linked.body.customer.balance, 120);
});

test('the daily run invoices account customers and reminds overdue credit customers', async () => {
  await call('PATCH', `/api/billing/customers/${school.id}`, { autoInvoice: true, billingCycle: 'monthly' });
  const before = (await call('GET', '/api/billing/invoices')).body.length;
  assert.equal((await fetch(`${base}/api/billing-cron/wrong-secret`, { method: 'POST' })).status, 404);
  const run = await (await fetch(`${base}/api/billing-cron/${'c'.repeat(32)}`, { method: 'POST' })).json();
  assert.equal(run.farms, 2);
  const after = (await call('GET', '/api/billing/invoices')).body;
  const { to } = lastPeriod('MONTHLY', today);
  const shouldInvoice = addDays(today, -40) <= to;
  assert.equal(after.length, before + (shouldInvoice ? 1 : 0));
  const aging = (await call('GET', '/api/billing/aging')).body;
  assert.ok(aging.totals.owed >= 1320);
});

test('prepaid SMS credit: an M-Pesa top-up adds credit once, and each SMS uses one', async () => {
  const { signAdminToken } = require('../src/lib/tokens');
  // Credit is finished (the seed had 1, the reminder test used it).
  assert.equal((await call('GET', '/api/billing/sms')).body.credits, 0);
  const out = await call('POST', `/api/billing/customers/${mama.id}/remind`);
  assert.equal(out.status, 402);
  assert.equal(out.body.code, 'NO_SMS_CREDIT');

  assert.equal((await call('POST', '/api/billing/sms/topup', { amount: 100, phone: '0712345678' }, 'staff')).status, 403, 'farm hands cannot buy credit');
  assert.equal((await call('POST', '/api/billing/sms/topup', { amount: 10, phone: '0712345678' })).status, 400, 'below the minimum');
  const started = await call('POST', '/api/billing/sms/topup', { amount: 100, phone: '0712 345 678' });
  assert.equal(started.status, 201);
  assert.equal(started.body.topUp.status, 'pending');
  assert.equal(started.body.topUp.credits, 100);
  assert.equal(pushes.at(-1).phone, '254712345678');
  assert.equal((await call('POST', '/api/billing/sms/topup', { amount: 100, phone: '0712345678' })).status, 409, 'no second prompt while one is waiting');
  assert.equal((await call('GET', '/api/billing/sms')).body.credits, 0, 'nothing until Safaricom confirms');

  const callback = (id, ok = true) => ({ Body: { stkCallback: { MerchantRequestID: 'm', CheckoutRequestID: id, ResultCode: ok ? 0 : 1032, ResultDesc: ok ? 'The service request is processed successfully.' : 'Request cancelled by user', CallbackMetadata: ok ? { Item: [{ Name: 'Amount', Value: 100 }, { Name: 'MpesaReceiptNumber', Value: 'TKA1B2C3D4' }, { Name: 'PhoneNumber', Value: 254712345678 }] } : undefined } } });
  const post = (secret, body) => fetch(`${base}/api/sms-topup/callback/${secret}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post('wrong-secret', callback('ws_1'))).status, 404);
  assert.equal((await post('s'.repeat(32), callback('ws_1'))).status, 200);
  assert.equal((await post('s'.repeat(32), callback('ws_1'))).status, 200, 'Safaricom retries are acknowledged');
  const after = (await call('GET', '/api/billing/sms')).body;
  assert.equal(after.credits, 100, 'credited exactly once');
  assert.equal(after.topUps[0].receipt, 'TKA1B2C3D4');

  // A cancelled prompt adds nothing.
  const cancelled = (await call('POST', '/api/billing/sms/topup', { amount: 250, phone: '0712345678' })).body.topUp;
  await post('s'.repeat(32), callback('ws_2', false));
  assert.equal((await call('GET', `/api/billing/sms/topups/${cancelled.id}`)).body.topUp.status, 'failed');

  // A missed callback: the app's status check asks M-Pesa and settles it.
  const missed = (await call('POST', '/api/billing/sms/topup', { amount: 50, phone: '0712345678' })).body.topUp;
  const status = (await call('GET', `/api/billing/sms/topups/${missed.id}`)).body;
  assert.equal(status.topUp.status, 'paid');
  assert.equal(status.credits, 150);

  const sent = await call('POST', `/api/billing/customers/${mama.id}/remind`);
  assert.equal(sent.status, 200);
  assert.equal(sent.body.creditsLeft, 149);
  assert.equal((await call('GET', `/api/billing/sms/topups/${missed.id}`, null, 'ownerB')).status, 404, 'another farm cannot read this top-up');
  assert.equal((await call('GET', '/api/billing/sms', null, 'ownerB')).body.credits, 0, 'credit belongs to one farm');

  // The founder sees the totals and can give credit by hand (audited).
  const admin = { Authorization: `Bearer ${signAdminToken({ id: 'admin1' })}`, 'Content-Type': 'application/json' };
  const summary = await (await fetch(`${base}/api/platform/sms`, { headers: admin })).json();
  assert.equal(summary.moneyIn, 150);
  assert.equal(summary.creditsHeldByFarms, 149);
  const gift = await fetch(`${base}/api/platform/sms/farms/B/credits`, { method: 'POST', headers: admin, body: JSON.stringify({ credits: 20, reason: 'Welcome credit' }) });
  assert.equal((await gift.json()).credits, 20);
  assert.ok([401, 403].includes((await call('GET', '/api/platform/sms')).status), 'farm users cannot open it');
});
