const express = require('express');
const crypto = require('crypto');
const { scoped, withFarm } = require('../lib/tenant');
const { z, text, IsoDate, up, low, dbDate, SALE_CATEGORIES } = require('../lib/validate');
const { localDate, fromDbDate } = require('../lib/dates');
const { can } = require('../lib/permissions');
const { logActivity } = require('../lib/activity');
const { loadLedgers, settleCustomer } = require('../lib/ledger');
const { kenyanPhone, isSmsConfigured } = require('../lib/sms');
const { price: smsPrice, packs: smsPacks, limits: smsLimits, creditsFor, settleTopUp, topUpOut, LOW_CREDIT } = require('../lib/smsCredits');
const { readCallback } = require('../lib/daraja');
const { BillingError, createInvoice, emailInvoice, remindCustomer, runBilling, kes } = require('../lib/billing');
const out = require('../lib/serialize');

// Mounted at /api/billing behind farmAuth + gate('sales'): reading needs sales:view, changes sales:write.
// Money actions (recording payments, sending emails and SMS) also need payments:confirm
// (owner, manager, accountant). Billing settings are the owner's.
//
//   GET/PUT  /settings                     Till/Paybill, KRA PIN, invoice prefix, reminder gap
//   GET      /customers                    every customer with balance, overdue and aging
//   POST     /customers  PATCH /customers/:id
//   GET      /customers/:id                statement: sales, invoices, payments, reminders
//   POST     /customers/:id/link-sales     attach earlier sales typed with the same name
//   POST     /customers/:id/remind         SMS reminder now
//   GET      /invoices  GET /invoices/:id  POST /invoices
//   POST     /invoices/:id/send            email   POST /invoices/:id/mark-sent   POST /invoices/:id/void
//   GET      /mpesa-open                   M-Pesa payments not yet applied to a customer
//   POST     /payments  DELETE /payments/:id
//   GET      /reminders                    email and SMS history
//   GET      /aging                        who owes what, by age
//   POST     /run                          run automatic invoicing and reminders now (owner)
const CustomerBody = z.object({
  name: text(120).min(1),
  kind: z.enum(['account', 'credit']),
  category: z.enum(SALE_CATEGORIES).default('local'),
  phone: text(40).default(''),
  email: z.union([z.string().trim().email().max(160), z.literal('')]).default(''),
  rate: z.number().min(0).max(10_000).nullable().optional(),
  billingCycle: z.enum(['weekly', 'monthly']).default('monthly'),
  termsDays: z.number().int().min(0).max(120).default(7),
  creditLimit: z.number().int().min(0).max(100_000_000).nullable().optional(),
  autoInvoice: z.boolean().default(false),
  autoRemind: z.boolean().default(false),
  smsOptOut: z.boolean().default(false),
  language: z.enum(['en', 'sw']).default('en'),
  active: z.boolean().default(true),
  notes: text(500).nullable().optional(),
  // Other numbers that pay for this customer, e.g. a parent: ["0712345678"]
  payerPhones: z.array(text(20)).max(10).optional(),
});

const SettingsBody = z.object({
  mpesaTill: z.string().trim().regex(/^\d{0,10}$/, 'Till numbers are digits only'),
  mpesaPaybill: z.string().trim().regex(/^\d{0,10}$/, 'Paybill numbers are digits only'),
  paybillAccount: text(20),
  kraPin: z.string().trim().toUpperCase().regex(/^([A-Z]\d{9}[A-Z])?$/, 'A KRA PIN looks like A123456789B'),
  invoicePrefix: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{1,8}$/, 'Use 1 to 8 letters or numbers'),
  reminderDays: z.number().int().min(1).max(60),
});

const PaymentBody = z.object({
  customerId: text(40).min(1),
  invoiceId: text(40).optional(),
  amount: z.number().int().min(1).max(100_000_000).optional(),
  method: z.enum(['mpesa', 'cash', 'bank', 'other']),
  reference: text(60).optional(),
  mpesaPaymentId: text(40).optional(),
  rememberPayer: z.boolean().optional(),
  paidOn: IsoDate.optional(),
  note: text(300).optional(),
});

