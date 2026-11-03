const express = require('express');
const { scoped, withFarm } = require('../lib/tenant');
const { logActivity } = require('../lib/activity');
const { z, text, IsoDate, up, dbDate, EXPENSE_CATEGORIES, PAYMENT_STATUS } = require('../lib/validate');
const out = require('../lib/serialize');

const Body = z.object({
  date: IsoDate,
  category: z.enum(EXPENSE_CATEGORIES),
  supplier: text(120),
  description: text(300),
  amount: z.number().min(0).max(100_000_000),
  paymentStatus: z.enum(PAYMENT_STATUS),
});

// Mounted at /api/expenses behind farmAuth.
module.exports = function expenseRoutes({ prisma, requireOwner }) {
  const router = express.Router();

  router.get('/', async (req, res) => {
    res.json((await prisma.expense.findMany({ where: scoped(req), orderBy: { createdAt: 'desc' } })).map(out.expense));
  });

  router.post('/', async (req, res) => {
    const input = Body.parse(req.body);
    const created = await prisma.expense.create({
      data: withFarm(req, { ...input, date: dbDate(input.date), category: up(input.category), paymentStatus: up(input.paymentStatus) }),
    });
    await logActivity(prisma, req, {
      type: 'expense',
      title: `${input.category[0].toUpperCase()}${input.category.slice(1)} expense recorded`,
      detail: `${input.description} · KES ${input.amount.toLocaleString('en-KE')}`,
    });
    res.status(201).json(out.expense(created));
  });

  router.delete('/:id', requireOwner, async (req, res) => {
    const { count } = await prisma.expense.deleteMany({ where: scoped(req, { id: req.params.id }) });
    if (!count) return res.status(404).json({ error: 'Expense not found' });
    res.status(204).end();
  });

  return router;
};
