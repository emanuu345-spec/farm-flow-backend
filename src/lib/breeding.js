// Where each cow is in her breeding cycle, and what is due next. Rules of thumb used by Kenyan
// dairy extension services (adjustable here in one place):
//   - a cow comes on heat about every 21 days until she conceives
//   - pregnancy check (PD) about 45-60 days after service (we remind from day 45)
//   - gestation about 283 days from the successful service
//   - dry her off about 60 days before calving
//   - aim to serve again from ~45-60 days after calving (voluntary waiting period)
const { fromDbDate, addDays, daysBetween, localDate } = require('./dates');

const CYCLE_DAYS = 21;
const PD_AFTER_SERVICE = 45;
const GESTATION_DAYS = 283;
const DRY_BEFORE_CALVING = 60;
const WAIT_AFTER_CALVING = 45;

const SERVICES = ['AI', 'NATURAL_SERVICE'];
const by = (a, b) => (a.iso < b.iso ? -1 : a.iso > b.iso ? 1 : new Date(a.createdAt) - new Date(b.createdAt));

/**
 * The cow's breeding state from her events (any order) and her herd record.
 * stage: 'open' (not served since calving), 'served' (served, not yet checked), 'pregnant', 'dry'.
 */
function breedingState(cow, events, today = localDate()) {
  const list = events.filter((e) => e.cowId === cow.id).map((e) => ({ ...e, iso: fromDbDate(e.date) })).sort(by);
  const last = (pred, after = '0000-00-00') => [...list].reverse().find((e) => pred(e) && e.iso >= after) || null;

  const calvingEvent = last((e) => e.kind === 'CALVING');
  const herdCalving = fromDbDate(cow.lastCalving);
  const lastCalving = [calvingEvent?.iso, herdCalving].filter(Boolean).sort().pop() || null;
  const since = lastCalving || '0000-00-00';
  const lastAbortion = last((e) => e.kind === 'ABORTION', since);
  const cycleStart = lastAbortion && lastAbortion.iso > since ? lastAbortion.iso : since;

  const service = last((e) => SERVICES.includes(e.kind), cycleStart);
  const services = list.filter((e) => SERVICES.includes(e.kind) && e.iso >= cycleStart);
  const check = service ? last((e) => e.kind === 'PREGNANCY_CHECK', service.iso) : null;
  const heat = last((e) => e.kind === 'HEAT', cycleStart);
  const dryOff = last((e) => e.kind === 'DRY_OFF', cycleStart);

  const confirmed = check?.result === 'positive';
  const failed = check?.result === 'negative';
  let stage = 'open';
  if (service && !failed) stage = confirmed ? 'pregnant' : 'served';
  if (stage === 'pregnant' && dryOff) stage = 'dry';
  // A cow marked pregnant/dry in the herd without breeding records: trust the herd record.
  if (stage === 'open' && !service && (cow.status === 'PREGNANT' || cow.status === 'DRY')) stage = cow.status === 'DRY' ? 'dry' : 'pregnant';

  const out = {
    cowId: cow.id, stage, lastCalving, lastHeat: heat?.iso || null, lastService: service && !failed ? service.iso : null,
    bull: service && !failed ? service.bull || null : null, servicesThisCycle: services.length,
    nextHeat: null, pregnancyCheckDue: null, expectedCalving: null, dryOffDue: null, readyToServeFrom: null,
    daysInMilk: lastCalving && stage !== 'dry' && cow.status !== 'DRY' ? daysBetween(lastCalving, today) : null,
    daysOpen: null, daysPregnant: null,
  };

  if (stage === 'open') {
    // Watch for the next heat: 21 days after the last heat (or after a failed service / negative check).
    const base = [heat?.iso, failed ? service?.iso : null].filter(Boolean).sort().pop();
    if (base) {
      let next = addDays(base, CYCLE_DAYS);
      while (next < addDays(today, -3)) next = addDays(next, CYCLE_DAYS); // roll forward to the coming one
      out.nextHeat = next;
    }
    if (lastCalving) out.readyToServeFrom = addDays(lastCalving, WAIT_AFTER_CALVING);
    if (lastCalving) out.daysOpen = daysBetween(lastCalving, today);
  }
  if (stage === 'served') {
    // If she comes back on heat ~21 days after service, it did not hold. Once that window has passed, stop showing it.
    const returnHeat = addDays(service.iso, CYCLE_DAYS);
    out.nextHeat = returnHeat >= addDays(today, -3) ? returnHeat : null;
    out.pregnancyCheckDue = addDays(service.iso, PD_AFTER_SERVICE);
    out.expectedCalving = addDays(service.iso, GESTATION_DAYS);
  }
  if (stage === 'pregnant' || stage === 'dry') {
    const conceived = service?.iso || null;
    if (conceived) {
      out.expectedCalving = addDays(conceived, GESTATION_DAYS);
      out.daysPregnant = daysBetween(conceived, today);
      if (lastCalving) out.daysOpen = daysBetween(lastCalving, conceived);
      if (stage === 'pregnant') out.dryOffDue = addDays(out.expectedCalving, -DRY_BEFORE_CALVING);
    }
  }
  return out;
}

// Reminder rows between `from` and `to` (inclusive). Late items that still need doing are included
// as overdue when the window starts today or earlier.
function breedingReminders(cows, events, from, to, today = localDate()) {
  const rows = [];
  for (const cow of cows) {
    if (cow.status === 'SOLD') continue;
    const s = breedingState(cow, events, today);
    const add = (date, kind, title, keepWhenLate) => {
      if (!date) return;
      const late = date < today;
      if (late && !(keepWhenLate && from <= today)) return;
      if (!late && (date < from || date > to)) return;
      rows.push({ date, kind, title, cowId: cow.id, cowName: cow.name, cowTag: cow.tag, overdue: late, daysLate: late ? daysBetween(date, today) : 0 });
    };
    add(s.nextHeat, 'heat', s.stage === 'served' ? 'Watch for return to heat (service may not have held)' : 'Expected on heat: serve within 12 hours of standing heat', false);
    if (s.stage === 'served') add(s.pregnancyCheckDue, 'pregnancy_check', 'Pregnancy check (PD) due', true);
    if (s.stage === 'pregnant') add(s.dryOffDue, 'dry_off', 'Dry off: stop milking, ~60 days to calving', true);
    if (s.stage === 'pregnant' || s.stage === 'dry') {
      if (s.expectedCalving && s.expectedCalving >= addDays(today, -30)) add(s.expectedCalving, 'calving', 'Expected calving: watch her closely', true);
    }
    if (s.stage === 'open' && s.readyToServeFrom && !s.lastHeat) add(s.readyToServeFrom, 'serve', 'Ready to serve again: watch for heat', false);
  }
  return rows;
}

module.exports = { breedingState, breedingReminders, CYCLE_DAYS, PD_AFTER_SERVICE, GESTATION_DAYS, DRY_BEFORE_CALVING, WAIT_AFTER_CALVING };
