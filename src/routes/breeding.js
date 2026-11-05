const express = require('express');
const { scoped, withFarm } = require('../lib/tenant');
const { z, text, IsoDate, up, low, dbDate } = require('../lib/validate');
const { localDate, fromDbDate, addDays, dayStart } = require('../lib/dates');
const { can } = require('../lib/permissions');
const { logActivity } = require('../lib/activity');
const { breedingState, breedingReminders } = require('../lib/breeding');
const { dueList } = require('../lib/health');

// Breeding is part of the herd record: mounted behind farmAuth + gate('herd').
//   GET    /api/breeding            events (?cowId=), newest first
//   GET    /api/breeding/herd       every cow's stage and due dates
//   POST   /api/breeding            record heat / AI / bull service / pregnancy check / calving / abortion / drying off
//   PATCH  /api/breeding/:id  DELETE /api/breeding/:id
//   GET    /api/reminders?from&to   breeding due dates + health due dates (if the role can see health), by day
const KINDS = ['heat', 'ai', 'natural_service', 'pregnancy_check', 'calving', 'abortion', 'dry_off'];
const LABEL = { heat: 'heat seen', ai: 'AI service', natural_service: 'bull service', pregnancy_check: 'pregnancy check', calving: 'calving', abortion: 'abortion', dry_off: 'dried off' };

const Body = z.object({
  cowId: text(80).min(1),
  date: IsoDate,
  kind: z.enum(KINDS),
  bull: text(120).optional(),
  technician: text(120).optional(),
  cost: z.number().int().min(0).max(1_000_000).default(0),
  result: z.enum(['positive', 'negative']).optional(),
  calfSex: z.enum(['female', 'male', 'twins']).optional(),
  calfTag: text(40).optional(),
  calfName: text(80).optional(),
  notes: text(500).optional(),
});

const eventOut = (e, cow, money) => ({
  id: e.id, cowId: e.cowId, cowName: cow?.name ?? '', cowTag: cow?.tag ?? '', date: fromDbDate(e.date), kind: low(e.kind),
  bull: e.bull ?? null, technician: e.technician ?? null, cost: money ? e.cost : null, result: e.result ?? null,
  calfSex: e.calfSex ?? null, calfCowId: e.calfCowId ?? null, notes: e.notes ?? null,
});

