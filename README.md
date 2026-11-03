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
| `FRONTEND_URL` | Allowed browser origin(s), comma separated. Also used for invite links |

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
WhatsApp staff invites are done. The per-farm Till callback is done. Next:, platform admin dashboard API.
