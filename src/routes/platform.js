const express = require('express');
const { z, text } = require('../lib/validate');
const { localDate, dayStart, addDays } = require('../lib/dates');
const { isMailConfigured } = require('../lib/mail');
const { byAdmin } = require('../lib/audit');

// Platform administration (you, the founder). Everything here sits behind adminAuth.
//
// What you can see: farm accounts, owners, subscription state, and COUNTS of usage.
// What you cannot see: a farm's cows, milk, sales, expenses, contacts or payments.
// Those need an owner-approved, time-limited, audited support grant (routes/support.js).
//
// The totals below are deliberate cross-farm COUNTS (no private rows), so they do not use scoped().

const FARM_STATUS = ['ACTIVE', 'SUSPENDED', 'DEACTIVATED'];
const PLANS = ['TRIAL', 'BASIC', 'PREMIUM'];
const SUB_STATUS = ['TRIALING', 'ACTIVE', 'EXPIRED', 'SUSPENDED'];
const DAY = 86_400_000;

const personView = (u) => ({ id: u.id, name: u.name, login: u.login, email: u.email ?? null, active: u.active, emailVerified: Boolean(u.emailVerifiedAt) });
const subscriptionView = (s) => (s ? { plan: s.plan, status: s.status, trialEndsAt: s.trialEndsAt ?? null, currentPeriodEnd: s.currentPeriodEnd ?? null } : null);

// Never serialises a password hash: fields are listed one by one.
function farmView(f) {
  const users = f.users || [];
  const owner = users.find((u) => u.role === 'OWNER');
  return {
    id: f.id, name: f.name, location: f.location, status: f.status, createdAt: f.createdAt,
    owner: owner ? personView(owner) : null,
    staffCount: users.filter((u) => u.role !== 'OWNER').length,
    subscription: subscriptionView(f.subscription),
  };
}

const farmInclude = {
  subscription: true,
  users: { select: { id: true, name: true, login: true, email: true, role: true, active: true, emailVerifiedAt: true, createdAt: true } },
};

const SubscriptionBody = z.object({
  plan: z.enum(PLANS).optional(),
  status: z.enum(SUB_STATUS).optional(),
  trialEndsAt: z.union([z.iso.datetime(), z.null()]).optional(),
  currentPeriodEnd: z.union([z.iso.datetime(), z.null()]).optional(),
}).refine((b) => Object.keys(b).length > 0, 'Nothing to change');

