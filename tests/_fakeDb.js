// An in-memory stand-in for Prisma, used by the route tests (no real database).
//
// It deliberately copies two Prisma behaviours that cause real bugs:
//   * `where: { farmId: undefined }` means "no filter" (returns EVERY farm's rows),
//     so a missing farm filter shows up as a cross-farm leak in the tests.
//   * the database rules: a cow tag is unique per farm (P2002), a milk entry must
//     point at a cow of the SAME farm (P2003), and a cow with milk entries cannot
//     be deleted (P2003).

const MODELS = ['farm', 'user', 'platformAdmin', 'cow', 'milkEntry', 'sale', 'expense', 'supplier', 'mpesaPayment', 'activity', 'subscription', 'emailVerification', 'auditLog', 'staffInvite', 'tillConfig', 'ownerInvite', 'supportAccessGrant', 'passwordReset', 'customer', 'invoice', 'customerPayment', 'reminderLog', 'healthEvent', 'smsTopUp', 'breedingEvent', 'supplierBill', 'supplierPayment', 'supplierBillFile'];

// Prisma update values: a plain value, or { increment: n }.
const applyUpdate = (row, data) => {
  for (const [k, v] of Object.entries(data)) {
    row[k] = v && typeof v === 'object' && !(v instanceof Date) && 'increment' in v ? (row[k] || 0) + v.increment : v;
  }
};

const sameValue = (a, b) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b);

