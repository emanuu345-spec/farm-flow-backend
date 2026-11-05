const express = require('express');
const { scoped, withFarm } = require('../lib/tenant');
const { parseMpesaSms } = require('../lib/mpesaSms');
const { logActivity } = require('../lib/activity');
const { z } = require('../lib/validate');
const { localDate, dayStart } = require('../lib/dates');
const { settleCustomer } = require('../lib/ledger');
const { autoMatchByPhone, suggestionsFor, appliedOf, fullPhone, payerPhoneList } = require('../lib/matching');
const out = require('../lib/serialize');

// Mounted at /api/payments behind farmAuth + gate('payments') (reading: payments:view; anything else: payments:confirm).
//   GET  /                     payments, newest first. Ones still to review carry `suggestions`: unpaid milk
//                              recorded under the payer's name, for the owner to confirm (never linked by name alone).
//   POST /paste                record a payment by pasting the M-Pesa message; linked automatically only when the
//                              payer's phone belongs to exactly one customer account that owes money
//   POST /:id/settle-sales     the owner confirms a suggestion: those unpaid sales are paid by this payment
//   PATCH /:id                 mark a payment confirmed
module.exports = function paymentRoutes({ prisma }) {
  const router = express.Router();

  router.get('/', async (req, res) => {
    const [payments, pending, customers, cps, paidSales] = await Promise.all([
      prisma.mpesaPayment.findMany({ where: scoped(req), orderBy: { receivedAt: 'desc' } }),
      prisma.sale.findMany({ where: scoped(req, { status: 'PENDING' }) }),
      prisma.customer.findMany({ where: scoped(req) }),
      prisma.customerPayment.findMany({ where: scoped(req, { method: 'MPESA' }) }),
      prisma.sale.findMany({ where: scoped(req, { status: 'PAID', onAccount: false }) }),
    ]);
    // applied: how much of each payment is linked to milk or an account. The rest is unallocated money
    // (a mother paying for her child, a prepayment, a wrong number) and waits for the owner.
    const applied = new Map();
    for (const c of cps) if (c.mpesaPaymentId) applied.set(c.mpesaPaymentId, (applied.get(c.mpesaPaymentId) || 0) + c.amount);
    const byCode = new Map(payments.map((p) => [p.transactionId, p.id]));
    for (const s of paidSales) { const id = s.paymentRef && byCode.get(s.paymentRef); if (id) applied.set(id, (applied.get(id) || 0) + s.amount); }
    res.json(payments.map((p) => {
      const used = applied.get(p.id) || 0;
      return { ...out.payment(p), applied: used, unallocated: p.status === 'REVIEW' ? Math.max(0, p.amount - used) : 0, ...(p.status === 'REVIEW' ? { suggestions: suggestionsFor(p, pending, customers) } : {}) };
    }));
  });

  // Record a payment by pasting the M-Pesa confirmation message (works for any Till,
  // Paybill or phone number, no Safaricom developer setup). Starts as "review" unless the phone matches.
  router.post('/paste', async (req, res) => {
    const { message } = z.object({ message: z.string().trim().min(10).max(1000) }).parse(req.body);
    const parsed = parseMpesaSms(message);
    if (!parsed) return res.status(422).json({ error: 'That does not look like an M-Pesa confirmation message. Paste the whole SMS, including the code and the amount.' });
    const dup = await prisma.mpesaPayment.findFirst({ where: scoped(req, { transactionId: parsed.transactionId }) });
    if (dup) return res.status(409).json({ error: `Payment ${parsed.transactionId} is already recorded.` });
    const created = await prisma.mpesaPayment.create({ data: withFarm(req, { ...parsed, litres: 0, status: 'REVIEW' }) });
    await logActivity(prisma, req, { type: 'payment', title: 'Payment recorded from message', detail: `${parsed.customer} · KES ${parsed.amount.toLocaleString('en-KE')}` });
    const matched = await autoMatchByPhone(prisma, req, created);
    const fresh = await prisma.mpesaPayment.findFirst({ where: scoped(req, { id: created.id }) });
    res.status(201).json({ ...out.payment(fresh), matched });
  });

  router.post('/:id/settle-sales', async (req, res) => {
    const { saleIds, rememberFor } = z.object({ saleIds: z.array(z.string().trim().min(1).max(80)).min(1).max(200), rememberFor: z.string().trim().max(80).optional() }).parse(req.body);
    const payment = await prisma.mpesaPayment.findFirst({ where: scoped(req, { id: req.params.id }) });
    if (!payment) return res.status(404).json({ error: 'Payment not found' });
    const sales = await prisma.sale.findMany({ where: scoped(req, { id: { in: saleIds } }) });
    if (sales.length !== new Set(saleIds).size || sales.some((s) => s.status !== 'PENDING')) return res.status(409).json({ error: 'Some of that milk is no longer unpaid. Refresh and try again.' });
    const total = sales.reduce((n, s) => n + s.amount, 0);
    const left = payment.amount - (await appliedOf(prisma, req, payment));
    if (total > left) return res.status(409).json({ error: `That milk comes to KES ${total.toLocaleString('en-KE')}, but only KES ${Math.max(0, left).toLocaleString('en-KE')} of this payment is left. Choose fewer sales.` });

    // Sales on a customer account are paid through the account (so invoices and balances stay right);
    // other unpaid sales are simply marked paid with this M-Pesa code.
    const loose = sales.filter((s) => !(s.customerId && s.onAccount));
    const byCustomer = new Map();
    for (const s of sales.filter((x) => x.customerId && x.onAccount)) byCustomer.set(s.customerId, (byCustomer.get(s.customerId) || 0) + s.amount);
    if (loose.length) await prisma.sale.updateMany({ where: scoped(req, { id: { in: loose.map((s) => s.id) } }), data: { status: 'PAID', paymentRef: payment.transactionId } });
    const paidOn = dayStart(localDate(new Date(payment.receivedAt || Date.now())));
    for (const [customerId, amount] of byCustomer) {
      await prisma.customerPayment.create({ data: withFarm(req, { customerId, invoiceId: null, amount, method: 'MPESA', reference: payment.transactionId, mpesaPaymentId: payment.id, paidOn, note: 'Confirmed by the owner' }) });
      await settleCustomer(prisma, req, customerId);
    }
    // "Payments from this number are for this customer": the next one links by itself.
    if (rememberFor) await rememberPayer(req, rememberFor, payment.phone);
    const litres = Math.round(sales.reduce((n, s) => n + s.litres, 0) * 10) / 10;
    const stillLeft = left - total;
    await prisma.mpesaPayment.updateMany({ where: scoped(req, { id: payment.id }), data: { status: stillLeft > 0 ? 'REVIEW' : 'MATCHED', litres } });
    await logActivity(prisma, req, { type: 'payment', title: 'Payment linked to unpaid milk', detail: `${payment.customer} · KES ${total.toLocaleString('en-KE')} · ${sales.length} sale${sales.length === 1 ? '' : 's'}` });
    res.json(out.payment(await prisma.mpesaPayment.findFirst({ where: scoped(req, { id: payment.id }) })));
  });

  async function rememberPayer(req, customerId, phone) {
    const key = fullPhone(phone);
    const customer = await prisma.customer.findFirst({ where: scoped(req, { id: customerId }) });
    if (!key || !customer || fullPhone(customer.phone) === key || payerPhoneList(customer).includes(key)) return;
    await prisma.customer.updateMany({ where: scoped(req, { id: customer.id }), data: { payerPhones: [...payerPhoneList(customer), key].slice(-10).join(',') } });
    await logActivity(prisma, req, { type: 'payment', title: 'Payer remembered', detail: `Payments from …${key.slice(-4)} go to ${customer.name}` });
  }

  router.patch('/:id', async (req, res) => {
    z.object({ status: z.literal('matched') }).parse(req.body);
    const { count } = await prisma.mpesaPayment.updateMany({ where: scoped(req, { id: req.params.id }), data: { status: 'MATCHED' } });
    if (!count) return res.status(404).json({ error: 'Payment not found' });
    const payment = await prisma.mpesaPayment.findFirst({ where: scoped(req, { id: req.params.id }) });
    await logActivity(prisma, req, { type: 'payment', title: 'Payment confirmed', detail: `${payment.customer} · KES ${payment.amount.toLocaleString('en-KE')}` });
    res.json(out.payment(payment));
  });

  return router;
};
