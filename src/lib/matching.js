// Linking an M-Pesa payment to the unpaid milk it pays for.
//
//   - By PHONE (automatic): when the payer's full phone number belongs to exactly ONE customer account
//     that owes money, the payment is applied to that customer at once. Two people can share a name,
//     never a phone number, so this is safe.
//   - By NAME (suggestion only): unpaid sales whose customer name matches the payer's name are offered
//     to the owner, who confirms with one tap. Nothing is linked by name alone.
const { scoped, withFarm } = require('./tenant');
const { kenyanPhone } = require('./sms');
const { localDate, dayStart, fromDbDate } = require('./dates');
const { loadLedgers, settleCustomer } = require('./ledger');
const { logActivity } = require('./activity');

// The last 9 digits of a FULL phone number. Masked numbers (0722***456) and hashed MSISDNs give null.
function fullPhone(raw) {
  const p = kenyanPhone(raw);
  return p ? p.slice(-9) : null;
}

// The extra numbers that pay for a customer (stored as "712345678,733999888").
const payerPhoneList = (c) => String(c.payerPhones || '').split(',').map((x) => x.trim()).filter(Boolean);

const words = (s) => String(s || '').toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter((w) => w.length >= 2);

// "NORA WANJIKU" pays; a sale was written as "Nora" or "nora wanjiku" or "Mama Nora": all match.
// Every word of the shorter name must appear in the longer one.
function sameName(a, b) {
  const x = words(a); const y = words(b);
  if (!x.length || !y.length) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.every((w) => long.includes(w));
}

// What part of an M-Pesa payment is already used (customer payments + loose sales marked paid with its code).
async function appliedOf(prisma, req, payment) {
  const [cp, sales] = await Promise.all([
    prisma.customerPayment.findMany({ where: scoped(req, { mpesaPaymentId: payment.id }) }),
    prisma.sale.findMany({ where: scoped(req, { paymentRef: payment.transactionId }) }),
  ]);
  return cp.reduce((n, p) => n + p.amount, 0) + sales.filter((s) => !s.onAccount && s.status === 'PAID').reduce((n, s) => n + s.amount, 0);
}

/** Applies a new payment to the one customer account with the payer's phone, if any owes money. */
async function autoMatchByPhone(prisma, req, payment) {
  const key = fullPhone(payment.phone);
  if (!key) return null;
  const customers = (await prisma.customer.findMany({ where: scoped(req, { active: true }) })).filter((c) => fullPhone(c.phone) === key || payerPhoneList(c).includes(key));
  if (customers.length !== 1) return null; // nobody, or (wrongly) two accounts with one phone: let the owner decide
  const customer = customers[0];
  const { ledger } = (await loadLedgers(prisma, req, [customer])).get(customer.id);
  if (ledger.balance <= 0) return null;
  const amount = payment.amount - (await appliedOf(prisma, req, payment));
  if (amount <= 0) return null;
  await prisma.customerPayment.create({
    data: withFarm(req, { customerId: customer.id, invoiceId: null, amount, method: 'MPESA', reference: payment.transactionId, mpesaPaymentId: payment.id, paidOn: dayStart(localDate(new Date(payment.receivedAt))), note: 'Matched by phone number' }),
  });
  await prisma.mpesaPayment.updateMany({ where: scoped(req, { id: payment.id }), data: { status: 'MATCHED' } });
  const settled = await settleCustomer(prisma, req, customer.id);
  await logActivity(prisma, req, { type: 'payment', title: 'Payment matched by phone', detail: `${customer.name} · KES ${amount.toLocaleString('en-KE')} · still owes KES ${Math.max(0, settled.ledger.balance).toLocaleString('en-KE')}` });
  return { customerId: customer.id, customer: customer.name, amount, balance: settled.ledger.balance };
}

/**
 * Unpaid milk that may belong to this payer (same name), grouped per person, for the owner to confirm.
 * amountMatches: the payment is exactly what that person owes (or exactly one of their sales).
 */
function suggestionsFor(payment, pendingSales, customers) {
  const byId = new Map(customers.map((c) => [c.id, c]));
  const groups = new Map();
  for (const s of pendingSales) {
    const name = s.customerId ? byId.get(s.customerId)?.name || s.customer : s.customer;
    if (!sameName(name, payment.customer)) continue;
    const key = s.customerId || `name:${name.trim().toLowerCase()}`;
    const g = groups.get(key) || { key, customerId: s.customerId || null, name, phone: s.customerId ? byId.get(s.customerId)?.phone || '' : '', sales: [] };
    g.sales.push(s);
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => {
    const sales = g.sales.sort((a, b) => new Date(a.date) - new Date(b.date));
    const total = sales.reduce((n, s) => n + s.amount, 0);
    return {
      customerId: g.customerId, name: g.name, phone: g.phone,
      saleIds: sales.map((s) => s.id), total, litres: Math.round(sales.reduce((n, s) => n + s.litres, 0) * 10) / 10,
      dates: sales.map((s) => fromDbDate(s.date)),
      amountMatches: total === payment.amount || sales.some((s) => s.amount === payment.amount),
    };
  }).sort((a, b) => Number(b.amountMatches) - Number(a.amountMatches));
}

module.exports = { fullPhone, payerPhoneList, sameName, appliedOf, autoMatchByPhone, suggestionsFor };
