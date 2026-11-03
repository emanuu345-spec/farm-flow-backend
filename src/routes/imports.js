const express = require('express');
const { scoped, withFarm } = require('../lib/tenant');
const { logActivity } = require('../lib/activity');
const { localDate, fromDbDate } = require('../lib/dates');
const { z, text, up, dbDate } = require('../lib/validate');
const { CowBody, MilkBody, SaleBody, ExpenseBody } = require('../lib/schemas');

// Spreadsheet import (owner only). The browser reads the file and posts its rows:
//   POST /api/imports/excel  { filename, rows: [ {column: value, ...}, ... ] }
//
// The kind of sheet is detected from its column names (see the Imports page):
//   milk book  litres + (cowId | cow | tag)        sales  customer + litres
//   costs      amount + (supplier | category)      herd   tag + name
//
// Every row is checked like a normal entry. Bad rows are skipped and reported with their
// row number. Rows already in the farm are skipped, so importing a file twice does not
// double the records. Everything is saved to the signed-in owner's farm only; a farmId
// column in the sheet is ignored. Each kind is saved in one statement: all or nothing.

const MAX_ROWS = 5000;
const MAX_PROBLEMS = 10;
const Input = z.object({
  filename: text(200),
  rows: z.array(z.record(z.string(), z.unknown())).min(1, 'The file has no rows').max(MAX_ROWS, 'Split sheets over 5,000 rows into smaller files'),
});

// "Cow ID", "cow_id" and "cowid" are the same column.
const normalise = (row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key.trim().toLowerCase().replace(/[\s_-]+/g, ''), typeof value === 'string' ? value.trim() : value]));
const blank = (v) => v === undefined || v === null || v === '';
const lower = (v) => String(v ?? '').trim().toLowerCase();