module.exports = function platformRoutes({ prisma }) {
  const router = express.Router();

  router.get('/overview', async (_req, res) => {
    const now = new Date();
    const in7 = new Date(now.getTime() + 7 * DAY);
    const since = (days) => ({ gte: new Date(now.getTime() - days * DAY) });
    const monthStart = dayStart(addDays(localDate(), -30));
    const count = (model, where) => prisma[model].count({ where });

    const [
      farms, active, suspended, deactivated, new7, new30, owners, staff,
      cows, milk30, sales, payments, activity7, trialsEnding, ...subs
    ] = await Promise.all([
      count('farm'), count('farm', { status: 'ACTIVE' }), count('farm', { status: 'SUSPENDED' }), count('farm', { status: 'DEACTIVATED' }),
      count('farm', { createdAt: since(7) }), count('farm', { createdAt: since(30) }),
      count('user', { role: 'OWNER' }), count('user', { role: { not: 'OWNER' } }),
      count('cow'), count('milkEntry', { date: { gte: monthStart } }), count('sale'), count('mpesaPayment'), count('activity', { createdAt: since(7) }),
      count('subscription', { status: 'TRIALING', trialEndsAt: { gte: now, lte: in7 } }),
      ...SUB_STATUS.map((status) => count('subscription', { status })),
      ...PLANS.map((plan) => count('subscription', { plan })),
    ]);
    res.json({
      farms: { total: farms, active, suspended, deactivated, new7Days: new7, new30Days: new30 },
      people: { owners, staff },
      subscriptions: {
        byStatus: Object.fromEntries(SUB_STATUS.map((s, i) => [s, subs[i]])),
        byPlan: Object.fromEntries(PLANS.map((p, i) => [p, subs[SUB_STATUS.length + i]])),
        trialsEndingWithin7Days: trialsEnding,
      },
      usage: { cows, milkEntriesLast30Days: milk30, sales, payments, activityLast7Days: activity7 },
    });
  });

  router.get('/farms', async (req, res) => {
    const query = z.object({
      status: z.enum(FARM_STATUS).optional(),
      q: text(80).optional(),
      page: z.coerce.number().int().min(1).max(10_000).default(1),
      pageSize: z.coerce.number().int().min(1).max(100).default(25),
    }).parse(req.query);
    const where = { ...(query.status ? { status: query.status } : {}), ...(query.q ? { name: { contains: query.q, mode: 'insensitive' } } : {}) };
    const [total, farms] = await Promise.all([
      prisma.farm.count({ where }),
      prisma.farm.findMany({ where, include: farmInclude, orderBy: { createdAt: 'desc' }, skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
    ]);
    res.json({ total, page: query.page, pageSize: query.pageSize, farms: farms.map(farmView) });
  });

  router.get('/farms/:id', async (req, res) => {
    const farm = await prisma.farm.findUnique({ where: { id: req.params.id }, include: farmInclude });
    if (!farm) return res.status(404).json({ error: 'Farm not found' });
    const where = { farmId: farm.id };
    const [cows, milk30, sales, expenses, suppliers, payments, till, audit] = await Promise.all([
      prisma.cow.count({ where }),
      prisma.milkEntry.count({ where: { ...where, date: { gte: dayStart(addDays(localDate(), -30)) } } }),
      prisma.sale.count({ where }), prisma.expense.count({ where }), prisma.supplier.count({ where }), prisma.mpesaPayment.count({ where }),
      prisma.tillConfig.findFirst({ where }),
      prisma.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, take: 20 }),
    ]);
    res.json({
      ...farmView(farm),
      people: (farm.users || []).map((u) => ({ ...personView(u), role: u.role.toLowerCase(), createdAt: u.createdAt })),
      // Counts only. The records themselves need a support grant.
      usage: { cows, milkEntriesLast30Days: milk30, sales, expenses, suppliers, payments },
      till: { configured: Boolean(till), active: till?.active ?? false, shortcode: till?.shortcode ?? null },
      recentAudit: audit.map((a) => ({ id: a.id, action: a.action, actorType: a.actorType, createdAt: a.createdAt })),
    });
  });

  router.patch('/farms/:id/status', async (req, res) => {
    const { status, reason } = z.object({ status: z.enum(FARM_STATUS), reason: text(300).optional() }).parse(req.body);
    const farm = await prisma.farm.findUnique({ where: { id: req.params.id } });
    if (!farm) return res.status(404).json({ error: 'Farm not found' });
    if (farm.status === status) return res.status(409).json({ error: `Farm is already ${status.toLowerCase()}` });
    await prisma.farm.update({ where: { id: farm.id }, data: { status } });
    await byAdmin(prisma, req, { farmId: farm.id, action: 'farm.status_changed', detail: { from: farm.status, to: status, reason: reason || null } });
    res.json({ id: farm.id, status });
  });

  router.patch('/farms/:id/subscription', async (req, res) => {
    const body = SubscriptionBody.parse(req.body);
    const farm = await prisma.farm.findUnique({ where: { id: req.params.id } });
    if (!farm) return res.status(404).json({ error: 'Farm not found' });
    const data = { ...body };
    if ('trialEndsAt' in data) data.trialEndsAt = data.trialEndsAt ? new Date(data.trialEndsAt) : null;
    if ('currentPeriodEnd' in data) data.currentPeriodEnd = data.currentPeriodEnd ? new Date(data.currentPeriodEnd) : null;

    const existing = await prisma.subscription.findFirst({ where: { farmId: farm.id } });
    const saved = existing
      ? await prisma.subscription.update({ where: { farmId: farm.id }, data })
      : await prisma.subscription.create({ data: { farmId: farm.id, ...data } });
    await byAdmin(prisma, req, { farmId: farm.id, action: 'subscription.changed', detail: { before: subscriptionView(existing), after: subscriptionView(saved) } });
    res.json(subscriptionView(saved));
  });

  router.get('/owners', async (_req, res) => {
    const owners = await prisma.user.findMany({ where: { role: 'OWNER' }, include: { farm: true }, orderBy: { createdAt: 'desc' }, take: 500 });
    res.json(owners.map((u) => ({ ...personView(u), createdAt: u.createdAt, farm: { id: u.farm.id, name: u.farm.name, status: u.farm.status } })));
  });

  // Switch one farm account on or off (for example a stolen phone). Audited.
  router.patch('/users/:id', async (req, res) => {
    const { active } = z.object({ active: z.boolean() }).parse(req.body);
    const user = await prisma.user.findUnique({ where: { id: req.params.id } });
    if (!user) return res.status(404).json({ error: 'User not found' });
    await prisma.user.update({ where: { id: user.id }, data: { active } });
    await byAdmin(prisma, req, { farmId: user.farmId, action: active ? 'user.enabled' : 'user.disabled', detail: { userId: user.id, role: user.role } });
    res.status(204).end();
  });

  router.get('/audit', async (req, res) => {
    const { farmId, action } = z.object({ farmId: text(60).optional(), action: text(60).optional() }).parse(req.query);
    const rows = await prisma.auditLog.findMany({ where: { ...(farmId ? { farmId } : {}), ...(action ? { action } : {}) }, orderBy: { createdAt: 'desc' }, take: 100 });
    res.json(rows.map((a) => ({ id: a.id, actorType: a.actorType, actorId: a.actorId, farmId: a.farmId, action: a.action, detail: a.detail, createdAt: a.createdAt })));
  });

  // Read-only view of how the platform is configured. Shows on/off, never secret values.
  router.get('/config', (_req, res) => {
    res.json({
      signupOpen: process.env.SIGNUP_OPEN === 'true',
      trialDays: Number(process.env.TRIAL_DAYS || 14),
      inviteHours: Number(process.env.INVITE_HOURS || 48),
      emailConfigured: isMailConfigured(),
      apiPublicUrlSet: Boolean(process.env.API_PUBLIC_URL),
    });
  });

  router.get('/health', async (_req, res) => {
    const started = Date.now();
    let database = 'ok';
    try {
      await prisma.farm.count();
    } catch {
      database = 'down';
    }
    res.status(database === 'ok' ? 200 : 503).json({ status: database === 'ok' ? 'ok' : 'degraded', database, databaseMs: Date.now() - started, emailConfigured: isMailConfigured(), uptimeSeconds: Math.round(process.uptime()), time: new Date().toISOString() });
  });

  return router;
};
