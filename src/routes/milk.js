const express = require('express');
const { scoped, withFarm } = require('../lib/tenant');
const { logActivity } = require('../lib/activity');
const { localDate, dayStart, addDays } = require('../lib/dates');
const { z, text, IsoDate, up, dbDate, SHIFTS } = require('../lib/validate');
const out = require('../lib/serialize');

const Body = z.object({
  date: IsoDate,
  time: z.enum(SHIFTS),
  cowId: text(80).min(1),
  litres: z.number().min(0).max(100),
  notes: text(500).optional(),
});
const RANGE_DAYS = { today: 0, week: 6, month: 30 };
const include = { cow: { select: { name: true } } };

// Mounted at /api/milk behind farmAuth.
module.exports = function milkRoutes({ prisma, requireOwner }) {
  const router = express.Router();

  router.get('/entries', async (req, res) => {
    const days = RANGE_DAYS[req.query.range] ?? RANGE_DAYS.week;
    const today = localDate();
    const rows = await prisma.milkEntry.findMany({
      where: scoped(req, { date: { gte: dayStart(addDays(today, -days)), lte: dayStart(today) } }),
      orderBy: { createdAt: 'desc' },
      include,
    });
    res.json(rows.map(out.milk));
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
    res.status(201).json(out.milk(created));
  });

  router.delete('/entries/:id', requireOwner, async (req, res) => {
    const { count } = await prisma.milkEntry.deleteMany({ where: scoped(req, { id: req.params.id }) });
    if (!count) return res.status(404).json({ error: 'Entry not found' });
    res.status(204).end();
  });

  return router;
};
