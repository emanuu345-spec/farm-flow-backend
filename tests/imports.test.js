// Spreadsheet import and export: owner only, one farm only, bad rows reported, no double imports.
process.env.JWT_SECRET = 'x'.repeat(48);

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { signFarmToken } = require('../src/lib/tokens');
const { makeDb } = require('./_fakeDb');

const farm = (id) => ({ id, name: `Farm ${id}`, location: '', status: 'ACTIVE', milkTarget: 0, standardRate: 60, kccRate: 45 });
const user = (id, farmId, role) => ({ id, farmId, role, name: id, login: `${id.toLowerCase()}@mail.test`, active: true, password: 'x' });
const cow = (id, farmId, tag, name) => ({ id, farmId, tag, name, type: 'MILKING', status: 'ACTIVE', dailyAverage: 8, lastCalving: null, notes: null, createdAt: new Date() });
const day = (iso) => new Date(`${iso}T00:00:00Z`);

const db = makeDb({
  farm: [farm('A'), farm('B'), farm('C')],
  user: [user('ownerA', 'A', 'OWNER'), user('staffA', 'A', 'STAFF'), user('ownerB', 'B', 'OWNER'), user('ownerC', 'C', 'OWNER')],
  // Farm B has a cow with the SAME tag as Farm A's: an import into A must never touch it.
  cow: [cow('cowA1', 'A', 'KRD-001', 'Wanjiru'), cow('cowA2', 'A', 'KRD-002', 'Njeri'), cow('cowB1', 'B', 'KRD-001', 'Other Farm Cow')],
  sale: [{ id: 'saleB', farmId: 'B', date: day('2026-11-01'), customer: 'B Dairy', category: 'KCC', litres: 50, rate: 45, amount: 2250, status: 'PAID', paymentRef: null, createdAt: new Date() }],
  mpesaPayment: [
    { id: 'payA', farmId: 'A', transactionId: 'QA1', amount: 600, phone: '254700000001', customer: 'A Customer', litres: 10, status: 'REVIEW', receivedAt: new Date('2026-11-02T06:00:00Z'), createdAt: new Date() },
    { id: 'payB', farmId: 'B', transactionId: 'QB1', amount: 900, phone: '254700000002', customer: 'B Customer', litres: 15, status: 'REVIEW', receivedAt: new Date('2026-11-02T06:00:00Z'), createdAt: new Date() },
  ],
});

