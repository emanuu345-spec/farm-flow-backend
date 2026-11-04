const { verifyToken } = require('../lib/tokens');
const { can, actionFor } = require('../lib/permissions');

// Gatekeepers for the API. Built with the database client passed in, so the
// tests can use a fake database.
//
//   farmAuth     -> farm users only. Sets req.user and req.farmId.
//   requireOwner -> after farmAuth: farm owners only.
//   adminAuth    -> platform administrator only. Sets req.admin.
//
// req.farmId comes from the user's row in the database. It is NEVER read from
// the request body, query string or URL.

function readToken(req) {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

function decode(req, res) {
  const token = readToken(req);
  if (!token) {
    res.status(401).json({ error: 'Sign in to continue' });
    return null;
  }
  try {
    return verifyToken(token);
  } catch {
    res.status(401).json({ error: 'Your session has ended. Sign in again.' });
    return null;
  }
}

function makeAuth({ prisma }) {
  async function farmAuth(req, res, next) {
    const decoded = decode(req, res);
    if (!decoded) return;
    if (decoded.kind !== 'farm') return res.status(403).json({ error: 'Not allowed' });

    // Looked up on every request, so removing someone or suspending a farm
    // takes effect immediately.
    const user = await prisma.user.findUnique({ where: { id: decoded.sub }, include: { farm: true } });
    if (!user || !user.active) return res.status(401).json({ error: 'Your session has ended. Sign in again.' });
    // A password reset ends every session that was signed in before it.
    if (user.passwordChangedAt && decoded.iat < Math.floor(new Date(user.passwordChangedAt).getTime() / 1000)) {
      return res.status(401).json({ error: 'Your password was changed. Sign in again.' });
    }
    if (user.farm.status !== 'ACTIVE') return res.status(403).json({ error: 'This farm account is not active. Contact Farm Flow support.' });

    req.user = { id: user.id, name: user.name, role: user.role, farmId: user.farmId };
    req.farmId = user.farmId;
    return next();
  }

  function requireOwner(req, res, next) {
    if (req.user?.role !== 'OWNER') return res.status(403).json({ error: 'Only the farm owner can do this' });
    return next();
  }

  async function adminAuth(req, res, next) {
    const decoded = decode(req, res);
    if (!decoded) return;
    if (decoded.kind !== 'admin') return res.status(403).json({ error: 'Not allowed' });

    const admin = await prisma.platformAdmin.findUnique({ where: { id: decoded.sub } });
    if (!admin) return res.status(401).json({ error: 'Your session has ended. Sign in again.' });

    req.admin = { id: admin.id, name: admin.name, email: admin.email };
    return next();
  }

  // Gate for a whole resource router: the HTTP method decides which permission is needed
  // (GET -> view, POST/PATCH -> write, DELETE -> delete). See lib/permissions.js.
  const gate = (resource) => (req, res, next) => {
    const action = actionFor(req.method, resource);
    if (can(req.user?.role, `${resource}:${action}`)) return next();
    return res.status(403).json({ error: 'Your role does not allow this. Ask the farm owner.' });
  };

  return { farmAuth, requireOwner, adminAuth, gate };
}

module.exports = { makeAuth };
