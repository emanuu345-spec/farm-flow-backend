const jwt = require('jsonwebtoken');

// Two kinds of sign-in token, and they never mix:
//   kind "farm"  -> a farm owner or staff member
//   kind "admin" -> you, the platform administrator
// The token only says WHO you are. Which farm you belong to, and whether you
// are still allowed in, is always read from the database on every request.

function secret() {
  const s = process.env.JWT_SECRET;
  if (!s || s.length < 32) throw new Error('JWT_SECRET must be set and at least 32 characters');
  return s;
}

const signFarmToken = (user) =>
  jwt.sign({ kind: 'farm' }, secret(), { subject: user.id, expiresIn: '30d', algorithm: 'HS256' });

const signAdminToken = (admin) =>
  jwt.sign({ kind: 'admin' }, secret(), { subject: admin.id, expiresIn: '12h', algorithm: 'HS256' });

function verifyToken(token) {
  return jwt.verify(token, secret(), { algorithms: ['HS256'] });
}

module.exports = { secret, signFarmToken, signAdminToken, verifyToken };
