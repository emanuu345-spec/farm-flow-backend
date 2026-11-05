// Invoices, invoice emails, SMS payment reminders and the automatic billing run.
// Routes (src/routes/billing.js) and the daily cron call these, so both behave the same.
const { scoped, withFarm } = require('./tenant');
const { localDate, dayStart, fromDbDate, addDays } = require('./dates');
const { loadLedgers, settleCustomer, addDaysIso } = require('./ledger');
const { kenyanPhone, senderFor, smsParts } = require('./sms');
const { spendCredits, refundCredits, LOW_CREDIT } = require('./smsCredits');
const { logActivity } = require('./activity');

class BillingError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const kes = (n) => `KES ${Math.round(n).toLocaleString('en-KE')}`;
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const niceDate = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-KE', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
const shortDate = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' });

// "M-Pesa Till 123456" / "M-Pesa Paybill 400200, Acc INV-2026-0003" / null when neither is set.
function payHow(farm, account) {
  if (farm.mpesaTill) return `M-Pesa Till ${farm.mpesaTill}`;
  if (farm.mpesaPaybill) return `M-Pesa Paybill ${farm.mpesaPaybill}, Acc ${(farm.paybillAccount || account || '').slice(0, 20)}`;
  return null;
}

// A short reminder that fits one SMS (160 GSM characters): plain ASCII, no emoji.
function reminderText({ farm, customer, amount, oldest, account }) {
  const first = (customer.name.trim().split(/\s+/)[0] || customer.name).slice(0, 15);
  const farmName = (farm.name || 'the farm').slice(0, 24);
  const how = payHow(farm, account);
  const since = oldest ? shortDate(oldest) : null;
  const msg = customer.language === 'sw'
    ? `Habari ${first}, deni lako la maziwa kwa ${farmName} ni ${kes(amount)}${since ? ` (tangu ${since})` : ''}. Tafadhali lipa kupitia ${how || 'M-Pesa au pesa taslimu'}. Asante!`
    : `Hi ${first}, you owe ${farmName} ${kes(amount)} for milk${since ? ` since ${since}` : ''}. Please pay via ${how || 'M-Pesa or cash'}. Thank you!`;
  return msg.length <= 160 ? msg : msg.replace(since ? (customer.language === 'sw' ? ` (tangu ${since})` : ` since ${since}`) : '', '').slice(0, 160);
}

function invoiceEmail({ farm, customer, invoice, sales }) {
  const iso = (d) => fromDbDate(d);
  const balance = invoice.total - invoice.amountPaid;
  const how = payHow(farm, invoice.number);
  const rows = sales
    .sort((a, b) => new Date(a.date) - new Date(b.date))
    .map((s) => `<tr><td style="padding:6px 8px;border-bottom:1px solid #eee">${niceDate(iso(s.date))}</td><td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right">${s.litres} L</td><td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right">${kes(s.rate)}</td><td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right">${kes(s.amount)}</td></tr>`)
    .join('');
  return {
    subject: `Invoice ${invoice.number} from ${farm.name}: ${kes(balance)} due ${niceDate(iso(invoice.dueDate))}`,
    html: `<div style="font-family:Arial,sans-serif;max-width:620px;margin:auto;padding:24px;color:#1f2d27">
  <h2 style="margin:0">${escapeHtml(farm.name)}</h2>
  <p style="margin:4px 0 0;color:#5b6b63">${escapeHtml(farm.location || '')}${farm.kraPin ? ` &middot; KRA PIN ${escapeHtml(farm.kraPin)}` : ''}</p>
  <h3 style="margin:24px 0 4px">Invoice ${escapeHtml(invoice.number)}</h3>
  <p style="margin:0">To: <b>${escapeHtml(customer.name)}</b></p>
  <p style="margin:4px 0 0">Milk delivered ${niceDate(iso(invoice.periodFrom))} to ${niceDate(iso(invoice.periodTo))} &middot; Issued ${niceDate(iso(invoice.issueDate))} &middot; <b>Due ${niceDate(iso(invoice.dueDate))}</b></p>
  <table style="width:100%;border-collapse:collapse;margin-top:16px;font-size:14px"><thead><tr style="background:#f3f1ea"><th style="padding:6px 8px;text-align:left">Date</th><th style="padding:6px 8px;text-align:right">Litres</th><th style="padding:6px 8px;text-align:right">Rate</th><th style="padding:6px 8px;text-align:right">Amount</th></tr></thead><tbody>${rows}</tbody></table>
  <p style="text-align:right;margin:12px 0 0">Total (${invoice.litres} L): <b>${kes(invoice.total)}</b></p>
  ${invoice.amountPaid ? `<p style="text-align:right;margin:4px 0 0">Paid: ${kes(invoice.amountPaid)}</p>` : ''}
  <p style="text-align:right;margin:4px 0 0;font-size:18px">Balance due: <b>${kes(balance)}</b></p>
  ${how ? `<p style="background:#f3f1ea;padding:12px;border-radius:10px;margin-top:20px">Pay by <b>${escapeHtml(how)}</b>. Please use <b>${escapeHtml(invoice.number)}</b> as the reference.</p>` : ''}
  ${invoice.notes ? `<p style="color:#5b6b63">${escapeHtml(invoice.notes)}</p>` : ''}
  <p style="color:#8a948f;font-size:12px;margin-top:24px">Sent with Farm Flow. This is a statement of milk supplied, not a KRA eTIMS tax invoice.</p>
</div>`,
  };
}

