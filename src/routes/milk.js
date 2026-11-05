const express = require('express');
const { scoped, withFarm } = require('../lib/tenant');
const { logActivity } = require('../lib/activity');
const { localDate, dayStart, addDays, fromDbDate, daysBetween } = require('../lib/dates');
const { z, text, IsoDate, up, dbDate, SHIFTS } = require('../lib/validate');
const { MilkBody } = require('../lib/schemas');
const out = require('../lib/serialize');
const { withheldOn } = require('../lib/health');

const Body = MilkBody;
const RANGE_DAYS = { today: 0, week: 6, month: 30, year: 364 };
// A custom from/to window: long enough for a year of records, short enough to stay fast.
const MAX_WINDOW_DAYS = 400;
const MAX_ROWS = 5000;
const include = { cow: { select: { name: true } } };

// Mounted at /api/milk behind farmAuth.
module.exports = function milkRoutes({ prisma, requireOwner }) {
  const router = express.Router();

  router.get('/entries', async (req, res) => {
    const today = localDate();
    let from;
    let to = today;
    if (req.query.from || req.query.to) {
      // Any day or stretch of days: ?from=2026-10-01&to=2026-10-31 (or just ?from= for one day).
      const window = z.object({ from: IsoDate, to: IsoDate.optional() }).parse({ from: req.query.from ?? req.query.to, to: req.query.to ?? req.query.from });
      from = window.from;
      to = window.to;
      if (to < from) return res.status(400).json({ error: 'The end date is before the start date' });
      if (daysBetween(from, to) > MAX_WINDOW_DAYS) return res.status(400).json({ error: 'Choose a period of up to 13 months' });
    } else {
      from = addDays(today, -(RANGE_DAYS[req.query.range] ?? RANGE_DAYS.week));
    }
    const rows = await prisma.milkEntry.findMany({
      where: scoped(req, { date: { gte: dayStart(from), lte: dayStart(to) } }),
      orderBy: { createdAt: 'desc' },
      take: MAX_ROWS,
      include,
    });
    res.json(rows.map(out.milk));
  });

  // Litres per day (week, month) or per month (year) for the Reports chart. Every day in the
  // period is included, with 0 when nothing was milked, so the chart never skips a day.
  router.get('/totals', async (req, res) => {
    const range = ['week', 'month', 'year'].includes(req.query.range) ? req.query.range : 'week';
    const today = localDate();
    const [year, month] = today.split('-').map(Number);
    const from = range === 'year' ? new Date(Date.UTC(year, month - 1 - 11, 1)).toISOString().slice(0, 10) : addDays(today, range === 'week' ? -6 : -29);
    const rows = await prisma.milkEntry.groupBy({ by: ['date'], where: scoped(req, { date: { gte: dayStart(from), lte: dayStart(today) } }), _sum: { litres: true } });
    const perDay = new Map(rows.map((r) => [fromDbDate(r.date), r._sum.litres || 0]));
    const round = (n) => Math.round(n * 10) / 10;
    const points = [];
    if (range === 'year') {
      for (let i = 0; i < 12; i += 1) {
        const key = new Date(Date.UTC(year, month - 1 - 11 + i, 1)).toISOString().slice(0, 7);
        let litres = 0;
        for (const [day, value] of perDay) if (day.startsWith(key)) litres += value;
        points.push({ key, litres: round(litres) });
      }
    } else {
      for (let day = from; day <= today; day = addDays(day, 1)) points.push({ key: day, litres: round(perDay.get(day) || 0) });
    }
    res.json({ range, unit: range === 'year' ? 'month' : 'day', from, to: today, total: round(points.reduce((sum, p) => sum + p.litres, 0)), points });
  });

  router.post('/entries', async (req, res) => {
    const input = Body.parse(req.body);
    // The cow must belong to THIS farm. A cow id from another farm is "not found".
    const cow = await prisma.cow.findFirst({ where: scoped(req, { id: input.cowId }) });
    if (!cow) return res.status(400).json({ error: 'Add this cow to the herd first' });
    const created = await prisma.milkEntry.create({
      data: withFarm(req, { cowId: cow.id, date: dbDate(input.date), shift: up(input.time), litres: input.litres, notes: input.notes || null }),
      include,
    });
    await logActivity(prisma, req, { type: 'milk', title: `${input.time[0].toUpperCase()}${input.time.slice(1)} milking logged`, detail: `${input.litres} L from ${cow.name}` });
    // Tell the milker straight away when this cow's milk is on hold (treatment withdrawal).
    const { holds } = await withheldOn(prisma, req, input.date, []);
    const hold = holds.get(cow.id);
    res.status(201).json({ ...out.milk(created), onHold: hold ? { clearOn: hold.clearOn, drug: hold.drug } : null });
  });

  router.patch('/entries/:id', async (req, res) => {
    const input = Body.omit({ cowId: true }).partial().parse(req.body);
    const data = {};
    if (input.date !== undefined) data.date = dbDate(input.date);
    if (input.time !== undefined) data.shift = up(input.time);
    if (input.litres !== undefined) data.litres = input.litres;
    if (input.notes !== undefined) data.notes = input.notes || null;
    const { count } = await prisma.milkEntry.updateMany({ where: scoped(req, { id: req.params.id }), data });
    if (!count) return res.status(404).json({ error: 'Entry not found' });
    res.json(out.milk(await prisma.milkEntry.findFirst({ where: scoped(req, { id: req.params.id }), include })));
  });

  router.delete('/entries/:id', async (req, res) => {
    const { count } = await prisma.milkEntry.deleteMany({ where: scoped(req, { id: req.params.id }) });
    if (!count) return res.status(404).json({ error: 'Entry not found' });
    res.status(204).end();
  });

  return router;
};
