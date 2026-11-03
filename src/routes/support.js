const express = require('express');
const { scoped } = require('../lib/tenant');
const { byAdmin, byFarmUser } = require('../lib/audit');
const out = require('../lib/serialize');
const { z, text } = require('../lib/validate');

// Support access: how the platform admin may look at ONE farm's records.
//
//   1. Admin REQUESTS access with a reason          POST /api/platform/farms/:id/support-requests
//   2. The farm OWNER approves (or ignores/cancels) GET  /api/support-access
//                                                   POST /api/support-access/:id/approve
//                                                   DELETE /api/support-access/:id
//   3. While approved and not expired, the admin can READ (never change) that farm's records:
//                                                   GET /api/platform/farms/:id/records/:kind
//
// Access ends on its own (default 60 minutes, at most 4 hours), the owner can cancel it any time,
// and EVERY read is written to the audit log. Without an active grant the records are not reachable.

const MAX_MINUTES = 240;
const APPROVAL_WINDOW_MS = 24 * 3_600_000;

const statusOf = (g) => {
  if (g.revokedAt) return 'revoked';
  const expired = new Date(g.expiresAt) < new Date();
  if (!g.approvedAt) return expired ? 'expired' : 'pending';
  return expired ? 'expired' : 'active';
};
const grantView = (g) => ({ id: g.id, reason: g.reason, status: statusOf(g), durationMinutes: g.durationMinutes, expiresAt: g.expiresAt, approvedAt: g.approvedAt, createdAt: g.createdAt });

// What an approved admin may read, per record type. All are plain reads.
const KINDS = {
  cows: { model: 'cow', out: out.cow },
  milk: { model: 'milkEntry', out: out.milk, include: { cow: { select: { name: true } } } },
  sales: { model: 'sale', out: out.sale },
  expenses: { model: 'expense', out: out.expense },
  suppliers: { model: 'supplier', out: out.supplier },
  payments: { model: 'mpesaPayment', out: out.payment },
};

// Behind adminAuth, mounted at /api/platform.
function adminRoutes({ prisma }) {
  const router = express.Router();

  router.post('/farms/:id/support-requests', async (req, res) => {
    const body = z.object({ reason: text(300).min(5), minutes: z.number().int().min(15).max(MAX_MINUTES).default(60) }).parse(req.body);
    const farm = await prisma.farm.findUnique({ where: { id: req.params.id } });
    if (!farm) return res.status(404).json({ error: 'Farm not found' });
    const open = await prisma.supportAccessGrant.findFirst({ where: { farmId: farm.id, adminId: req.admin.id, revokedAt: null, expiresAt: { gte: new Date() } } });
    if (open) return res.status(409).json({ error: 'There is already an open request or active access for this farm.' });
    const grant = await prisma.supportAccessGrant.create({
      data: { farmId: farm.id, adminId: req.admin.id, reason: body.reason, durationMinutes: body.minutes, expiresAt: new Date(Date.now() + APPROVAL_WINDOW_MS) },
    });
    await byAdmin(prisma, req, { farmId: farm.id, action: 'support.requested', detail: { grantId: grant.id, reason: body.reason, minutes: body.minutes } });
    res.status(201).json(grantView(grant));
  });

  router.get('/farms/:id/support-requests', async (req, res) => {
    const rows = await prisma.supportAccessGrant.findMany({ where: { farmId: req.params.id }, orderBy: { createdAt: 'desc' }, take: 50 });
    res.json(rows.map(grantView));
  });

  router.get('/farms/:id/records/:kind', async (req, res) => {
    const kind = KINDS[req.params.kind];
    if (!kind) return res.status(404).json({ error: 'Unknown record type' });
    const farmId = req.params.id;
    const grant = await prisma.supportAccessGrant.findFirst({
      where: { farmId, adminId: req.admin.id, approvedAt: { not: null }, revokedAt: null, expiresAt: { gte: new Date() } },
    });
    if (!grant) return res.status(403).json({ error: 'No active support access for this farm. Ask the farm owner to approve a request.' });

    const rows = await prisma[kind.model].findMany({ where: { farmId }, orderBy: { createdAt: 'desc' }, take: 200, ...(kind.include ? { include: kind.include } : {}) });
    await byAdmin(prisma, req, { farmId, action: 'support.read', detail: { grantId: grant.id, kind: req.params.kind, rows: rows.length } });
    res.json(rows.map(kind.out));
  });

  return router;
}

// Behind farmAuth + requireOwner, mounted at /api/support-access. The farm comes from the user.
function ownerRoutes({ prisma }) {
  const router = express.Router();

  router.get('/', async (req, res) => {
    res.json((await prisma.supportAccessGrant.findMany({ where: scoped(req), orderBy: { createdAt: 'desc' }, take: 50 })).map(grantView));
  });

  router.post('/:id/approve', async (req, res) => {
    const grant = await prisma.supportAccessGrant.findFirst({ where: scoped(req, { id: req.params.id, approvedAt: null, revokedAt: null, expiresAt: { gte: new Date() } }) });
    if (!grant) return res.status(404).json({ error: 'Request not found, expired, or already handled' });
    const now = new Date();
    const { count } = await prisma.supportAccessGrant.updateMany({
      where: scoped(req, { id: grant.id, approvedAt: null, revokedAt: null }),
      data: { approvedAt: now, approvedById: req.user.id, expiresAt: new Date(now.getTime() + grant.durationMinutes * 60_000) },
    });
    if (!count) return res.status(404).json({ error: 'Request not found, expired, or already handled' });
    await byFarmUser(prisma, req, { action: 'support.approved', detail: { grantId: grant.id, minutes: grant.durationMinutes } });
    res.json(grantView(await prisma.supportAccessGrant.findFirst({ where: scoped(req, { id: grant.id }) })));
  });

  // Deny a pending request, or cancel active access immediately.
  router.delete('/:id', async (req, res) => {
    const { count } = await prisma.supportAccessGrant.updateMany({ where: scoped(req, { id: req.params.id, revokedAt: null }), data: { revokedAt: new Date() } });
    if (!count) return res.status(404).json({ error: 'Request not found' });
    await byFarmUser(prisma, req, { action: 'support.revoked', detail: { grantId: req.params.id } });
    res.status(204).end();
  });

  return router;
}

module.exports = { adminRoutes, ownerRoutes };