let server;
let base;
test.before(async () => {
  server = createApp({ prisma: db }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const call = (method, path, { as, body } = {}) =>
  fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(as ? { Authorization: `Bearer ${signFarmToken({ id: as })}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const importRows = (as, rows, filename = 'sheet.xlsx') => call('POST', '/api/imports/excel', { as, body: { filename, rows } });
const rowsIn = (table, farmId) => db._tables[table].filter((r) => r.farmId === farmId);
const excelSerial = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86_400_000 + 25569);

// ── Import ────────────────────────────────────────────────────────────────────

const milkSheet = () => [
  { 'Cow ID': 'KRD-001', Date: '2026-11-02', Time: 'Morning', Litres: '9.5', Notes: 'good' },
  { 'cow_id': 'krd-002', date: '03/11/2026', time: 'evening', litres: 11 },
  { 'Cow ID': 'KRD-002', Date: excelSerial('2026-11-03'), Time: '', Litres: 7 },
  { 'Cow ID': 'GHOST', Date: '2026-11-02', Litres: 5 },
  { 'Cow ID': 'KRD-001', Date: 'not a date', Litres: 5 },
  { 'Cow ID': 'KRD-001', Date: '2026-11-02', Litres: '' },
  { 'Cow ID': 'KRD-001', Date: '2026-11-02', Time: 'lunch', Litres: 500 },
];

test('a milk sheet is read whatever the column spelling and date style, and saved to the owner’s farm only', async () => {
  const res = await importRows('ownerA', milkSheet());
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.sheet, 'milk');
  assert.equal(body.rowsImported, 3);
  assert.equal(body.rowsSkipped, 4);
  assert.deepEqual(body.problems.map((p) => p.row), [5, 6, 7, 8], 'problems should use the row numbers shown in Excel');
  assert.match(body.problems[0].reason, /cow/i);

  const saved = rowsIn('milkEntry', 'A');
  assert.equal(saved.length, 3);
  assert.deepEqual(saved.map((m) => m.shift).sort(), ['EVENING', 'MORNING', 'MORNING'], 'an empty time should default to morning');
  assert.deepEqual(saved.map((m) => m.date.toISOString().slice(0, 10)).sort(), ['2026-11-02', '2026-11-03', '2026-11-03']);
  assert.ok(saved.every((m) => m.cowId === 'cowA1' || m.cowId === 'cowA2'), "an entry was linked to another farm's cow");
  assert.equal(rowsIn('milkEntry', 'B').length, 0);
  assert.ok(rowsIn('activity', 'A').some((a) => a.title === 'Spreadsheet imported'));
});

test('importing the same file twice does not double the records', async () => {
  const body = await (await importRows('ownerA', milkSheet())).json();
  assert.equal(body.rowsImported, 0);
  assert.equal(body.duplicates, 3);
  assert.equal(rowsIn('milkEntry', 'A').length, 3);
  assert.match(body.message, /already in your records/);
});

test('a farmId column in the sheet is ignored', async () => {
  const before = rowsIn('milkEntry', 'B').length;
  await importRows('ownerA', [{ 'Cow ID': 'KRD-002', Date: '2026-11-04', Litres: 6, farmId: 'B', FarmId: 'B' }]);
  assert.equal(rowsIn('milkEntry', 'B').length, before);
  assert.ok(rowsIn('milkEntry', 'A').some((m) => m.date.toISOString().startsWith('2026-11-04')));
});

test('a sales sheet fills in the standard rate, status and category when they are blank', async () => {
  const res = await importRows('ownerA', [
    { Date: '2026-11-02', Customer: 'Githunguri KCC', Litres: 20, Category: 'kcc', Rate: 45, Status: 'paid', 'Payment Ref': 'qjk4m9p2' },
    { date: '2026-11-02', customer: 'School', litres: 10 },
    { date: '2026-11-02', customer: '', litres: 10 },
  ]);
  const body = await res.json();
  assert.equal(body.sheet, 'sales');
  assert.equal(body.rowsImported, 2);
  assert.equal(body.rowsSkipped, 1);
  const school = rowsIn('sale', 'A').find((s) => s.customer === 'School');
  assert.deepEqual([school.rate, school.amount, school.status, school.category], [60, 600, 'PAID', 'REGULAR']);
  assert.equal(rowsIn('sale', 'A').find((s) => s.customer === 'Githunguri KCC').paymentRef, 'QJK4M9P2');
  assert.equal(rowsIn('sale', 'B').length, 1, 'Farm B sales changed');
  assert.equal((await (await importRows('ownerA', [{ date: '2026-11-02', customer: 'School', litres: 10 }])).json()).duplicates, 1);
});

test('a costs sheet is imported with sensible defaults', async () => {
  const body = await (await importRows('ownerA', [
    { Date: '2026-11-03', Category: 'Feed', Supplier: 'Githunguri Feeds', Description: 'Dairy meal', Amount: 6400 },
    { date: '2026-11-03', category: 'veterinary', amount: 1500 },
    { date: '2026-11-03', category: 'feed', supplier: 'X', amount: '' },
  ])).json();
  assert.equal(body.sheet, 'cost');
  assert.equal(body.rowsImported, 2);
  assert.equal(body.rowsSkipped, 1);
  const vet = rowsIn('expense', 'A').find((e) => e.category === 'VETERINARY');
  assert.deepEqual([vet.supplier, vet.paymentStatus], ['—', 'PAID']);
});

test('a herd sheet adds new cows, skips tags already in the farm or repeated in the sheet', async () => {
  const body = await (await importRows('ownerA', [
    { Tag: 'KRD-001', Name: 'Already here' },
    { Tag: 'KRD-010', Name: 'Wangari', Type: 'heifer', Status: 'pregnant', 'Last Calving': '15/09/2026' },
    { Tag: 'krd-010', Name: 'Repeated in sheet' },
    { Tag: 'KRD-011', Name: 'Bad date', 'Last Calving': 'someday' },
    { Tag: '', Name: 'No tag' },
  ])).json();
  assert.equal(body.sheet, 'herd');
  assert.equal(body.rowsImported, 1);
  assert.equal(body.duplicates, 2);
  assert.equal(body.rowsSkipped, 2);
  const added = rowsIn('cow', 'A').find((c) => c.tag === 'KRD-010');
  assert.deepEqual([added.name, added.type, added.status], ['Wangari', 'HEIFER', 'PREGNANT']);
  assert.equal(added.lastCalving.toISOString().slice(0, 10), '2026-09-15');
  assert.equal(rowsIn('cow', 'A').find((c) => c.tag === 'KRD-001').name, 'Wanjiru', 'an existing cow was overwritten');
  assert.equal(rowsIn('cow', 'B').length, 1);
  assert.equal(rowsIn('cow', 'B')[0].name, 'Other Farm Cow');
});

test('a sheet with unknown columns, or no rows, is refused clearly', async () => {
  const unknown = await (await importRows('ownerA', [{ foo: 1, bar: 2 }])).json();
  assert.equal(unknown.rowsImported, 0);
  assert.equal(unknown.sheet, 'unknown');
  assert.match(unknown.message, /No matching columns/);
  assert.equal((await importRows('ownerA', [])).status, 400);
  assert.equal((await call('POST', '/api/imports/excel', { as: 'ownerA', body: { filename: 'x' } })).status, 400);
  assert.equal((await importRows('ownerA', new Array(5001).fill({ tag: 'T', name: 'N' }))).status, 400);
});

test('a large sheet (over 1 MB) is accepted for a signed-in owner', async () => {
  const rows = Array.from({ length: 3000 }, (_, i) => ({ Date: '2026-10-01', Customer: `Customer ${i}`, Litres: 1 + (i % 50), Rate: 50, Notes: 'x'.repeat(400) }));
  assert.ok(JSON.stringify(rows).length > 1_000_000);
  const res = await importRows('ownerA', rows);
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.rowsImported + body.duplicates + body.rowsSkipped, 3000);
});

test('only the owner can import; staff and strangers cannot, and an unsigned big upload is not read', async () => {
  assert.equal((await importRows('staffA', milkSheet())).status, 403);
  assert.equal((await call('POST', '/api/imports/excel', { body: { filename: 'x', rows: [{ tag: 'T', name: 'N' }] } })).status, 401);
  const huge = await fetch(`${base}/api/imports/excel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rows: 'x'.repeat(2_000_000) }) });
  assert.equal(huge.status, 401, 'a 2 MB body was parsed before the caller signed in');
});

