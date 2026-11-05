// Milk withdrawal and health reminders.
//
// After many treatments (antibiotics for mastitis, some dewormers) the cow's milk must not be sold
// for the number of days on the drug label. A cow is "on hold" on day D when a health event with
// milkWithdrawalDays N has date <= D < date + N. Her milk that day is withheld: recorded, but not saleable.
const { scoped } = require('./tenant');
const { dayStart, fromDbDate, addDays, localDate, daysBetween } = require('./dates');

const LONGEST_WITHDRAWAL = 120; // days; nothing on a label is longer, so older events can be ignored

// cowId -> { clearOn, drug, condition } for every cow whose milk is on hold on `iso`.
function holdsOn(events, iso) {
  const holds = new Map();
  for (const e of events) {
    if (!e.milkWithdrawalDays) continue;
    const start = fromDbDate(e.date);
    const clearOn = addDays(start, e.milkWithdrawalDays);
    if (start <= iso && iso < clearOn) {
      const prev = holds.get(e.cowId);
      if (!prev || clearOn > prev.clearOn) holds.set(e.cowId, { clearOn, drug: e.drug || null, condition: e.condition || null });
    }
  }
  return holds;
}

// Same, for meat (do not sell or slaughter the cow before clearOn).
function meatHoldsOn(events, iso) {
  const holds = new Map();
  for (const e of events) {
    if (!e.meatWithdrawalDays) continue;
    const start = fromDbDate(e.date);
    const clearOn = addDays(start, e.meatWithdrawalDays);
    if (start <= iso && iso < clearOn && (!holds.get(e.cowId) || clearOn > holds.get(e.cowId))) holds.set(e.cowId, clearOn);
  }
  return holds;
}

async function recentEvents(prisma, req, iso) {
  return prisma.healthEvent.findMany({ where: scoped(req, { date: { gte: dayStart(addDays(iso, -LONGEST_WITHDRAWAL)), lte: dayStart(iso) } }) });
}

// Milk withheld on one day: { holds, withheldLitres, byCow }.
async function withheldOn(prisma, req, iso, milkEntries) {
  const holds = holdsOn(await recentEvents(prisma, req, iso), iso);
  const entries = milkEntries || (holds.size ? await prisma.milkEntry.findMany({ where: scoped(req, { date: dayStart(iso) }) }) : []);
  const withheld = entries.filter((m) => holds.has(m.cowId)).reduce((sum, m) => sum + m.litres, 0);
  return { holds, withheldLitres: Math.round(withheld * 10) / 10 };
}

// Vaccinations, deworming and follow-ups that are due: the latest event of each kind per cow
// whose nextDue is within `aheadDays` (or already past).
function dueList(events, today = localDate(), aheadDays = 14) {
  const latest = new Map();
  for (const e of events) {
    const key = `${e.cowId}|${e.kind}`;
    const prev = latest.get(key);
    if (!prev || fromDbDate(e.date) > fromDbDate(prev.date)) latest.set(key, e);
  }
  return [...latest.values()]
    .filter((e) => e.nextDue && fromDbDate(e.nextDue) <= addDays(today, aheadDays))
    .map((e) => ({ eventId: e.id, cowId: e.cowId, kind: e.kind.toLowerCase(), due: fromDbDate(e.nextDue), overdue: fromDbDate(e.nextDue) < today, daysLeft: daysBetween(today, fromDbDate(e.nextDue)), drug: e.drug || null }))
    .sort((a, b) => (a.due < b.due ? -1 : 1));
}

module.exports = { holdsOn, meatHoldsOn, recentEvents, withheldOn, dueList, LONGEST_WITHDRAWAL };
