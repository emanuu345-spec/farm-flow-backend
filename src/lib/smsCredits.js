// Prepaid SMS credit. A farm buys credit with M-Pesa (SmsTopUp); each SMS part uses one credit.
// Set the price above what Africa's Talking charges you, so the platform never pays for a farm's SMS:
//   SMS_PRICE_KES     price of one SMS credit in KES (default 1)
//   SMS_TOPUP_PACKS   the amounts offered in the app, comma separated (default 100,250,500,1000)
//   SMS_TOPUP_MIN / SMS_TOPUP_MAX   limits for a custom amount (default 50 / 20000)

const price = () => Math.max(0.01, Number(process.env.SMS_PRICE_KES || 1));
const packs = () => String(process.env.SMS_TOPUP_PACKS || '100,250,500,1000').split(',').map((x) => Math.round(Number(x))).filter((x) => x > 0);
const limits = () => ({ min: Number(process.env.SMS_TOPUP_MIN || 50), max: Number(process.env.SMS_TOPUP_MAX || 20_000) });
const creditsFor = (amount) => Math.floor(Math.round(amount) / price() + 1e-9);
const LOW_CREDIT = 20;

// Takes `n` credits only if the farm has them (one atomic update, so two sends cannot overspend).
async function spendCredits(prisma, farmId, n) {
  const { count } = await prisma.farm.updateMany({ where: { id: farmId, smsCredits: { gte: n } }, data: { smsCredits: { increment: -n } } });
  return count === 1;
}

const refundCredits = (prisma, farmId, n) => prisma.farm.updateMany({ where: { id: farmId }, data: { smsCredits: { increment: n } } });

// Marks a pending top-up paid and adds its credits, exactly once (callback and status check may race).
async function settleTopUp(prisma, topUp, { paid, amount, receipt, resultDesc }) {
  if (!paid) {
    await prisma.smsTopUp.updateMany({ where: { id: topUp.id, status: 'PENDING' }, data: { status: 'FAILED', resultDesc: resultDesc || 'Not paid' } });
    return { credited: 0 };
  }
  const paidAmount = amount ?? topUp.amount;
  const credits = creditsFor(paidAmount);
  const { count } = await prisma.smsTopUp.updateMany({
    where: { id: topUp.id, status: 'PENDING' },
    data: { status: 'PAID', amountPaid: paidAmount, credits, mpesaReceipt: receipt || null, resultDesc: resultDesc || 'Paid', paidAt: new Date() },
  });
  if (count !== 1) return { credited: 0 }; // already settled
  await prisma.farm.updateMany({ where: { id: topUp.farmId }, data: { smsCredits: { increment: credits } } });
  await prisma.activity.create({ data: { farmId: topUp.farmId, type: 'PAYMENT', title: 'SMS credit added', detail: `${credits} SMS · KES ${paidAmount.toLocaleString('en-KE')}${receipt ? ` · ${receipt}` : ''}` } });
  return { credited: credits };
}

const topUpOut = (t) => ({
  id: t.id, amount: t.amount, amountPaid: t.amountPaid ?? null, credits: t.credits, phone: t.phone, status: t.status.toLowerCase(),
  receipt: t.mpesaReceipt ?? null, resultDesc: t.resultDesc ?? null, adjustment: Boolean(t.adjustment),
  at: new Date(t.createdAt).toISOString(), paidAt: t.paidAt ? new Date(t.paidAt).toISOString() : null,
});

module.exports = { price, packs, limits, creditsFor, spendCredits, refundCredits, settleTopUp, topUpOut, LOW_CREDIT };
