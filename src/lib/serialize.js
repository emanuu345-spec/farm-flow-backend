const { fromDbDate, activityTime } = require('./dates');
const { low } = require('./validate');

// Database rows -> the JSON shapes the frontend already uses (lowercase enums,
// YYYY-MM-DD dates). farmId is never sent back.

const cow = (c) => ({
  id: c.id, tag: c.tag, name: c.name, type: low(c.type), status: low(c.status),
  dailyAverage: c.dailyAverage, lastCalving: fromDbDate(c.lastCalving), notes: c.notes ?? null,
});

const milk = (m) => ({
  id: m.id, date: fromDbDate(m.date), time: low(m.shift), cowId: m.cowId, cowName: m.cow?.name ?? '', litres: m.litres, notes: m.notes ?? null,
});

const sale = (s) => ({
  id: s.id, date: fromDbDate(s.date), customer: s.customer, category: low(s.category), litres: s.litres, rate: s.rate,
  amount: s.amount, status: low(s.status), paymentRef: s.paymentRef ?? null, overrideReason: s.overrideReason ?? null,
  customerId: s.customerId ?? null, onAccount: Boolean(s.onAccount), invoiceId: s.invoiceId ?? null,
});

const expense = (e) => ({
  id: e.id, date: fromDbDate(e.date), category: low(e.category), supplier: e.supplier, description: e.description, fromBill: Boolean(e.billPaymentId),
  amount: e.amount, paymentStatus: low(e.paymentStatus),
});

const supplier = (s) => ({ id: s.id, name: s.name, role: s.role, phone: s.phone, status: low(s.status), notes: s.notes ?? null });

const payment = (p) => ({
  id: p.id, transactionId: p.transactionId, amount: p.amount, phone: p.phone, customer: p.customer, litres: p.litres,
  status: low(p.status), receivedAt: p.receivedAt.toISOString(),
});

const activity = (a) => ({ id: a.id, type: low(a.type), title: a.title, detail: a.detail, time: activityTime(a.createdAt), at: a.createdAt.toISOString() });

module.exports = { cow, milk, sale, expense, supplier, payment, activity };
