const express = require('express');
const { scoped, withFarm } = require('../lib/tenant');
const { logActivity } = require('../lib/activity');
const { z, text, IsoDate, up, dbDate, SALE_CATEGORIES, SALE_STATUS } = require('../lib/validate');
const { SaleBody } = require('../lib/schemas');
const out = require('../lib/serialize');
const { settleCustomer } = require('../lib/ledger');
const { withheldOn } = require('../lib/health');
const { appliedOf } = require('../lib/matching');
const { kenyanPhone } = require('../lib/sms');
const { localDate } = require('../lib/dates');

// customerId links the sale to a customer account (Invoices page). A "pending" sale to a
// customer is on account: it is added to what they owe and paid off by their payments.
const Body = SaleBody.extend({ customerId: text(40).optional() });
const round1 = (n) => Math.round(n * 10) / 10;

// Mounted at /api/sales behind farmAuth.
module.exports = function saleRoutes({ prisma, requireOwner }) {
  const router = express.Router();

  // Milk that day still unallocated: what was milked, minus everything already sold or
  // used (other than the sale being edited).
  async function remainingFor(req, date, exceptId) {
    const day = dbDate(date);
    const [milk, sales] = await Promise.all([
      prisma.milkEntry.findMany({ where: scoped(req, { date: day }) }),
      prisma.sale.findMany({ where: scoped(req, { date: day }) }),
    ]);
    const milked = milk.reduce((sum, m) => sum + m.litres, 0);
    const used = sales.filter((s) => s.id !== exceptId).reduce((sum, s) => sum + s.litres, 0);
    return { milked: round1(milked), remaining: round1(milked - used) };
  }

  // Selling more than was milked is refused unless the person says why (bought-in milk,
  // stock carried over, a correction). The reason is kept on the sale.
  async function checkStock(req, res, { date, litres, reason, exceptId }) {
    const { milked, remaining } = await remainingFor(req, date, exceptId);
    if (litres <= remaining + 1e-9) return { ok: true, reason: null };
    if (reason && reason.trim().length >= 5) return { ok: true, reason: reason.trim() };
    res.status(409).json({
      error: `Only ${Math.max(0, remaining)} L of milk is left for ${date} (${milked} L milked). Add a reason to record more than that.`,
      code: 'OVER_ALLOCATED', milked, remaining: Math.max(0, remaining),
    });
    return { ok: false };
  }

  // The customer behind a sale, checked to be this farm's. '' or undefined = no customer.
  async function customerFor(req, res, customerId) {
    if (!customerId) return { ok: true, customer: null };
    const customer = await prisma.customer.findFirst({ where: scoped(req, { id: customerId }) });
    if (!customer) { res.status(400).json({ error: 'That customer account was not found' }); return { ok: false }; }
    return { ok: true, customer };
  }

  // Invoiced milk is fixed: cancel (void) the invoice first, then change the sale.
  async function lockedByInvoice(req, res, sale) {
    if (!sale.invoiceId) return false;
    const inv = await prisma.invoice.findFirst({ where: scoped(req, { id: sale.invoiceId }) });
    if (!inv || inv.status === 'VOID') return false;
    res.status(409).json({ error: `This sale is on invoice ${inv.number}. Cancel that invoice first to change it.`, code: 'INVOICED' });
    return true;
  }

  // After a sale to an account customer: recompute what they owe and warn above their limit.
  async function afterCustomerChange(req, customerId) {
    if (!customerId) return null;
    const settled = await settleCustomer(prisma, req, customerId);
    if (!settled) return null;
    const { customer, ledger } = settled;
    if (customer.creditLimit != null && ledger.balance > customer.creditLimit) {
      return `${customer.name} now owes KES ${ledger.balance.toLocaleString('en-KE')}, above their credit limit of KES ${customer.creditLimit.toLocaleString('en-KE')}.`;
    }
    return null;
  }

  // Selling more than the milk that is safe to sell (milked minus cows on a withdrawal period): warn.
  async function withdrawalCheck(req, date) {
    const day = dbDate(date);
    const [milk, sales] = await Promise.all([prisma.milkEntry.findMany({ where: scoped(req, { date: day }) }), prisma.sale.findMany({ where: scoped(req, { date: day }) })]);
    const { holds, withheldLitres } = await withheldOn(prisma, req, date, milk);
    if (!withheldLitres) return null;
    const saleable = milk.reduce((s, m) => s + m.litres, 0) - withheldLitres;
    const allocated = sales.filter((s) => s.status !== 'INTERNAL').reduce((s, x) => s + x.litres, 0);
    if (allocated <= saleable + 1e-9) return null;
    return `${withheldLitres} L milked on ${date} came from ${holds.size} cow${holds.size === 1 ? '' : 's'} under treatment and must not be sold. Only ${round1(Math.max(0, saleable))} L was safe to sell.`;
  }

  router.get('/', async (req, res) => {
    res.json((await prisma.sale.findMany({ where: scoped(req), orderBy: { createdAt: 'desc' } })).map(out.sale));
  });

  router.post('/', async (req, res) => {
    const { overrideReason, customerId, ...input } = Body.parse(req.body);
    const link = await customerFor(req, res, customerId);
    if (!link.ok) return;
    if (link.customer) input.customer = link.customer.name;
    const stock = await checkStock(req, res, { date: input.date, litres: input.litres, reason: overrideReason });
    if (!stock.ok) return;
    const amount = Math.round(input.litres * input.rate);
    const created = await prisma.sale.create({
      data: withFarm(req, { ...input, date: dbDate(input.date), category: up(input.category), status: up(input.status), amount, paymentRef: input.paymentRef ? input.paymentRef.toUpperCase() : null, overrideReason: stock.reason, customerId: link.customer?.id ?? null, onAccount: Boolean(link.customer) && input.status === 'pending', invoiceId: null }),
    });
    const creditWarning = await afterCustomerChange(req, link.customer?.id);
    const withdrawalWarning = await withdrawalCheck(req, input.date);
    await logActivity(prisma, req, { type: 'milk', title: `${input.customer} allocation recorded`, detail: `${input.litres} L · KES ${amount.toLocaleString('en-KE')}${stock.reason ? ` · over milk recorded: ${stock.reason}` : ''}` });
    const fresh = link.customer ? await prisma.sale.findFirst({ where: scoped(req, { id: created.id }) }) : created;
    res.status(201).json({ ...out.sale(fresh), creditWarning, withdrawalWarning });
  });

  router.patch('/:id', async (req, res) => {
    const input = Body.partial().parse(req.body);
    const existing = await prisma.sale.findFirst({ where: scoped(req, { id: req.params.id }) });
    if (!existing) return res.status(404).json({ error: 'Sale not found' });
    if (await lockedByInvoice(req, res, existing)) return;
    const data = {};
    if (input.customerId !== undefined) {
      const link = await customerFor(req, res, input.customerId);
      if (!link.ok) return;
      data.customerId = link.customer?.id ?? null;
      if (link.customer) data.customer = link.customer.name;
    }
    if (input.date !== undefined) data.date = dbDate(input.date);
    if (input.customer !== undefined) data.customer = input.customer;
    if (input.category !== undefined) data.category = up(input.category);
    if (input.status !== undefined) data.status = up(input.status);
    const customerId = data.customerId !== undefined ? data.customerId : existing.customerId;
    const status = input.status ?? (existing.onAccount ? 'pending' : existing.status.toLowerCase());
    data.onAccount = Boolean(customerId) && status === 'pending';
    if (data.onAccount) data.status = 'PENDING';
    if (input.litres !== undefined) data.litres = input.litres;
    if (input.rate !== undefined) data.rate = input.rate;
    if (input.paymentRef !== undefined) data.paymentRef = input.paymentRef ? input.paymentRef.toUpperCase() : null;
    data.amount = Math.round((data.litres ?? existing.litres) * (data.rate ?? existing.rate));
    if (input.date !== undefined || input.litres !== undefined) {
      const date = input.date ?? existing.date.toISOString().slice(0, 10);
      const stock = await checkStock(req, res, { date, litres: data.litres ?? existing.litres, reason: input.overrideReason ?? existing.overrideReason, exceptId: existing.id });
      if (!stock.ok) return;
      data.overrideReason = stock.reason;
    }
    await prisma.sale.updateMany({ where: scoped(req, { id: req.params.id }), data });
    if (existing.customerId && existing.customerId !== customerId) await settleCustomer(prisma, req, existing.customerId);
    const creditWarning = await afterCustomerChange(req, customerId);
    res.json({ ...out.sale(await prisma.sale.findFirst({ where: scoped(req, { id: req.params.id }) })), creditWarning });
  });

  // Part of an unpaid sale is paid (Nora pays 500 of 900). A sale with no customer account gets one
  // (a simple credit account in the buyer's name, or one the owner picks), so the rest stays owed
  // and later payments, reminders and "Who owes" all work. The money can come from cash, bank, an
  // M-Pesa code, or an M-Pesa payment already on the Payments page (mpesaPaymentId).
  router.post('/:id/part-payment', async (req, res) => {
    const input = z.object({
      amount: z.number().int().min(1).max(100_000_000).optional(),
      method: z.enum(['cash', 'mpesa', 'bank', 'other']),
      reference: text(60).optional(),
      mpesaPaymentId: text(40).optional(),
      customerId: text(40).optional(),
      phone: text(20).optional(),
    }).parse(req.body);
    const sale = await prisma.sale.findFirst({ where: scoped(req, { id: req.params.id }) });
    if (!sale) return res.status(404).json({ error: 'Sale not found' });
    if (sale.status !== 'PENDING') return res.status(409).json({ error: 'This milk is not unpaid any more.' });
    if (await lockedByInvoice(req, res, sale)) return;

    let mpesa = null;
    let amount = input.amount;
    if (input.mpesaPaymentId) {
      mpesa = await prisma.mpesaPayment.findFirst({ where: scoped(req, { id: input.mpesaPaymentId }) });
      if (!mpesa) return res.status(404).json({ error: 'M-Pesa payment not found' });
      const left = mpesa.amount - (await appliedOf(prisma, req, mpesa));
      amount = Math.min(amount ?? left, left);
      if (amount <= 0) return res.status(409).json({ error: 'Nothing is left of that M-Pesa payment.' });
    }
    if (!amount) return res.status(400).json({ error: 'Enter the amount paid.' });
    if (amount >= sale.amount && !sale.customerId) return res.status(400).json({ error: 'That is the whole amount: use Mark paid instead.' });

    // The account the rest is owed on.
    let customer = null;
    if (sale.customerId) customer = await prisma.customer.findFirst({ where: scoped(req, { id: sale.customerId }) });
    else if (input.customerId) {
      customer = await prisma.customer.findFirst({ where: scoped(req, { id: input.customerId }) });
      if (!customer) return res.status(400).json({ error: 'That customer account was not found' });
    } else {
      const name = sale.customer.trim().slice(0, 120);
      if (await prisma.customer.findFirst({ where: scoped(req, { name }) })) {
        return res.status(409).json({ error: `There is already a customer called ${name}. Choose them, or check it is the same person.`, code: 'NAME_TAKEN' });
      }
      const phone = input.phone && kenyanPhone(input.phone) ? input.phone : '';
      customer = await prisma.customer.create({ data: withFarm(req, { name, kind: 'CREDIT', category: sale.category, phone, email: '', rate: null, billingCycle: 'MONTHLY', termsDays: 7, creditLimit: null, autoInvoice: false, autoRemind: false, smsOptOut: false, language: 'en', active: true, notes: 'Opened for a part payment', payerPhones: '' }) });
      await logActivity(prisma, req, { type: 'payment', title: 'Customer account opened', detail: `${name} · for a part payment` });
    }
    if (!sale.customerId || !sale.onAccount) {
      await prisma.sale.updateMany({ where: scoped(req, { id: sale.id }), data: { customerId: customer.id, customer: customer.name, onAccount: true } });
    }
    await prisma.customerPayment.create({
      data: withFarm(req, {
        customerId: customer.id, invoiceId: null, amount, method: up(input.method), reference: mpesa ? mpesa.transactionId : input.reference || null,
        mpesaPaymentId: mpesa ? mpesa.id : null, paidOn: dbDate(localDate()), note: `Part payment for ${sale.litres} L on ${sale.date.toISOString().slice(0, 10)}`,
      }),
    });
    if (mpesa) {
      const left = mpesa.amount - (await appliedOf(prisma, req, mpesa));
      await prisma.mpesaPayment.updateMany({ where: scoped(req, { id: mpesa.id }), data: { status: left > 0 ? 'REVIEW' : 'MATCHED' } });
    }
    const { ledger } = await settleCustomer(prisma, req, customer.id);
    const left = ledger.saleLeft.get(sale.id) ?? 0;
    await logActivity(prisma, req, { type: 'payment', title: 'Part payment recorded', detail: `${customer.name} · KES ${amount.toLocaleString('en-KE')} paid · KES ${left.toLocaleString('en-KE')} still owed on this milk` });
    res.status(201).json({ sale: out.sale(await prisma.sale.findFirst({ where: scoped(req, { id: sale.id }) })), customerId: customer.id, customer: customer.name, paid: amount, stillOwed: left, balance: ledger.balance });
  });

  router.delete('/:id', async (req, res) => {
    const existing = await prisma.sale.findFirst({ where: scoped(req, { id: req.params.id }) });
    if (existing && await lockedByInvoice(req, res, existing)) return;
    const { count } = await prisma.sale.deleteMany({ where: scoped(req, { id: req.params.id }) });
    if (!count) return res.status(404).json({ error: 'Sale not found' });
    if (existing?.customerId) await settleCustomer(prisma, req, existing.customerId);
    res.status(204).end();
  });

  return router;
};
