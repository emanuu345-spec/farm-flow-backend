// SMS through the PLATFORM's Africa's Talking account. Farms never hold Africa's Talking keys: they buy
// prepaid SMS credit in the app (src/lib/smsCredits.js) and each reminder uses one credit.
//   AT_USERNAME   the Africa's Talking app username ("sandbox" for the free test simulator)
//   AT_API_KEY    the app's API key
//   AT_SENDER_ID  the approved sender ID / short code (optional; unset = Africa's Talking's shared one)
// Without AT_USERNAME + AT_API_KEY nothing is sent: reminders are logged as "simulated" and no credit is used.

const hostFor = (username) => (username === 'sandbox' ? 'https://api.sandbox.africastalking.com' : 'https://api.africastalking.com');
const platformCreds = () => (process.env.AT_USERNAME && process.env.AT_API_KEY
  ? { username: process.env.AT_USERNAME, apiKey: process.env.AT_API_KEY, senderId: process.env.AT_SENDER_ID || '' }
  : null);
const isSmsConfigured = () => Boolean(platformCreds());

// Kenyan numbers in any common form -> +2547XXXXXXXX / +2541XXXXXXXX. Anything else -> null.
function kenyanPhone(raw) {
  const digits = String(raw || '').replace(/[^\d]/g, '');
  if (/^0[17]\d{8}$/.test(digits)) return `+254${digits.slice(1)}`;
  if (/^254[17]\d{8}$/.test(digits)) return `+${digits}`;
  if (/^[17]\d{8}$/.test(digits)) return `+254${digits}`;
  return null;
}

// How many SMS a message costs (GSM-7: 160 characters, or 153 per part when longer).
const smsParts = (message) => (message.length <= 160 ? 1 : Math.ceil(message.length / 153));

async function sendSms({ to, message }) {
  const { username, apiKey, senderId } = platformCreds();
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
    throw new Error(`SMS not sent: ${recipient?.status || json?.SMSMessageData?.Message || 'no recipient accepted'}`);
  }
  return { id: recipient.messageId, cost: recipient.cost };
}

// The platform account's balance, e.g. "KES 2,450.00", for the founder's admin page.
async function platformSmsBalance() {
  const creds = platformCreds();
  if (!creds) return null;
  const res = await fetch(`${hostFor(creds.username)}/version1/user?username=${encodeURIComponent(creds.username)}`, {
    headers: { apiKey: creds.apiKey, Accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Africa's Talking error ${res.status}`);
  return (await res.json())?.UserData?.balance || null;
}

// The sender the app uses: `override` (tests, demo), else the platform account, else null (simulate).
const senderFor = (override) => override || (isSmsConfigured() ? sendSms : null);

module.exports = { kenyanPhone, smsParts, sendSms, platformSmsBalance, isSmsConfigured, senderFor };
