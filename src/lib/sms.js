// SMS through Africa's Talking (Kenya). Each farm connects ITS OWN Africa's Talking account and
// tops it up itself, so the platform never pays for a farm's SMS. Without a connected account
// nothing is sent: reminders are recorded as "simulated" so the farm still sees the message.
//
// Optional platform account (only used when SMS_PLATFORM_PAYS=true, e.g. for your own demo farm):
//   AT_USERNAME, AT_API_KEY, AT_SENDER_ID
const { open } = require('./secretBox');

const hostFor = (username) => (username === 'sandbox' ? 'https://api.sandbox.africastalking.com' : 'https://api.africastalking.com');

// Kenyan numbers in any common form -> +2547XXXXXXXX / +2541XXXXXXXX. Anything else -> null.
function kenyanPhone(raw) {
  const digits = String(raw || '').replace(/[^\d]/g, '');
  if (/^0[17]\d{8}$/.test(digits)) return `+254${digits.slice(1)}`;
  if (/^254[17]\d{8}$/.test(digits)) return `+${digits}`;
  if (/^[17]\d{8}$/.test(digits)) return `+254${digits}`;
  return null;
}

async function sendSms({ username, apiKey, senderId }, { to, message }) {
  const body = new URLSearchParams({ username, to, message });
  if (senderId) body.set('from', senderId);
  const res = await fetch(`${hostFor(username)}/version1/messaging`, {
    method: 'POST',
    headers: { apiKey, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Africa's Talking refused the SMS: ${res.status} ${text.slice(0, 200)}`);
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  const recipient = json?.SMSMessageData?.Recipients?.[0];
  // 100 processed, 101 sent, 102 queued. Anything else (403 invalid number, 405 low balance...) failed.
  if (!recipient || ![100, 101, 102].includes(Number(recipient.statusCode))) {
    const why = recipient?.status || json?.SMSMessageData?.Message || 'no recipient accepted';
    throw new Error(/insufficient/i.test(why) ? 'SMS balance is too low. Top up your Africa\'s Talking account.' : `SMS not sent: ${why}`);
  }
  return { id: recipient.messageId, cost: recipient.cost };
}

// The account balance, e.g. "KES 245.50" (Africa's Talking user data endpoint).
async function smsBalance({ username, apiKey }) {
  const res = await fetch(`${hostFor(username)}/version1/user?username=${encodeURIComponent(username)}`, {
    headers: { apiKey, Accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(res.status === 401 ? 'Africa\'s Talking did not accept this username and API key' : `Africa's Talking error ${res.status}`);
  const json = await res.json();
  return json?.UserData?.balance || null;
}

// The credentials a farm sends with: its own account, else the platform's when allowed, else none.
function credentialsFor(farm) {
  const apiKey = farm?.smsUsername ? open(farm.smsApiKeyEnc) : null;
  if (farm?.smsUsername && apiKey) return { source: 'farm', username: farm.smsUsername, apiKey, senderId: farm.smsSenderId || '' };
  if (process.env.SMS_PLATFORM_PAYS === 'true' && process.env.AT_USERNAME && process.env.AT_API_KEY) {
    return { source: 'platform', username: process.env.AT_USERNAME, apiKey: process.env.AT_API_KEY, senderId: process.env.AT_SENDER_ID || '' };
  }
  return null;
}

// A send function for this farm, or null (simulate). `override` is for tests and the demo server.
function senderFor(farm, override) {
  if (override) return override;
  const creds = credentialsFor(farm);
  return creds ? (msg) => sendSms(creds, msg) : null;
}

module.exports = { kenyanPhone, sendSms, smsBalance, credentialsFor, senderFor };
