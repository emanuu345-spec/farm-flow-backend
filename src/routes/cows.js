const express = require('express');
const { scoped, withFarm } = require('../lib/tenant');
const { logActivity } = require('../lib/activity');
const { z, text, IsoDate, up, dbDate, COW_TYPES, COW_STATUS } = require('../lib/validate');
const out = require('../lib/serialize');

const Body = z.object({
  tag: text(40).min(1),
  name: text(80).min(1),
  type: z.enum(COW_TYPES),
  status: z.enum(COW_STATUS),
  dailyAverage: z.number().min(0).max(100).optional(),
  lastCalving: z.union([IsoDate, z.literal('')]).optional(),
  notes: text(500).optional(),
});

function toData(input) {
  const data = { ...input };
  if (data.type) data.type = up(data.type);
  if (data.status) data.status = up(data.status);
  if ('lastCalving' in data) data.lastCalving = data.lastCalving ? dbDate(data.lastCalving) : null;
  if ('notes' in data) data.notes = data.notes || null;
  return data;
}

// Mounted at /api/cows behind farmAuth.
module.exports = function cowRoutes({ prisma, requireOwner }) {
  const router = express.Router();

  router.get('/', async (req, res) => {
    res.json((await prisma.cow.findMany({ where: scoped(req), orderBy: { createdAt: 'desc' } })).map(out.cow));
  });

  router.post('/', async (req, res) => {
    const input = Body.parse(req.body);
    const created = await prisma.cow.create({ data: withFarm(req, toData(input)) });
    await logActivity(prisma, req, { type: 'herd', title: `${created.name} added to herd`, detail: `${created.tag} · ${input.type}` });
    res.status(201).json(out.cow(created));
  });

  router.patch('/:id', async (req, res) => {
    const input = Body.partial().parse(req.body);
    // The farm filter is part of the same statement, so another farm's cow is simply "not found".
    const { count } = await prisma.cow.updateMany({ where: scoped(req, { id: req.params.id }), data: toData(input) });
    if (!count) return res.status(404).json({ error: 'Cow not found' });
    res.json(out.cow(await prisma.cow.findFirst({ where: scoped(req, { id: req.params.id }) })));
  });

  router.delete('/:id', requireOwner, async (req, res) => {
    const { count } = await prisma.cow.deleteMany({ where: scoped(req, { id: req.params.id }) });
    if (!count) return res.status(404).json({ error: 'Cow not found' });
    res.status(204).end();
  });

  return router;
};
