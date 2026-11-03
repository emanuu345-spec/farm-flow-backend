const express = require('express');
const { scoped, withFarm } = require('../lib/tenant');
const { logActivity } = require('../lib/activity');
const { z, text, IsoDate, up, dbDate, SALE_CATEGORIES, SALE_STATUS } = require('../lib/validate');
const out = require('../lib/serialize');

const Body = z.object({
  date: IsoDate,
  customer: text(120).min(1),
  category: z.enum(SALE_CATEGORIES),
  litres: z.number().min(0).max(100_000),
  rate: z.number().min(0).max(10_000),
  status: z.enum(SALE_STATUS),
  paymentRef: text(60).optional(),
});

// Mounted at /api/sales behind farmAuth.
module.exports = function saleRoutes({ prisma, requireOwner }) {
  const router = express.Router();

  router.get('/', async (req, res) => {
    res.json((await prisma.sale.findMany({ where: scoped(req), orderBy: { createdAt: 'desc' } })).map(out.sale));
  });

  router.post('/', async (req, res) => {
    const input = Body.parse(req.body);
    const amount = Math.round(input.litres * input.rate);
    const created = await prisma.sale.create({
      data: withFarm(req, { ...input, date: dbDate(input.date), category: up(input.category), status: up(input.status), amount, paymentRef: input.paymentRef ? input.paymentRef.toUpperCase() : null }),
    });
    await logActivity(prisma, req, { type: 'milk', title: `${input.customer} allocation recorded`, detail: `${input.litres} L · KES ${amount.toLocaleString('en-KE')}` });
    res.status(201).json(out.sale(created));
  });

  router.delete('/:id', requireOwner, async (req, res) => {
    const { count } = await prisma.sale.deleteMany({ where: scoped(req, { id: req.params.id }) });
    if (!count) return res.status(404).json({ error: 'Sale not found' });
    res.status(204).end();
  });

  return router;
};
