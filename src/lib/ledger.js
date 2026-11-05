// A customer's account: what they owe, how old it is, and which invoices and sales are paid.
//
// Charges are the customer's on-account sales (milk taken now, paid later). Payments pay:
//   1. the invoice they were recorded against (if any), oldest sale first;
//   2. then, with whatever is left, every invoice by due date, then unbilled milk by date.
// Money left after that is credit on the account (a prepayment).
// computeLedger() is pure; settleCustomer() also writes the results back (sale PAID/PENDING,
// invoice amountPaid and status) so reports and lists can read them without recomputing.
const { scoped } = require('./tenant');
const { localDate, daysBetween, fromDbDate } = require('./dates');

const BUCKETS = ['current', 'days31to60', 'days61to90', 'over90'];
const bucketFor = (age) => (age <= 30 ? 'current' : age <= 60 ? 'days31to60' : age <= 90 ? 'days61to90' : 'over90');

function computeLedger({ customer, sales, invoices, payments, today = localDate() }) {
  const live = new Map(invoices.filter((i) => i.status !== 'VOID').map((i) => [i.id, i]));
  const items = sales
    .filter((s) => s.onAccount && s.customerId === customer.id)
    .map((s) => ({ sale: s, invoice: s.invoiceId ? live.get(s.invoiceId) || null : null, left: s.amount }));
  const time = (d) => new Date(d).getTime();
  items.sort((a, b) => {
    if (Boolean(a.invoice) !== Boolean(b.invoice)) return a.invoice ? -1 : 1;
    if (a.invoice && b.invoice && a.invoice.id !== b.invoice.id) return time(a.invoice.dueDate) - time(b.invoice.dueDate);
    return time(a.sale.date) - time(b.sale.date) || time(a.sale.createdAt) - time(b.sale.createdAt);
  });

  const pay = (list, amount) => {
    let rest = amount;
    for (const item of list) {
      if (rest <= 0) break;
      const take = Math.min(item.left, rest);
      item.left -= take;
      rest -= take;
    }
    return rest;
  };

  let pool = 0;
  for (const p of [...payments].filter((x) => x.customerId === customer.id).sort((a, b) => time(a.paidOn) - time(b.paidOn))) {
    pool += p.invoiceId && live.has(p.invoiceId) ? pay(items.filter((i) => i.invoice?.id === p.invoiceId), p.amount) : p.amount;
  }
  pool = pay(items, pool);

  const aging = Object.fromEntries(BUCKETS.map((b) => [b, 0]));
  let owed = 0;
  let overdue = 0;
  let oldest = null;
  for (const item of items) {
    if (item.left <= 0) continue;
    const date = fromDbDate(item.sale.date);
    owed += item.left;
    aging[bucketFor(daysBetween(date, today))] += item.left;
    if (!oldest || date < oldest) oldest = date;
    const due = item.invoice ? fromDbDate(item.invoice.dueDate) : customer.kind === 'CREDIT' ? addDaysIso(date, customer.termsDays) : null;
    if (due && due < today) overdue += item.left;
  }

  const invoiceState = new Map();
  for (const inv of live.values()) {
    const mine = items.filter((i) => i.invoice?.id === inv.id);
    const paid = mine.reduce((sum, i) => sum + (i.sale.amount - i.left), 0);
    const status = paid >= inv.total && inv.total > 0 ? 'PAID' : paid > 0 ? 'PARTIAL' : inv.sentAt ? 'SENT' : 'DRAFT';
    invoiceState.set(inv.id, { paid, status });
  }

  return {
    owed,
    credit: pool,
    balance: owed - pool,
    overdue,
    oldestUnpaid: oldest,
    aging,
    unbilled: items.filter((i) => !i.invoice).reduce((sum, i) => sum + i.sale.amount, 0),
    saleLeft: new Map(items.map((i) => [i.sale.id, i.left])),
    invoiceState,
  };
}

function addDaysIso(iso, days) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + Number(days || 0));
  return d.toISOString().slice(0, 10);
}

// Loads one customer's records (or, with customers = [...], all of them in three queries).
async function loadLedgers(prisma, req, customers, today = localDate()) {
  const ids = customers.map((c) => c.id);
  if (!ids.length) return new Map();
  const [sales, invoices, payments] = await Promise.all([
    prisma.sale.findMany({ where: scoped(req, { customerId: { in: ids } }) }),
    prisma.invoice.findMany({ where: scoped(req, { customerId: { in: ids } }) }),
    prisma.customerPayment.findMany({ where: scoped(req, { customerId: { in: ids } }) }),
  ]);
  const out = new Map();
  for (const customer of customers) {
    out.set(customer.id, {
      ledger: computeLedger({ customer, sales, invoices, payments, today }),
      sales: sales.filter((s) => s.customerId === customer.id),
      invoices: invoices.filter((i) => i.customerId === customer.id),
      payments: payments.filter((p) => p.customerId === customer.id),
    });
  }
  return out;
}

// Recomputes one customer's account and saves sale and invoice statuses that changed.
async function settleCustomer(prisma, req, customerId) {
  const customer = await prisma.customer.findFirst({ where: scoped(req, { id: customerId }) });
  if (!customer) return null;
  const { ledger, sales, invoices } = (await loadLedgers(prisma, req, [customer])).get(customer.id);
  const updates = [];
  for (const sale of sales) {
    if (!sale.onAccount) continue;
    const status = ledger.saleLeft.get(sale.id) === 0 && sale.amount > 0 ? 'PAID' : 'PENDING';
    if (sale.status !== status) updates.push(prisma.sale.updateMany({ where: scoped(req, { id: sale.id }), data: { status } }));
  }
  for (const inv of invoices) {
    const state = ledger.invoiceState.get(inv.id);
    if (state && (state.paid !== inv.amountPaid || state.status !== inv.status)) {
      updates.push(prisma.invoice.updateMany({ where: scoped(req, { id: inv.id }), data: { amountPaid: state.paid, status: state.status } }));
    }
  }
  await Promise.all(updates);
  return { customer, ledger };
}

module.exports = { computeLedger, loadLedgers, settleCustomer, addDaysIso, BUCKETS };
