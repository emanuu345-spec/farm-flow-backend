const express = require('express');
const rateLimit = require('express-rate-limit');
const crypto = require('node:crypto');
const disposableDomains = require('disposable-email-domains');
const { scoped, withFarm } = require('../lib/tenant');
const { hashPassword, validatePassword, normaliseLogin } = require('../lib/passwords');
const { signFarmToken } = require('../lib/tokens');
const { z, text } = require('../lib/validate');
const { INVITABLE_ROLES, LABELS } = require('../lib/permissions');

// Staff invites. The farm owner makes a single-use, expiring link and sends it to a worker
// (a WhatsApp button is built in). The link can only ever create a STAFF account in
// the owner's own farm.
//
//   Owner (behind farmAuth + requireOwner):
//     POST   /api/invites          create a link        -> { link, whatsappUrl, ... } (token shown ONCE)
//     GET    /api/invites          list this farm's invites (never the token)
//     DELETE /api/invites/:id      revoke an unused invite
//     GET    /api/staff            list this farm's users
//     PATCH  /api/staff/:id        { active?: boolean, role?: ROLE } turn a person off (revoke) or on, or change their role
//
//   Public (the worker, not signed in yet):
//     GET    /api/join/:token      is this link valid? -> { farmName, label }
//     POST   /api/join/:token      { name, login, password } -> creates the STAFF account

const MAX_PENDING = 20;
const DISPOSABLE = new Set(disposableDomains);

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');
const statusOf = (i) => (i.usedAt ? 'used' : i.revokedAt ? 'revoked' : new Date(i.expiresAt) < new Date() ? 'expired' : 'pending');
const frontendOrigin = () => (process.env.FRONTEND_URL || 'http://localhost:5173').split(',')[0].trim().replace(/\/+$/, '');
const INVALID = 'This invite is not valid any more. Ask the farm owner for a new link.';

// 07xx / 01xx / +2547xx -> 2547xx (for wa.me)
function waNumber(phone) {
  const digits = String(phone).replace(/[\s-]/g, '');
  if (/^0[17]\d{8}$/.test(digits)) return `254${digits.slice(1)}`;
  if (/^\+?254[17]\d{8}$/.test(digits)) return digits.replace('+', '');
  return null;
}

function ownerRoutes({ prisma }) {
  const invites = express.Router();
  const staff = express.Router();

  invites.post('/', async (req, res) => {
    const body = z.object({ label: text(60).optional(), phone: text(20).optional(), role: z.enum(INVITABLE_ROLES).default('STAFF') }).parse(req.body ?? {});
    const number = body.phone ? waNumber(body.phone) : null;
    if (body.phone && !number) return res.status(400).json({ error: 'Enter a valid Kenyan number e.g. 0712345678' });

    const pending = await prisma.staffInvite.count({ where: scoped(req, { usedAt: null, revokedAt: null, expiresAt: { gte: new Date() } }) });
    if (pending >= MAX_PENDING) return res.status(400).json({ error: 'Too many unused invites. Revoke some first.' });

    const token = crypto.randomBytes(32).toString('base64url');
    const hours = Number(process.env.INVITE_HOURS || 48);
    const invite = await prisma.staffInvite.create({
      data: withFarm(req, { createdById: req.user.id, label: body.label || null, role: body.role, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + hours * 3_600_000) }),
    });
    const farm = await prisma.farm.findUnique({ where: { id: req.farmId } });
    const link = `${frontendOrigin()}/join/${token}`;
    const hello = body.label ? `Hi ${body.label}, ` : '';
    const message = `${hello}you have been invited to join ${farm.name} on Farm Flow as ${LABELS[body.role]}. Open this link to create your account: ${link} (it works once and expires in ${hours} hours)`;
    res.status(201).json({
      id: invite.id, label: invite.label, role: body.role.toLowerCase(), expiresAt: invite.expiresAt, link, message,
      whatsappUrl: `https://wa.me/${number || ''}?text=${encodeURIComponent(message)}`,
    });
  });

  invites.get('/', async (req, res) => {
    const rows = await prisma.staffInvite.findMany({ where: scoped(req), orderBy: { createdAt: 'desc' } });
    res.json(rows.map((i) => ({ id: i.id, label: i.label, role: String(i.role || 'STAFF').toLowerCase(), status: statusOf(i), expiresAt: i.expiresAt, createdAt: i.createdAt, usedAt: i.usedAt })));
  });

  invites.delete('/:id', async (req, res) => {
    const { count } = await prisma.staffInvite.updateMany({ where: scoped(req, { id: req.params.id, usedAt: null, revokedAt: null }), data: { revokedAt: new Date() } });
    if (!count) return res.status(404).json({ error: 'Invite not found, or already used' });
    res.status(204).end();
  });

  staff.get('/', async (req, res) => {
    const rows = await prisma.user.findMany({ where: scoped(req), orderBy: { createdAt: 'asc' } });
    res.json(rows.map((u) => ({ id: u.id, name: u.name, login: u.login, role: u.role.toLowerCase(), active: u.active, createdAt: u.createdAt })));
  });

  staff.patch('/:id', async (req, res) => {
    const body = z.object({ active: z.boolean().optional(), role: z.enum(INVITABLE_ROLES).optional(), name: text(80).min(1).optional() }).refine((b) => b.active !== undefined || b.role || b.name, 'Nothing to change').parse(req.body);
    // Never the owner, and never anyone in another farm: those are "not found".
    // Access changes apply on the person's very next request (farmAuth reads the database every time).
    const data = {};
    if (body.active !== undefined) data.active = body.active;
    if (body.role) data.role = body.role;
    if (body.name) data.name = body.name;
    const { count } = await prisma.user.updateMany({ where: scoped(req, { id: req.params.id, role: { not: 'OWNER' } }), data });
    if (!count) return res.status(404).json({ error: 'Staff member not found' });
    res.status(204).end();
  });

  // Removes the account for good. Revoking (active: false) is the gentler option and can be undone.
  // Milk, sales and other records they entered are farm records and stay.
  staff.delete('/:id', async (req, res) => {
    const removed = await prisma.$transaction(async (tx) => {
      const person = await tx.user.findFirst({ where: scoped(req, { id: req.params.id, role: { not: 'OWNER' } }) });
      if (!person) return false;
      await tx.passwordReset.deleteMany({ where: { userId: person.id } });
      await tx.user.deleteMany({ where: scoped(req, { id: person.id }) });
      return true;
    });
    if (!removed) return res.status(404).json({ error: 'Staff member not found' });
    res.status(204).end();
  });

  return { invites, staff };
}

