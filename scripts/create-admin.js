// Creates YOUR platform administrator login. Safe to run more than once.
//
//   node scripts/create-admin.js
//
// Reads PLATFORM_ADMIN_EMAIL and PLATFORM_ADMIN_PASSWORD from the environment
// (or .env). If that admin already exists it does nothing, so a leftover
// variable can never silently change your password. To change the password on
// purpose, run it with --reset.
//
// It writes only to the PlatformAdmin table. It never touches farms or farm users.
require('dotenv').config();
const { prisma } = require('../src/lib/prisma');
const { hashPassword, normaliseLogin } = require('../src/lib/passwords');

async function main() {
  const email = normaliseLogin(process.env.PLATFORM_ADMIN_EMAIL);
  const password = process.env.PLATFORM_ADMIN_PASSWORD || '';
  const reset = process.argv.includes('--reset');
  if (!email || !email.includes('@')) throw new Error('Set PLATFORM_ADMIN_EMAIL to a real email address');
  if (password.length < 12) throw new Error('Set PLATFORM_ADMIN_PASSWORD to at least 12 characters');

  const existing = await prisma.platformAdmin.findUnique({ where: { email } });
  if (existing && !reset) {
    console.log(`Platform admin ${email} already exists. Nothing changed. (Use --reset to change the password.)`);
    return;
  }
  const hash = await hashPassword(password);
  if (existing) {
    await prisma.platformAdmin.update({ where: { email }, data: { password: hash } });
    console.log(`Password reset for platform admin ${email}.`);
    return;
  }
  await prisma.platformAdmin.create({ data: { email, name: process.env.PLATFORM_ADMIN_NAME || 'Platform Admin', password: hash } });
  console.log(`Created platform admin ${email}.`);
}

main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
