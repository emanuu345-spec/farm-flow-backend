const express = require('express');
const { scoped, withFarm } = require('../lib/tenant');
const { z, text, IsoDate, up, low, dbDate } = require('../lib/validate');
const { localDate, fromDbDate, addDays } = require('../lib/dates');
const { can } = require('../lib/permissions');
const { logActivity } = require('../lib/activity');
const { holdsOn, meatHoldsOn, recentEvents, dueList } = require('../lib/health');

// Mounted at /api/health behind farmAuth + gate('health').
//   GET    /            all events (?cowId= for one cow), newest first
//   GET    /status      cows whose milk is on hold today, meat holds, due vaccinations/deworming, saleable milk
//   POST   /            record an event (optionally also as a veterinary expense)
//   PATCH  /:id  DELETE /:id
// People who cannot see money (a milker) get events without the cost.
const KINDS = ['treatment', 'vaccination', 'deworming', 'vet_visit', 'illness', 'other'];

const Body = z.object({
  cowId: text(80).min(1),
  date: IsoDate,
  kind: z.enum(KINDS),
  condition: text(120).optional(),
  drug: text(120).optional(),
  dose: text(80).optional(),
  vet: text(120).optional(),
  cost: z.number().int().min(0).max(10_000_000).default(0),
  milkWithdrawalDays: z.number().int().min(0).max(120).default(0),
  meatWithdrawalDays: z.number().int().min(0).max(365).default(0),
  nextDue: z.union([IsoDate, z.literal('')]).optional(),
  notes: text(500).optional(),
  recordExpense: z.boolean().optional(),
});

