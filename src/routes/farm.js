const express = require('express');
const { scoped } = require('../lib/tenant');
const { localDate, dayStart, addDays } = require('../lib/dates');
const { z, text } = require('../lib/validate');
const out = require('../lib/serialize');
const { can, LABELS } = require('../lib/permissions');
const { withheldOn } = require('../lib/health');

const SettingsBody = z.object({
  farmName: text(80).min(1),
  location: text(80),
  milkTarget: z.coerce.number().min(0).max(100_000),
  standardRate: z.coerce.number().min(0).max(10_000),
  kccRate: z.coerce.number().min(0).max(10_000),
});

// People who cannot see money (a milker) get the milk target but not the prices.
const settingsOf = (farm, user) => ({
  farmName: farm.name,
  location: farm.location,
  milkTarget: farm.milkTarget,
  standardRate: can(user.role, 'money:view') ? farm.standardRate : 0,
  kccRate: can(user.role, 'money:view') ? farm.kccRate : 0,
  ownerName: user.name,
  ownerRole: LABELS[user.role] || 'Staff',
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
    const today = localDate();
    const monthFrom = dayStart(`${today.slice(0, 7)}-01`);
    const [f, milk, sales, activeCows, monthSales, yesterdaySales] = await Promise.all([
      prisma.farm.findUnique({ where: { id: req.farmId } }),
      prisma.milkEntry.findMany({ where: scoped(req, { date: day }) }),
      prisma.sale.findMany({ where: scoped(req, { date: day }) }),
      prisma.cow.count({ where: scoped(req, { status: { not: 'SOLD' } }) }),
      prisma.sale.findMany({ where: scoped(req, { date: { gte: monthFrom, lte: day } }) }),
      prisma.sale.findMany({ where: scoped(req, { date: dayStart(addDays(today, -1)) }) }),
    ]);
    const money = can(req.user.role, 'money:view');
    const paidSum = (list) => list.filter((s) => s.status === 'PAID').reduce((sum, s) => sum + s.amount, 0);
    const unpaidSum = (list) => list.filter((s) => s.status === 'PENDING').reduce((sum, s) => sum + s.amount, 0);
    const kccLitres = sales.filter((s) => s.category === 'KCC').reduce((sum, s) => sum + s.litres, 0);
    const milked = Math.round(milk.reduce((sum, m) => sum + m.litres, 0) * 10) / 10;
    const sold = Math.round(sales.reduce((sum, s) => sum + s.litres, 0) * 10) / 10;
    // Milk from cows under a treatment withdrawal period is recorded but must not be sold.
    const { holds, withheldLitres } = await withheldOn(prisma, req, today, milk);
    res.json({
      soldLitres: sold,
      remainingLitres: Math.max(0, Math.round((milked - sold) * 10) / 10),
      withheldLitres,
      saleableLitres: Math.round((milked - withheldLitres) * 10) / 10,
      cowsOnHold: holds.size,
      todayLitres: Math.round(milk.reduce((sum, m) => sum + m.litres, 0) * 10) / 10,
      // Revenue is money actually received (paid sales). Milk sold on credit is shown apart as unpaid.
      todayRevenue: money ? paidSum(sales) : 0,
      yesterdayRevenue: money ? paidSum(yesterdaySales) : 0,
      monthRevenue: money ? paidSum(monthSales) : 0,
      todayUnpaid: money ? unpaidSum(sales) : 0,
      monthUnpaid: money ? unpaidSum(monthSales) : 0,
      kccLitres,
      kccLoss: money ? Math.round(kccLitres * Math.max(0, f.standardRate - f.kccRate)) : 0,
      activeCows,
      milkTarget: f.milkTarget,
    });
  });

  activity.get('/', async (req, res) => {
    const rows = await prisma.activity.findMany({ where: scoped(req), orderBy: { createdAt: 'desc' }, take: 50 });
    // Someone who cannot see money must not read amounts in the feed either.
    const visible = can(req.user.role, 'money:view') ? rows : rows.filter((a) => !['PAYMENT', 'EXPENSE'].includes(a.type) && !/allocation recorded$/.test(a.title));
    res.json(visible.map(out.activity));
  });

  return { settings, farm, activity };
};
