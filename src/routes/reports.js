const express = require('express');
const { z, IsoDate } = require('../lib/validate');
const { can } = require('../lib/permissions');
const { localDate, addDays } = require('../lib/dates');
const { buildReport, lastDayOfMonth, monthLabel } = require('../lib/reportBuilder');

// Mounted at /api/reports behind farmAuth.
//   GET /?period=daily&date=2026-11-04     any role that can see milk (money sections only with money:view)
//   GET /?period=weekly&date=2026-11-04    the 7 days ending that date
//   GET /months                            OWNER: the last 12 months and when each report is ready
//   GET /?period=monthly&month=2026-10     OWNER only, and only once the month's last day has come
module.exports = function reportRoutes({ prisma }) {
  const router = express.Router();
  const Month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month like 2026-10');

  const recentMonths = (today) => {
    const [y, m] = today.split('-').map(Number);
    return Array.from({ length: 12 }, (_, i) => {
      const month = new Date(Date.UTC(y, m - 1 - i, 1)).toISOString().slice(0, 7);
      const availableOn = lastDayOfMonth(month);
      return { month, label: monthLabel(month), availableOn, available: today >= availableOn };
    });
  };

  router.get('/months', (req, res) => {
    if (!can(req.user.role, 'team:manage')) return res.status(403).json({ error: 'Monthly reports are for the farm owner' });
    res.json(recentMonths(localDate()));
  });

  router.get('/', async (req, res) => {
    const today = localDate();
    const query = z.object({ period: z.enum(['daily', 'weekly', 'monthly']).default('daily'), date: IsoDate.optional(), month: Month.optional() }).parse(req.query);
    if (!can(req.user.role, 'milk:view')) return res.status(403).json({ error: 'Your role cannot open reports' });
    const withMoney = can(req.user.role, 'money:view');
    if (query.period === 'monthly') {
      if (!can(req.user.role, 'team:manage')) return res.status(403).json({ error: 'The monthly report is for the farm owner' });
      const ready = recentMonths(today).find((m) => m.available);
      const month = query.month || ready.month;
      const availableOn = lastDayOfMonth(month);
      if (today < availableOn) return res.status(409).json({ error: `The ${monthLabel(month)} report is generated on its last day, ${availableOn}.`, availableOn });
    }
    const date = query.date && query.date <= today ? query.date : today;
    const farm = await prisma.farm.findUnique({ where: { id: req.farmId } });
    const report = await buildReport({ prisma, req, period: query.period, date, month: query.month || recentMonths(today).find((m) => m.available).month, withMoney, farm });
    res.json(report);
  });

  return router;
};
