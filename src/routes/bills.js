const express = require('express');
const { Prisma } = require('@prisma/client');
const { scoped, withFarm } = require('../lib/tenant');
const { z, text, IsoDate, up, low, dbDate, EXPENSE_CATEGORIES } = require('../lib/validate');
const { localDate, fromDbDate } = require('../lib/dates');
const { logActivity } = require('../lib/activity');
const { billOut, paymentOut, summarize, statusFor, defaultDueDate } = require('../lib/bills');

// Mounted at /api/bills behind farmAuth + gate('expenses'): reading needs expenses:view, adding bills
// and payments expenses:write, deleting expenses:delete. See src/lib/bills.js for how bills reach reports.
//
//   GET    /                      bills (?status=open|overdue|paid|all, ?supplier=<id or name>)
//   GET    /summary               what we owe: totals, by age past due, by supplier, due soon
//   GET    /credit-costs          costs recorded "on credit" that could be moved into bills
//   POST   /from-expense/:id      move a credit cost into a bill (the credit cost is removed)
//   POST   /                      add a bill        GET /:id   PATCH /:id   DELETE /:id (no payments yet)
//   POST   /:id/payments          pay all or part of a bill (also records a paid cost)
//   DELETE /payments/:id          undo a payment (removes its cost too)
//   GET/PUT/DELETE /:id/file      photo or PDF of the paper bill
const Line = z.object({
  description: text(120).min(1),
  quantity: z.number().min(0).max(1_000_000),
  unitPrice: z.number().min(0).max(100_000_000),
});

const BillBody = z.object({
  supplierId: text(40).nullable().optional(),
  supplier: text(120).optional(),
  number: text(40).default(''),
  billDate: IsoDate,
  dueDate: IsoDate.optional(),
  category: z.enum(EXPENSE_CATEGORIES),
  description: text(300).default(''),
  lines: z.array(Line).max(50).nullable().optional(),
  total: z.number().int().min(1).max(100_000_000).optional(),
  notes: text(500).nullable().optional(),
});

const PaymentBody = z.object({
  amount: z.number().int().min(1).max(100_000_000),
  method: z.enum(['cash', 'mpesa', 'bank', 'other']),
  reference: text(60).optional(),
  paidOn: IsoDate.optional(),
  note: text(300).optional(),
});

