// A DEMO API with sample data in memory. It never touches your real database.
//
//   npm run demo        (listens on http://localhost:3001)
//
// Use it to try the frontend (npm run dev:web in the frontend repo) or to show a client.
// Sign in as:  owner@demo.test / Demo@Pass1   (farm owner)
//              wanjiku / Demo@Pass1           (farm hand)
//              peter / Demo@Pass1             (milker: records milk, sees no money)
//              grace / Demo@Pass1             (accountant)
//              founder@demo.test / Demo@Pass1 (platform admin: POST /api/platform/auth/login)
// Emailed sign-up codes are printed here instead of being sent.
// On start it also prints a fresh staff invite link and a farm-owner invite link.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'demo-secret-demo-secret-demo-secret-1234';
process.env.FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';
process.env.SIGNUP_OPEN = process.env.SIGNUP_OPEN || 'true';
process.env.API_PUBLIC_URL = process.env.API_PUBLIC_URL || 'http://localhost:3001';

const bcrypt = require('bcryptjs');
const { createApp } = require('../src/app');
const { makeDb } = require('../tests/_fakeDb');
const { localDate, dayStart, addDays } = require('../src/lib/dates');

const PASSWORD = 'Demo@Pass1';
const hash = bcrypt.hashSync(PASSWORD, 8);
const day = dayStart(localDate());
const at = (n) => new Date(Date.now() - n * 60_000);
const ago = (n) => dayStart(addDays(localDate(), -n));
// Account and credit customers for the Invoices page: a school billed monthly, a neighbour on credit.
const accountSales = [3, 6, 9, 12, 15, 20, 25, 33, 38].map((n, i) => ({ id: `as${i}`, farmId: 'demo', date: ago(n), customer: 'Kanunga Primary School', category: 'SCHOOL', litres: 25, rate: 55, amount: 1375, status: 'PENDING', customerId: 'cu1', onAccount: true, createdAt: at(n * 1440) }));
const creditSales = [2, 9, 16].map((n, i) => ({ id: `cs${i}`, farmId: 'demo', date: ago(n), customer: 'Mama Wanjiku', category: 'LOCAL', litres: 3, rate: 60, amount: 180, status: 'PENDING', customerId: 'cu2', onAccount: true, createdAt: at(n * 1440) }));