function breedingRoutes({ prisma }) {
  const router = express.Router();
  const cowsById = async (req) => new Map((await prisma.cow.findMany({ where: scoped(req) })).map((c) => [c.id, c]));

  router.get('/', async (req, res) => {
    const { cowId } = z.object({ cowId: text(80).optional() }).parse(req.query);
    const [events, cows] = await Promise.all([prisma.breedingEvent.findMany({ where: scoped(req, cowId ? { cowId } : {}), orderBy: { date: 'desc' } }), cowsById(req)]);
    const money = can(req.user.role, 'money:view');
    res.json(events.map((e) => eventOut(e, cows.get(e.cowId), money)));
  });

  router.get('/herd', async (req, res) => {
    const [events, cows] = await Promise.all([prisma.breedingEvent.findMany({ where: scoped(req) }), prisma.cow.findMany({ where: scoped(req) })]);
    const today = localDate();
    const order = { pregnant: 0, dry: 1, served: 2, open: 3 };
    res.json(cows
      .filter((c) => c.status !== 'SOLD' && c.type !== 'CALF')
      .map((c) => ({ cowName: c.name, cowTag: c.tag, cowType: low(c.type), cowStatus: low(c.status), ...breedingState(c, events, today) }))
      .sort((a, b) => order[a.stage] - order[b.stage] || (a.expectedCalving || a.nextHeat || '9').localeCompare(b.expectedCalving || b.nextHeat || '9')));
  });

  router.post('/', async (req, res) => {
    const input = Body.parse(req.body);
    const cow = await prisma.cow.findFirst({ where: scoped(req, { id: input.cowId }) });
    if (!cow) return res.status(400).json({ error: 'Choose a cow from the herd' });
    if (input.kind === 'pregnancy_check' && !input.result) return res.status(400).json({ error: 'Was she pregnant? Choose positive or negative.' });
    if (input.calfTag && input.kind !== 'calving') return res.status(400).json({ error: 'A calf tag goes with a calving' });

    // Calving with a tag: add the calf to the herd too (a tag already used is refused before anything is saved).
    let calfCowId = null;
    if (input.kind === 'calving' && input.calfTag) {
      if (await prisma.cow.findFirst({ where: scoped(req, { tag: input.calfTag }) })) return res.status(409).json({ error: `Tag ${input.calfTag} is already used in your herd` });
      const calf = await prisma.cow.create({ data: withFarm(req, { tag: input.calfTag, name: input.calfName || input.calfTag, type: 'CALF', status: 'ACTIVE', dailyAverage: 0, lastCalving: null, notes: `Born ${input.date} to ${cow.name}${input.bull ? ` · sire ${input.bull}` : ''}` }) });
      calfCowId = calf.id;
    }

    const created = await prisma.breedingEvent.create({
      data: withFarm(req, {
        cowId: cow.id, date: dbDate(input.date), kind: up(input.kind), bull: input.bull || null, technician: input.technician || null,
        cost: input.cost, result: input.kind === 'pregnancy_check' ? input.result : null, calfSex: input.kind === 'calving' ? input.calfSex || null : null,
        calfCowId, notes: input.notes || null,
      }),
    });

    // Keep the herd record in step: pregnant after a positive check, milking after calving, dry when dried off.
    const cowData = {};
    if (input.kind === 'pregnancy_check') cowData.status = input.result === 'positive' ? 'PREGNANT' : cow.status === 'PREGNANT' ? 'ACTIVE' : cow.status;
    if (input.kind === 'calving') {
      cowData.status = 'ACTIVE';
      if (!cow.lastCalving || fromDbDate(cow.lastCalving) < input.date) cowData.lastCalving = dbDate(input.date);
      if (cow.type !== 'MILKING') cowData.type = 'MILKING';
    }
    if (input.kind === 'dry_off') cowData.status = 'DRY';
    if (input.kind === 'abortion') cowData.status = 'ACTIVE';
    if (Object.keys(cowData).length) await prisma.cow.updateMany({ where: scoped(req, { id: cow.id }), data: cowData });

    const extra = input.kind === 'pregnancy_check' ? ` · ${input.result}` : input.bull ? ` · ${input.bull}` : '';
    await logActivity(prisma, req, { type: 'herd', title: `${cow.name}: ${LABEL[input.kind]}`, detail: `${input.date}${extra}${calfCowId ? ` · calf ${input.calfTag} added to herd` : ''}` });
    const events = await prisma.breedingEvent.findMany({ where: scoped(req, { cowId: cow.id }) });
    const fresh = await prisma.cow.findFirst({ where: scoped(req, { id: cow.id }) });
    res.status(201).json({ event: eventOut(created, cow, can(req.user.role, 'money:view')), state: breedingState(fresh, events) });
  });

  router.patch('/:id', async (req, res) => {
    const input = Body.omit({ cowId: true, calfTag: true, calfName: true }).partial().parse(req.body);
    const existing = await prisma.breedingEvent.findFirst({ where: scoped(req, { id: req.params.id }) });
    if (!existing) return res.status(404).json({ error: 'Breeding record not found' });
    const data = {};
    for (const [k, v] of Object.entries(input)) {
      if (v === undefined || !Object.prototype.hasOwnProperty.call(req.body, k)) continue;
      if (k === 'date') data.date = dbDate(v);
      else if (k === 'kind') data.kind = up(v);
      else if (k === 'cost' && !can(req.user.role, 'money:view')) continue;
      else data[k] = typeof v === 'string' ? v || null : v;
    }
    await prisma.breedingEvent.updateMany({ where: scoped(req, { id: existing.id }), data });
    const [updated, cow] = await Promise.all([prisma.breedingEvent.findFirst({ where: scoped(req, { id: existing.id }) }), prisma.cow.findFirst({ where: scoped(req, { id: existing.cowId }) })]);
    res.json(eventOut(updated, cow, can(req.user.role, 'money:view')));
  });

  router.delete('/:id', async (req, res) => {
    const { count } = await prisma.breedingEvent.deleteMany({ where: scoped(req, { id: req.params.id }) });
    if (!count) return res.status(404).json({ error: 'Breeding record not found' });
    res.status(204).end();
  });

  return router;
}

const HEALTH_TITLE = { vaccination: 'Vaccination due', deworming: 'Deworming due', treatment: 'Treatment follow-up', vet_visit: 'Vet check due', illness: 'Illness follow-up', other: 'Health check due' };

function reminderRoutes({ prisma }) {
  const router = express.Router();
  router.get('/', async (req, res) => {
    const today = localDate();
    const q = z.object({ from: IsoDate.optional(), to: IsoDate.optional() }).parse(req.query);
    const from = q.from || today;
    const to = q.to && q.to >= from ? q.to : addDays(from, 6);
    if (to > addDays(from, 62)) return res.status(400).json({ error: 'Ask for at most two months at a time' });
    const [cows, events] = await Promise.all([prisma.cow.findMany({ where: scoped(req) }), prisma.breedingEvent.findMany({ where: scoped(req) })]);
    const rows = breedingReminders(cows, events, from, to, today);
    if (can(req.user.role, 'health:view')) {
      const health = await prisma.healthEvent.findMany({ where: scoped(req, { nextDue: { not: null } }) });
      const names = new Map(cows.map((c) => [c.id, c]));
      const ahead = Math.max(0, Math.round((dayStart(to) - dayStart(today)) / 86_400_000));
      for (const d of dueList(health.filter((e) => names.get(e.cowId)?.status !== 'SOLD'), today, ahead)) {
        if (!d.overdue && d.due < from) continue;
        if (d.overdue && from > today) continue;
        const cow = names.get(d.cowId);
        rows.push({ date: d.due, kind: 'health', title: `${HEALTH_TITLE[d.kind] || 'Health check due'}${d.drug ? ` (${d.drug})` : ''}`, cowId: d.cowId, cowName: cow?.name ?? '', cowTag: cow?.tag ?? '', overdue: d.overdue, daysLate: d.overdue ? -d.daysLeft : 0 });
      }
    }
    rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.cowName.localeCompare(b.cowName)));
    res.json({ from, to, today, items: rows });
  });
  return router;
}

module.exports = { breedingRoutes, reminderRoutes };
