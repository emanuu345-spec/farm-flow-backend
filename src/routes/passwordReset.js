const express = require('express');
const rateLimit = require('express-rate-limit');
const crypto = require('node:crypto');
const { scoped } = require('../lib/tenant');
const { hashPassword, validatePassword } = require('../lib/passwords');
const { signFarmToken, secret } = require('../lib/tokens');
const { resetEmail } = require('../lib/mail');
const { record } = require('../lib/audit');
const { z, text } = require('../lib/validate');

// Password reset, two ways. Either way the old password stops working at once, and every
// session that was signed in before the reset is ended.
//
//  1. Email code (anyone with an email): public
//       POST /api/auth/forgot/start   { email }                    -> emails a 6-digit code
//       POST /api/auth/forgot/verify  { email, code, password }     -> sets the new password, signs in
//     "start" always answers the same whether or not the email has an account, so it cannot be
//     used to find out who is registered. The code works once, expires in 15 minutes, is stored
//     hashed, and locks after 5 wrong guesses.
//
//  2. Owner link (a worker with no email): the owner makes a single-use link and sends it
//       POST /api/staff/:id/reset-link   (owner, in this farm only)  -> link + WhatsApp URL
//       GET  /api/reset/:token                                       -> who it is for
//       POST /api/reset/:token  { password }                         -> sets the new password, signs in

const CODE_MINUTES = 15;
const LINK_HOURS = 24;
const MAX_WRONG_CODES = 5;
const GENERIC_BAD_CODE = 'That code is not valid or has expired. Ask for a new one.';

const email = z.string().trim().toLowerCase().email().max(120);
const StartBody = z.object({ email });
const VerifyBody = z.object({ email, code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code'), password: z.string().min(1).max(200) });
const NewPasswordBody = z.object({ password: z.string().min(1).max(200) });

const codeHash = (userId, code) => crypto.createHmac('sha256', secret()).update(`reset:${userId}:${code}`).digest('hex');
const tokenHash = (token) => crypto.createHash('sha256').update(token).digest('hex');
const sameHash = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const frontendOrigin = () => (process.env.FRONTEND_URL || 'http://localhost:5173').split(',')[0].trim().replace(/\/+$/, '');
const session = (user) => ({ token: signFarmToken(user), user: { id: user.id, name: user.name, login: user.login, role: user.role, farmId: user.farmId } });
const LINK_INVALID = 'This link is not valid any more. Ask your farm owner for a new one.';

// Sets the new password and ends older sessions, all in one transaction. Returns the user,
// or null if someone else used the reset first.
async function applyReset(prisma, { reset, user, password, ip }) {
  const hash = await hashPassword(password);
  return prisma.$transaction(async (tx) => {
    const claimed = await tx.passwordReset.updateMany({ where: { id: reset.id, usedAt: null }, data: { usedAt: new Date() } });
    if (claimed.count !== 1) return null;
    const updated = await tx.user.update({ where: { id: user.id }, data: { password: hash, passwordChangedAt: new Date() } });
    // Any other reset in progress for this person is now void.
    await tx.passwordReset.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: new Date() } });
    await record(tx, { actorType: 'FARM_USER', actorId: user.id, farmId: user.farmId, action: 'password.reset', detail: { method: reset.method }, ip });
    return updated;
  });
}

