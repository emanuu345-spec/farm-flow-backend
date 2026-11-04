// Reads the M-Pesa confirmation SMS a farmer receives ("UEI7X8Y9Z0 Confirmed. Ksh840.00
// received from JOHN KAMAU 0712345678 on 4/11/26 at 7:15 PM ...") so a payment can be
// recorded by pasting the message. No Safaricom developer account is needed for this.

function parseMpesaSms(raw) {
  const sms = String(raw || '').replace(/\s+/g, ' ').trim();
  const code = sms.match(/\b([A-Z]{2,3}[A-Z0-9]{7,8})\b(?=\s+Confirmed)/i) || sms.match(/\b(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])([A-Z0-9]{10})\b/);
  const amount = sms.match(/Ksh\.?\s?([\d,]+(?:\.\d{1,2})?)/i);
  if (!code || !amount) return null;
  const from = sms.match(/from\s+(.+?)\s+(\+?\d[\d*]{8,14})/i);
  const phoneOnly = sms.match(/(\+?254\d{9}|\b0[17]\d{8}\b|\b0[17]\d[*]+\d{3}\b)/);
  const when = sms.match(/on\s+(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s+at\s+(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  let receivedAt = new Date();
  if (when) {
    let [, d, m, y, h, min, ap] = when;
    y = Number(y) < 100 ? 2000 + Number(y) : Number(y);
    h = Number(h) % 12 + (ap.toUpperCase() === 'PM' ? 12 : 0);
    const parsed = new Date(`${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:${min}:00+03:00`);
    if (!Number.isNaN(parsed.getTime())) receivedAt = parsed;
  }
  return {
    transactionId: code[1].toUpperCase(),
    amount: Math.round(Number(amount[1].replace(/,/g, ''))),
    customer: from ? from[1].trim().slice(0, 80) : 'M-Pesa customer',
    phone: from ? from[2] : phoneOnly ? phoneOnly[1] : '',
    receivedAt,
  };
}

module.exports = { parseMpesaSms };