const customerOut = (c, ledger) => ({
  id: c.id, name: c.name, kind: low(c.kind), category: low(c.category), phone: c.phone, email: c.email, rate: c.rate ?? null,
  billingCycle: low(c.billingCycle), termsDays: c.termsDays, creditLimit: c.creditLimit ?? null, autoInvoice: c.autoInvoice,
  autoRemind: c.autoRemind, smsOptOut: c.smsOptOut, language: c.language, active: c.active, notes: c.notes ?? null,
  payerPhones: String(c.payerPhones || '').split(',').filter(Boolean).map((d) => `0${d}`),
  ...(ledger ? {
    balance: ledger.balance, owed: ledger.owed, credit: ledger.credit, overdue: ledger.overdue, unbilled: ledger.unbilled,
    oldestUnpaid: ledger.oldestUnpaid, aging: ledger.aging, overLimit: c.creditLimit != null && ledger.balance > c.creditLimit,
  } : {}),
});

const invoiceOut = (i, customerName, today = localDate()) => {
  const balance = i.total - i.amountPaid;
  const due = fromDbDate(i.dueDate);
  return {
    id: i.id, number: i.number, customerId: i.customerId, customer: customerName ?? null,
    periodFrom: fromDbDate(i.periodFrom), periodTo: fromDbDate(i.periodTo), issueDate: fromDbDate(i.issueDate), dueDate: due,
    litres: i.litres, total: i.total, amountPaid: i.amountPaid, balance, status: low(i.status),
    overdue: i.status !== 'VOID' && i.status !== 'PAID' && balance > 0 && due < today,
    sentAt: i.sentAt ? new Date(i.sentAt).toISOString() : null, notes: i.notes ?? null,
  };
};

const paymentOut = (p) => ({
  id: p.id, customerId: p.customerId, invoiceId: p.invoiceId ?? null, amount: p.amount, method: low(p.method),
  reference: p.reference ?? null, mpesaPaymentId: p.mpesaPaymentId ?? null, paidOn: fromDbDate(p.paidOn), note: p.note ?? null,
});

const reminderOut = (r, name) => ({
  id: r.id, customerId: r.customerId, customer: name ?? null, invoiceId: r.invoiceId ?? null, channel: low(r.channel), to: r.to,
  message: r.message, status: low(r.status), error: r.error ?? null, automatic: r.automatic, at: new Date(r.createdAt).toISOString(),
});

const settingsOut = (f) => ({
  mpesaTill: f.mpesaTill || '', mpesaPaybill: f.mpesaPaybill || '', paybillAccount: f.paybillAccount || '', kraPin: f.kraPin || '',
  invoicePrefix: f.invoicePrefix || 'INV', reminderDays: f.reminderDays ?? 7, farmName: f.name, location: f.location || '',
});

