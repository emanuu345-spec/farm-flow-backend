const bcrypt = require('bcryptjs');

const ROUNDS = 12;
const hashPassword = (password) => bcrypt.hash(password, ROUNDS);

const COMMON = ['123456', 'password', 'admin', 'qwerty', '111111', '123456789', '12345678', 'password1', 'abc123', 'iloveyou', 'letmein', 'welcome', 'kenya', 'nairobi', 'farmflow', 'dairy123'];

// Same rules as OXE. Returns a list of problems; empty means the password is fine.
function validatePassword(password) {
  const errors = [];
  if (!password || password.length < 8) errors.push('At least 8 characters required');
  if (!/[A-Z]/.test(password || '')) errors.push('At least one uppercase letter');
  if (!/[0-9]/.test(password || '')) errors.push('At least one number');
  if (!/[!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?]/.test(password || '')) errors.push('At least one special character e.g. @#$!');
  if (COMMON.includes((password || '').toLowerCase())) errors.push('Password is too common, choose something unique');
  return errors;
}

// Compared against when the login does not exist, so a wrong username takes as
// long as a wrong password and does not reveal which accounts exist.
let dummy;
const dummyHash = () => (dummy ??= hashPassword(require('node:crypto').randomBytes(16).toString('hex')));

async function checkPassword(password, hash) {
  return bcrypt.compare(password, hash || (await dummyHash()));
}

const normaliseLogin = (login) => String(login || '').trim().toLowerCase();

module.exports = { hashPassword, validatePassword, checkPassword, normaliseLogin };
