const express = require('express');
const rateLimit = require('express-rate-limit');
const crypto = require('node:crypto');
const disposableDomains = require('disposable-email-domains');
const { hashPassword, validatePassword } = require('../lib/passwords');
const { signFarmToken } = require('../lib/tokens');
const { byAdmin, record } = require('../lib/audit');
const { z, text } = require('../lib/validate');

// You onboard a farmer while public sign-up is closed.
//
//   You (behind adminAuth), mounted at /api/platform/owner-invites:
//     POST   /       { farmName, label?, phone? }  -> single-use link + WhatsApp URL (shown once)
//     GET    /       list invites (never the token)
//     DELETE /:id    revoke an unused invite
//
//   The farmer (public), mounted at /api/owner-join:
//     GET  /:token   { farmName }
//     POST /:token   { name, email, password } -> creates the farm, its OWNER and a trial
//                    subscription in ONE transaction, and signs them in
//
// Nothing exists until the farmer accepts. The link works once, expires, and only its hash is stored.

const DISPOSABLE = new Set(disposableDomains);
const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');
const statusOf = (i) => (i.usedAt ? 'used' : i.revokedAt ? 'revoked' : new Date(i.expiresAt) < new Date() ? 'expired' : 'pending');
const frontendOrigin = () => (process.env.FRONTEND_URL || 'http://localhost:5173').split(',')[0].trim().replace(/\/+$/, '');
const INVALID = 'This invite is not valid any more. Ask Farm Flow for a new link.';
const email = z.string().trim().toLowerCase().email().max(120);

function waNumber(phone) {
  const d = String(phone).replace(/[\s-]/g, '');
  if (/^0[17]\d{8}$/.test(d)) return `254${d.slice(1)}`;
  if (/^\+?254[17]\d{8}$/.test(d)) return d.replace('+', '');
  return null;
}

function adminRoutes({ prisma }) {
  const router = express.Router();

  router.post('/', async (req, res) => {
    const body = z.object({ farmName: text(80).min(1), label: text(60).optional(), phone: text(20).optional() }).parse(req.body);
    const number = body.phone ? waNumber(body.phone) : null;
    if (body.phone && !number) return res.status(400).json({ error: 'Enter a valid Kenyan number e.g. 0712345678' });

    const token = crypto.randomBytes(32).toString('base64url');
    const days = Number(process.env.OWNER_INVITE_DAYS || 7);
    const invite = await prisma.ownerInvite.create({
      data: { farmName: body.farmName, label: body.label || null, tokenHash: hashToken(token), createdByAdminId: req.admin.id, expiresAt: new Date(Date.now() + days * 86_400_000) },
    });
    await byAdmin(prisma, req, { farmId: null, action: 'owner_invite.created', detail: { inviteId: invite.id, farmName: body.farmName } });
    const link = `${frontendOrigin()}/start/${token}`;
    const message = `${body.label ? `Hi ${body.label}, ` : ''}you have been invited to set up ${body.farmName} on Farm Flow. Open this link to create your account: ${link} (it works once and expires in ${days} days)`;
    res.status(201).json({ id: invite.id, farmName: invite.farmName, expiresAt: invite.expiresAt, link, message, whatsappUrl: `https://wa.me/${number || ''}?text=${encodeURIComponent(message)}` });
  });

  router.get('/', async (_req, res) => {
    const rows = await prisma.ownerInvite.findMany({ orderBy: { createdAt: 'desc' }, take: 200 });
    res.json(rows.map((i) => ({ id: i.id, farmName: i.farmName, label: i.label, status: statusOf(i), expiresAt: i.expiresAt, usedAt: i.usedAt, createdAt: i.createdAt })));
  });

  router.delete('/:id', async (req, res) => {
    const { count } = await prisma.ownerInvite.updateMany({ where: { id: req.params.id, usedAt: null, revokedAt: null }, data: { revokedAt: new Date() } });
    if (!count) return res.status(404).json({ error: 'Invite not found, or already used' });
    await byAdmin(prisma, req, { farmId: null, action: 'owner_invite.revoked', detail: { inviteId: req.params.id } });
    res.status(204).end();
  });

  return router;
}

function publicRoutes({ prisma, joinLimit = 20 }) {
  const router = express.Router();
  const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: joinLimit, standardHeaders: false, legacyHeaders: false, message: { error: 'Too many attempts. Try again later.' } });
  const Accept = z.object({ name: text(80).min(1), email, password: z.string().min(1).max(200) });

  const find = async (token) => {
    if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
    const invite = await prisma.ownerInvite.findUnique({ where: { tokenHash: hashToken(token) } });
    return invite && statusOf(invite) === 'pending' ? invite : null;
  };

  router.get('/:token', limiter, async (req, res) => {
    const invite = await find(req.params.token);
    if (!invite) return res.status(404).json({ error: INVALID });
    res.json({ farmName: invite.farmName, label: invite.label, expiresAt: invite.expiresAt });
  });

  router.post('/:token', limiter, async (req, res) => {
    const input = Accept.parse(req.body);
    const problems = validatePassword(input.password);
    if (problems.length) return res.status(400).json({ error: problems.join('. ') });
    const parts = input.email.split('@')[1].split('.');
    if (parts.some((_, i) => DISPOSABLE.has(parts.slice(i).join('.')))) return res.status(400).json({ error: 'Use a permanent email address, not a temporary one.' });
    const invite = await find(req.params.token);
    if (!invite) return res.status(404).json({ error: INVALID });

    const passwordHash = await hashPassword(input.password);
    const trialDays = Number(process.env.TRIAL_DAYS || 14);
    let owner;
    try {
      owner = await prisma.$transaction(async (tx) => {
        const claimed = await tx.ownerInvite.updateMany({ where: { id: invite.id, usedAt: null, revokedAt: null, expiresAt: { gte: new Date() } }, data: { usedAt: new Date() } });
        if (claimed.count !== 1) return null;
        const farm = await tx.farm.create({ data: { name: invite.farmName } });
        await tx.subscription.create({ data: { farmId: farm.id, plan: 'TRIAL', status: 'TRIALING', trialEndsAt: new Date(Date.now() + trialDays * 86_400_000) } });
        const created = await tx.user.create({ data: { farmId: farm.id, role: 'OWNER', name: input.name, login: input.email, email: input.email, password: passwordHash } });
        await tx.ownerInvite.update({ where: { id: invite.id }, data: { usedFarmId: farm.id } });
        await record(tx, { actorType: 'SYSTEM', actorId: 'owner-invite', farmId: farm.id, action: 'farm.registered', detail: { inviteId: invite.id }, ip: req.ip });
        return created;
      });
    } catch (err) {
      // Taken email: the transaction rolled back, so the invite is still unused.
      if (err && err.code === 'P2002') return res.status(409).json({ error: 'That email already has an account. Sign in instead.' });
      throw err;
    }
    if (!owner) return res.status(404).json({ error: INVALID });
    res.status(201).json({ token: signFarmToken(owner), user: { id: owner.id, name: owner.name, role: owner.role, farmId: owner.farmId } });
  });

  return router;
}

module.exports = { adminRoutes, publicRoutes };
