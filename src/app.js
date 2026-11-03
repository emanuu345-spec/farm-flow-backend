const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { makeAuth } = require('./middleware/authenticate');

// Builds the Express app. The database client is passed in so tests can use a
// fake one; index.js passes the real one.
function createApp({ prisma }) {
  const app = express();
  const { farmAuth, adminAuth } = makeAuth({ prisma });

  app.disable('x-powered-by');
  // Render sits one proxy in front of the app; trust it so req.ip is the caller's.
  app.set('trust proxy', 1);
  app.use(helmet());

  const origins = (process.env.FRONTEND_URL || 'http://localhost:5173')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  app.use(cors({ origin: (origin, cb) => cb(null, !origin || origins.includes(origin)) }));
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/healthz', (_req, res) => res.json({ status: 'ok' }));

  // Farm side: everything behind farmAuth belongs to the caller's own farm.
  app.get('/api/me', farmAuth, (req, res) => res.json(req.user));

  // Platform side: only the platform administrator. Never mounts farm routes.
  app.get('/api/platform/me', adminAuth, (req, res) => res.json(req.admin));

  app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    const status = err && typeof err.status === 'number' && err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) console.error(err);
    res.status(status).json({ error: status === 500 ? 'Something went wrong' : 'The request could not be read' });
  });

  return app;
}

module.exports = { createApp };
