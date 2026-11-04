// Validation rules for farm records, shared by the normal routes and spreadsheet import,
// so a record is checked the same way however it arrives.
const { z, text, IsoDate, COW_TYPES, COW_STATUS, SHIFTS, SALE_CATEGORIES, SALE_STATUS, EXPENSE_CATEGORIES, PAYMENT_STATUS } = require('./validate');

const CowBody = z.object({
  tag: text(40).min(1),
  name: text(80).min(1),
  type: z.enum(COW_TYPES),
  status: z.enum(COW_STATUS),
  dailyAverage: z.number().min(0).max(100).optional(),
  lastCalving: z.union([IsoDate, z.literal('')]).optional(),
  notes: text(500).optional(),
});

const MilkBody = z.object({
  date: IsoDate,
  time: z.enum(SHIFTS),
  cowId: text(80).min(1),
  litres: z.number().min(0).max(100),
  notes: text(500).optional(),
});

const SaleBody = z.object({
  date: IsoDate,
  customer: text(120).min(1),
  category: z.enum(SALE_CATEGORIES),
  litres: z.number().min(0).max(100_000),
  rate: z.number().min(0).max(10_000),
  status: z.enum(SALE_STATUS),
  paymentRef: text(60).optional(),
  overrideReason: text(200).optional(),
});

const ExpenseBody = z.object({
  date: IsoDate,
  category: z.enum(EXPENSE_CATEGORIES),
  supplier: text(120),
  description: text(300),
  amount: z.number().min(0).max(100_000_000),
  paymentStatus: z.enum(PAYMENT_STATUS),
});

module.exports = { CowBody, MilkBody, SaleBody, ExpenseBody };