const FileBody = z.object({
  name: text(120).min(1),
  type: z.enum(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']),
  data: z.string().regex(/^[A-Za-z0-9+/]+=*$/, 'Not a valid file'),
});
// The API takes up to 1 MB of JSON; base64 makes files a third bigger.
const MAX_FILE_BYTES = 700 * 1024;

class BillError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const kes = (n) => `KES ${Number(n).toLocaleString('en-KE')}`;
const lineTotal = (lines) => lines.reduce((sum, l) => sum + Math.round(l.quantity * l.unitPrice), 0);
const cleanLines = (lines) => lines.map((l) => ({ ...l, amount: Math.round(l.quantity * l.unitPrice) }));

module.exports = function billRoutes({ prisma }) {
  const router = express.Router();

  const handle = (fn) => async (req, res, next) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof BillError) return res.status(err.status).json({ error: err.message });
      return next(err);
    }
  };

  const findBill = async (req, id, db = prisma) => {
    const bill = await db.supplierBill.findFirst({ where: scoped(req, { id }) });
    if (!bill) throw new BillError(404, 'Bill not found');
    return bill;
  };

  // Who the bill is from: a farm contact (supplierId) or a typed name.
  const resolveSupplier = async (req, input) => {
    if (input.supplierId) {
      const contact = await prisma.supplier.findFirst({ where: scoped(req, { id: input.supplierId }) });
      if (!contact) throw new BillError(404, 'That supplier is not in your contacts');
      return { supplierId: contact.id, supplierName: contact.name };
    }
    const name = (input.supplier || '').trim();
    if (!name) throw new BillError(400, 'Choose a supplier or type their name');
    return { supplierId: null, supplierName: name };
  };

  // The total comes from the lines when there are any, otherwise from the total typed in.
  const totalFrom = (input) => {
    if (input.lines && input.lines.length) return lineTotal(input.lines);
    if (input.total) return input.total;
    throw new BillError(400, 'Enter the bill total or at least one line');
  };

  router.get('/', handle(async (req, res) => {
    const today = localDate();
    let bills = (await prisma.supplierBill.findMany({ where: scoped(req), orderBy: { dueDate: 'asc' } })).map((b) => billOut(b, today));
    const { status = 'all', supplier } = req.query;
    if (status === 'open') bills = bills.filter((b) => b.balance > 0);
    else if (status === 'overdue') bills = bills.filter((b) => b.overdue);
    else if (status === 'paid') bills = bills.filter((b) => b.status === 'paid');
    if (supplier) {
      const key = String(supplier).toLowerCase();
      bills = bills.filter((b) => b.supplierId === supplier || b.supplier.toLowerCase() === key);
    }
    res.json(bills);
  }));

  router.get('/summary', handle(async (req, res) => {
    res.json(summarize(await prisma.supplierBill.findMany({ where: scoped(req) })));
  }));

  router.get('/credit-costs', handle(async (req, res) => {
    const rows = await prisma.expense.findMany({ where: scoped(req, { paymentStatus: 'CREDIT', billPaymentId: null }), orderBy: { date: 'desc' } });
    res.json(rows.map((e) => ({ id: e.id, date: fromDbDate(e.date), category: low(e.category), supplier: e.supplier, description: e.description, amount: e.amount })));
  }));

  router.post('/from-expense/:id', handle(async (req, res) => {
    const input = z.object({ dueDate: IsoDate.optional(), supplierId: text(40).optional(), number: text(40).optional() }).parse(req.body || {});
    const expense = await prisma.expense.findFirst({ where: scoped(req, { id: req.params.id }) });
    if (!expense) throw new BillError(404, 'Cost not found');
    if (expense.paymentStatus !== 'CREDIT' || expense.billPaymentId) throw new BillError(409, 'Only costs recorded on credit can be moved into bills');
    const who = input.supplierId
      ? await resolveSupplier(req, { supplierId: input.supplierId })
      : await resolveSupplier(req, { supplier: expense.supplier || 'Unknown supplier' });
    if (!who.supplierId) {
      const contacts = await prisma.supplier.findMany({ where: scoped(req) });
      const match = contacts.find((c) => c.name.trim().toLowerCase() === who.supplierName.toLowerCase());
      if (match) who.supplierId = match.id;
    }
    const billDate = fromDbDate(expense.date);
    const bill = await prisma.$transaction(async (tx) => {
      const created = await tx.supplierBill.create({
        data: withFarm(req, {
          ...who, number: input.number || '', billDate: expense.date, dueDate: dbDate(input.dueDate || defaultDueDate(billDate)),
          category: expense.category, description: expense.description || '', total: Math.round(expense.amount), amountPaid: 0, status: 'UNPAID',
          notes: 'Moved from a cost recorded on credit',
        }),
      });
      await tx.expense.deleteMany({ where: scoped(req, { id: expense.id }) });
      return created;
    });
    await logActivity(prisma, req, { type: 'expense', title: 'Credit cost moved to bills', detail: `${bill.supplierName} · ${kes(bill.total)}` });
    res.status(201).json(billOut(bill));
  }));

  router.get('/:id', handle(async (req, res) => {
    const bill = await findBill(req, req.params.id);
    const payments = await prisma.supplierPayment.findMany({ where: scoped(req, { billId: bill.id }), orderBy: { paidOn: 'asc' } });
    res.json({ ...billOut(bill), payments: payments.map(paymentOut) });
  }));

  router.post('/', handle(async (req, res) => {
    const input = BillBody.parse(req.body);
    const who = await resolveSupplier(req, input);
    const total = totalFrom(input);
    const dueDate = input.dueDate || defaultDueDate(input.billDate);
    if (dueDate < input.billDate) throw new BillError(400, 'The due date cannot be before the bill date');
    const data = withFarm(req, {
      ...who, number: input.number, billDate: dbDate(input.billDate), dueDate: dbDate(dueDate), category: up(input.category),
      description: input.description, total, amountPaid: 0, status: 'UNPAID', notes: input.notes || null,
    });
    if (input.lines && input.lines.length) data.lines = cleanLines(input.lines);
    const bill = await prisma.supplierBill.create({ data });
    await logActivity(prisma, req, { type: 'expense', title: 'Supplier bill added', detail: `${bill.supplierName} · ${kes(total)} · due ${dueDate}` });
    res.status(201).json(billOut(bill));
  }));

  router.patch('/:id', handle(async (req, res) => {
    const bill = await findBill(req, req.params.id);
    const input = BillBody.partial().parse(req.body);
    const data = {};
    if (input.supplierId !== undefined || input.supplier !== undefined) Object.assign(data, await resolveSupplier(req, input));
    if (input.number !== undefined) data.number = input.number;
    if (input.description !== undefined) data.description = input.description;
    if (input.notes !== undefined) data.notes = input.notes || null;
    if (input.category !== undefined) data.category = up(input.category);
    if (input.billDate !== undefined) data.billDate = dbDate(input.billDate);
    if (input.dueDate !== undefined) data.dueDate = dbDate(input.dueDate);
    if (input.lines !== undefined) {
      if (input.lines && input.lines.length) {
        data.lines = cleanLines(input.lines);
        data.total = lineTotal(input.lines);
      } else {
        data.lines = Prisma.DbNull;
      }
    }
    if (input.total !== undefined && !(input.lines && input.lines.length)) data.total = input.total;
    const billDate = input.billDate || fromDbDate(bill.billDate);
    const dueDate = input.dueDate || fromDbDate(bill.dueDate);
    if (dueDate < billDate) throw new BillError(400, 'The due date cannot be before the bill date');
    const total = data.total ?? bill.total;
    if (total < bill.amountPaid) throw new BillError(400, `The total cannot be less than the ${kes(bill.amountPaid)} already paid`);
    if (total < 1) throw new BillError(400, 'Enter the bill total or at least one line');
    data.status = statusFor(total, bill.amountPaid);

    await prisma.$transaction(async (tx) => {
      await tx.supplierBill.updateMany({ where: scoped(req, { id: bill.id }), data });
      // Keep the costs made by this bill's payments in step with the bill.
      if (data.category || data.supplierName) {
        const payments = await tx.supplierPayment.findMany({ where: scoped(req, { billId: bill.id }) });
        const ids = payments.map((p) => p.expenseId).filter(Boolean);
        if (ids.length) {
          await tx.expense.updateMany({
            where: scoped(req, { id: { in: ids } }),
            data: { ...(data.category ? { category: data.category } : {}), ...(data.supplierName ? { supplier: data.supplierName } : {}) },
          });
        }
      }
    });
    res.json(billOut(await findBill(req, bill.id)));
  }));

  router.delete('/:id', handle(async (req, res) => {
    const bill = await findBill(req, req.params.id);
    if (await prisma.supplierPayment.count({ where: scoped(req, { billId: bill.id }) })) {
      throw new BillError(409, 'This bill has payments. Undo the payments first, then delete it.');
    }
    await prisma.$transaction(async (tx) => {
      await tx.supplierBillFile.deleteMany({ where: scoped(req, { billId: bill.id }) });
      await tx.supplierBill.deleteMany({ where: scoped(req, { id: bill.id }) });
    });
    res.status(204).end();
  }));

  router.post('/:id/payments', handle(async (req, res) => {
    const input = PaymentBody.parse(req.body);
    const reference = (input.reference || '').trim().toUpperCase();
    if (input.method === 'mpesa' && !/^[A-Z0-9]{10}$/.test(reference)) {
      throw new BillError(400, 'Enter the 10-character M-Pesa code from the confirmation SMS, e.g. SKA1B2C3D4');
    }
    const paidOn = input.paidOn || localDate();
    if (paidOn > localDate()) throw new BillError(400, 'The payment date cannot be in the future');

    const result = await prisma.$transaction(async (tx) => {
      const bill = await findBill(req, req.params.id, tx);
      const balance = bill.total - bill.amountPaid;
      if (balance <= 0) throw new BillError(409, 'This bill is already paid');
      if (input.amount > balance) throw new BillError(400, `That is more than the ${kes(balance)} still owed on this bill`);
      const payment = await tx.supplierPayment.create({
        data: withFarm(req, {
          billId: bill.id, amount: input.amount, method: up(input.method), reference: reference || null,
          paidOn: dbDate(paidOn), note: input.note || null,
        }),
      });
      const full = input.amount === balance && bill.amountPaid === 0;
      const what = [bill.number ? `Bill ${bill.number}` : 'Bill', bill.description].filter(Boolean).join(' · ');
      const expense = await tx.expense.create({
        data: withFarm(req, {
          date: dbDate(paidOn), category: bill.category, supplier: bill.supplierName, amount: input.amount, paymentStatus: 'PAID',
          description: `${what}${full ? '' : ' (part payment)'}`.slice(0, 300), billPaymentId: payment.id,
        }),
      });
      await tx.supplierPayment.updateMany({ where: scoped(req, { id: payment.id }), data: { expenseId: expense.id } });
      const amountPaid = bill.amountPaid + input.amount;
      await tx.supplierBill.updateMany({ where: scoped(req, { id: bill.id }), data: { amountPaid, status: statusFor(bill.total, amountPaid) } });
      return { bill: await findBill(req, bill.id, tx), payment: { ...payment, expenseId: expense.id } };
    });
    await logActivity(prisma, req, { type: 'payment', title: 'Supplier paid', detail: `${result.bill.supplierName} · ${kes(input.amount)} by ${input.method === 'mpesa' ? 'M-Pesa' : input.method}` });
    res.status(201).json({ bill: billOut(result.bill), payment: paymentOut(result.payment) });
  }));

  router.delete('/payments/:id', handle(async (req, res) => {
    const bill = await prisma.$transaction(async (tx) => {
      const payment = await tx.supplierPayment.findFirst({ where: scoped(req, { id: req.params.id }) });
      if (!payment) throw new BillError(404, 'Payment not found');
      const b = await findBill(req, payment.billId, tx);
      await tx.expense.deleteMany({ where: scoped(req, { billPaymentId: payment.id }) });
      await tx.supplierPayment.deleteMany({ where: scoped(req, { id: payment.id }) });
      const amountPaid = Math.max(0, b.amountPaid - payment.amount);
      await tx.supplierBill.updateMany({ where: scoped(req, { id: b.id }), data: { amountPaid, status: statusFor(b.total, amountPaid) } });
      return findBill(req, b.id, tx);
    });
    res.json(billOut(bill));
  }));

  router.get('/:id/file', handle(async (req, res) => {
    const bill = await findBill(req, req.params.id);
    const file = await prisma.supplierBillFile.findFirst({ where: scoped(req, { billId: bill.id }) });
    if (!file || !bill.attachmentName) throw new BillError(404, 'No photo or PDF on this bill');
    res.json({ name: bill.attachmentName, type: bill.attachmentType, data: Buffer.from(file.data).toString('base64') });
  }));

  router.put('/:id/file', handle(async (req, res) => {
    const bill = await findBill(req, req.params.id);
    const input = FileBody.parse(req.body);
    const data = Buffer.from(input.data, 'base64');
    if (!data.length) throw new BillError(400, 'The file is empty');
    if (data.length > MAX_FILE_BYTES) throw new BillError(413, 'That file is too big. Use a photo or a PDF under 700 KB.');
    await prisma.$transaction(async (tx) => {
      await tx.supplierBillFile.deleteMany({ where: scoped(req, { billId: bill.id }) });
      await tx.supplierBillFile.create({ data: withFarm(req, { billId: bill.id, data }) });
      await tx.supplierBill.updateMany({ where: scoped(req, { id: bill.id }), data: { attachmentName: input.name, attachmentType: input.type } });
    });
    res.json(billOut(await findBill(req, bill.id)));
  }));

  router.delete('/:id/file', handle(async (req, res) => {
    const bill = await findBill(req, req.params.id);
    await prisma.$transaction(async (tx) => {
      await tx.supplierBillFile.deleteMany({ where: scoped(req, { billId: bill.id }) });
      await tx.supplierBill.updateMany({ where: scoped(req, { id: bill.id }), data: { attachmentName: null, attachmentType: null } });
    });
    res.json(billOut(await findBill(req, bill.id)));
  }));

  return router;
};