// Groups a customer's unbilled on-account milk between two dates into one numbered invoice.
async function createInvoice(prisma, req, { customer, from, to, dueDate, issueDate, notes }) {
  const issue = issueDate || localDate();
  const invoice = await prisma.$transaction(async (tx) => {
    const sales = (await tx.sale.findMany({ where: scoped(req, { customerId: customer.id }) }))
      .filter((s) => s.onAccount && !s.invoiceId && fromDbDate(s.date) >= from && fromDbDate(s.date) <= to);
    if (!sales.length) throw new BillingError(409, `${customer.name} has no unbilled milk between ${from} and ${to}.`);
    const farm = await tx.farm.update({ where: { id: req.farmId }, data: { invoiceSeq: { increment: 1 } } });
    const number = `${farm.invoicePrefix || 'INV'}-${issue.slice(0, 4)}-${String(farm.invoiceSeq).padStart(4, '0')}`;
    const dates = sales.map((s) => fromDbDate(s.date)).sort();
    const created = await tx.invoice.create({
      data: withFarm(req, {
        customerId: customer.id,
        number,
        periodFrom: dayStart(dates[0] < from ? dates[0] : from),
        periodTo: dayStart(to),
        issueDate: dayStart(issue),
        dueDate: dayStart(dueDate || addDaysIso(issue, customer.termsDays)),
        litres: Math.round(sales.reduce((sum, s) => sum + s.litres, 0) * 10) / 10,
        total: sales.reduce((sum, s) => sum + s.amount, 0),
        amountPaid: 0,
        status: 'DRAFT',
        sentAt: null,
        notes: notes || null,
      }),
    });
    await tx.sale.updateMany({ where: scoped(req, { id: { in: sales.map((s) => s.id) } }), data: { invoiceId: created.id } });
    return created;
  });
  await settleCustomer(prisma, req, customer.id);
  return prisma.invoice.findFirst({ where: scoped(req, { id: invoice.id }) });
}

async function logReminder(prisma, req, data) {
  return prisma.reminderLog.create({ data: withFarm(req, { invoiceId: null, error: null, automatic: false, ...data }) });
}