module.exports = function healthRoutes({ prisma }) {
  const router = express.Router();

  const eventOut = (e, cow, money) => ({
    id: e.id, cowId: e.cowId, cowName: cow?.name ?? '', cowTag: cow?.tag ?? '', date: fromDbDate(e.date), kind: low(e.kind),
    condition: e.condition ?? null, drug: e.drug ?? null, dose: e.dose ?? null, vet: e.vet ?? null,
    cost: money ? e.cost : null, milkWithdrawalDays: e.milkWithdrawalDays, meatWithdrawalDays: e.meatWithdrawalDays,
    milkClearOn: e.milkWithdrawalDays ? addDays(fromDbDate(e.date), e.milkWithdrawalDays) : null,
    meatClearOn: e.meatWithdrawalDays ? addDays(fromDbDate(e.date), e.meatWithdrawalDays) : null,
    nextDue: fromDbDate(e.nextDue) ?? null, expenseId: e.expenseId ?? null, notes: e.notes ?? null,
  });

  const cowsById = async (req) => new Map((await prisma.cow.findMany({ where: scoped(req) })).map((c) => [c.id, c]));

  router.get('/', async (req, res) => {
    const { cowId } = z.object({ cowId: text(80).optional() }).parse(req.query);
    const [events, cows] = await Promise.all([
      prisma.healthEvent.findMany({ where: scoped(req, cowId ? { cowId } : {}), orderBy: { date: 'desc' } }),
      cowsById(req),
    ]);
    const money = can(req.user.role, 'money:view');
    res.json(events.map((e) => eventOut(e, cows.get(e.cowId), money)));
  });

  router.get('/status', async (req, res) => {
    const today = localDate();
    const [recent, all, cows, milk] = await Promise.all([
      recentEvents(prisma, req, today),
      prisma.healthEvent.findMany({ where: scoped(req, { nextDue: { not: null } }) }),
      cowsById(req),
      prisma.milkEntry.findMany({ where: scoped(req, { date: dbDate(today) }) }),
    ]);
    const holds = holdsOn(recent, today);
    const meat = meatHoldsOn(recent, today);
    const milked = milk.reduce((s, m) => s + m.litres, 0);
    const withheld = milk.filter((m) => holds.has(m.cowId)).reduce((s, m) => s + m.litres, 0);
    const cowInfo = (id) => ({ cowId: id, cowName: cows.get(id)?.name ?? '', cowTag: cows.get(id)?.tag ?? '' });
    res.json({
      date: today,
      milkOnHold: [...holds.entries()].map(([id, h]) => ({ ...cowInfo(id), ...h, litresToday: Math.round(milk.filter((m) => m.cowId === id).reduce((s, m) => s + m.litres, 0) * 10) / 10 })),
      meatOnHold: [...meat.entries()].map(([id, clearOn]) => ({ ...cowInfo(id), clearOn })),
      due: dueList(all.filter((e) => cows.has(e.cowId) && cows.get(e.cowId).status !== 'SOLD'), today).map((d) => ({ ...cowInfo(d.cowId), ...d })),
      milkedToday: Math.round(milked * 10) / 10,
      withheldToday: Math.round(withheld * 10) / 10,
      saleableToday: Math.round((milked - withheld) * 10) / 10,
    });
  });

  async function saveExpense(req, input, cow) {
    if (!input.recordExpense || !input.cost || !can(req.user.role, 'expenses:write')) return null;
    const expense = await prisma.expense.create({
      data: withFarm(req, {
        date: dbDate(input.date), category: 'VETERINARY', supplier: input.vet || 'Vet', amount: input.cost, paymentStatus: 'PAID',
        description: [input.kind.replace('_', ' '), input.condition, input.drug, `for ${cow.name}`].filter(Boolean).join(' · ').slice(0, 300),
      }),
    });
    return expense.id;
  }

  router.post('/', async (req, res) => {
    const input = Body.parse(req.body);
    const cow = await prisma.cow.findFirst({ where: scoped(req, { id: input.cowId }) });
    if (!cow) return res.status(400).json({ error: 'Choose a cow from the herd' });
    const expenseId = await saveExpense(req, input, cow);
    const created = await prisma.healthEvent.create({
      data: withFarm(req, {
        cowId: cow.id, date: dbDate(input.date), kind: up(input.kind), condition: input.condition || null, drug: input.drug || null,
        dose: input.dose || null, vet: input.vet || null, cost: input.cost, milkWithdrawalDays: input.milkWithdrawalDays,
        meatWithdrawalDays: input.meatWithdrawalDays, nextDue: input.nextDue ? dbDate(input.nextDue) : null, expenseId, notes: input.notes || null,
      }),
    });
    const hold = input.milkWithdrawalDays ? ` · milk on hold until ${addDays(input.date, input.milkWithdrawalDays)}` : '';
    await logActivity(prisma, req, { type: 'herd', title: `${cow.name}: ${input.kind.replace('_', ' ')} recorded`, detail: `${[input.condition, input.drug].filter(Boolean).join(' · ') || 'Health record'}${hold}` });
    res.status(201).json(eventOut(created, cow, can(req.user.role, 'money:view')));
  });

  router.patch('/:id', async (req, res) => {
    const input = Body.omit({ recordExpense: true, cowId: true }).partial().parse(req.body);
    const existing = await prisma.healthEvent.findFirst({ where: scoped(req, { id: req.params.id }) });
    if (!existing) return res.status(404).json({ error: 'Health record not found' });
    const data = {};
    for (const [k, v] of Object.entries(input)) {
      if (v === undefined || !Object.prototype.hasOwnProperty.call(req.body, k)) continue;
      if (k === 'date') data.date = dbDate(v);
      else if (k === 'nextDue') data.nextDue = v ? dbDate(v) : null;
      else if (k === 'kind') data.kind = up(v);
      else if (k === 'cost' && !can(req.user.role, 'money:view')) continue;
      else data[k] = typeof v === 'string' ? v || null : v;
    }
    await prisma.healthEvent.updateMany({ where: scoped(req, { id: existing.id }), data });
    const [updated, cow] = await Promise.all([prisma.healthEvent.findFirst({ where: scoped(req, { id: existing.id }) }), prisma.cow.findFirst({ where: scoped(req, { id: existing.cowId }) })]);
    res.json(eventOut(updated, cow, can(req.user.role, 'money:view')));
  });

  router.delete('/:id', async (req, res) => {
    const { count } = await prisma.healthEvent.deleteMany({ where: scoped(req, { id: req.params.id }) });
    if (!count) return res.status(404).json({ error: 'Health record not found' });
    res.status(204).end();
  });

  return router;
};

