# Farm Flow backend

Multi-tenant API for Farm Flow: one platform, many farms, isolated data.
Express 5 + Prisma 5 + Neon Postgres. Deployed on Render. The React frontend lives in its own repo.

## How it is organised

```
index.js                 starts the server (refuses to start without JWT_SECRET / DATABASE_URL)
src/app.js               builds the Express app
src/middleware/          farmAuth (farm users), adminAuth (platform admin), requireOwner
src/lib/tenant.js        scoped(req): adds the user's farmId to every farm query
src/lib/tokens.js        two token kinds: "farm" and "admin" (never interchangeable)
src/routes/              one file per feature
prisma/schema.prisma     every table, with comments
prisma/migrations/       SQL migrations (apply with `npm run migrate:deploy`)
scripts/create-admin.js  creates the platform admin login (safe to re-run)
scripts/check-db.js      read-only: shows which database/schema and what is in it
tests/                   `npm test` (no database needed)
```

## The tenant rule

Every farm table has a `farmId`. The server takes it from the signed-in user's database row, never from
the request. Use `scoped(req, where)` for every farm query and `withFarm(req, data)` when creating rows.
`scoped` throws if there is no farm, because Prisma treats `farmId: undefined` as "no filter".

## Roles

| Role | Who | Where they sign in |
|---|---|---|
| Platform admin | the founder | `POST /api/platform/auth/login` (table `PlatformAdmin`) |
| `OWNER` | one per farm | `POST /api/auth/login` |
| `STAFF` | farm workers | `POST /api/auth/login` |

## Environment variables

| Name | Purpose |
|---|---|
| `DATABASE_URL` | Neon **pooled** string (host has `-pooler`). Add `?schema=farmflow&pgbouncer=true` |
| `DIRECT_URL` | Same database, **direct** host (no `-pooler`). Add `?schema=farmflow`. Used by migrations |
| `JWT_SECRET` | 32+ random characters. Changing it signs everyone out |
| `PLATFORM_ADMIN_EMAIL`, `PLATFORM_ADMIN_PASSWORD` | Only read by `scripts/create-admin.js` (password 12+ chars) |
| `BREVO_API_KEY`, `MAIL_FROM_EMAIL`, `MAIL_FROM_NAME` | Email codes (sign-up verification) |
| `SIGNUP_OPEN` | `true` lets farmers register. Anything else keeps sign-up closed |
| `TRIAL_DAYS` | Trial length for new farms (default 14) |
| `INVITE_HOURS` | How long a staff invite link works (default 48) |
| `API_PUBLIC_URL` | This API's public address (the Render URL), used to print the Daraja callback URL |
| `OWNER_INVITE_DAYS` | How long a farmer onboarding link works (default 7) |
| `FRONTEND_URL` | Allowed browser origin(s), comma separated. Also used for invite links |
| `BILLING_CRON_SECRET` | 24+ random characters. A daily scheduler calls `POST /api/billing-cron/<secret>` to make automatic invoices and send SMS reminders. Unset = no automatic run (owners can still press "Run it now") |
| `AT_USERNAME`, `AT_API_KEY`, `AT_SENDER_ID` | The platform's Africa's Talking account that sends every SMS reminder (sender ID optional). Unset = SMS are simulated and no credit is used |
| `SMS_PRICE_KES` | What a farm pays per SMS credit (default 1). Keep it above Africa's Talking's price so you never pay for farms' SMS |
| `SMS_TOPUP_PACKS`, `SMS_TOPUP_MIN`, `SMS_TOPUP_MAX` | Top-up amounts shown in the app (default `100,250,500,1000`) and the custom-amount limits (default 50 / 20000 KES) |
| `MPESA_ENV`, `MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`, `MPESA_SHORTCODE`, `MPESA_PASSKEY`, `MPESA_TILL` | Your Daraja app for SMS-credit top-ups by STK push (`MPESA_ENV=production` when live). Set `MPESA_TILL` only for a Buy Goods till; leave it unset for a Paybill |
| `SMS_TOPUP_CALLBACK_SECRET` | 24+ random characters in Safaricom's callback path for top-ups (`<API_PUBLIC_URL>/api/sms-topup/callback/<secret>`). `API_PUBLIC_URL` must be set too |

