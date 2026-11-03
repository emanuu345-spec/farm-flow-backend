// READ-ONLY. Shows which database and schema DATABASE_URL points at and what is
// in it, so you can confirm it is empty before running a migration.
//
//   node scripts/check-db.js
//
// It only runs SELECT statements. It never prints the password.
require('dotenv').config();
const { prisma } = require('../src/lib/prisma');

async function main() {
  const url = new URL(process.env.DATABASE_URL);
  const schema = url.searchParams.get('schema') || 'public';
  console.log(`Host:     ${url.host}`);
  console.log(`Database: ${url.pathname.slice(1)}`);
  console.log(`Schema:   ${schema}`);
  console.log(`Pooled:   ${url.host.includes('-pooler') ? 'yes' : 'NO (expected -pooler for DATABASE_URL)'}`);

  const tables = await prisma.$queryRaw`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = ${schema} AND table_type = 'BASE TABLE' ORDER BY table_name`;
  if (tables.length === 0) {
    console.log(`\nNo tables in schema "${schema}". Empty and safe to migrate.`);
    return;
  }
  console.log(`\n${tables.length} table(s) in schema "${schema}":`);
  for (const { table_name } of tables) {
    const ident = `"${schema.replace(/"/g, '""')}"."${table_name.replace(/"/g, '""')}"`;
    const [{ count }] = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS count FROM ${ident}`);
    console.log(`  ${table_name}: ${count} row(s)`);
  }
}

main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