// ── Export ────────────────────────────────────────────────────────────────────

test('only the owner can export; staff and strangers cannot', async () => {
  for (const kind of ['milk', 'sales', 'expenses', 'herd', 'payments']) {
    assert.equal((await call('GET', `/api/exports/${kind}`, { as: 'staffA' })).status, 403, kind);
    assert.equal((await call('GET', `/api/exports/${kind}`)).status, 401, kind);
    assert.equal((await call('GET', `/api/exports/${kind}`, { as: 'ownerA' })).status, 200, kind);
  }
  assert.equal((await call('GET', '/api/exports/passwords', { as: 'ownerA' })).status, 404);
});

test("an export holds only the owner's own farm", async () => {
  const herd = await (await call('GET', '/api/exports/herd', { as: 'ownerA' })).json();
  assert.ok(herd.rows.length >= 3);
  assert.ok(!JSON.stringify(herd).includes('Other Farm Cow'), "Farm B's cow is in Farm A's export");
  const payments = await (await call('GET', '/api/exports/payments', { as: 'ownerA' })).json();
  assert.deepEqual(payments.rows.map((p) => p.transactionId), ['QA1']);
  const sales = await (await call('GET', '/api/exports/sales', { as: 'ownerA' })).json();
  assert.ok(!sales.rows.some((s) => s.customer === 'B Dairy'), "Farm B's sale is in Farm A's export");
  assert.ok(!JSON.stringify(sales).includes('farmId'), 'farmId leaked into an export');
});

test('exports can be limited to a date range', async () => {
  const all = await (await call('GET', '/api/exports/milk', { as: 'ownerA' })).json();
  const nov3 = await (await call('GET', '/api/exports/milk?from=2026-11-03&to=2026-11-03', { as: 'ownerA' })).json();
  assert.ok(all.count > nov3.count && nov3.count > 0);
  assert.ok(nov3.rows.every((r) => r.date === '2026-11-03'));
  assert.equal((await call('GET', '/api/exports/milk?from=2026-11-05&to=2026-11-01', { as: 'ownerA' })).status, 400);
  assert.equal((await call('GET', '/api/exports/milk?from=yesterday', { as: 'ownerA' })).status, 400);
});

test('export columns use the importer’s names, so an exported file can be imported again', async () => {
  const herd = await (await call('GET', '/api/exports/herd', { as: 'ownerA' })).json();
  const milk = await (await call('GET', '/api/exports/milk', { as: 'ownerA' })).json();
  const expectedHerd = herd.count;

  // Farm C starts empty: bring the herd first, then the milk book (which refers to cows by tag).
  const herdIn = await (await importRows('ownerC', herd.rows)).json();
  assert.equal(herdIn.sheet, 'herd');
  assert.equal(herdIn.rowsImported, expectedHerd);
  const milkIn = await (await importRows('ownerC', milk.rows)).json();
  assert.equal(milkIn.sheet, 'milk');
  assert.equal(milkIn.rowsImported, milk.count);
  assert.equal(milkIn.rowsSkipped, 0);
  assert.equal(rowsIn('milkEntry', 'C').length, milk.count);
  assert.ok(rowsIn('milkEntry', 'C').every((m) => rowsIn('cow', 'C').some((c) => c.id === m.cowId)), "Farm C's milk points at another farm's cow");
});
