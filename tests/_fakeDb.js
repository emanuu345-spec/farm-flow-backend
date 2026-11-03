// An in-memory stand-in for Prisma, used by the route tests (no real database).
//
// It deliberately copies two Prisma behaviours that cause real bugs:
//   * `where: { farmId: undefined }` means "no filter" (returns EVERY farm's rows),
//     so a missing farm filter shows up as a cross-farm leak in the tests.
//   * the database rules: a cow tag is unique per farm (P2002), a milk entry must
//     point at a cow of the SAME farm (P2003), and a cow with milk entries cannot
//     be deleted (P2003).

const MODELS = ['farm', 'user', 'platformAdmin', 'cow', 'milkEntry', 'sale', 'expense', 'supplier', 'mpesaPayment', 'activity'];

const sameValue = (a, b) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b);

function matches(row, where = {}) {
  return Object.entries(where).every(([key, cond]) => {
    if (cond === undefined) return true;
    if (cond instanceof Date || cond === null || typeof cond !== 'object') return sameValue(row[key], cond);
    if ('in' in cond && !cond.in.includes(row[key])) return false;
    if ('not' in cond && sameValue(row[key], cond.not)) return false;
    if ('gte' in cond && !(row[key] >= cond.gte)) return false;
    if ('lte' in cond && !(row[key] <= cond.lte)) return false;
    return true;
  });
}

function makeDb(seed = {}) {
  const tables = Object.fromEntries(MODELS.map((name) => [name, [...(seed[name] || [])]]));
  let counter = 0;
  const nextId = () => `gen${++counter}`;

  function withIncludes(name, row) {
    const copy = { ...row };
    if (name === 'user') copy.farm = tables.farm.find((f) => f.id === row.farmId);
    if (name === 'milkEntry') {
      const cow = tables.cow.find((c) => c.id === row.cowId);
      copy.cow = cow ? { name: cow.name } : null;
    }
    return copy;
  }

  const defaults = {
    cow: { dailyAverage: 0, lastCalving: null, notes: null },
    milkEntry: { notes: null },
    sale: { paymentRef: null },
    supplier: { notes: null },
  };

  function checkRules(name, data) {
    if (name === 'cow' && tables.cow.some((c) => c.farmId === data.farmId && c.tag === data.tag)) throw Object.assign(new Error('unique'), { code: 'P2002' });
    if (name === 'milkEntry' && !tables.cow.some((c) => c.id === data.cowId && c.farmId === data.farmId)) throw Object.assign(new Error('fk'), { code: 'P2003' });
  }

  const db = {};
  for (const name of MODELS) {
    db[name] = {
      findMany: async ({ where, orderBy, include, take } = {}) => {
        let rows = tables[name].filter((r) => matches(r, where));
        if (orderBy) {
          const [key, dir] = Object.entries(orderBy)[0];
          rows = [...rows].sort((a, b) => (a[key] > b[key] ? 1 : a[key] < b[key] ? -1 : 0) * (dir === 'desc' ? -1 : 1));
        }
        if (take) rows = rows.slice(0, take);
        return rows.map((r) => (include ? withIncludes(name, r) : { ...r }));
      },
      findFirst: async ({ where, include } = {}) => {
        const row = tables[name].find((r) => matches(r, where));
        return row ? (include ? withIncludes(name, row) : { ...row }) : null;
      },
      findUnique: async ({ where, include }) => {
        const row = tables[name].find((r) => matches(r, where));
        return row ? (include ? withIncludes(name, row) : { ...row }) : null;
      },
      count: async ({ where } = {}) => tables[name].filter((r) => matches(r, where)).length,
      create: async ({ data, include }) => {
        checkRules(name, data);
        const row = { id: nextId(), createdAt: new Date(Date.now() + counter), ...(defaults[name] || {}), ...data };
        tables[name].push(row);
        return include ? withIncludes(name, row) : { ...row };
      },
      update: async ({ where, data }) => {
        const row = tables[name].find((r) => matches(r, where));
        if (!row) throw Object.assign(new Error('not found'), { code: 'P2025' });
        Object.assign(row, data);
        return { ...row };
      },
      updateMany: async ({ where, data }) => {
        const rows = tables[name].filter((r) => matches(r, where));
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      },
      deleteMany: async ({ where }) => {
        const rows = tables[name].filter((r) => matches(r, where));
        if (name === 'cow' && rows.some((c) => tables.milkEntry.some((m) => m.cowId === c.id))) throw Object.assign(new Error('fk'), { code: 'P2003' });
        tables[name] = tables[name].filter((r) => !rows.includes(r));
        return { count: rows.length };
      },
    };
  }
  db._tables = tables;
  return db;
}

module.exports = { makeDb };
