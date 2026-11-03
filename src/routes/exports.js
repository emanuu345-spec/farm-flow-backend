const express = require('express');
const { scoped } = require('../lib/tenant');
const { fromDbDate } = require('../lib/dates');
const { z, IsoDate, low, dbDate } = require('../lib/validate');

// Spreadsheet export (owner only), the mirror of import:
//   GET /api/exports/:kind?from=YYYY-MM-DD&to=YYYY-MM-DD   kind = milk | sales | expenses | herd | payments
//
// The API returns the rows as JSON with the SAME column names the importer reads, and the
// browser turns them into an .xlsx file. So a file you export, fix and re-import works.
// Only the signed-in owner's farm is ever exported.

const MAX_ROWS = 50_000;

const KINDS = {
  milk: {
    model: 'milkEntry', include: { cow: { select: { tag: true, name: true } } }, dateField: 'date',
    row: (m) => ({ date: fromDbDate(m.date), time: low(m.shift), tag: m.cow?.tag ?? '', cowName: m.cow?.name ?? '', litres: m.litres, notes: m.notes ?? '' }),
  },
  sales: {
    model: 'sale', dateField: 'date',
    row: (s) => ({ date: fromDbDate(s.date), customer: s.customer, category: low(s.category), litres: s.litres, rate: s.rate, amount: s.amount, status: low(s.status), paymentRef: s.paymentRef ?? '' }),
  },
  expenses: {
    model: 'expense', dateField: 'date',
    row: (e) => ({ date: fromDbDate(e.date), category: low(e.category), supplier: e.supplier, description: e.description, amount: e.amount, paymentStatus: low(e.paymentStatus) }),
  },
  herd: {
    model: 'cow',
    row: (c) => ({ tag: c.tag, name: c.name, type: low(c.type), status: low(c.status), dailyAverage: c.dailyAverage, lastCalving: fromDbDate(c.lastCalving) ?? '', notes: c.notes ?? '' }),
  },
  payments: {
    model: 'mpesaPayment', dateField: 'receivedAt', isTimestamp: true,
    row: (p) => ({ date: p.receivedAt.toISOString().slice(0, 10), transactionId: p.transactionId, customer: p.customer, phone: p.phone, amount: p.amount, litres: p.litres, status: low(p.status) }),
  },
};

const Query = z.object({ from: IsoDate.optional(), to: IsoDate.optional() });

module.exports = function exportRoutes({ prisma }) {
  const router = express.Router();

  router.get('/:kind', async (req, res) => {
    const kind = KINDS[req.params.kind];
    if (!kind) return res.status(404).json({ error: 'Unknown export. Use milk, sales, expenses, herd or payments.' });
    const { from, to } = Query.parse(req.query);
    if (from && to && from > to) return res.status(400).json({ error: '"from" must not be after "to"' });

    const range = {};
    if (kind.dateField && (from || to)) {
      const start = from ? (kind.isTimestamp ? new Date(`${from}T00:00:00+03:00`) : dbDate(from)) : undefined;
      const end = to ? (kind.isTimestamp ? new Date(`${to}T23:59:59.999+03:00`) : dbDate(to)) : undefined;
      range[kind.dateField] = { ...(start ? { gte: start } : {}), ...(end ? { lte: end } : {}) };
    }
    const rows = await prisma[kind.model].findMany({
      where: scoped(req, range),
      orderBy: { [kind.dateField || 'createdAt']: 'asc' },
      take: MAX_ROWS + 1,
      ...(kind.include ? { include: kind.include } : {}),
    });
    const truncated = rows.length > MAX_ROWS;
    const data = rows.slice(0, MAX_ROWS).map(kind.row);
    res.json({ kind: req.params.kind, count: data.length, truncated, rows: data });
  });

  return router;
};
