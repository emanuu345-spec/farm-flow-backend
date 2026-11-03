const express = require('express');
const rateLimit = require('express-rate-limit');
const crypto = require('node:crypto');
const disposableDomains = require('disposable-email-domains');
const { hashPassword, validatePassword } = require('../lib/passwords');
const { signFarmToken, secret } = require('../lib/tokens');
const { verificationEmail } = require('../lib/mail');
const { z, text } = require('../lib/validate');

// Farmer sign-up in two steps. No farm or user exists until the emailed code is entered.
//
//   POST /api/auth/signup/start   { name, farmName, email, password }  -> emails a 6-digit code
//   POST /api/auth/signup/verify  { email, code }                      -> creates the farm,
//                                  its OWNER, and a trial subscription in ONE transaction
//
// Sign-up is closed unless SIGNUP_OPEN=true. The code is the only proof needed:
// there is no shared "farm code". Staff do not use this; they join by invite.

const CODE_MINUTES = 10;
const MAX_WRONG_CODES = 5;
const DISPOSABLE = new Set(disposableDomains);

const email = z.string().trim().toLowerCase().email().max(120);
const StartBody = z.object({ name: text(80).min(1), farmName: text(80).min(1), email, password: z.string().min(1).max(200) });
const VerifyBody = z.object({ email, code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code') });

const isDisposable = (address) => {
  const domain = address.split('@')[1] || '';
  const parts = domain.split('.');
  // mail.mailinator.com is blocked because mailinator.com is.
  return parts.some((_, i) => DISPOSABLE.has(parts.slice(i).join('.')));
};

const codeHash = (address, code) => crypto.createHmac('sha256', secret()).update(`${address}:${code}`).digest('hex');
const sameHash = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const closed = (res) => res.status(403).json({ error: 'Sign-up is not open yet. Contact Farm Flow to be added.' });

function signupRoutes({ prisma, mailer, signupLimit = 10, verifyLimit = 20, resendCooldownMs = 60_000 }) {
  const router = express.Router();
  const startLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: signupLimit, standardHeaders: false, legacyHeaders: false, message: { error: 'Too many sign-up attempts. Try again later.' } });
  const verifyLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: verifyLimit, standardHeaders: false, legacyHeaders: false, message: { error: 'Too many attempts. Try again later.' } });

  router.post('/auth/signup/start', startLimiter, async (req, res) => {
    if (process.env.SIGNUP_OPEN !== 'true') return closed(res);
    const input = StartBody.parse(req.body);

    const problems = validatePassword(input.password);
    if (problems.length) return res.status(400).json({ error: problems.join('. ') });
    if (isDisposable(input.email)) return res.status(400).json({ error: 'Use a permanent email address, not a temporary one.' });
    if (await prisma.user.findUnique({ where: { login: input.email } })) {
      return res.status(409).json({ error: 'That email already has an account. Sign in instead.' });
    }

    const last = await prisma.emailVerification.findFirst({ where: { email: input.email }, orderBy: { createdAt: 'desc' } });
    if (last && Date.now() - new Date(last.createdAt).getTime() < resendCooldownMs) {
      const wait = Math.ceil((resendCooldownMs - (Date.now() - new Date(last.createdAt).getTime())) / 1000);
      res.set('Retry-After', String(wait));
      return res.status(429).json({ error: `Wait ${wait} seconds before asking for another code.` });
    }

    // Only the newest code works: retire any earlier one.
    await prisma.emailVerification.updateMany({ where: { email: input.email, consumedAt: null }, data: { consumedAt: new Date() } });
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const row = await prisma.emailVerification.create({
      data: {
        email: input.email,
        codeHash: codeHash(input.email, code),
        name: input.name,
        farmName: input.farmName,
        passwordHash: await hashPassword(input.password),
        expiresAt: new Date(Date.now() + CODE_MINUTES * 60_000),
      },
    });
    try {
      await mailer({ to: input.email, ...verificationEmail({ name: input.name, code, minutes: CODE_MINUTES }) });
    } catch (err) {
      console.error('Sign-up email failed:', err.message);
      await prisma.emailVerification.deleteMany({ where: { id: row.id } });
      return res.status(503).json({ error: 'We could not send the code. Try again in a minute.' });
    }
    return res.json({ ok: true, expiresInSeconds: CODE_MINUTES * 60 });
  });

  router.post('/auth/signup/verify', verifyLimiter, async (req, res) => {
    if (process.env.SIGNUP_OPEN !== 'true') return closed(res);
    const input = VerifyBody.parse(req.body);

    const row = await prisma.emailVerification.findFirst({
      where: { email: input.email, consumedAt: null, expiresAt: { gte: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    if (!row) return res.status(400).json({ error: 'That code has expired. Request a new one.' });

    // Count the guess first (atomic), then compare, so parallel guesses cannot beat the limit.
    const counted = await prisma.emailVerification.update({ where: { id: row.id }, data: { attempts: { increment: 1 } } });
    if (counted.attempts > MAX_WRONG_CODES) return res.status(429).json({ error: 'Too many wrong codes. Request a new code.' });
    if (!sameHash(codeHash(input.email, input.code), row.codeHash)) return res.status(400).json({ error: 'Wrong code. Check the email and try again.' });

    const trialDays = Number(process.env.TRIAL_DAYS || 14);
    let user;
    try {
      user = await prisma.$transaction(async (tx) => {
        // Single use: only one request can flip consumedAt from null.
        const claimed = await tx.emailVerification.updateMany({ where: { id: row.id, consumedAt: null }, data: { consumedAt: new Date() } });
        if (claimed.count !== 1) return null;
        const farm = await tx.farm.create({ data: { name: row.farmName } });
        await tx.subscription.create({ data: { farmId: farm.id, plan: 'TRIAL', status: 'TRIALING', trialEndsAt: new Date(Date.now() + trialDays * 86_400_000) } });
        const owner = await tx.user.create({
          data: { farmId: farm.id, role: 'OWNER', name: row.name, login: row.email, email: row.email, emailVerifiedAt: new Date(), password: row.passwordHash },
        });
        await tx.auditLog.create({ data: { actorType: 'SYSTEM', actorId: 'signup', farmId: farm.id, action: 'farm.registered', ip: req.ip } });
        return owner;
      });
    } catch (err) {
      if (err && err.code === 'P2002') return res.status(409).json({ error: 'That email already has an account. Sign in instead.' });
      throw err;
    }
    if (!user) return res.status(400).json({ error: 'That code has already been used.' });
    return res.status(201).json({ token: signFarmToken(user), user: { id: user.id, name: user.name, role: user.role, farmId: user.farmId } });
  });

  return router;
}

module.exports = { signupRoutes };
