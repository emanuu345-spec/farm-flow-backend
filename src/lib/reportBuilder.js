// Builds the farm report for one period (a day, a week or a calendar month).
//
// What goes in a dairy farm report (drawn from how dairy herd and farm-finance reports are laid out):
//   production  litres, daily average, best and worst day, litres per shift, every day, each cow's output
//   allocation  litres milked versus litres sold or used, so nothing is unaccounted for
//   sales       revenue, average price per litre, who bought, paid versus waiting
//   costs       total, by category, bills still on credit
//   profit      net, margin, cost per litre
//   payments    M-Pesa received, confirmed and awaiting review
//   herd        animals by group and status
//   compare     the period before, with the change
// Money sections are left out entirely for roles that may not see money.
const { scoped } = require('./tenant');
const { addDays, dayStart, fromDbDate, daysBetween } = require('./dates');

const round1 = (n) => Math.round(n * 10) / 10;
const low = (v) => String(v || '').toLowerCase();
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const lastDayOfMonth = (month) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};
const monthLabel = (month) => `${MONTHS[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;
const prettyDay = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-KE', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const shortDay = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-KE', { timeZone: 'UTC', day: 'numeric', month: 'short' });

// Which days a period covers.
function periodRange(period, { date, month }) {
  if (period === 'monthly') return { from: `${month}-01`, to: lastDayOfMonth(month), label: `${monthLabel(month)} report` };
  if (period === 'weekly') return { from: addDays(date, -6), to: date, label: `Week of ${shortDay(addDays(date, -6))} to ${shortDay(date)}` };
  return { from: date, to: date, label: prettyDay(date) };
}

function previousRange(period, range, month) {
  if (period === 'monthly') {
    const [y, m] = month.split('-').map(Number);
    const prev = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
    return { from: `${prev}-01`, to: lastDayOfMonth(prev) };
  }
  const span = daysBetween(range.from, range.to) + 1;
  return { from: addDays(range.from, -span), to: addDays(range.from, -1) };
}

async function load(prisma, req, { from, to }, withMoney) {
  const dates = { gte: dayStart(from), lte: dayStart(to) };
  const stamp = { gte: new Date(`${from}T00:00:00+03:00`), lte: new Date(`${to}T23:59:59.999+03:00`) };
  const [milk, sales, expenses, payments] = await Promise.all([
    prisma.milkEntry.findMany({ where: scoped(req, { date: dates }) }),
    withMoney ? prisma.sale.findMany({ where: scoped(req, { date: dates }) }) : [],
    withMoney ? prisma.expense.findMany({ where: scoped(req, { date: dates }) }) : [],
    withMoney ? prisma.mpesaPayment.findMany({ where: scoped(req, { receivedAt: stamp }) }) : [],
  ]);
  return { milk, sales, expenses, payments };
}

function totals({ milk, sales, expenses }, withMoney) {
  const litres = milk.reduce((s, m) => s + m.litres, 0);
  const out = { litres: round1(litres) };
  if (withMoney) {
    out.revenue = sales.reduce((s, x) => s + x.amount, 0);
    out.costs = expenses.reduce((s, x) => s + x.amount, 0);
  }
  return out;
}

const change = (now, before) => (before > 0 ? Math.round(((now - before) / before) * 100) : null);

async function buildReport({ prisma, req, period, date, month, withMoney, farm }) {
  const range = periodRange(period, { date, month });
  const days = daysBetween(range.from, range.to) + 1;
  const data = await load(prisma, req, range, withMoney);
  const prevRange = previousRange(period, range, month);
  const prevData = await load(prisma, req, prevRange, withMoney);
  const cows = await prisma.cow.findMany({ where: scoped(req) });
  const cowById = new Map(cows.map((c) => [c.id, c]));

  // ── Production ──
  const perDay = new Map();
  const byShift = { morning: 0, lunch: 0, evening: 0 };
  const perCow = new Map();
  for (const m of data.milk) {
    const key = fromDbDate(m.date);
    perDay.set(key, (perDay.get(key) || 0) + m.litres);
    byShift[low(m.shift)] = (byShift[low(m.shift)] || 0) + m.litres;
    perCow.set(m.cowId, (perCow.get(m.cowId) || 0) + m.litres);
  }
  const daily = [];
  for (let i = 0; i < days; i += 1) {
    const d = addDays(range.from, i);
    daily.push({ date: d, litres: round1(perDay.get(d) || 0) });
  }
  const recorded = daily.filter((d) => d.litres > 0);
  const totalLitres = round1(data.milk.reduce((s, m) => s + m.litres, 0));
  const best = recorded.length ? recorded.reduce((a, b) => (b.litres > a.litres ? b : a)) : null;
  const worst = recorded.length ? recorded.reduce((a, b) => (b.litres < a.litres ? b : a)) : null;
  const cowRows = [...perCow.entries()].map(([id, litres]) => {
    const c = cowById.get(id);
    return { name: c ? c.name : 'Removed animal', tag: c ? c.tag : '', litres: round1(litres), perDay: round1(litres / days) };
  }).sort((a, b) => b.litres - a.litres);
  const milkingCows = cows.filter((c) => low(c.type) === 'milking' && low(c.status) !== 'sold');
  const silent = milkingCows.filter((c) => !perCow.has(c.id)).map((c) => ({ name: c.name, tag: c.tag }));
  const production = {
    totalLitres, daysRecorded: recorded.length, daysInPeriod: days,
    averagePerDay: recorded.length ? round1(totalLitres / recorded.length) : 0,
    best, worst, byShift: { morning: round1(byShift.morning), lunch: round1(byShift.lunch), evening: round1(byShift.evening) },
    daily, cows: cowRows, cowsWithNoMilk: silent,
    missingDays: daily.filter((d) => d.litres === 0).map((d) => d.date),
  };

  // ── Herd ──
  const herd = { total: cows.length, byType: {}, byStatus: {} };
  for (const c of cows) {
    herd.byType[low(c.type)] = (herd.byType[low(c.type)] || 0) + 1;
    herd.byStatus[low(c.status)] = (herd.byStatus[low(c.status)] || 0) + 1;
  }

  const prev = totals(prevData, withMoney);
  const now = totals(data, withMoney);
  const report = {
    period, label: range.label, from: range.from, to: range.to, month: period === 'monthly' ? month : null,
    generatedAt: new Date().toISOString(), farm: { name: farm?.name || '', location: farm?.location || '' },
    production, herd,
    comparison: { previousFrom: prevRange.from, previousTo: prevRange.to, litres: prev.litres, litresChange: change(now.litres, prev.litres) },
    highlights: [],
  };

  const notes = report.highlights;
  if (best) notes.push(`Best day: ${shortDay(best.date)} with ${best.litres} L.`);
  if (production.missingDays.length) notes.push(`${production.missingDays.length} day${production.missingDays.length === 1 ? '' : 's'} with no milk recorded: check these are real rest days and not missed entries.`);
  if (silent.length) notes.push(`${silent.length} milking cow${silent.length === 1 ? '' : 's'} had no milk recorded: ${silent.slice(0, 4).map((c) => c.name).join(', ')}${silent.length > 4 ? ' and more' : ''}.`);
  if (report.comparison.litresChange !== null) notes.push(`Production is ${report.comparison.litresChange >= 0 ? 'up' : 'down'} ${Math.abs(report.comparison.litresChange)}% on the previous ${period === 'monthly' ? 'month' : period === 'weekly' ? 'week' : 'day'}.`);

  if (!withMoney) return report;

  // ── Sales and allocation ──
  const byCategory = new Map();
  const byCustomer = new Map();
  let paid = 0; let waiting = 0; let internalLitres = 0;
  for (const s of data.sales) {
    const cat = low(s.category);
    const c = byCategory.get(cat) || { category: cat, litres: 0, amount: 0 };
    c.litres += s.litres; c.amount += s.amount; byCategory.set(cat, c);
    const cu = byCustomer.get(s.customer) || { customer: s.customer, litres: 0, amount: 0 };
    cu.litres += s.litres; cu.amount += s.amount; byCustomer.set(s.customer, cu);
    if (low(s.status) === 'paid') paid += s.amount;
    else if (low(s.status) === 'pending') waiting += s.amount;
    else internalLitres += s.litres;
  }
  const revenue = data.sales.reduce((s, x) => s + x.amount, 0);
  const soldLitres = round1(data.sales.reduce((s, x) => s + x.litres, 0));
  report.sales = {
    revenue, litres: soldLitres, averagePrice: soldLitres ? Math.round((revenue / soldLitres) * 10) / 10 : 0,
    paid, waiting, homeUseLitres: round1(internalLitres),
    byCategory: [...byCategory.values()].map((c) => ({ ...c, litres: round1(c.litres) })).sort((a, b) => b.amount - a.amount),
    topCustomers: [...byCustomer.values()].map((c) => ({ ...c, litres: round1(c.litres) })).sort((a, b) => b.amount - a.amount).slice(0, 8),
    overAllocated: data.sales.filter((s) => s.overrideReason).map((s) => ({ date: fromDbDate(s.date), customer: s.customer, litres: s.litres, reason: s.overrideReason })),
    daily: daily.map((d) => ({ date: d.date, amount: data.sales.filter((s) => fromDbDate(s.date) === d.date).reduce((s, x) => s + x.amount, 0) })),
  };
  report.allocation = { milked: totalLitres, allocated: soldLitres, unallocated: round1(totalLitres - soldLitres) };

  // ── Costs ──
  const expCat = new Map();
  for (const e of data.expenses) expCat.set(low(e.category), (expCat.get(low(e.category)) || 0) + e.amount);
  const costs = data.expenses.reduce((s, x) => s + x.amount, 0);
  report.costs = {
    total: costs,
    byCategory: [...expCat.entries()].map(([category, amount]) => ({ category, amount })).sort((a, b) => b.amount - a.amount),
    onCredit: data.expenses.filter((e) => low(e.paymentStatus) === 'credit').reduce((s, x) => s + x.amount, 0),
    biggest: [...data.expenses].sort((a, b) => b.amount - a.amount).slice(0, 5).map((e) => ({ date: fromDbDate(e.date), description: e.description, supplier: e.supplier, amount: e.amount })),
  };

  // ── Profit ──
  const net = revenue - costs;
  report.profit = {
    revenue, costs, net, margin: revenue > 0 ? Math.round((net / revenue) * 100) : null,
    costPerLitre: totalLitres ? Math.round((costs / totalLitres) * 10) / 10 : null,
    revenuePerLitre: totalLitres ? Math.round((revenue / totalLitres) * 10) / 10 : null,
    previous: { revenue: prev.revenue, costs: prev.costs, net: prev.revenue - prev.costs }, revenueChange: change(revenue, prev.revenue), costsChange: change(costs, prev.costs),
  };

  // ── Payments ──
  const confirmed = data.payments.filter((p) => low(p.status) === 'matched');
  report.payments = {
    count: data.payments.length, total: data.payments.reduce((s, p) => s + p.amount, 0),
    confirmedTotal: confirmed.reduce((s, p) => s + p.amount, 0), needsReview: data.payments.length - confirmed.length,
  };

  if (net < 0) notes.push(`Costs were higher than sales by KES ${Math.abs(net).toLocaleString('en-KE')}.`);
  else if (revenue > 0) notes.push(`Net result KES ${net.toLocaleString('en-KE')} (${report.profit.margin}% of sales).`);
  if (waiting > 0) notes.push(`KES ${waiting.toLocaleString('en-KE')} of sales are still waiting to be paid.`);
  if (report.costs.onCredit > 0) notes.push(`KES ${report.costs.onCredit.toLocaleString('en-KE')} of costs are on credit.`);
  if (report.sales.overAllocated.length) notes.push(`${report.sales.overAllocated.length} sale${report.sales.overAllocated.length === 1 ? ' was' : 's were'} recorded above the milk collected, with a reason given.`);
  if (report.allocation.unallocated > 0.5) notes.push(`${report.allocation.unallocated} L of milk was not allocated to any sale or use.`);
  if (report.payments.needsReview) notes.push(`${report.payments.needsReview} M-Pesa payment${report.payments.needsReview === 1 ? ' needs' : 's need'} review.`);
  return report;
}

module.exports = { buildReport, lastDayOfMonth, monthLabel };
