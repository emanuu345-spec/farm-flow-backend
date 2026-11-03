const express = require('express');
const { scoped } = require('../lib/tenant');
const { localDate, dayStart } = require('../lib/dates');
const { z, text } = require('../lib/validate');
const out = require('../lib/serialize');

const SettingsBody = z.object({
  farmName: text(80).min(1),
  location: text(80),
  milkTarget: z.coerce.number().min(0).max(100_000),
  standardRate: z.coerce.number().min(0).max(10_000),
  kccRate: z.coerce.number().min(0).max(10_000),
});

const settingsOf = (farm, user) => ({
  farmName: farm.name,
  location: farm.location,
  milkTarget: farm.milkTarget,
  standardRate: farm.standardRate,
  kccRate: farm.kccRate,
  ownerName: user.name,
  ownerRole: user.role === 'OWNER' ? 'Owner' : 'Staff',
});

// Settings, dashboard summary and the activity feed. The farm id always comes
// from req.farmId (set by farmAuth), never from the request.
module.exports = function farmRoutes({ prisma, requireOwner }) {
  const settings = express.Router();
  const farm = express.Router();
  const activity = express.Router();

  settings.get('/', async (req, res) => {
    res.json(settingsOf(await prisma.farm.findUnique({ where: { id: req.farmId } }), req.user));
  });

  settings.put('/', requireOwner, async (req, res) => {
    const input = SettingsBody.parse(req.body);
    const updated = await prisma.farm.update({
      where: { id: req.farmId },
      data: { name: input.farmName, location: input.location, milkTarget: input.milkTarget, standardRate: input.standardRate, kccRate: input.kccRate },
    });
    res.json(settingsOf(updated, req.user));
  });

  farm.get('/summary', async (req, res) => {
    const day = dayStart(localDate());
    const [f, milk, sales, activeCows] = await Promise.all([
      prisma.farm.findUnique({ where: { id: req.farmId } }),
      prisma.milkEntry.findMany({ where: scoped(req, { date: day }) }),
      prisma.sale.findMany({ where: scoped(req, { date: day }) }),
      prisma.cow.count({ where: scoped(req, { status: { not: 'SOLD' } }) }),
    ]);
    const kccLitres = sales.filter((s) => s.category === 'KCC').reduce((sum, s) => sum + s.litres, 0);
    res.json({
      todayLitres: Math.round(milk.reduce((sum, m) => sum + m.litres, 0) * 10) / 10,
      todayRevenue: sales.reduce((sum, s) => sum + s.amount, 0),
      kccLitres,
      kccLoss: Math.round(kccLitres * Math.max(0, f.standardRate - f.kccRate)),
      activeCows,
      milkTarget: f.milkTarget,
    });
  });

  activity.get('/', async (req, res) => {
    res.json((await prisma.activity.findMany({ where: scoped(req), orderBy: { createdAt: 'desc' }, take: 50 })).map(out.activity));
  });

  return { settings, farm, activity };
};
