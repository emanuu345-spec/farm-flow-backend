// Supplier bills: what the farm owes feed stores, vets, hay and transport people.
//
// The rule that keeps reports right (profit = sales - costs):
//   * A bill is NOT a cost by itself. It is a promise to pay.
//   * Every payment on a bill creates one PAID Expense, dated the day it was paid, in the bill's
//     category. So reports count a bill once, as money goes out, and part payments show up as
//     they happen. The Expense is tied to its payment (Expense.billPaymentId) and is changed or
//     removed only through the bill.
//   * A cost recorded earlier as an Expense "on credit" is already counted in reports. To track
//     it as a bill instead, move it (POST /api/bills/from-expense/:id): the credit Expense is
//     removed and a bill for the same amount takes its place, so it is never counted twice.
//     Recording the same purchase both as a credit cost and as a bill is the one way to double
//     count, which is why the Bills page lists credit costs and offers to move them.
const { localDate, fromDbDate, daysBetween, addDays } = require('./dates');
const { low } = require('./validate');

const DUE_SOON_DAYS = 7;
const AGE_BUCKETS = ['notDue', 'days1to30', 'days31to60', 'days61to90', 'over90'];
const ageBucket = (daysLate) => (daysLate <= 0 ? 'notDue' : daysLate <= 30 ? 'days1to30' : daysLate <= 60 ? 'days31to60' : daysLate <= 90 ? 'days61to90' : 'over90');

// Stored status from what has been paid.
const statusFor = (total, amountPaid) => (amountPaid >= total ? 'PAID' : amountPaid > 0 ? 'PARTIAL' : 'UNPAID');

// What the farmer sees: paid, part paid, unpaid, or overdue (unpaid or part paid and past the due date).
function billState(bill, today = localDate()) {
  const balance = Math.max(0, bill.total - bill.amountPaid);
  const due = fromDbDate(bill.dueDate);
  const dueInDays = daysBetween(today, due);
  const overdue = balance > 0 && dueInDays < 0;
  const stored = statusFor(bill.total, bill.amountPaid);
  const status = stored === 'PAID' ? 'paid' : overdue ? 'overdue' : stored === 'PARTIAL' ? 'partial' : 'unpaid';
  return { balance, status, overdue, daysOverdue: overdue ? -dueInDays : 0, dueInDays, dueSoon: balance > 0 && dueInDays >= 0 && dueInDays <= DUE_SOON_DAYS };
}

const billOut = (b, today = localDate()) => ({
  id: b.id,
  supplierId: b.supplierId ?? null,
  supplier: b.supplierName,
  number: b.number || '',
  billDate: fromDbDate(b.billDate),
  dueDate: fromDbDate(b.dueDate),
  category: low(b.category),
  description: b.description || '',
  lines: Array.isArray(b.lines) ? b.lines : null,
  total: b.total,
  amountPaid: b.amountPaid,
  notes: b.notes ?? null,
  attachment: b.attachmentName ? { name: b.attachmentName, type: b.attachmentType } : null,
  ...billState(b, today),
});

const paymentOut = (p) => ({
  id: p.id, billId: p.billId, amount: p.amount, method: low(p.method), reference: p.reference ?? null,
  paidOn: fromDbDate(p.paidOn), note: p.note ?? null, expenseId: p.expenseId ?? null,
});

// "What we owe": totals, by age past the due date, and by supplier.
function summarize(bills, today = localDate()) {
  const aging = Object.fromEntries(AGE_BUCKETS.map((k) => [k, 0]));
  const suppliers = new Map();
  let owed = 0; let overdue = 0; let dueSoon = 0; let openBills = 0;
  const upcoming = [];
  for (const b of bills) {
    const s = billState(b, today);
    if (s.balance <= 0) continue;
    openBills += 1;
    owed += s.balance;
    if (s.overdue) overdue += s.balance;
    if (s.dueSoon) dueSoon += s.balance;
    aging[ageBucket(s.daysOverdue)] += s.balance;
    if (s.overdue || s.dueSoon) upcoming.push(billOut(b, today));
    const key = b.supplierId || `name:${b.supplierName.trim().toLowerCase()}`;
    const row = suppliers.get(key) || { key, supplierId: b.supplierId ?? null, supplier: b.supplierName, owed: 0, overdue: 0, openBills: 0, nextDue: null };
    row.owed += s.balance;
    if (s.overdue) row.overdue += s.balance;
    row.openBills += 1;
    const due = fromDbDate(b.dueDate);
    if (!row.nextDue || due < row.nextDue) row.nextDue = due;
    suppliers.set(key, row);
  }
  upcoming.sort((a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : 0));
  return {
    owed, overdue, dueSoon, openBills, dueSoonDays: DUE_SOON_DAYS, aging,
    bySupplier: [...suppliers.values()].sort((a, b) => b.overdue - a.overdue || b.owed - a.owed),
    upcoming,
  };
}

const defaultDueDate = (billDate, days = 30) => addDays(billDate, days);

module.exports = { billState, billOut, paymentOut, summarize, statusFor, defaultDueDate, DUE_SOON_DAYS, AGE_BUCKETS };