// Behind no auth: mounted at /api.
function publicRoutes({ prisma, mailer, forgotLimit = 5, verifyLimit = 20, resendCooldownMs = 60_000 }) {
  const router = express.Router();
  const mk = (windowMs, limit, message) => rateLimit({ windowMs, limit, standardHeaders: false, legacyHeaders: false, message: { error: message } });
  const startLimiter = mk(60 * 60 * 1000, forgotLimit, 'Too many reset requests. Try again later.');
  const verifyLimiter = mk(15 * 60 * 1000, verifyLimit, 'Too many attempts. Try again later.');

  router.post('/auth/forgot/start', startLimiter, async (req, res) => {
    const { email: login } = StartBody.parse(req.body);
    const answer = () => res.json({ ok: true, expiresInSeconds: CODE_MINUTES * 60 });

    const user = await prisma.user.findUnique({ where: { login }, include: { farm: true } });
    if (!user || !user.active || !user.email || user.farm.status !== 'ACTIVE') return answer();

    const last = await prisma.passwordReset.findFirst({ where: { userId: user.id, method: 'EMAIL_CODE' }, orderBy: { createdAt: 'desc' } });
    if (last && Date.now() - new Date(last.createdAt).getTime() < resendCooldownMs) return answer();

    await prisma.passwordReset.updateMany({ where: { userId: user.id, method: 'EMAIL_CODE', usedAt: null }, data: { usedAt: new Date() } });
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    await prisma.passwordReset.create({ data: { userId: user.id, method: 'EMAIL_CODE', secretHash: codeHash(user.id, code), expiresAt: new Date(Date.now() + CODE_MINUTES * 60_000) } });
    // Not awaited: the answer must not be slower when an account exists.
    Promise.resolve(mailer({ to: user.email, ...resetEmail({ name: user.name, code, minutes: CODE_MINUTES }) })).catch((err) => console.error('Password reset email failed:', err.message));
    return answer();
  });

  router.post('/auth/forgot/verify', verifyLimiter, async (req, res) => {
    const input = VerifyBody.parse(req.body);
    const problems = validatePassword(input.password);
    if (problems.length) return res.status(400).json({ error: problems.join('. ') });

    const user = await prisma.user.findUnique({ where: { login: input.email }, include: { farm: true } });
    if (!user || !user.active || user.farm.status !== 'ACTIVE') return res.status(400).json({ error: GENERIC_BAD_CODE });
    const reset = await prisma.passwordReset.findFirst({
      where: { userId: user.id, method: 'EMAIL_CODE', usedAt: null, expiresAt: { gte: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    if (!reset) return res.status(400).json({ error: GENERIC_BAD_CODE });

    // Count the guess first (atomic), then compare, so parallel guesses cannot beat the limit.
    const counted = await prisma.passwordReset.update({ where: { id: reset.id }, data: { attempts: { increment: 1 } } });
    if (counted.attempts > MAX_WRONG_CODES) return res.status(429).json({ error: 'Too many wrong codes. Ask for a new one.' });
    if (!sameHash(codeHash(user.id, input.code), reset.secretHash)) return res.status(400).json({ error: 'Wrong code. Check the email and try again.' });

    const updated = await applyReset(prisma, { reset, user, password: input.password, ip: req.ip });
    if (!updated) return res.status(400).json({ error: GENERIC_BAD_CODE });
    return res.json(session(updated));
  });

  const findLink = async (token) => {
    if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
    const reset = await prisma.passwordReset.findFirst({ where: { method: 'OWNER_LINK', secretHash: tokenHash(token), usedAt: null, expiresAt: { gte: new Date() } } });
    if (!reset) return null;
    const user = await prisma.user.findUnique({ where: { id: reset.userId }, include: { farm: true } });
    return user && user.active && user.farm.status === 'ACTIVE' ? { reset, user } : null;
  };

  router.get('/reset/:token', verifyLimiter, async (req, res) => {
    const found = await findLink(req.params.token);
    if (!found) return res.status(404).json({ error: LINK_INVALID });
    res.json({ name: found.user.name, farmName: found.user.farm.name });
  });

  router.post('/reset/:token', verifyLimiter, async (req, res) => {
    const { password } = NewPasswordBody.parse(req.body);
    const problems = validatePassword(password);
    if (problems.length) return res.status(400).json({ error: problems.join('. ') });
    const found = await findLink(req.params.token);
    if (!found) return res.status(404).json({ error: LINK_INVALID });
    const updated = await applyReset(prisma, { reset: found.reset, user: found.user, password, ip: req.ip });
    if (!updated) return res.status(404).json({ error: LINK_INVALID });
    return res.json(session(updated));
  });

  return router;
}

// Behind farmAuth + requireOwner: mounted at /api/staff.
function ownerRoutes({ prisma }) {
  const router = express.Router();

  router.post('/:id/reset-link', async (req, res) => {
    const body = z.object({ phone: text(20).optional() }).parse(req.body ?? {});
    // Any non-owner of THIS farm: the owner, or anyone in another farm, is "not found".
    const worker = await prisma.user.findFirst({ where: scoped(req, { id: req.params.id, role: { not: 'OWNER' } }) });
    if (!worker) return res.status(404).json({ error: 'Staff member not found' });

    const digits = String(body.phone || '').replace(/[\s-]/g, '');
    const number = /^0[17]\d{8}$/.test(digits) ? `254${digits.slice(1)}` : /^\+?254[17]\d{8}$/.test(digits) ? digits.replace('+', '') : null;
    if (body.phone && !number) return res.status(400).json({ error: 'Enter a valid Kenyan number e.g. 0712345678' });

    await prisma.passwordReset.updateMany({ where: { userId: worker.id, method: 'OWNER_LINK', usedAt: null }, data: { usedAt: new Date() } });
    const token = crypto.randomBytes(32).toString('base64url');
    const reset = await prisma.passwordReset.create({ data: { userId: worker.id, method: 'OWNER_LINK', secretHash: tokenHash(token), expiresAt: new Date(Date.now() + LINK_HOURS * 3_600_000) } });
    await record(prisma, { actorType: 'FARM_USER', actorId: req.user.id, farmId: req.farmId, action: 'password.reset_link_created', detail: { userId: worker.id }, ip: req.ip });

    const link = `${frontendOrigin()}/reset/${token}`;
    const message = `Hi ${worker.name}, use this link to set a new Farm Flow password: ${link} (it works once and expires in ${LINK_HOURS} hours)`;
    res.status(201).json({ id: reset.id, expiresAt: reset.expiresAt, link, message, whatsappUrl: `https://wa.me/${number || ''}?text=${encodeURIComponent(message)}` });
  });

  return router;
}

module.exports = { publicRoutes, ownerRoutes };