`schema=farmflow` keeps these tables in their own Postgres schema, so they never mix with any other
tables in the same Neon database.

## Sign-up (email code)

1. `POST /api/auth/signup/start` with `{ name, farmName, email, password }` emails a 6-digit code (Brevo).
   Nothing is created yet. Temporary email domains are refused. A new code retires the old one (60 s cooldown).
2. `POST /api/auth/signup/verify` with `{ email, code }` creates the farm, its OWNER and a trial
   subscription in one transaction, and returns a login token.

The code expires in 10 minutes, works once, is stored hashed, and locks after 5 wrong guesses.
A sign-up can never choose its role or farm. Staff do not use this; they join by invite link.
Sign-up stays closed until `SIGNUP_OPEN=true`.

## Staff invites (WhatsApp)

The owner creates a single-use link and sends it to a worker. The API returns the link, the message
and a `whatsappUrl` (`wa.me`, optionally with the worker's number) that opens WhatsApp with the message ready.

| Who | Route |
|---|---|
| Owner | `POST /api/invites` (create), `GET /api/invites`, `DELETE /api/invites/:id` (revoke) |
| Owner | `GET /api/staff`, `PATCH /api/staff/:id` `{ active }` (switch a worker off or on) |
| Worker | `GET /api/join/:token` (check the link), `POST /api/join/:token` `{ name, login, password }` |

The link is 256 random bits, shown once, and only its hash is stored. It works once, expires after
`INVITE_HOURS`, can be revoked, and can only create a `STAFF` account in the owner's farm. The worker may
sign in with a username instead of an email. The frontend needs a `/join/:token` page.

## M-Pesa Till (per farm)

Every farm has its own Till and its own secret callback URL. A payment is booked to the farm that owns the URL.

1. The owner calls `POST /api/till-settings` (optionally `{ "shortcode": "174379" }`). It returns the Daraja
   `confirmationUrl` and `validationUrl` **once**. Only a hash of the secret is stored. Calling it again rotates the
   URL and the old one stops working at once. `PATCH /api/till-settings` switches the Till off or on.
2. The owner registers those URLs in their own Daraja app (each farm uses its own Till and Daraja credentials).
3. Safaricom calls `POST /api/till/confirmation/<secret>`. The payment is saved as "review", with litres
   estimated from the farm's standard rate. If a recorded sale has the same M-Pesa code and the same amount, it is
   marked "matched" instead and takes that sale's litres.

Safaricom retries are acknowledged but never duplicated (one row per farm and transaction code). If the farm saved
a Till number, a payment for a different Till is rejected. Wrong-token guesses are rate limited. The secret is hex,
because Daraja rejects URLs containing words like "mpesa" or "sql". There is no manual or simulated payment entry.

## Platform administration (you, the founder)

Sign in at `POST /api/platform/auth/login`. Everything under `/api/platform` needs that token, and farm routes
refuse it. A farm owner can never reach these routes.

| Route | What it does |
|---|---|
| `GET /overview` | Farm totals (active / suspended / new), owners, staff, subscriptions by status and plan, trials ending soon, usage counts |
| `GET /farms`, `GET /farms/:id` | Farm accounts with owner, staff count, subscription and usage **counts** (never records) |
| `PATCH /farms/:id/status` | `ACTIVE`, `SUSPENDED` or `DEACTIVATED`. Takes effect immediately. Audited |
| `PATCH /farms/:id/subscription` | Plan, status and dates. Separate from account status. Audited |
| `GET /owners`, `PATCH /users/:id` | See owners; switch one account on or off. Audited |
| `POST /owner-invites` | Onboard a farmer while sign-up is closed: a single-use link with a WhatsApp share URL |
| `GET /audit`, `GET /config`, `GET /health` | Audit trail, platform settings (on/off only), health |

**You cannot read a farm's records by default.** Support access works like this:
1. You request it: `POST /api/platform/farms/:id/support-requests` with a reason and minutes (15 to 240).
2. The farm owner sees it at `GET /api/support-access` and approves (`POST /:id/approve`) or denies/cancels (`DELETE /:id`).
3. While approved and unexpired you can read that one farm with `GET /api/platform/farms/:id/records/:kind`
   (cows, milk, sales, expenses, suppliers, payments). It is read-only, and every read is written to the audit log.

A farmer you invite opens `/start/<token>` (a frontend page) and calls `GET/POST /api/owner-join/:token` with
`{ name, email, password }`. That creates their farm, owner account and trial in one transaction.

## Spreadsheet import and export (owner only)

- `POST /api/imports/excel` `{ filename, rows }`: the browser reads the file and sends its rows. The sheet type is
  detected from its columns: milk book (`litres` + `cowId`/`cow`/`tag`), sales (`customer` + `litres`), costs
  (`amount` + `supplier`/`category`), herd (`tag` + `name`). Dates may be ISO, day-first (`13/10/2026`) or Excel
  serial numbers. Bad rows are skipped and listed with their Excel row number; rows already stored are skipped, so
  importing a file twice does not double the records. Everything lands in the owner's own farm. Up to 5,000 rows.
- `GET /api/exports/:kind?from=&to=` for `milk`, `sales`, `expenses`, `herd`, `payments`: rows with the same column
  names the importer reads, so an exported file can be corrected and imported again.

## Password reset

- **Email code:** `POST /api/auth/forgot/start` `{ email }` then `POST /api/auth/forgot/verify` `{ email, code, password }`.
  The first call answers the same whether or not the account exists. The code lasts 15 minutes, works once, is stored
  hashed and locks after 5 wrong guesses.
- **Worker with no email:** the owner calls `POST /api/staff/:id/reset-link` and sends the link (WhatsApp URL included).
  The worker opens `/reset/<token>` and uses `GET/POST /api/reset/:token`. The link works once and expires in 24 hours.
- A reset signs the person in and ends every session that existed before it. Platform admin: `node scripts/create-admin.js --reset`.

## Local setup

```bash
npm install
cp .env.example .env        # fill in the values above
node scripts/check-db.js    # read-only: confirm the right database and that it is empty
npm run migrate:deploy      # creates the tables (additive; deletes nothing)
node scripts/create-admin.js
npm test
npm run dev
```

## Render

- Build command: `npm install && npx prisma generate && npx prisma migrate deploy`
- Start command: `npm start`
- Add the environment variables above. Do not set `PORT` (Render sets it).
- Render's free plan sleeps after idle time (about 50 s to wake), which can make a Safaricom callback
  time out. Use a paid instance for the M-Pesa Till callbacks.

## Status

Done: schema and migration, farm and platform login, tenant helper, admin bootstrap, farm routes
(cows, milk, sales, expenses, suppliers, payments, settings), email-code sign-up, tests.
WhatsApp staff invites, the per-farm Till callback, the platform admin API, spreadsheet import/export and password
reset are done. Next: frontend screens for owners (staff, invites, Till) and for the platform admin; real Daraja test.

## Invoices, credit customers and SMS reminders

Routes live in `src/routes/billing.js` under `/api/billing` (gated by the `sales` permission; recording payments
and sending emails/SMS also need `payments:confirm`, settings need the owner). The money rules are in
`src/lib/ledger.js`: payments pay the chosen invoice first, then the oldest unpaid milk; extra money is credit.

* **Customers** are `ACCOUNT` (e.g. a school, invoiced weekly/monthly, emailed) or `CREDIT` (a neighbour, SMS
  reminders). A sale with `customerId` and status `pending` is on account. A sale on an open invoice cannot be
  edited or deleted until the invoice is cancelled (`POST /invoices/:id/void`).
* **Invoices** are numbered per farm (`INV-2026-0001`), statuses draft/sent/partial/paid/void; "overdue" is computed.
* **Payments** can come from an M-Pesa payment already on the Payments page (`mpesaPaymentId`), cash or bank.
* **Email** uses Brevo (`BREVO_API_KEY`, `MAIL_FROM_EMAIL`). **SMS** go through the platform's Africa's Talking
  account and are paid with each farm's **prepaid SMS credit**: the farm taps a top-up amount, gets an M-Pesa prompt
  (STK push to your Paybill/Till), and Safaricom's callback adds the credit (a status query covers a missed callback).
  Each SMS part uses one credit; with no credit, reminders stop until the farm tops up. Without Africa's Talking keys
  nothing is sent and the message is logged as "simulated" (no credit used). Opt-out is respected.
* **Platform admin**: `GET /api/platform/sms` (Africa's Talking balance, money taken, credit held, SMS sent),
  `GET /api/platform/sms/topups`, `POST /api/platform/sms/farms/:id/credits` `{ credits, reason }` (refunds, free credit; audited).
* **Automatic run** (`src/lib/billing.js` `runBilling`): invoices account customers with `autoInvoice` after each
  period, emails them, and SMSes `autoRemind` customers with overdue milk at most once every `reminderDays`.
  Schedule it daily, e.g. a Render Cron Job: `curl -X POST https://<api>/api/billing-cron/$BILLING_CRON_SECRET`.
* These invoices are statements of milk supplied, not KRA eTIMS tax invoices.

## Supplier bills (what the farm owes)

Routes live in `src/routes/bills.js` under `/api/bills` (gated by the `expenses` permission: view to read, write to
add bills and payments, delete to delete a bill or undo a payment). Rules are in `src/lib/bills.js`.

* A **bill** comes from a farm contact (`supplierId`) or a typed supplier name, with the supplier's bill number, bill
  date, pay-by date (default 30 days), the expense category, and item lines or a total. Status is stored as
  unpaid/partial/paid; "overdue" (unpaid or part paid after the pay-by date) is computed. A photo or PDF of the paper
  bill (up to 700 KB) is kept in `SupplierBillFile` (`GET/PUT/DELETE /api/bills/:id/file`).
* **Payments** (`POST /api/bills/:id/payments`): cash, M-Pesa (10-character code required), bank or other; part
  payments allowed, never more than is owed. `DELETE /api/bills/payments/:id` undoes one.
* **No double counting.** A bill is not a cost by itself. Each payment creates one PAID `Expense` dated the day it was
  paid, in the bill's category, linked by `Expense.billPaymentId`; reports therefore count each bill once, as money
  goes out. Those expenses can only be changed or removed through the bill (the expenses routes answer 409). A cost
  already recorded as an expense "on credit" is counted in reports when recorded, so it must not also be entered as a
  bill: `POST /api/bills/from-expense/:id` moves it into a bill instead (the credit expense is removed, the bill takes
  its amount), and `GET /api/bills/credit-costs` lists the ones that could be moved.
* **What we owe**: `GET /api/bills/summary` gives totals, overdue, due in the next 7 days, owed by days past due
  (not due, 1-30, 31-60, 61-90, 90+) and by supplier, plus the bills to show on Today.

## Animal health and breeding

* **Health** (`/api/health`, permission `health`): treatments, vaccinations, deworming, vet visits. Milk withdrawal days
  put a cow's milk "on hold"; `/api/farm/summary` reports `withheldLitres` and `saleableLitres`, milk entries return
  `onHold`, and sales warn (`withdrawalWarning`) when more than the saleable milk is sold. Milkers can view, not record.
* **Breeding** (`/api/breeding`, behind the `herd` permission): heat, AI/bull service, pregnancy check, calving (a calf
  tag adds the calf to the herd), drying off, abortion. `src/lib/breeding.js` works out each cow's stage and dates
  (21-day heat cycle, PD from day 45, 283-day gestation, dry off 60 days before calving) and keeps the cow's herd
  status in step. `GET /api/reminders?from&to` merges breeding and health due dates for the calendar.
