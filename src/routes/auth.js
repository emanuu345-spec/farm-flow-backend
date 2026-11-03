const express = require('express');
const rateLimit = require('express-rate-limit');
const { checkPassword, normaliseLogin } = require('../lib/passwords');
const { signFarmToken, signAdminToken } = require('../lib/tokens');

// Sign-in for farm users (owner and staff) and for the platform administrator.
// They are separate endpoints and separate tables, so a farm login can never
// produce an admin token.
function authRoutes({ prisma, farmAuth, adminAuth, loginLimit = 8 }) {
  const router = express.Router();
  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: loginLimit,
    standardHeaders: false,
    legacyHeaders: false,
    message: { error: 'Too many sign-in attempts. Wait a few minutes and try again.' },
  });

  const bad = (res) => res.status(401).json({ error: 'Wrong login or password' });
  const readCredentials = (req) => {
    const login = normaliseLogin(req.body?.login);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    return login && password && login.length <= 120 && password.length <= 200 ? { login, password } : null;
  };

  router.post('/auth/login', limiter, async (req, res) => {
    const creds = readCredentials(req);
    if (!creds) return bad(res);
    const user = await prisma.user.findUnique({ where: { login: creds.login }, include: { farm: true } });
    const ok = await checkPassword(creds.password, user?.password);
    if (!user || !ok || !user.active) return bad(res);
    if (user.farm.status !== 'ACTIVE') return res.status(403).json({ error: 'This farm account is not active. Contact Farm Flow support.' });
    return res.json({ token: signFarmToken(user), user: { id: user.id, name: user.name, role: user.role, farmId: user.farmId } });
  });

  router.post('/platform/auth/login', limiter, async (req, res) => {
    const creds = readCredentials(req);
    if (!creds) return bad(res);
    const admin = await prisma.platformAdmin.findUnique({ where: { email: creds.login } });
    const ok = await checkPassword(creds.password, admin?.password);
    if (!admin || !ok) return bad(res);
    return res.json({ token: signAdminToken(admin), admin: { id: admin.id, name: admin.name, email: admin.email } });
  });

  router.get('/me', farmAuth, (req, res) => res.json(req.user));
  router.get('/platform/me', adminAuth, (req, res) => res.json(req.admin));

  return router;
}

module.exports = { authRoutes };