const sameSecret = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function billingRoutes({ prisma, requireOwner, mailer, sms, stk }) {
  const router = express.Router();

  // Routes throw BillingError for problems the farmer can fix; send its message as is.
  const handle = (fn) => async (req, res, next) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof BillingError) return res.status(err.status).json({ error: err.message, ...err.extra });
      if (err && err.code === 'P2002') return res.status(409).json({ error: 'A customer with that name already exists' });
      return next(err);
    }
  };
  const needMoney = (req) => {
    if (!can(req.user.role, 'payments:confirm')) throw new BillingError(403, 'Your role cannot record payments or send reminders');
  };
  const findCustomer = async (req, id) => {
    const c = await prisma.customer.findFirst({ where: scoped(req, { id }) });
    if (!c) throw new BillingError(404, 'Customer not found');
    return c;
  };
  const findInvoice = async (req, id) => {
    const i = await prisma.invoice.findFirst({ where: scoped(req, { id }) });
    if (!i) throw new BillingError(404, 'Invoice not found');
    return i;
  };
  const allocatedByMpesa = async (req) => {
    const rows = await prisma.customerPayment.findMany({ where: scoped(req, { method: 'MPESA' }) });
    const used = new Map();
    for (const r of rows) if (r.mpesaPaymentId) used.set(r.mpesaPaymentId, (used.get(r.mpesaPaymentId) || 0) + r.amount);
    return used;
  };

  router.get('/settings', handle(async (req, res) => {
    res.json(settingsOut(await prisma.farm.findUnique({ where: { id: req.farmId } })));
  }));

  router.put('/settings', requireOwner, handle(async (req, res) => {
    const input = SettingsBody.parse(req.body);
    res.json(settingsOut(await prisma.farm.update({ where: { id: req.farmId }, data: input })));
  }));

  // ── Prepaid SMS credit ──
  // Every SMS goes through the platform's Africa's Talking account. The farm buys credit here with an
  // M-Pesa prompt on its phone; Safaricom's confirmation adds the credit with nobody at the platform involved.
  const smsOut = async (req) => {
    const [farm, topUps, used] = await Promise.all([
      prisma.farm.findUnique({ where: { id: req.farmId } }),
      prisma.smsTopUp.findMany({ where: scoped(req), orderBy: { createdAt: 'desc' }, take: 20 }),
      prisma.reminderLog.findMany({ where: scoped(req, { channel: 'SMS', status: 'SENT', createdAt: { gte: new Date(Date.now() - 30 * 86_400_000) } }) }),
    ]);
    return {
      credits: farm.smsCredits ?? 0, low: (farm.smsCredits ?? 0) < LOW_CREDIT, pricePerSms: smsPrice(), packs: smsPacks(), limits: smsLimits(),
      sendingEnabled: isSmsConfigured() || Boolean(sms), topUpEnabled: Boolean(stk), usedLast30Days: used.reduce((n, r) => n + (r.creditsUsed || 1), 0),
      topUps: topUps.map(topUpOut),
    };
  };

  router.get('/sms', handle(async (req, res) => res.json(await smsOut(req))));

  // Sends the M-Pesa prompt to the phone that will pay. Credits arrive when Safaricom confirms.
  router.post('/sms/topup', handle(async (req, res) => {
    needMoney(req);
    const { min, max } = smsLimits();
    const input = z.object({ amount: z.number().int().min(min, `The smallest top-up is KES ${min}`).max(max, `The largest top-up is KES ${max}`), phone: text(20) }).parse(req.body);
    const phone = kenyanPhone(input.phone);
    if (!phone) throw new BillingError(400, 'Enter the M-Pesa number that will pay, e.g. 0712 345 678.');
    if (!stk) throw new BillingError(503, 'Buying SMS credit is not switched on yet. Please try again later.');
    const credits = creditsFor(input.amount);
    if (credits < 1) throw new BillingError(400, 'That amount is too small for one SMS.');
    const recent = await prisma.smsTopUp.findMany({ where: scoped(req, { status: 'PENDING', createdAt: { gte: new Date(Date.now() - 90_000) } }) });
    if (recent.length) throw new BillingError(409, 'An M-Pesa prompt was just sent. Check your phone, or wait a minute and try again.', { topUpId: recent[0].id });
    const topUp = await prisma.smsTopUp.create({ data: withFarm(req, { amount: input.amount, credits, phone: phone.slice(1), status: 'PENDING', requestedById: req.user.id, adjustment: false }) });
    try {
      const sent = await stk.push({ phone: phone.slice(1), amount: input.amount, reference: 'FARMFLOWSMS', description: 'SMS credit' });
      await prisma.smsTopUp.updateMany({ where: scoped(req, { id: topUp.id }), data: { checkoutRequestId: sent.checkoutRequestId, merchantRequestId: sent.merchantRequestId } });
    } catch (err) {
      await prisma.smsTopUp.updateMany({ where: scoped(req, { id: topUp.id }), data: { status: 'FAILED', resultDesc: String(err.message).slice(0, 200) } });
      throw new BillingError(502, 'M-Pesa could not send the prompt right now. Check the number and try again.');
    }
    res.status(201).json({ topUp: topUpOut(await prisma.smsTopUp.findFirst({ where: scoped(req, { id: topUp.id }) })), message: `Check ${phone} and enter your M-Pesa PIN to pay KES ${input.amount} for ${credits} SMS.` });
  }));

  // The app polls this after the prompt. If Safaricom's callback has not arrived after 20 seconds,
  // it asks M-Pesa directly, so credit is never lost to a missed callback.
  router.get('/sms/topups/:id', handle(async (req, res) => {
    let topUp = await prisma.smsTopUp.findFirst({ where: scoped(req, { id: req.params.id }) });
    if (!topUp) throw new BillingError(404, 'Top-up not found');
    if (topUp.status === 'PENDING' && topUp.checkoutRequestId && stk && Date.now() - new Date(topUp.createdAt).getTime() > (stk.queryAfterMs ?? 20_000)) {
      try {
        const result = await stk.query(topUp.checkoutRequestId);
        if (result.done) await settleTopUp(prisma, topUp, { paid: result.paid, resultDesc: result.resultDesc });
      } catch { /* M-Pesa busy: the next poll asks again */ }
      topUp = await prisma.smsTopUp.findFirst({ where: scoped(req, { id: topUp.id }) });
    }
    const farm = await prisma.farm.findUnique({ where: { id: req.farmId } });
    res.json({ topUp: topUpOut(topUp), credits: farm.smsCredits });
  }));

  router.get('/customers', handle(async (req, res) => {
    const customers = await prisma.customer.findMany({ where: scoped(req), orderBy: { name: 'asc' } });
    const ledgers = await loadLedgers(prisma, req, customers);
    res.json(customers.map((c) => customerOut(c, ledgers.get(c.id).ledger)));
  }));

  const customerData = (input) => ({
    ...input, kind: up(input.kind), category: up(input.category), billingCycle: up(input.billingCycle),
    rate: input.rate ?? null, creditLimit: input.creditLimit ?? null, notes: input.notes || null,
    payerPhones: (input.payerPhones || []).filter((p) => kenyanPhone(p)).map((p) => kenyanPhone(p).slice(-9)).join(','),
  });

  router.post('/customers', handle(async (req, res) => {
    const input = CustomerBody.parse(req.body);
    if (input.phone && !kenyanPhone(input.phone)) throw new BillingError(400, 'That phone number does not look Kenyan. Use a number like 0712 345 678.');
    const created = await prisma.customer.create({ data: withFarm(req, customerData(input)) });
    await logActivity(prisma, req, { type: 'payment', title: 'Customer account opened', detail: `${created.name} · ${input.kind === 'account' ? `${input.billingCycle} invoices` : 'credit with SMS reminders'}` });
    res.status(201).json(customerOut(created, (await loadLedgers(prisma, req, [created])).get(created.id).ledger));
  }));

  router.patch('/customers/:id', handle(async (req, res) => {
    const existing = await findCustomer(req, req.params.id);
    const input = CustomerBody.partial().parse(req.body);
    if (input.phone && !kenyanPhone(input.phone)) throw new BillingError(400, 'That phone number does not look Kenyan. Use a number like 0712 345 678.');
    const data = {};
    // Only fields the request actually sent: the schema's defaults must not overwrite the rest.
    if (input.payerPhones) {
      const bad = input.payerPhones.find((p) => !kenyanPhone(p));
      if (bad) throw new BillingError(400, `${bad} does not look like a Kenyan phone number.`);
      input.payerPhones = [...new Set(input.payerPhones.map((p) => kenyanPhone(p).slice(-9)))].join(',');
    }
    for (const [k, v] of Object.entries(input)) if (v !== undefined && Object.prototype.hasOwnProperty.call(req.body, k)) data[k] = ['kind', 'category', 'billingCycle'].includes(k) ? up(v) : k === 'notes' ? v || null : v;
    await prisma.customer.updateMany({ where: scoped(req, { id: existing.id }), data });
    if (data.name && data.name !== existing.name) await prisma.sale.updateMany({ where: scoped(req, { customerId: existing.id }), data: { customer: data.name } });
    const { customer, ledger } = await settleCustomer(prisma, req, existing.id);
    res.json(customerOut(customer, ledger));
  }));

  router.get('/customers/:id', handle(async (req, res) => {
    const customer = await findCustomer(req, req.params.id);
    const { ledger, sales, invoices, payments } = (await loadLedgers(prisma, req, [customer])).get(customer.id);
    const reminders = await prisma.reminderLog.findMany({ where: scoped(req, { customerId: customer.id }), orderBy: { createdAt: 'desc' }, take: 30 });
    res.json({
      customer: customerOut(customer, ledger),
      sales: sales.sort((a, b) => new Date(b.date) - new Date(a.date)).map((s) => ({ ...out.sale(s), unpaid: ledger.saleLeft.get(s.id) ?? 0 })),
      invoices: invoices.sort((a, b) => new Date(b.issueDate) - new Date(a.issueDate)).map((i) => invoiceOut(i, customer.name)),
      payments: payments.sort((a, b) => new Date(b.paidOn) - new Date(a.paidOn)).map(paymentOut),
      reminders: reminders.map((r) => reminderOut(r, customer.name)),
    });
  }));

  // Sales recorded before the customer existed, typed with the same name: attach them.
  // Pending ones become on-account (owed); paid ones are attached for history only.
  router.post('/customers/:id/link-sales', handle(async (req, res) => {
    const customer = await findCustomer(req, req.params.id);
    const loose = (await prisma.sale.findMany({ where: scoped(req) }))
      .filter((s) => !s.customerId && s.customer.trim().toLowerCase() === customer.name.trim().toLowerCase() && s.status !== 'INTERNAL');
    for (const s of loose) {
      await prisma.sale.updateMany({ where: scoped(req, { id: s.id }), data: { customerId: customer.id, onAccount: s.status === 'PENDING' } });
    }
    const { ledger } = await settleCustomer(prisma, req, customer.id);
    res.json({ linked: loose.length, onAccount: loose.filter((s) => s.status === 'PENDING').length, customer: customerOut(customer, ledger) });
  }));

  router.post('/customers/:id/remind', handle(async (req, res) => {
    needMoney(req);
    const customer = await findCustomer(req, req.params.id);
    res.json(await remindCustomer(prisma, req, { customer, sms }));
  }));

  router.get('/invoices', handle(async (req, res) => {
    const [invoices, customers] = await Promise.all([
      prisma.invoice.findMany({ where: scoped(req), orderBy: { createdAt: 'desc' } }),
      prisma.customer.findMany({ where: scoped(req) }),
    ]);
    const names = new Map(customers.map((c) => [c.id, c.name]));
    res.json(invoices.map((i) => invoiceOut(i, names.get(i.customerId))));
  }));

  router.get('/invoices/:id', handle(async (req, res) => {
    const invoice = await findInvoice(req, req.params.id);
    const [customer, farm, sales, payments, reminders] = await Promise.all([
      prisma.customer.findFirst({ where: scoped(req, { id: invoice.customerId }) }),
      prisma.farm.findUnique({ where: { id: req.farmId } }),
      prisma.sale.findMany({ where: scoped(req, { invoiceId: invoice.id }), orderBy: { date: 'asc' } }),
      prisma.customerPayment.findMany({ where: scoped(req, { invoiceId: invoice.id }), orderBy: { paidOn: 'asc' } }),
      prisma.reminderLog.findMany({ where: scoped(req, { invoiceId: invoice.id }), orderBy: { createdAt: 'desc' } }),
    ]);
    res.json({
      invoice: invoiceOut(invoice, customer.name),
      customer: customerOut(customer),
      farm: settingsOut(farm),
      lines: sales.map(out.sale),
      payments: payments.map(paymentOut),
      reminders: reminders.map((r) => reminderOut(r, customer.name)),
    });
  }));

  router.post('/invoices', handle(async (req, res) => {
    const input = z.object({ customerId: text(40).min(1), from: IsoDate, to: IsoDate, dueDate: IsoDate.optional(), notes: text(300).optional(), send: z.boolean().optional() }).parse(req.body);
    if (input.from > input.to) throw new BillingError(400, 'The start date is after the end date.');
    const customer = await findCustomer(req, input.customerId);
    const invoice = await createInvoice(prisma, req, { customer, from: input.from, to: input.to, dueDate: input.dueDate, notes: input.notes });
    await logActivity(prisma, req, { type: 'payment', title: `Invoice ${invoice.number} created`, detail: `${customer.name} · ${kes(invoice.total)}` });
    let delivery = null;
    if (input.send) {
      needMoney(req);
      delivery = await emailInvoice(prisma, req, { invoice, mailer }).catch((err) => ({ delivered: false, error: err.message }));
    }
    res.status(201).json({ invoice: invoiceOut(await findInvoice(req, invoice.id), customer.name), delivery });
  }));

  router.post('/invoices/:id/send', handle(async (req, res) => {
    needMoney(req);
    const invoice = await findInvoice(req, req.params.id);
    if (invoice.status === 'VOID') throw new BillingError(409, 'This invoice was cancelled.');
    const { email } = z.object({ email: z.union([z.string().trim().email(), z.literal('')]).optional() }).parse(req.body || {});
    res.json(await emailInvoice(prisma, req, { invoice, to: email, mailer }));
  }));

  // Handed over on paper or sent on WhatsApp: record it as sent without emailing.
  router.post('/invoices/:id/mark-sent', handle(async (req, res) => {
    const invoice = await findInvoice(req, req.params.id);
    if (invoice.status === 'VOID') throw new BillingError(409, 'This invoice was cancelled.');
    if (!invoice.sentAt) await prisma.invoice.updateMany({ where: scoped(req, { id: invoice.id }), data: { sentAt: new Date() } });
    await settleCustomer(prisma, req, invoice.customerId);
    res.json(invoiceOut(await findInvoice(req, invoice.id)));
  }));

  // Cancels an invoice: its milk goes back to unbilled and its payments stay on the customer's account.
  router.post('/invoices/:id/void', handle(async (req, res) => {
    if (!can(req.user.role, 'sales:delete')) throw new BillingError(403, 'Your role cannot cancel invoices');
    const invoice = await findInvoice(req, req.params.id);
    if (invoice.status === 'VOID') return res.json(invoiceOut(invoice));
    await prisma.$transaction(async (tx) => {
      await tx.sale.updateMany({ where: scoped(req, { invoiceId: invoice.id }), data: { invoiceId: null } });
      await tx.customerPayment.updateMany({ where: scoped(req, { invoiceId: invoice.id }), data: { invoiceId: null } });
      await tx.invoice.updateMany({ where: scoped(req, { id: invoice.id }), data: { status: 'VOID', amountPaid: 0 } });
    });
    await settleCustomer(prisma, req, invoice.customerId);
    await logActivity(prisma, req, { type: 'payment', title: `Invoice ${invoice.number} cancelled`, detail: kes(invoice.total) });
    res.json(invoiceOut(await findInvoice(req, invoice.id)));
  }));

  router.get('/mpesa-open', handle(async (req, res) => {
    const [mpesa, used, customers, paidSales] = await Promise.all([
      prisma.mpesaPayment.findMany({ where: scoped(req), orderBy: { receivedAt: 'desc' } }),
      allocatedByMpesa(req),
      prisma.customer.findMany({ where: scoped(req, { active: true }) }),
      prisma.sale.findMany({ where: scoped(req, { status: 'PAID', onAccount: false }) }),
    ]);
    // Milk marked paid with a payment's M-Pesa code uses that payment up too.
    const byCode = new Map(mpesa.map((p) => [p.transactionId, p.id]));
    for (const s of paidSales) { const id = s.paymentRef && byCode.get(s.paymentRef); if (id) used.set(id, (used.get(id) || 0) + s.amount); }
    const byPhone = new Map(customers.filter((c) => kenyanPhone(c.phone)).map((c) => [kenyanPhone(c.phone).slice(-9), c.id]));
    // Numbers remembered as paying for a customer (a parent for a child) point to that customer too.
    for (const c of customers) for (const k of String(c.payerPhones || '').split(',').filter(Boolean)) if (!byPhone.has(k)) byPhone.set(k, c.id);
    const byName = new Map(customers.map((c) => [c.name.trim().toLowerCase(), c.id]));
    res.json(mpesa
      .map((p) => ({ ...out.payment(p), applied: used.get(p.id) || 0, remaining: p.amount - (used.get(p.id) || 0) }))
      .filter((p) => p.remaining > 0)
      .map((p) => ({ ...p, suggestedCustomerId: byPhone.get((kenyanPhone(p.phone) || '').slice(-9)) || byName.get(p.customer.trim().toLowerCase()) || null })));
  }));

  router.post('/payments', handle(async (req, res) => {
    needMoney(req);
    const input = PaymentBody.parse(req.body);
    const customer = await findCustomer(req, input.customerId);
    if (input.invoiceId) {
      const inv = await findInvoice(req, input.invoiceId);
      if (inv.customerId !== customer.id) throw new BillingError(400, 'That invoice belongs to another customer.');
      if (inv.status === 'VOID') throw new BillingError(409, 'That invoice was cancelled.');
    }
    let amount = input.amount;
    let reference = input.reference || null;
    if (input.mpesaPaymentId) {
      const mpesa = await prisma.mpesaPayment.findFirst({ where: scoped(req, { id: input.mpesaPaymentId }) });
      if (!mpesa) throw new BillingError(404, 'M-Pesa payment not found');
      const remaining = mpesa.amount - ((await allocatedByMpesa(req)).get(mpesa.id) || 0);
      amount = amount ?? remaining;
      if (amount > remaining) throw new BillingError(409, `Only ${kes(Math.max(0, remaining))} of ${mpesa.transactionId} is left to apply.`);
      reference = mpesa.transactionId;
    }
    if (!amount) throw new BillingError(400, 'Enter the amount received.');
    const created = await prisma.customerPayment.create({
      data: withFarm(req, {
        customerId: customer.id, invoiceId: input.invoiceId || null, amount, method: up(input.method), reference,
        mpesaPaymentId: input.mpesaPaymentId || null, paidOn: dbDate(input.paidOn || localDate()), note: input.note || null,
      }),
    });
    if (input.mpesaPaymentId) {
      const mp = await prisma.mpesaPayment.findFirst({ where: scoped(req, { id: input.mpesaPaymentId }) });
      const used = (await allocatedByMpesa(req)).get(mp.id) || 0;
      // Fully used: confirmed. Part left over stays unallocated ("needs review") for the owner.
      await prisma.mpesaPayment.updateMany({ where: scoped(req, { id: mp.id }), data: { status: used >= mp.amount ? 'MATCHED' : 'REVIEW' } });
      const key = input.rememberPayer && kenyanPhone(mp.phone)?.slice(-9);
      const list = String(customer.payerPhones || '').split(',').filter(Boolean);
      if (key && kenyanPhone(customer.phone)?.slice(-9) !== key && !list.includes(key)) {
        await prisma.customer.updateMany({ where: scoped(req, { id: customer.id }), data: { payerPhones: [...list, key].slice(-10).join(',') } });
      }
    }
    const { ledger } = await settleCustomer(prisma, req, customer.id);
    await logActivity(prisma, req, { type: 'payment', title: 'Customer payment recorded', detail: `${customer.name} · ${kes(amount)} · balance ${kes(ledger.balance)}` });
    res.status(201).json({ payment: paymentOut(created), customer: customerOut(customer, ledger) });
  }));

  router.delete('/payments/:id', handle(async (req, res) => {
    needMoney(req);
    const payment = await prisma.customerPayment.findFirst({ where: scoped(req, { id: req.params.id }) });
    if (!payment) throw new BillingError(404, 'Payment not found');
    await prisma.customerPayment.deleteMany({ where: scoped(req, { id: payment.id }) });
    if (payment.mpesaPaymentId && !((await allocatedByMpesa(req)).get(payment.mpesaPaymentId))) {
      await prisma.mpesaPayment.updateMany({ where: scoped(req, { id: payment.mpesaPaymentId }), data: { status: 'REVIEW' } });
    }
    await settleCustomer(prisma, req, payment.customerId);
    res.status(204).end();
  }));

  router.get('/reminders', handle(async (req, res) => {
    const [logs, customers] = await Promise.all([
      prisma.reminderLog.findMany({ where: scoped(req), orderBy: { createdAt: 'desc' }, take: 100 }),
      prisma.customer.findMany({ where: scoped(req) }),
    ]);
    const names = new Map(customers.map((c) => [c.id, c.name]));
    res.json(logs.map((r) => reminderOut(r, names.get(r.customerId))));
  }));

  router.get('/aging', handle(async (req, res) => {
    const customers = await prisma.customer.findMany({ where: scoped(req), orderBy: { name: 'asc' } });
    const ledgers = await loadLedgers(prisma, req, customers);
    const rows = customers.map((c) => customerOut(c, ledgers.get(c.id).ledger)).filter((c) => c.owed > 0 || c.credit > 0);
    const totals = rows.reduce((t, c) => {
      for (const k of Object.keys(c.aging)) t.aging[k] = (t.aging[k] || 0) + c.aging[k];
      t.owed += c.owed; t.overdue += c.overdue; t.credit += c.credit;
      return t;
    }, { owed: 0, overdue: 0, credit: 0, aging: {} });
    res.json({ asOf: localDate(), rows, totals });
  }));

  router.post('/run', requireOwner, handle(async (req, res) => {
    res.json(await runBilling({ prisma, farmId: req.farmId, mailer, sms }));
  }));

  return router;
}

