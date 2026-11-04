const express = require('express');
const { scoped, withFarm } = require('../lib/tenant');
const { parseMpesaSms } = require('../lib/mpesaSms');
const { logActivity } = require('../lib/activity');
const { z } = require('../lib/validate');
const out = require('../lib/serialize');

// Mounted at /api/payments behind farmAuth.
// Payments are created ONLY by the farm's Till callback (added in a later step);
// there is no manual or simulated entry. The owner can confirm one after review.
module.exports = function paymentRoutes({ prisma, requireOwner }) {
  const router = express.Router();

  router.get('/', async (req, res) => {
    res.json((await prisma.mpesaPayment.findMany({ where: scoped(req), orderBy: { receivedAt: 'desc' } })).map(out.payment));
  });

  // Record a payment by pasting the M-Pesa confirmation message (works for any Till,
  // Paybill or phone number, no Safaricom developer setup). Always starts as "review".
  router.post('/paste', async (req, res) => {
    const { message } = z.object({ message: z.string().trim().min(10).max(1000) }).parse(req.body);
    const parsed = parseMpesaSms(message);
    if (!parsed) return res.status(422).json({ error: 'That does not look like an M-Pesa confirmation message. Paste the whole SMS, including the code and the amount.' });
    const dup = await prisma.mpesaPayment.findFirst({ where: scoped(req, { transactionId: parsed.transactionId }) });
    if (dup) return res.status(409).json({ error: `Payment ${parsed.transactionId} is already recorded.` });
    const created = await prisma.mpesaPayment.create({ data: withFarm(req, { ...parsed, litres: 0, status: 'REVIEW' }) });
    await logActivity(prisma, req, { type: 'payment', title: 'Payment recorded from message', detail: `${parsed.customer} · KES ${parsed.amount.toLocaleString('en-KE')}` });
    res.status(201).json(out.payment(created));
  });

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
