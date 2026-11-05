const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { makeAuth } = require('./middleware/authenticate');
const { authRoutes } = require('./routes/auth');
const cowRoutes = require('./routes/cows');
const milkRoutes = require('./routes/milk');
const saleRoutes = require('./routes/sales');
const expenseRoutes = require('./routes/expenses');
const supplierRoutes = require('./routes/suppliers');
const paymentRoutes = require('./routes/payments');
const farmRoutes = require('./routes/farm');
const reportRoutes = require('./routes/reports');
const assistantRoutes = require('./routes/assistant');
const importRoutes = require('./routes/imports');
const { publicRoutes: resetPublicRoutes, ownerRoutes: resetOwnerRoutes } = require('./routes/passwordReset');
const exportRoutes = require('./routes/exports');
const { signupRoutes } = require('./routes/signup');
const { ownerRoutes: inviteOwnerRoutes, publicRoutes: joinRoutes } = require('./routes/invites');
const { ownerRoutes: tillOwnerRoutes, publicRoutes: tillPublicRoutes } = require('./routes/till');
const platformRoutes = require('./routes/platform');
const { adminRoutes: ownerInviteAdminRoutes, publicRoutes: ownerJoinRoutes } = require('./routes/ownerInvites');
const { adminRoutes: supportAdminRoutes, ownerRoutes: supportOwnerRoutes } = require('./routes/support');
const { sendMail, isMailConfigured } = require('./lib/mail');
const { billingRoutes, billingCronRoutes, smsTopUpCallbackRoutes } = require('./routes/billing');
const { stkClient } = require('./lib/daraja');
const platformSmsRoutes = require('./routes/platformSms');
const healthRoutes = require('./routes/health');
const billRoutes = require('./routes/bills');
const { breedingRoutes, reminderRoutes } = require('./routes/breeding');