// Emails one invoice. Without an email service it is logged as "simulated" and NOT marked sent.
async function emailInvoice(prisma, req, { invoice, to, mailer, automatic = false }) {
  const [farm, customer, sales] = await Promise.all([
    prisma.farm.findUnique({ where: { id: req.farmId } }),
    prisma.customer.findFirst({ where: scoped(req, { id: invoice.customerId }) }),
    prisma.sale.findMany({ where: scoped(req, { invoiceId: invoice.id }) }),
  ]);
  const address = (to || customer.email || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw new BillingError(400, `Add an email address for ${customer.name} first.`);
  const mail = invoiceEmail({ farm, customer, invoice, sales });
  const base = { customerId: customer.id, invoiceId: invoice.id, channel: 'EMAIL', to: address, message: mail.subject, automatic };
  if (!mailer) {
    await logReminder(prisma, req, { ...base, status: 'SIMULATED', error: 'Email is not set up (BREVO_API_KEY, MAIL_FROM_EMAIL)' });
    return { delivered: false, simulated: true, to: address, message: 'Email is not set up on the server yet, so nothing was sent. Print the invoice or save it as PDF instead.' };
  }
  try {
    await mailer({ to: address, subject: mail.subject, html: mail.html });
  } catch (err) {
    await logReminder(prisma, req, { ...base, status: 'FAILED', error: String(err.message).slice(0, 300) });
    throw new BillingError(502, 'The email could not be sent. Check the address and try again.');
  }
  await logReminder(prisma, req, { ...base, status: 'SENT' });
  if (!invoice.sentAt) await prisma.invoice.updateMany({ where: scoped(req, { id: invoice.id }), data: { sentAt: new Date() } });
  await settleCustomer(prisma, req, customer.id);
  return { delivered: true, simulated: false, to: address, message: `Invoice ${invoice.number} emailed to ${address}.` };
}

// Sends one SMS asking a customer to pay what they owe. Respects opt-out.
async function remindCustomer(prisma, req, { customer, sms, automatic = false, farm }) {
  farm = farm || (await prisma.farm.findUnique({ where: { id: req.farmId } }));
  const { ledger, invoices } = (await loadLedgers(prisma, req, [customer])).get(customer.id);
  if (ledger.balance <= 0) throw new BillingError(409, `${customer.name} owes nothing right now.`);
  const phone = kenyanPhone(customer.phone);
  const openInvoice = invoices.filter((i) => ['SENT', 'PARTIAL', 'DRAFT'].includes(i.status)).sort((a, b) => new Date(a.dueDate) - new Date(b.dueDate))[0];
  const message = reminderText({ farm, customer, amount: ledger.balance, oldest: ledger.oldestUnpaid, account: openInvoice?.number || customer.name });
  const base = { customerId: customer.id, invoiceId: openInvoice?.id || null, channel: 'SMS', to: phone || customer.phone || '-', message, automatic };
  if (customer.smsOptOut) {
    await logReminder(prisma, req, { ...base, status: 'SKIPPED', error: 'Customer asked not to get SMS' });
    throw new BillingError(409, `${customer.name} asked not to receive SMS reminders.`, { skipped: true });
  }
  if (!phone) {
    await logReminder(prisma, req, { ...base, status: 'SKIPPED', error: 'No valid Kenyan phone number' });
    throw new BillingError(400, `Add a valid phone number for ${customer.name} (e.g. 0712 345 678).`);
  }
  const send = senderFor(sms);
  if (!send) {
    const log = await logReminder(prisma, req, { ...base, status: 'SIMULATED', error: 'SMS sending is not switched on yet' });
    return { delivered: false, simulated: true, to: phone, text: message, logId: log.id, message: 'SMS sending is not switched on yet, so nothing was sent and no credit was used. The message is saved in the history.' };
  }
  // Prepaid: the farm's SMS credit pays for it. Taken before sending, given back if the send fails.
  const parts = smsParts(message);
  if (!(await spendCredits(prisma, req.farmId, parts))) {
    await logReminder(prisma, req, { ...base, status: 'SKIPPED', error: 'No SMS credit left' });
    throw new BillingError(402, 'Your SMS credit is finished. Top up SMS credit with M-Pesa to keep sending reminders.', { code: 'NO_SMS_CREDIT' });
  }
  try {
    await send({ to: phone, message });
  } catch (err) {
    await refundCredits(prisma, req.farmId, parts);
    await logReminder(prisma, req, { ...base, status: 'FAILED', error: String(err.message).slice(0, 300) });
    throw new BillingError(502, 'The SMS could not be sent and no credit was used. Try again later.');
  }
  const log = await logReminder(prisma, req, { ...base, status: 'SENT', creditsUsed: parts });
  const left = (await prisma.farm.findUnique({ where: { id: req.farmId } })).smsCredits;
  if (left < LOW_CREDIT && left + parts >= LOW_CREDIT) {
    await logActivity(prisma, req, { type: 'payment', title: 'SMS credit running low', detail: `${left} SMS left. Top up under Invoices → Settings.` });
  }
  return { delivered: true, simulated: false, to: phone, text: message, logId: log.id, creditsLeft: left, message: `Reminder sent to ${phone}. ${left} SMS credit left.` };
}

// The billing period that ended most recently: last Monday-Sunday week, or last calendar month.
function lastPeriod(cycle, today) {
  if (cycle === 'WEEKLY') {
    const dow = (new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
    const thisMonday = addDays(today, -dow);
    return { from: addDays(thisMonday, -7), to: addDays(thisMonday, -1) };
  }
  const [y, m] = today.split('-').map(Number);
  const from = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 10);
  const to = new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10);
  return { from, to };
}