// Public: a daily scheduler (Render cron job, cron-job.org, GitHub Actions) calls
// POST /api/billing-cron/<BILLING_CRON_SECRET> to run automatic invoices and reminders for every farm.
function billingCronRoutes({ prisma, mailer, sms }) {
  const router = express.Router();
  router.post('/:secret', async (req, res) => {
    const expected = process.env.BILLING_CRON_SECRET;
    if (!expected || expected.length < 24 || !sameSecret(req.params.secret, expected)) return res.status(404).json({ error: 'Not found' });
    const farms = await prisma.farm.findMany({ where: { status: 'ACTIVE' } });
    const results = {};
    for (const farm of farms) {
      try {
        results[farm.id] = await runBilling({ prisma, farmId: farm.id, mailer, sms });
      } catch (err) {
        console.error(`Billing run failed for ${farm.id}:`, err);
        results[farm.id] = { error: 'failed' };
      }
    }
    res.json({ farms: farms.length, results });
  });
  return router;
}

// Public: Safaricom's STK push result for an SMS credit top-up. Guarded by the secret in the path,
// and it only ever settles a top-up this API created (matched by CheckoutRequestID).
function smsTopUpCallbackRoutes({ prisma }) {
  const router = express.Router();
  router.post('/callback/:secret', async (req, res) => {
    const expected = process.env.SMS_TOPUP_CALLBACK_SECRET;
    if (!expected || expected.length < 24 || !sameSecret(req.params.secret, expected)) return res.status(404).json({ error: 'Not found' });
    const result = readCallback(req.body);
    if (result) {
      const topUp = await prisma.smsTopUp.findFirst({ where: { checkoutRequestId: result.checkoutRequestId } });
      if (topUp) await settleTopUp(prisma, topUp, result);
      else console.error('SMS top-up callback for an unknown request', result.checkoutRequestId);
    }
    // Always acknowledge, so Safaricom stops retrying.
    res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  });
  return router;
}

module.exports = { billingRoutes, billingCronRoutes, smsTopUpCallbackRoutes };
