// M-Pesa STK push (Lipa Na M-Pesa Online) to the PLATFORM's Paybill or Till, used by farms to buy SMS credit.
//   MPESA_ENV              "sandbox" (default) or "production"
//   MPESA_CONSUMER_KEY     from your Daraja app
//   MPESA_CONSUMER_SECRET
//   MPESA_SHORTCODE        the Business Short Code that signs the request (Paybill, or the Till's store number)
//   MPESA_PASSKEY          the Lipa Na M-Pesa Online passkey for that short code
//   MPESA_TILL             set ONLY for a Till (Buy Goods): the till number that receives the money
//   API_PUBLIC_URL         this API's public address (the callback goes to <API_PUBLIC_URL>/api/sms-topup/callback/<secret>)
//   SMS_TOPUP_CALLBACK_SECRET  24+ random characters in the callback path (Safaricom cannot send a login token)

const base = () => (process.env.MPESA_ENV === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke');

const isStkConfigured = () => Boolean(
  process.env.MPESA_CONSUMER_KEY && process.env.MPESA_CONSUMER_SECRET && process.env.MPESA_SHORTCODE && process.env.MPESA_PASSKEY
  && process.env.API_PUBLIC_URL && (process.env.SMS_TOPUP_CALLBACK_SECRET || '').length >= 24,
);

let cachedToken = null;
async function token() {
  if (cachedToken && cachedToken.expires > Date.now() + 30_000) return cachedToken.value;
  const basic = Buffer.from(`${process.env.MPESA_CONSUMER_KEY}:${process.env.MPESA_CONSUMER_SECRET}`).toString('base64');
  const res = await fetch(`${base()}/oauth/v1/generate?grant_type=client_credentials`, { headers: { Authorization: `Basic ${basic}` }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`M-Pesa sign-in failed (${res.status})`);
  const json = await res.json();
  cachedToken = { value: json.access_token, expires: Date.now() + Number(json.expires_in || 3599) * 1000 };
  return cachedToken.value;
}

// yyyyMMddHHmmss in Kenyan time, as Daraja expects.
function timestamp(date = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(date).map((x) => [x.type, x.value]));
  return `${p.year}${p.month}${p.day}${p.hour}${p.minute}${p.second}`;
}

const signed = () => {
  const ts = timestamp();
  return { BusinessShortCode: process.env.MPESA_SHORTCODE, Password: Buffer.from(`${process.env.MPESA_SHORTCODE}${process.env.MPESA_PASSKEY}${ts}`).toString('base64'), Timestamp: ts };
};

async function post(path, body) {
  const res = await fetch(`${base()}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, json };
}

// Sends the "enter your M-Pesa PIN" prompt. phone: 2547XXXXXXXX.
async function push({ phone, amount, reference, description }) {
  const till = process.env.MPESA_TILL;
  const { ok, json } = await post('/mpesa/stkpush/v1/processrequest', {
    ...signed(),
    TransactionType: till ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline',
    Amount: Math.round(amount),
    PartyA: phone,
    PartyB: till || process.env.MPESA_SHORTCODE,
    PhoneNumber: phone,
    CallBackURL: `${process.env.API_PUBLIC_URL.replace(/\/+$/, '')}/api/sms-topup/callback/${process.env.SMS_TOPUP_CALLBACK_SECRET}`,
    AccountReference: reference.slice(0, 12),
    TransactionDesc: description.slice(0, 13),
  });
  if (!ok || String(json.ResponseCode) !== '0') throw new Error(json.errorMessage || json.ResponseDescription || 'M-Pesa did not accept the request');
  return { checkoutRequestId: json.CheckoutRequestID, merchantRequestId: json.MerchantRequestID, message: json.CustomerMessage };
}

// Asks whether a prompt was paid. Returns { done: false } while the customer has not answered yet.
async function query(checkoutRequestId) {
  const { json } = await post('/mpesa/stkpushquery/v1/query', { ...signed(), CheckoutRequestID: checkoutRequestId });
  if (json.ResultCode === undefined) return { done: false }; // still being processed
  return { done: true, paid: String(json.ResultCode) === '0', resultDesc: json.ResultDesc || null };
}

// The STK client the app uses, or null when M-Pesa is not set up.
const stkClient = () => (isStkConfigured() ? { push, query } : null);

// Reads Safaricom's callback body into { checkoutRequestId, paid, amount, receipt, phone, resultDesc }.
function readCallback(body) {
  const cb = body?.Body?.stkCallback;
  if (!cb?.CheckoutRequestID) return null;
  const items = Object.fromEntries((cb.CallbackMetadata?.Item || []).map((i) => [i.Name, i.Value]));
  return {
    checkoutRequestId: cb.CheckoutRequestID,
    paid: Number(cb.ResultCode) === 0,
    amount: items.Amount !== undefined ? Math.round(Number(items.Amount)) : null,
    receipt: items.MpesaReceiptNumber ? String(items.MpesaReceiptNumber) : null,
    phone: items.PhoneNumber ? String(items.PhoneNumber) : null,
    resultDesc: cb.ResultDesc || null,
  };
}

module.exports = { isStkConfigured, stkClient, readCallback, timestamp };