// Builds the Express app. The database client is passed in so tests can use a
// fake one; index.js passes the real one.
function createApp({ prisma, ...options }) {
  const app = express();
  const { farmAuth, requireOwner, adminAuth, gate } = makeAuth({ prisma });

  app.disable('x-powered-by');
  // Render sits one proxy in front of the app; trust it so req.ip is the caller's.
  app.set('trust proxy', 1);
  app.use(helmet());

  const origins = (process.env.FRONTEND_URL || 'http://localhost:5173')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  // maxAge lets the browser remember the cross-origin permission check instead of sending an
  // extra OPTIONS request before every API call (browsers cap it at 2 hours).
  app.use(cors({ origin: (origin, cb) => cb(null, !origin || origins.includes(origin)), maxAge: 7200 }));
  // Spreadsheet imports post thousands of rows, so they get a larger limit, but only AFTER the
  // caller is signed in as an owner (see the mount below). Everything else stays at 1 MB.
  const smallJson = express.json({ limit: '1mb' });
  app.use((req, res, next) => (req.path.startsWith('/api/imports') ? next() : smallJson(req, res, next)));

  app.get('/api/healthz', (_req, res) => res.json({ status: 'ok' }));

  // Sign-in, plus /api/me (farm user) and /api/platform/me (platform admin).
  // Farm routes go behind farmAuth; platform routes behind adminAuth and
  // never share a router with farm routes.
  app.use('/api', authRoutes({ prisma, farmAuth, adminAuth, loginLimit: options.loginLimit }));

  app.use('/api', signupRoutes({ prisma, mailer: options.mailer || sendMail, signupLimit: options.signupLimit, verifyLimit: options.verifyLimit, resendCooldownMs: options.resendCooldownMs }));

  app.use('/api', joinRoutes({ prisma, joinLimit: options.joinLimit }));
  // Safaricom's callback is public: the secret in its URL is the only credential.
  app.use('/api/till', tillPublicRoutes({ prisma, callbackLimit: options.callbackLimit, probeLimit: options.probeLimit }));

  app.use('/api', resetPublicRoutes({ prisma, mailer: options.mailer || sendMail, forgotLimit: options.forgotLimit, verifyLimit: options.resetVerifyLimit, resendCooldownMs: options.resendCooldownMs }));
  app.use('/api/owner-join', ownerJoinRoutes({ prisma, joinLimit: options.joinLimit }));

  // Platform administration: platform admin only, and a separate set of routes from every farm route.
  app.use('/api/platform/owner-invites', adminAuth, ownerInviteAdminRoutes({ prisma }));
  app.use('/api/platform/sms', adminAuth, platformSmsRoutes({ prisma }));
  app.use('/api/platform', adminAuth, platformRoutes({ prisma }));
  app.use('/api/platform', adminAuth, supportAdminRoutes({ prisma }));

  // Invoice emails and SMS reminders. Without credentials they are simulated (logged, not sent).
  // SMS go out through the platform's Africa's Talking account and are paid for with each farm's
  // prepaid SMS credit, bought by M-Pesa STK push (src/lib/sms.js, smsCredits.js, daraja.js).
  // `options.mailer` / `options.sms` let tests and the demo server capture them instead.
  const billingDeps = { prisma, requireOwner, mailer: options.mailer || (isMailConfigured() ? sendMail : null), sms: options.sms || null, stk: options.stk || stkClient() };
  app.use('/api/billing-cron', billingCronRoutes(billingDeps));
  app.use('/api/sms-topup', smsTopUpCallbackRoutes(billingDeps));

  // Farm routes. Each is mounted behind farmAuth, so req.farmId is always set.
  const deps = { prisma, requireOwner };
  const farm = farmRoutes(deps);
  app.use('/api/cows', farmAuth, gate('herd'), cowRoutes(deps));
  app.use('/api/health', farmAuth, gate('health'), healthRoutes(deps));
  app.use('/api/breeding', farmAuth, gate('herd'), breedingRoutes(deps));
  app.use('/api/reminders', farmAuth, gate('herd'), reminderRoutes(deps));
  app.use('/api/milk', farmAuth, gate('milk'), milkRoutes(deps));
  app.use('/api/sales', farmAuth, gate('sales'), saleRoutes(deps));
  app.use('/api/expenses', farmAuth, gate('expenses'), expenseRoutes(deps));
  app.use('/api/bills', farmAuth, gate('expenses'), billRoutes(deps));
  app.use('/api/suppliers', farmAuth, gate('contacts'), supplierRoutes(deps));
  app.use('/api/payments', farmAuth, gate('payments'), paymentRoutes(deps));
  app.use('/api/billing', farmAuth, gate('sales'), billingRoutes(billingDeps));
  const invites = inviteOwnerRoutes(deps);
  app.use('/api/invites', farmAuth, requireOwner, invites.invites);
  app.use('/api/staff', farmAuth, requireOwner, invites.staff);
  app.use('/api/staff', farmAuth, requireOwner, resetOwnerRoutes({ prisma }));
  app.use('/api/imports', farmAuth, requireOwner, express.json({ limit: '5mb' }), importRoutes(deps));
  app.use('/api/exports', farmAuth, requireOwner, exportRoutes(deps));
  app.use('/api/support-access', farmAuth, requireOwner, supportOwnerRoutes({ prisma }));
  app.use('/api/till-settings', farmAuth, requireOwner, tillOwnerRoutes(deps));
  app.use('/api/reports', farmAuth, reportRoutes(deps));
  // Astro, the assistant: acts only through the routes above, with the caller's own token.
  app.use('/api/assistant', farmAuth, assistantRoutes({ prisma, gemini: options.gemini, openai: options.openai, limit: options.assistantLimit }));
  app.use('/api/settings', farmAuth, farm.settings);
  app.use('/api/farm', farmAuth, farm.farm);
  app.use('/api/activity', farmAuth, farm.activity);

  app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err && err.name === 'ZodError') return res.status(400).json({ error: 'Some fields are missing or invalid', issues: err.issues });
    if (err && err.code === 'P2002') return res.status(409).json({ error: 'That already exists in your farm' });
    if (err && err.code === 'P2003') return res.status(409).json({ error: 'That is still used by other records' });
    const status = err && typeof err.status === 'number' && err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) console.error(err);
    res.status(status).json({ error: status === 500 ? 'Something went wrong' : 'The request could not be read' });
  });

  return app;
}

module.exports = { createApp };