// Returns null for an unreadable date, so the row is skipped rather than filed under today.
function sheetDate(value) {
  if (typeof value === 'number') return value > 0 ? new Date(Math.round((value - 25569) * 86_400_000)).toISOString().slice(0, 10) : null; // Excel serial
  const t = String(value ?? '').trim();
  if (!t) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  // Kenyan sheets write day first: 13/10/2026 or 13-10-2026.
  const dayFirst = t.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (dayFirst) {
    const [, day, month, year] = dayFirst;
    const iso = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
    const d = new Date(`${iso}T12:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.getUTCDate() === Number(day) ? iso : null;
  }
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? null : localDate(d);
}

const firstIssue = (zodError) => {
  const issue = zodError.issues[0];
  return issue ? `${issue.path.join('.') || 'row'}: ${issue.message}` : 'invalid row';
};

// A row is the sheet row number a person sees in Excel (the header is row 1).
function collect(rows, build) {
  const good = [];
  const problems = [];
  rows.forEach((row, i) => {
    const result = build(row);
    if (result.ok) good.push(result.value);
    else problems.push({ row: i + 2, reason: result.reason });
  });
  return { good, problems };
}

// Drops rows whose key is already stored, or repeats an earlier row in the same sheet.
function dropDuplicates(items, keyOf, existingKeys) {
  const seen = new Set(existingKeys);
  const fresh = [];
  let duplicates = 0;
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) duplicates += 1;
    else { seen.add(key); fresh.push(item); }
  }
  return { fresh, duplicates };
}

const dateSpan = (items) => {
  const dates = items.map((i) => i.date).sort();
  return dates.length ? { gte: dbDate(dates[0]), lte: dbDate(dates[dates.length - 1]) } : undefined;
};

module.exports = function importRoutes({ prisma }) {
  const router = express.Router();

  router.post('/excel', async (req, res) => {
    const input = Input.parse(req.body);
    const rows = input.rows.map(normalise);
    const headers = new Set(rows.flatMap((r) => Object.keys(r)));
    let sheet = 'unknown';
    let valid = { good: [], problems: [] };
    let duplicates = 0;
    let saved = 0;

    if (headers.has('litres') && (headers.has('cowid') || headers.has('cow') || headers.has('tag'))) {
      sheet = 'milk';
      // Cows come from THIS farm only, so a tag that belongs to another farm never matches.
      const cows = await prisma.cow.findMany({ where: scoped(req) });
      const byRef = new Map();
      cows.forEach((c) => [c.id, c.tag, c.name].forEach((ref) => byRef.set(lower(ref), c)));
      valid = collect(rows, (row) => {
        const cow = byRef.get(lower(row.cowid ?? row.cow ?? row.tag));
        if (!cow) return { ok: false, reason: 'Cow not found. Add it to the herd first' };
        if (blank(row.litres)) return { ok: false, reason: 'litres: missing' };
        const parsed = MilkBody.safeParse({ date: sheetDate(row.date), time: lower(blank(row.time) ? 'morning' : row.time), cowId: cow.id, litres: Number(row.litres), notes: blank(row.notes) ? undefined : String(row.notes) });
        return parsed.success ? { ok: true, value: parsed.data } : { ok: false, reason: firstIssue(parsed.error) };
      });
      const existing = valid.good.length ? await prisma.milkEntry.findMany({ where: scoped(req, { date: dateSpan(valid.good) }) }) : [];
      const key = (m) => `${m.date}|${lower(m.time ?? m.shift)}|${m.cowId}|${m.litres}`;
      const dedup = dropDuplicates(valid.good, key, existing.map((m) => key({ ...m, date: fromDbDate(m.date) })));
      duplicates = dedup.duplicates;
      saved = dedup.fresh.length ? (await prisma.milkEntry.createMany({ data: dedup.fresh.map((m) => withFarm(req, { cowId: m.cowId, date: dbDate(m.date), shift: up(m.time), litres: m.litres, notes: m.notes || null })) })).count : 0;
    } else if (headers.has('customer') && headers.has('litres')) {
      sheet = 'sales';
      const farm = await prisma.farm.findUnique({ where: { id: req.farmId } });
      valid = collect(rows, (row) => {
        if (blank(row.litres)) return { ok: false, reason: 'litres: missing' };
        const parsed = SaleBody.safeParse({
          date: sheetDate(row.date), customer: String(row.customer ?? ''), category: lower(blank(row.category) ? 'regular' : row.category),
          litres: Number(row.litres), rate: blank(row.rate) ? farm.standardRate : Number(row.rate), status: lower(blank(row.status) ? 'paid' : row.status),
          paymentRef: blank(row.paymentref) ? undefined : String(row.paymentref),
        });
        return parsed.success ? { ok: true, value: parsed.data } : { ok: false, reason: firstIssue(parsed.error) };
      });
      const existing = valid.good.length ? await prisma.sale.findMany({ where: scoped(req, { date: dateSpan(valid.good) }) }) : [];
      const key = (s) => `${s.date}|${lower(s.customer)}|${s.litres}|${s.rate}`;
      const dedup = dropDuplicates(valid.good, key, existing.map((s) => key({ ...s, date: fromDbDate(s.date) })));
      duplicates = dedup.duplicates;
      saved = dedup.fresh.length
        ? (await prisma.sale.createMany({ data: dedup.fresh.map((s) => withFarm(req, { date: dbDate(s.date), customer: s.customer, category: up(s.category), litres: s.litres, rate: s.rate, amount: Math.round(s.litres * s.rate), status: up(s.status), paymentRef: s.paymentRef ? s.paymentRef.toUpperCase() : null })) })).count
        : 0;
    } else if (headers.has('amount') && (headers.has('supplier') || headers.has('category'))) {
      sheet = 'cost';
      valid = collect(rows, (row) => {
        if (blank(row.amount)) return { ok: false, reason: 'amount: missing' };
        const parsed = ExpenseBody.safeParse({
          date: sheetDate(row.date), category: lower(blank(row.category) ? 'other' : row.category), supplier: String(blank(row.supplier) ? '—' : row.supplier),
          description: String(blank(row.description) ? (blank(row.category) ? 'Imported cost' : row.category) : row.description),
          amount: Number(row.amount), paymentStatus: lower(blank(row.paymentstatus) ? (blank(row.status) ? 'paid' : row.status) : row.paymentstatus),
        });
        return parsed.success ? { ok: true, value: parsed.data } : { ok: false, reason: firstIssue(parsed.error) };
      });
      const existing = valid.good.length ? await prisma.expense.findMany({ where: scoped(req, { date: dateSpan(valid.good) }) }) : [];
      const key = (e) => `${e.date}|${lower(e.category)}|${lower(e.supplier)}|${lower(e.description)}|${e.amount}`;
      const dedup = dropDuplicates(valid.good, key, existing.map((e) => key({ ...e, date: fromDbDate(e.date) })));
      duplicates = dedup.duplicates;
      saved = dedup.fresh.length
        ? (await prisma.expense.createMany({ data: dedup.fresh.map((e) => withFarm(req, { date: dbDate(e.date), category: up(e.category), supplier: e.supplier, description: e.description, amount: Math.round(e.amount), paymentStatus: up(e.paymentStatus) })) })).count
        : 0;
    } else if (headers.has('tag') && headers.has('name')) {
      sheet = 'herd';
      valid = collect(rows, (row) => {
        const lastCalving = blank(row.lastcalving) ? undefined : sheetDate(row.lastcalving) ?? '';
        const parsed = CowBody.safeParse({
          tag: String(row.tag ?? ''), name: String(row.name ?? ''), type: lower(blank(row.type) ? 'milking' : row.type), status: lower(blank(row.status) ? 'active' : row.status),
          dailyAverage: blank(row.dailyaverage) ? 0 : Number(row.dailyaverage), lastCalving, notes: blank(row.notes) ? undefined : String(row.notes),
        });
        if (!parsed.success) return { ok: false, reason: firstIssue(parsed.error) };
        if (blank(row.lastcalving) === false && lastCalving === '') return { ok: false, reason: 'lastCalving: not a readable date' };
        return { ok: true, value: parsed.data };
      });
      const existing = await prisma.cow.findMany({ where: scoped(req) });
      const dedup = dropDuplicates(valid.good, (c) => lower(c.tag), existing.map((c) => lower(c.tag)));
      duplicates = dedup.duplicates;
      saved = dedup.fresh.length
        ? (await prisma.cow.createMany({ data: dedup.fresh.map((c) => withFarm(req, { tag: c.tag, name: c.name, type: up(c.type), status: up(c.status), dailyAverage: c.dailyAverage ?? 0, lastCalving: c.lastCalving ? dbDate(c.lastCalving) : null, notes: c.notes || null })), skipDuplicates: true })).count
        : 0;
    }

    if (saved) await logActivity(prisma, req, { type: 'import', title: 'Spreadsheet imported', detail: `${input.filename} · ${saved} ${sheet} rows` });

    const skipped = valid.problems.length;
    const notes = [skipped ? `${skipped} rows skipped (missing or invalid values)` : '', duplicates ? `${duplicates} already in your records` : ''].filter(Boolean).join(' · ');
    return res.status(201).json({
      filename: input.filename,
      sheet,
      rowsImported: saved,
      rowsSkipped: skipped,
      duplicates,
      problems: valid.problems.slice(0, MAX_PROBLEMS),
      message: sheet === 'unknown' ? 'No matching columns found. Use the column names from the map on the right.' : `Saved as ${sheet} records${notes ? ` · ${notes}` : ''}.`,
    });
  });

  return router;
};