const db = makeDb({
  platformAdmin: [{ id: 'admin1', email: 'founder@demo.test', name: 'Founder', password: hash }],
  farm: [{ id: 'demo', name: 'Kahawa Ridge Dairy', location: 'Kiambu', status: 'ACTIVE', milkTarget: 120, standardRate: 60, kccRate: 45, mpesaTill: '5123456', kraPin: 'A012345678Z', smsCredits: 25, createdAt: at(60 * 24 * 30) }],
  user: [
    { id: 'u1', farmId: 'demo', role: 'OWNER', name: 'Joseph Mwangi', login: 'owner@demo.test', email: 'owner@demo.test', active: true, password: hash, createdAt: at(60 * 24 * 30) },
    { id: 'u2', farmId: 'demo', role: 'STAFF', name: 'Wanjiku Kamau', login: 'wanjiku', email: null, active: true, password: hash, createdAt: at(60 * 24 * 10) },
    { id: 'u3', farmId: 'demo', role: 'MILKER', name: 'Peter Otieno', login: 'peter', email: null, active: true, password: hash, createdAt: at(60 * 24 * 5) },
    { id: 'u4', farmId: 'demo', role: 'ACCOUNTANT', name: 'Grace Achieng', login: 'grace', email: null, active: true, password: hash, createdAt: at(60 * 24 * 4) },
  ],
  subscription: [{ id: 'sub1', farmId: 'demo', plan: 'TRIAL', status: 'TRIALING', trialEndsAt: new Date(Date.now() + 9 * 86_400_000), currentPeriodEnd: null }],
  cow: [
    { id: 'c1', farmId: 'demo', tag: 'KRD-001', name: 'Wanjiru', type: 'MILKING', status: 'ACTIVE', dailyAverage: 18.5, lastCalving: null, notes: null, createdAt: at(5000) },
    { id: 'c2', farmId: 'demo', tag: 'KRD-002', name: 'Njeri', type: 'MILKING', status: 'ACTIVE', dailyAverage: 21, lastCalving: null, notes: null, createdAt: at(4900) },
    { id: 'c3', farmId: 'demo', tag: 'KRD-003', name: 'Atieno', type: 'HEIFER', status: 'PREGNANT', dailyAverage: 0, lastCalving: null, notes: null, createdAt: at(4800) },
  ],
  milkEntry: [
    { id: 'm1', farmId: 'demo', cowId: 'c1', date: day, shift: 'MORNING', litres: 9.5, notes: null, createdAt: at(300) },
    { id: 'm2', farmId: 'demo', cowId: 'c2', date: day, shift: 'MORNING', litres: 11, notes: null, createdAt: at(290) },
  ],
  // Health: Wanjiru is on mastitis treatment (her milk is on hold), Njeri's vaccination is due, Atieno's deworming is late.
  // Breeding: Wanjiru is due on heat soon, Njeri's pregnancy check is late, Atieno calves in about two weeks.
  breedingEvent: [
    { id: 'b1', farmId: 'demo', cowId: 'c1', date: ago(18), kind: 'HEAT', notes: 'Mounting others, clear discharge', createdAt: at(18 * 1440) },
    { id: 'b2', farmId: 'demo', cowId: 'c2', date: ago(50), kind: 'AI', bull: 'Friesian · KAGRC straw 2231', technician: 'KAGRC Kiambu', cost: 1500, createdAt: at(50 * 1440) },
    { id: 'b3', farmId: 'demo', cowId: 'c3', date: ago(270), kind: 'AI', bull: 'Ayrshire · straw 118', technician: 'KAGRC Kiambu', cost: 1500, createdAt: at(270 * 1440) },
    { id: 'b4', farmId: 'demo', cowId: 'c3', date: ago(220), kind: 'PREGNANCY_CHECK', result: 'positive', technician: 'Dr. Akinyi', cost: 500, createdAt: at(220 * 1440) },
  ],
  healthEvent: [
    { id: 'h1', farmId: 'demo', cowId: 'c1', date: ago(1), kind: 'TREATMENT', condition: 'Mastitis (front left)', drug: 'Mastijet Fort', dose: '1 tube per quarter', vet: 'Dr. Akinyi', cost: 1800, milkWithdrawalDays: 4, meatWithdrawalDays: 7, nextDue: dayStart(addDays(localDate(), 2)), createdAt: at(1500) },
    { id: 'h2', farmId: 'demo', cowId: 'c2', date: ago(180), kind: 'VACCINATION', drug: 'Lumpy skin (LSD) vaccine', vet: 'Dr. Akinyi', cost: 350, nextDue: dayStart(addDays(localDate(), 4)), createdAt: at(180 * 1440) },
    { id: 'h3', farmId: 'demo', cowId: 'c3', date: ago(100), kind: 'DEWORMING', drug: 'Albendazole 10%', cost: 200, nextDue: ago(10), createdAt: at(100 * 1440) },
  ],
  customer: [
    { id: 'cu1', farmId: 'demo', name: 'Kanunga Primary School', kind: 'ACCOUNT', category: 'SCHOOL', phone: '0722000111', email: 'bursar@kanunga.demo', rate: 55, billingCycle: 'MONTHLY', termsDays: 14, creditLimit: 60000, autoInvoice: true, createdAt: at(60 * 24 * 40) },
    { id: 'cu2', farmId: 'demo', name: 'Mama Wanjiku', kind: 'CREDIT', category: 'LOCAL', phone: '0712345678', creditLimit: 500, autoRemind: true, language: 'sw', createdAt: at(60 * 24 * 20) },
  ],
  sale: [...accountSales, ...creditSales, { id: 's1', farmId: 'demo', date: day, customer: 'Githunguri KCC', category: 'KCC', litres: 20, rate: 45, amount: 900, status: 'PAID', paymentRef: null, createdAt: at(200) }],
  expense: [{ id: 'e1', farmId: 'demo', date: day, category: 'FEED', supplier: 'Githunguri Feeds', description: 'Dairy meal · 4 bags', amount: 6400, paymentStatus: 'PAID', createdAt: at(100) }],
  supplier: [{ id: 'sp1', farmId: 'demo', name: 'Dr. Akinyi', role: 'Veterinary', phone: '0712 345 678', status: 'ACTIVE', notes: null, createdAt: at(900) }],
  mpesaPayment: [{ id: 'p1', farmId: 'demo', transactionId: 'QJK4M9P2', amount: 900, phone: '2547XXXXXX01', customer: 'Githunguri KCC', litres: 15, status: 'REVIEW', receivedAt: at(120), createdAt: at(120) }],
  activity: [{ id: 'a1', farmId: 'demo', type: 'MILK', title: 'Morning milking logged', detail: '9.5 L from Wanjiru', createdAt: at(300) }],
});

// SMS and SMS-credit top-ups are pretend in the demo: SMS are printed here, and an M-Pesa prompt
// counts as paid a few seconds later (the app's status check settles it).
const demoSms = async (m) => console.log(`\n[DEMO SMS] to ${m.to}\n  ${m.message}\n`);
const demoStk = {
  queryAfterMs: 4000,
  push: async (p) => { console.log(`\n[DEMO M-PESA] prompt to ${p.phone} for KES ${p.amount}\n`); return { checkoutRequestId: `demo_${Date.now()}`, merchantRequestId: 'demo' }; },
  query: async () => ({ done: true, paid: true, resultDesc: 'Demo payment' }),
};
const app = createApp({ prisma: db, sms: demoSms, stk: demoStk, mailer: async (m) => console.log(`\n[DEMO EMAIL] to ${m.to}\n  subject: ${m.subject}\n`) });
const port = Number(process.env.PORT || 3001);

app.listen(port, async () => {
  console.log(`Farm Flow DEMO API on http://localhost:${port}  (sample data, in memory)`);
  const base = `http://localhost:${port}`;
  const post = (path, body, token) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }).then((r) => r.json());
  try {
    const owner = await post('/api/auth/login', { login: 'owner@demo.test', password: PASSWORD });
    const staffInvite = await post('/api/invites', { label: 'Mary' }, owner.token);
    const admin = await post('/api/platform/auth/login', { login: 'founder@demo.test', password: PASSWORD });
    const ownerInvite = await post('/api/platform/owner-invites', { farmName: 'Green Acres Dairy', label: 'Peter' }, admin.token);
    console.log(`\nStaff invite link:  ${staffInvite.link}\nOwner invite link:  ${ownerInvite.link}\n`);
  } catch (err) {
    console.error('Could not create demo invites:', err.message);
  }
});
