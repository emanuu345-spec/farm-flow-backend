const express = require('express');
const { scoped, withFarm } = require('../lib/tenant');
const { logActivity } = require('../lib/activity');
const { localDate, dayStart, addDays } = require('../lib/dates');
const { z, text, IsoDate, up, dbDate, SHIFTS } = require('../lib/validate');
const { MilkBody } = require('../lib/schemas');
const out = require('../lib/serialize');

const Body = MilkBody;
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
