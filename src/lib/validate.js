const { z } = require('zod');
const { dayStart } = require('./dates');

// The API speaks lowercase ('milking', 'paid') to the frontend; the database
// stores UPPERCASE enums. These lists are the allowed lowercase values.
const COW_TYPES = ['milking', 'heifer', 'calf'];
const COW_STATUS = ['active', 'dry', 'sold', 'pregnant'];
const SHIFTS = ['morning', 'lunch', 'evening'];
const SALE_CATEGORIES = ['school', 'regular', 'home', 'kcc', 'local'];
const SALE_STATUS = ['paid', 'pending', 'internal'];
const EXPENSE_CATEGORIES = ['feed', 'hay', 'veterinary', 'labor', 'transport', 'other'];
const PAYMENT_STATUS = ['paid', 'credit'];
const SUPPLIER_STATUS = ['active', 'backup'];

const text = (max) => z.string().trim().max(max);
const IsoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a YYYY-MM-DD date')
  .refine((v) => {
    const d = new Date(`${v}T12:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, 'Not a real date');

const up = (value) => value.toUpperCase();
const low = (value) => value.toLowerCase();
const dbDate = (iso) => dayStart(iso);

module.exports = {
  z, text, IsoDate, up, low, dbDate,
  COW_TYPES, COW_STATUS, SHIFTS, SALE_CATEGORIES, SALE_STATUS, EXPENSE_CATEGORIES, PAYMENT_STATUS, SUPPLIER_STATUS,
};
