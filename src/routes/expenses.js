const express = require('express');
const { scoped, withFarm } = require('../lib/tenant');
const { logActivity } = require('../lib/activity');
const { z, text, IsoDate, up, dbDate, EXPENSE_CATEGORIES, PAYMENT_STATUS } = require('../lib/validate');
const { ExpenseBody } = require('../lib/schemas');
const out = require('../lib/serialize');

const Body = ExpenseBody;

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

  // A cost made by paying a supplier bill belongs to that bill (see src/lib/bills.js).
  const fromBill = async (req) => {
    const e = await prisma.expense.findFirst({ where: scoped(req, { id: req.params.id }) });
    return Boolean(e && e.billPaymentId);
  };
  const BILL_COST = 'This cost is a payment on a supplier bill. Change or undo it on the Bills page.';

  router.patch('/:id', async (req, res) => {
    if (await fromBill(req)) return res.status(409).json({ error: BILL_COST });
    const input = Body.partial().parse(req.body);
    const data = { ...input };
    if (input.date !== undefined) data.date = dbDate(input.date);
    if (input.category !== undefined) data.category = up(input.category);
    if (input.paymentStatus !== undefined) data.paymentStatus = up(input.paymentStatus);
    const { count } = await prisma.expense.updateMany({ where: scoped(req, { id: req.params.id }), data });
    if (!count) return res.status(404).json({ error: 'Expense not found' });
    res.json(out.expense(await prisma.expense.findFirst({ where: scoped(req, { id: req.params.id }) })));
  });

  router.delete('/:id', async (req, res) => {
    if (await fromBill(req)) return res.status(409).json({ error: BILL_COST });
    const { count } = await prisma.expense.deleteMany({ where: scoped(req, { id: req.params.id }) });
    if (!count) return res.status(404).json({ error: 'Expense not found' });
    res.status(204).end();
  });

  return router;
};
