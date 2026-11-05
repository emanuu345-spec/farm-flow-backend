const express = require('express');
const { z, text } = require('../lib/validate');
const { byAdmin } = require('../lib/audit');
const { platformSmsBalance, isSmsConfigured } = require('../lib/sms');
const { isStkConfigured } = require('../lib/daraja');
const { price, topUpOut } = require('../lib/smsCredits');

// Platform admin (you): the SMS business at a glance. Mounted at /api/platform/sms behind adminAuth.
//   GET  /                      Africa's Talking balance, money taken for SMS credit, credit held by farms
//   GET  /topups                the latest top-ups across all farms
//   POST /farms/:id/credits     add or remove credit by hand (a refund, free trial credit). Audited.
module.exports = function platformSmsRoutes({ prisma }) {
  const router = express.Router();

  router.get('/', async (_req, res) => {
    const [farms, paid, sent] = await Promise.all([
      prisma.farm.findMany({}),
      prisma.smsTopUp.findMany({ where: { status: 'PAID' } }),
      prisma.reminderLog.findMany({ where: { channel: 'SMS', status: 'SENT' } }),
    ]);
    let atBalance = null; let atError = null;
    try { atBalance = await platformSmsBalance(); } catch (err) { atError = err.message; }
    res.json({
      sendingEnabled: isSmsConfigured(), topUpEnabled: isStkConfigured(), pricePerSms: price(),
      africasTalkingBalance: atBalance, africasTalkingError: atError,
      creditsHeldByFarms: farms.reduce((n, f) => n + (f.smsCredits || 0), 0),
      paidTopUps: paid.filter((t) => !t.adjustment).length,
      moneyIn: paid.filter((t) => !t.adjustment).reduce((n, t) => n + (t.amountPaid ?? t.amount), 0),
      smsSent: sent.reduce((n, r) => n + (r.creditsUsed || 1), 0),
    });
  });

  router.get('/topups', async (_req, res) => {
    const [rows, farms] = await Promise.all([prisma.smsTopUp.findMany({ orderBy: { createdAt: 'desc' }, take: 100 }), prisma.farm.findMany({})]);
    const names = new Map(farms.map((f) => [f.id, f.name]));
    res.json(rows.map((t) => ({ ...topUpOut(t), farmId: t.farmId, farm: names.get(t.farmId) ?? null })));
  });

  router.post('/farms/:id/credits', async (req, res) => {
    const input = z.object({ credits: z.number().int().min(-100_000).max(100_000).refine((n) => n !== 0, 'Use a number other than 0'), reason: text(200).min(3) }).parse(req.body);
    const farm = await prisma.farm.findUnique({ where: { id: req.params.id } });
    if (!farm) return res.status(404).json({ error: 'Farm not found' });
    if ((farm.smsCredits || 0) + input.credits < 0) return res.status(409).json({ error: `That farm only has ${farm.smsCredits} credits` });
    await prisma.farm.updateMany({ where: { id: farm.id }, data: { smsCredits: { increment: input.credits } } });
    await prisma.smsTopUp.create({ data: { farmId: farm.id, amount: 0, credits: input.credits, phone: '-', status: 'PAID', adjustment: true, resultDesc: input.reason, paidAt: new Date() } });
    await byAdmin(prisma, req, { farmId: farm.id, action: 'sms.credits.adjust', detail: { credits: input.credits, reason: input.reason } });
    res.json({ credits: (await prisma.farm.findUnique({ where: { id: farm.id } })).smsCredits });
  });

  return router;
};