// Automatic jobs for one farm: invoice account customers whose period has ended (and email it),
// and SMS credit customers with overdue milk who were not reminded in the last `reminderDays`.
async function runBilling({ prisma, farmId, mailer, sms, today = localDate() }) {
  const req = { farmId };
  const summary = { invoices: 0, emailed: 0, reminders: 0, simulated: 0, skipped: 0, noCredit: false, errors: [] };
  const farm = await prisma.farm.findUnique({ where: { id: farmId } });
  if (!farm || farm.status !== 'ACTIVE') return summary;
  const customers = await prisma.customer.findMany({ where: scoped(req, { active: true }) });

  for (const customer of customers.filter((c) => c.kind === 'ACCOUNT' && c.autoInvoice)) {
    const { to } = lastPeriod(customer.billingCycle, today);
    try {
      const invoice = await createInvoice(prisma, req, { customer, from: '2000-01-01', to, issueDate: today, notes: null });
      summary.invoices += 1;
      if (customer.email) {
        const sent = await emailInvoice(prisma, req, { invoice, mailer, automatic: true });
        if (sent.delivered) summary.emailed += 1; else summary.simulated += 1;
      }
    } catch (err) {
      if (!(err instanceof BillingError && err.status === 409)) summary.errors.push(`${customer.name}: ${err.message}`);
    }
  }

  const reminders = customers.filter((c) => c.autoRemind && !c.smsOptOut);
  const ledgers = await loadLedgers(prisma, req, reminders, today);
  const recent = await prisma.reminderLog.findMany({ where: scoped(req, { channel: 'SMS', createdAt: { gte: new Date(Date.now() - Math.max(1, farm.reminderDays) * 86_400_000) } }) });
  for (const customer of reminders) {
    const { ledger } = ledgers.get(customer.id);
    if (ledger.overdue <= 0 || ledger.balance <= 0) continue;
    if (recent.some((r) => r.customerId === customer.id && ['SENT', 'SIMULATED'].includes(r.status))) continue;
    try {
      const result = await remindCustomer(prisma, req, { customer, sms, automatic: true, farm });
      if (result.delivered) summary.reminders += 1; else summary.simulated += 1;
    } catch (err) {
      // Out of SMS credit: stop for today rather than log a failure for every customer.
      if (err instanceof BillingError && err.extra?.code === 'NO_SMS_CREDIT') { summary.noCredit = true; break; }
      if (err instanceof BillingError) summary.skipped += 1; else summary.errors.push(`${customer.name}: ${err.message}`);
    }
  }
  if (summary.invoices || summary.reminders) {
    await logActivity(prisma, req, { type: 'payment', title: 'Automatic billing ran', detail: `${summary.invoices} invoices · ${summary.reminders} SMS reminders` });
  }
  return summary;
}

module.exports = { BillingError, kes, payHow, reminderText, invoiceEmail, createInvoice, emailInvoice, remindCustomer, runBilling, lastPeriod, logReminder };
