// READ-ONLY. Shows which database DATABASE_URL points at and what is in it,
// so you can confirm it is the new empty database before running a migration.
//
//   node scripts/check-db.js
//
// It only runs SELECT statements. It never prints the password.
require('dotenv').config();
const { prisma } = require('../src/lib/prisma');

async function main() {
  const url = new URL(process.env.DATABASE_URL);
  console.log(`Host:     ${url.host}`);
  console.log(`Database: ${url.pathname.slice(1)}`);
  console.log(`Pooled:   ${url.host.includes('-pooler') ? 'yes' : 'NO (expected -pooler for DATABASE_URL)'}`);

  const tables = await prisma.$queryRaw`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`;
  if (tables.length === 0) {
    console.log('\nNo tables. This database is empty and safe to migrate.');
    return;
  }
  console.log(`\n${tables.length} table(s) already exist:`);
  for (const { table_name } of tables) {
    const [{ count }] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS count FROM "${table_name.replace(/"/g, '""')}"`);
    console.log(`  ${table_name}: ${count} row(s)`);
  }
  console.log('\nSTOP: this database is not empty. Do not migrate until we know whose data this is.');
  process.exitCode = 2;
}

main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