function publicRoutes({ prisma, joinLimit = 20 }) {
  const router = express.Router();
  const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: joinLimit, standardHeaders: false, legacyHeaders: false, message: { error: 'Too many attempts. Try again later.' } });
  const Accept = z.object({ name: text(80).min(1), login: z.string().trim().toLowerCase().min(3).max(60).regex(/^[a-z0-9._@+-]+$/, 'Use letters, numbers and . _ - @ only'), password: z.string().min(1).max(200) });

  const find = async (token) => {
    if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
    const invite = await prisma.staffInvite.findUnique({ where: { tokenHash: hashToken(token) }, include: { farm: true } });
    return invite && statusOf(invite) === 'pending' && invite.farm.status === 'ACTIVE' ? invite : null;
  };

  router.get('/join/:token', limiter, async (req, res) => {
    const invite = await find(req.params.token);
    if (!invite) return res.status(404).json({ error: INVALID });
    res.json({ farmName: invite.farm.name, label: invite.label, role: String(invite.role || 'STAFF').toLowerCase(), roleLabel: LABELS[invite.role] || LABELS.STAFF, expiresAt: invite.expiresAt });
  });

  router.post('/join/:token', limiter, async (req, res) => {
    const input = Accept.parse(req.body);
    const login = normaliseLogin(input.login);
    const problems = validatePassword(input.password);
    if (problems.length) return res.status(400).json({ error: problems.join('. ') });
    if (login.includes('@')) {
      const parts = (login.split('@')[1] || '').split('.');
      if (parts.some((_, i) => DISPOSABLE.has(parts.slice(i).join('.')))) return res.status(400).json({ error: 'Use a permanent email address, or a username instead.' });
    }
    const invite = await find(req.params.token);
    if (!invite) return res.status(404).json({ error: INVALID });

    const passwordHash = await hashPassword(input.password);
    let user;
    try {
      user = await prisma.$transaction(async (tx) => {
        // Single use: only one request can flip usedAt from null. The farm comes from the INVITE.
        const claimed = await tx.staffInvite.updateMany({
          where: { id: invite.id, usedAt: null, revokedAt: null, expiresAt: { gte: new Date() } },
          data: { usedAt: new Date() },
        });
        if (claimed.count !== 1) return null;
        const created = await tx.user.create({
          data: { farmId: invite.farmId, role: invite.role || 'STAFF', name: input.name, login, email: login.includes('@') ? login : null, password: passwordHash },
        });
        await tx.staffInvite.update({ where: { id: invite.id }, data: { usedById: created.id } });
        return created;
      });
    } catch (err) {
      // Taken login: the transaction rolled back, so the invite is still unused.
      if (err && err.code === 'P2002') return res.status(409).json({ error: 'That login is taken. Choose another one.' });
      throw err;
    }
    if (!user) return res.status(404).json({ error: INVALID });
    res.status(201).json({ token: signFarmToken(user), user: { id: user.id, name: user.name, role: user.role, farmId: user.farmId } });
  });

  return router;
}

module.exports = { ownerRoutes, publicRoutes };
