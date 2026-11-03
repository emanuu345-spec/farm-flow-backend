const express = require('express');
const { scoped } = require('../lib/tenant');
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

  router.patch('/:id', requireOwner, async (req, res) => {
    z.object({ status: z.literal('matched') }).parse(req.body);
    const { count } = await prisma.mpesaPayment.updateMany({ where: scoped(req, { id: req.params.id }), data: { status: 'MATCHED' } });
    if (!count) return res.status(404).json({ error: 'Payment not found' });
    const payment = await prisma.mpesaPayment.findFirst({ where: scoped(req, { id: req.params.id }) });
    await logActivity(prisma, req, { type: 'payment', title: 'Payment confirmed', detail: `${payment.customer} · KES ${payment.amount.toLocaleString('en-KE')}` });
    res.json(out.payment(payment));
  });

  return router;
};
