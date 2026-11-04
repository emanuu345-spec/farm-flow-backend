const express = require('express');
const { scoped, withFarm } = require('../lib/tenant');
const { logActivity } = require('../lib/activity');
const { z, text, up, SUPPLIER_STATUS } = require('../lib/validate');
const out = require('../lib/serialize');

const Body = z.object({
  name: text(120).min(1),
  role: text(80).min(1),
  phone: text(40),
  status: z.enum(SUPPLIER_STATUS).default('active'),
  notes: text(500).optional(),
});

// Mounted at /api/suppliers behind farmAuth.
module.exports = function supplierRoutes({ prisma, requireOwner }) {
  const router = express.Router();

  router.get('/', async (req, res) => {
    res.json((await prisma.supplier.findMany({ where: scoped(req), orderBy: { createdAt: 'desc' } })).map(out.supplier));
  });

  router.post('/', async (req, res) => {
    const input = Body.parse(req.body);
    const created = await prisma.supplier.create({ data: withFarm(req, { ...input, status: up(input.status), notes: input.notes || null }) });
    await logActivity(prisma, req, { type: 'herd', title: 'New farm contact added', detail: `${created.name} · ${created.role}` });
    res.status(201).json(out.supplier(created));
  });

  router.patch('/:id', async (req, res) => {
    const input = Body.partial().parse(req.body);
    const data = { ...input };
    if (input.status !== undefined) data.status = up(input.status);
    if (input.notes !== undefined) data.notes = input.notes || null;
    const { count } = await prisma.supplier.updateMany({ where: scoped(req, { id: req.params.id }), data });
    if (!count) return res.status(404).json({ error: 'Contact not found' });
    res.json(out.supplier(await prisma.supplier.findFirst({ where: scoped(req, { id: req.params.id }) })));
  });

  router.delete('/:id', async (req, res) => {
    const { count } = await prisma.supplier.deleteMany({ where: scoped(req, { id: req.params.id }) });
    if (!count) return res.status(404).json({ error: 'Contact not found' });
    res.status(204).end();
  });

  return router;
};
