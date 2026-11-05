const express = require('express');
const rateLimit = require('express-rate-limit');
const crypto = require('node:crypto');
const { scoped, withFarm } = require('../lib/tenant');
const { logActivity } = require('../lib/activity');
const { autoMatchByPhone } = require('../lib/matching');
const { z, text } = require('../lib/validate');

// Each farm has its OWN Till and its OWN secret callback URL. A payment is booked to
// the farm that owns the URL's token, so it can never land on another farm.
//
//   Owner (behind farmAuth + requireOwner), mounted at /api/till-settings:
//     GET   /     is a Till set up? shortcode and on/off (never the token)
//     POST  /     { shortcode? } create or ROTATE the callback URL (shown ONCE)
//     PATCH /     { shortcode?, active? }
//
//   Safaricom Daraja (public; the secret in the URL is the only credential), mounted at /api/till:
//     POST /confirmation/:token   C2B payment confirmation
//     POST /validation/:token     C2B validation (only if Safaricom enabled it for the shortcode)
//
// Register the URLs with Daraja. Daraja rejects URLs containing words like "mpesa" or "sql",
// so the token is hex and the path says "till".

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');
const publicBase = () => (process.env.API_PUBLIC_URL || '').trim().replace(/\/+$/, '');

// Daraja sends TransTime as yyyyMMddHHmmss in Kenyan time.
function darajaTime(value) {
  const m = String(value || '').match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
  if (!m) return new Date();
  const date = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+03:00`);
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

const Confirmation = z.object({
  TransID: z.string().trim().min(1).max(40),
  TransAmount: z.coerce.number().min(0).max(10_000_000),
  TransTime: z.string().optional(),
  BusinessShortCode: z.coerce.string().max(20).optional(),
  MSISDN: z.coerce.string().max(80).optional(),
  FirstName: z.string().max(60).optional(),
  MiddleName: z.string().max(60).optional(),
  LastName: z.string().max(60).optional(),
  BillRefNumber: z.string().max(60).optional(),
});

function ownerRoutes({ prisma }) {
  const router = express.Router();
  const Shortcode = z.string().trim().regex(/^\d{4,10}$/, 'A Till or shortcode is 4 to 10 digits');

  const view = (c) => ({ configured: Boolean(c), shortcode: c?.shortcode ?? null, active: c?.active ?? false });
  const conflict = (err, res) => {
    if (err && err.code === 'P2002') return res.status(409).json({ error: 'That Till number is already used by another farm.' });
    throw err;
  };

  router.get('/', async (req, res) => {
    res.json(view(await prisma.tillConfig.findFirst({ where: scoped(req) })));
  });

  router.post('/', async (req, res) => {
    const { shortcode } = z.object({ shortcode: Shortcode.optional() }).parse(req.body ?? {});
    const token = crypto.randomBytes(32).toString('hex');
    try {
      const existing = await prisma.tillConfig.findFirst({ where: scoped(req) });
      if (existing) {
        // Rotating: the old URL stops working immediately.
        await prisma.tillConfig.updateMany({ where: scoped(req), data: { callbackToken: hashToken(token), active: true, ...(shortcode ? { shortcode } : {}) } });
      } else {
        await prisma.tillConfig.create({ data: withFarm(req, { callbackToken: hashToken(token), shortcode: shortcode ?? null }) });
      }
    } catch (err) {
      return conflict(err, res);
    }
    const config = await prisma.tillConfig.findFirst({ where: scoped(req) });
    const confirmationPath = `/api/till/confirmation/${token}`;
    const validationPath = `/api/till/validation/${token}`;
    res.status(201).json({
      ...view(config),
      note: 'Copy these into Daraja now. For safety they are shown only once; set up again to get a new one.',
      confirmationPath, validationPath,
      confirmationUrl: publicBase() ? publicBase() + confirmationPath : null,
      validationUrl: publicBase() ? publicBase() + validationPath : null,
    });
  });

  router.patch('/', async (req, res) => {
    const body = z.object({ shortcode: Shortcode.optional(), active: z.boolean().optional() }).parse(req.body ?? {});
    try {
      const { count } = await prisma.tillConfig.updateMany({ where: scoped(req), data: body });
      if (!count) return res.status(404).json({ error: 'Set up your Till first' });
    } catch (err) {
      return conflict(err, res);
    }
    res.json(view(await prisma.tillConfig.findFirst({ where: scoped(req) })));
  });

  return router;
}

function publicRoutes({ prisma, callbackLimit = 600, probeLimit = 30 }) {
  const router = express.Router();
  // Normal Safaricom traffic is allowed in volume; wrong-token guesses are capped hard.
  const volume = rateLimit({ windowMs: 60_000, limit: callbackLimit, standardHeaders: false, legacyHeaders: false, message: { ResultCode: 'C2B00016', ResultDesc: 'Rejected' } });
  const probes = rateLimit({ windowMs: 15 * 60_000, limit: probeLimit, skipSuccessfulRequests: true, standardHeaders: false, legacyHeaders: false, message: { error: 'Not found' } });

  const configFor = async (token) => {
    if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return null;
    const config = await prisma.tillConfig.findUnique({ where: { callbackToken: hashToken(token) } });
    return config && config.active ? config : null;
  };

  router.post('/confirmation/:token', volume, probes, async (req, res) => {
    const config = await configFor(req.params.token);
    if (!config) return res.status(404).json({ error: 'Not found' });

    const parsed = Confirmation.safeParse(req.body);
    if (!parsed.success) {
      console.error('Unreadable Daraja confirmation', parsed.error.issues);
      return res.status(400).json({ ResultCode: 'C2B00016', ResultDesc: 'Rejected' });
    }
    const input = parsed.data;
    // The farm is whoever owns the URL. If the farm saved its Till number, the payment
    // must be for that Till too.
    if (config.shortcode && input.BusinessShortCode && input.BusinessShortCode !== config.shortcode) {
      console.error(`Till mismatch for farm ${config.farmId}: got ${input.BusinessShortCode}`);
      return res.status(400).json({ ResultCode: 'C2B00016', ResultDesc: 'Rejected' });
    }

    const farmId = config.farmId;
    const ctx = { farmId };
    const farm = await prisma.farm.findUnique({ where: { id: farmId } });
    const transactionId = input.TransID.toUpperCase();
    const amount = Math.round(input.TransAmount);
    const customer = ([input.FirstName, input.MiddleName, input.LastName].filter(Boolean).join(' ') || input.BillRefNumber || 'M-Pesa customer').slice(0, 120);

    // A sale already entered with this M-Pesa code and the same amount settles it.
    const sale = await prisma.sale.findFirst({ where: { farmId, paymentRef: transactionId } });
    const matched = Boolean(sale && sale.amount === amount);
    // Daraja does not know litres, so otherwise estimate them from the standard rate.
    const litres = matched ? sale.litres : farm.standardRate > 0 ? Math.round((amount / farm.standardRate) * 10) / 10 : 0;

    try {
      const created = await prisma.mpesaPayment.create({
        data: withFarm(ctx, { transactionId, amount, phone: input.MSISDN || '', customer, litres, status: matched ? 'MATCHED' : 'REVIEW', receivedAt: darajaTime(input.TransTime) }),
      });
      await logActivity(prisma, ctx, { type: 'payment', title: matched ? 'Payment matched' : 'Payment needs review', detail: `${customer} · KES ${amount.toLocaleString('en-KE')}` });
      // A payer whose full phone number belongs to exactly one customer account is linked at once.
      if (!matched) await autoMatchByPhone(prisma, ctx, created).catch((err) => console.error('Phone match failed', err));
    } catch (err) {
      // Safaricom retries callbacks. A repeat of the same code is acknowledged, never duplicated.
      if (!(err && err.code === 'P2002')) throw err;
    }
    return res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  });

  router.post('/validation/:token', volume, probes, async (req, res) => {
    const config = await configFor(req.params.token);
    if (!config) return res.status(404).json({ error: 'Not found' });
    return res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  });

  return router;
}

module.exports = { ownerRoutes, publicRoutes };
