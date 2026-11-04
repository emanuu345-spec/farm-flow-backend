const express = require('express');
const { scoped, withFarm } = require('../lib/tenant');
const { logActivity } = require('../lib/activity');
const { z, text, IsoDate, up, dbDate, SALE_CATEGORIES, SALE_STATUS } = require('../lib/validate');
const { SaleBody } = require('../lib/schemas');
const out = require('../lib/serialize');

const Body = SaleBody;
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

  router.get('/', async (req, res) => {
    res.json((await prisma.sale.findMany({ where: scoped(req), orderBy: { createdAt: 'desc' } })).map(out.sale));
  });

  router.post('/', async (req, res) => {
    const { overrideReason, ...input } = Body.parse(req.body);
    const stock = await checkStock(req, res, { date: input.date, litres: input.litres, reason: overrideReason });
    if (!stock.ok) return;
    const amount = Math.round(input.litres * input.rate);
    const created = await prisma.sale.create({
      data: withFarm(req, { ...input, date: dbDate(input.date), category: up(input.category), status: up(input.status), amount, paymentRef: input.paymentRef ? input.paymentRef.toUpperCase() : null, overrideReason: stock.reason }),
    });
    await logActivity(prisma, req, { type: 'milk', title: `${input.customer} allocation recorded`, detail: `${input.litres} L · KES ${amount.toLocaleString('en-KE')}${stock.reason ? ` · over milk recorded: ${stock.reason}` : ''}` });
    res.status(201).json(out.sale(created));
  });

  router.patch('/:id', async (req, res) => {
    const input = Body.partial().parse(req.body);
    const existing = await prisma.sale.findFirst({ where: scoped(req, { id: req.params.id }) });
    if (!existing) return res.status(404).json({ error: 'Sale not found' });
    const data = {};
    if (input.date !== undefined) data.date = dbDate(input.date);
    if (input.customer !== undefined) data.customer = input.customer;
    if (input.category !== undefined) data.category = up(input.category);
    if (input.status !== undefined) data.status = up(input.status);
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
    res.json(out.sale(await prisma.sale.findFirst({ where: scoped(req, { id: req.params.id }) })));
  });

  router.delete('/:id', async (req, res) => {
    const { count } = await prisma.sale.deleteMany({ where: scoped(req, { id: req.params.id }) });
    if (!count) return res.status(404).json({ error: 'Sale not found' });
    res.status(204).end();
  });

  return router;
};