function matches(row, where = {}) {
  return Object.entries(where).every(([key, cond]) => {
    if (cond === undefined) return true;
    if (cond instanceof Date || cond === null || typeof cond !== 'object') return sameValue(row[key], cond);
    if ('in' in cond && !cond.in.includes(row[key])) return false;
    if ('contains' in cond && !String(row[key] ?? '').toLowerCase().includes(String(cond.contains).toLowerCase())) return false;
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
    if (name === 'staffInvite') copy.farm = tables.farm.find((f) => f.id === row.farmId);
    if (name === 'farm') {
      copy.subscription = tables.subscription.find((s) => s.farmId === row.id) || null;
      copy.users = tables.user.filter((u) => u.farmId === row.id);
    }
    if (name === 'user') copy.farm = tables.farm.find((f) => f.id === row.farmId);
    if (name === 'milkEntry') {
      const cow = tables.cow.find((c) => c.id === row.cowId);
      copy.cow = cow ? { name: cow.name, tag: cow.tag } : null;
    }
    return copy;
  }

  const defaults = {
    cow: { dailyAverage: 0, lastCalving: null, notes: null },
    milkEntry: { notes: null },
    sale: { paymentRef: null, overrideReason: null, customerId: null, onAccount: false, invoiceId: null },
    customer: { kind: 'CREDIT', category: 'LOCAL', phone: '', payerPhones: '', email: '', rate: null, billingCycle: 'MONTHLY', termsDays: 7, creditLimit: null, autoInvoice: false, autoRemind: false, smsOptOut: false, language: 'en', active: true, notes: null },
    invoice: { amountPaid: 0, status: 'DRAFT', sentAt: null, notes: null },
    customerPayment: { invoiceId: null, reference: null, mpesaPaymentId: null, note: null },
    reminderLog: { invoiceId: null, error: null, automatic: false, creditsUsed: 0 },
    smsTopUp: { status: 'PENDING', checkoutRequestId: null, merchantRequestId: null, mpesaReceipt: null, amountPaid: null, resultDesc: null, requestedById: null, adjustment: false, paidAt: null },
    breedingEvent: { bull: null, technician: null, cost: 0, result: null, calfSex: null, calfCowId: null, notes: null },
    healthEvent: { condition: null, drug: null, dose: null, vet: null, cost: 0, milkWithdrawalDays: 0, meatWithdrawalDays: 0, nextDue: null, expenseId: null, notes: null },
    farm: { location: '', status: 'ACTIVE', milkTarget: 0, standardRate: 60, kccRate: 45, mpesaTill: '', mpesaPaybill: '', paybillAccount: '', kraPin: '', invoicePrefix: 'INV', invoiceSeq: 0, reminderDays: 7, smsCredits: 0 },
    user: { active: true, emailVerifiedAt: null },
    emailVerification: { attempts: 0, consumedAt: null },
    tillConfig: { shortcode: null, active: true },
    passwordReset: { attempts: 0, usedAt: null },
    ownerInvite: { label: null, usedAt: null, usedFarmId: null, revokedAt: null },
    supportAccessGrant: { approvedAt: null, approvedById: null, revokedAt: null },
    mpesaPayment: { litres: 0, status: 'REVIEW' },
    staffInvite: { label: null, usedAt: null, usedById: null, revokedAt: null },
    supplier: { notes: null },
    expense: { billPaymentId: null },
    supplierBill: { supplierId: null, number: '', description: '', lines: null, amountPaid: 0, status: 'UNPAID', notes: null, attachmentName: null, attachmentType: null },
    supplierPayment: { reference: null, note: null, expenseId: null },
  };

  function checkRules(name, data) {
    if (name === 'tillConfig' && tables.tillConfig.some((t) => t.farmId === data.farmId || t.callbackToken === data.callbackToken || (data.shortcode && t.shortcode === data.shortcode))) throw Object.assign(new Error('unique'), { code: 'P2002' });
    if (name === 'mpesaPayment' && tables.mpesaPayment.some((p) => p.farmId === data.farmId && p.transactionId === data.transactionId)) throw Object.assign(new Error('unique'), { code: 'P2002' });
    if (name === 'user' && tables.user.some((u) => u.login === data.login)) throw Object.assign(new Error('unique'), { code: 'P2002' });
    if (name === 'cow' && tables.cow.some((c) => c.farmId === data.farmId && c.tag === data.tag)) throw Object.assign(new Error('unique'), { code: 'P2002' });
    if (name === 'customer' && tables.customer.some((c) => c.farmId === data.farmId && c.name === data.name)) throw Object.assign(new Error('unique'), { code: 'P2002' });
    if (name === 'invoice' && tables.invoice.some((i) => i.farmId === data.farmId && i.number === data.number)) throw Object.assign(new Error('unique'), { code: 'P2002' });
    if (name === 'sale' && data.customerId && !tables.customer.some((c) => c.id === data.customerId && c.farmId === data.farmId)) throw Object.assign(new Error('fk'), { code: 'P2003' });
    if (name === 'breedingEvent' && !tables.cow.some((c) => c.id === data.cowId && c.farmId === data.farmId)) throw Object.assign(new Error('fk'), { code: 'P2003' });
    if (name === 'healthEvent' && !tables.cow.some((c) => c.id === data.cowId && c.farmId === data.farmId)) throw Object.assign(new Error('fk'), { code: 'P2003' });
    if (name === 'supplierPayment' && !tables.supplierBill.some((b) => b.id === data.billId && b.farmId === data.farmId)) throw Object.assign(new Error('fk'), { code: 'P2003' });
    if (name === 'expense' && data.billPaymentId && tables.expense.some((e) => e.billPaymentId === data.billPaymentId)) throw Object.assign(new Error('unique'), { code: 'P2002' });
    if (name === 'milkEntry' && !tables.cow.some((c) => c.id === data.cowId && c.farmId === data.farmId)) throw Object.assign(new Error('fk'), { code: 'P2003' });
  }

  // Seed rows get the same column defaults the database would give them.
  for (const name of MODELS) tables[name] = tables[name].map((r) => ({ ...(defaults[name] || {}), ...r }));

  const db = {};
  for (const name of MODELS) {
    db[name] = {
      findMany: async ({ where, orderBy, include, take, skip } = {}) => {
        let rows = tables[name].filter((r) => matches(r, where));
        if (orderBy) {
          const [key, dir] = Object.entries(orderBy)[0];
          rows = [...rows].sort((a, b) => (a[key] > b[key] ? 1 : a[key] < b[key] ? -1 : 0) * (dir === 'desc' ? -1 : 1));
        }
        if (skip) rows = rows.slice(skip);
        if (take) rows = rows.slice(0, take);
        return rows.map((r) => (include ? withIncludes(name, r) : { ...r }));
      },
      findFirst: async ({ where, include, orderBy } = {}) => {
        let rows = tables[name].filter((r) => matches(r, where));
        if (orderBy) {
          const [key, dir] = Object.entries(orderBy)[0];
          rows = [...rows].sort((a, b) => (a[key] > b[key] ? 1 : a[key] < b[key] ? -1 : 0) * (dir === 'desc' ? -1 : 1));
        }
        const row = rows[0];
        return row ? (include ? withIncludes(name, row) : { ...row }) : null;
      },
      findUnique: async ({ where, include }) => {
        const row = tables[name].find((r) => matches(r, where));
        return row ? (include ? withIncludes(name, row) : { ...row }) : null;
      },
      createMany: async ({ data, skipDuplicates }) => {
        let count = 0;
        for (const item of data) {
          try {
            checkRules(name, item);
          } catch (err) {
            if (skipDuplicates && err.code === 'P2002') continue;
            throw err;
          }
          tables[name].push({ id: nextId(), createdAt: new Date(Date.now() + counter), ...(defaults[name] || {}), ...item });
          count += 1;
        }
        return { count };
      },
      // Only what the routes use: group by one or more columns and sum numbers.
      groupBy: async ({ by, where, _sum }) => {
        const groups = new Map();
        for (const row of tables[name].filter((r) => matches(r, where))) {
          const key = by.map((b) => (row[b] instanceof Date ? row[b].getTime() : row[b])).join('|');
          const group = groups.get(key) || { ...Object.fromEntries(by.map((b) => [b, row[b]])), _sum: Object.fromEntries(Object.keys(_sum || {}).map((k) => [k, 0])) };
          for (const k of Object.keys(_sum || {})) group._sum[k] += row[k] || 0;
          groups.set(key, group);
        }
        return [...groups.values()];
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
        applyUpdate(row, data);
        return { ...row };
      },
      updateMany: async ({ where, data }) => {
        const rows = tables[name].filter((r) => matches(r, where));
        if (name === 'tillConfig' && data.shortcode && tables.tillConfig.some((t) => t.shortcode === data.shortcode && !rows.includes(t))) throw Object.assign(new Error('unique'), { code: 'P2002' });
        rows.forEach((r) => applyUpdate(r, data));
        return { count: rows.length };
      },
      deleteMany: async ({ where }) => {
        const rows = tables[name].filter((r) => matches(r, where));
        if (name === 'cow' && rows.some((c) => tables.milkEntry.some((m) => m.cowId === c.id) || tables.healthEvent.some((h) => h.cowId === c.id) || tables.breedingEvent.some((b) => b.cowId === c.id))) throw Object.assign(new Error('fk'), { code: 'P2003' });
        tables[name] = tables[name].filter((r) => !rows.includes(r));
        return { count: rows.length };
      },
    };
  }
  // A transaction that throws is rolled back: every table returns to how it was.
  db.$transaction = async (fn) => {
    const snapshot = Object.fromEntries(MODELS.map((n) => [n, tables[n].map((r) => ({ ...r }))]));
    try {
      return await fn(db);
    } catch (err) {
      for (const n of MODELS) tables[n] = snapshot[n];
      throw err;
    }
  };
  db._tables = tables;
  return db;
}

module.exports = { makeDb };
