// Sends email through Brevo's HTTPS API (works on Render's free plan).
//   BREVO_API_KEY    the API key from Brevo (SMTP & API -> API Keys)
//   MAIL_FROM_EMAIL  a sender you verified in Brevo
//   MAIL_FROM_NAME   shown as the sender name (default "Farm Flow")
// Errors are thrown so callers (and the Render logs) see why a send failed.

const isMailConfigured = () => Boolean(process.env.BREVO_API_KEY && process.env.MAIL_FROM_EMAIL);

async function sendMail({ to, subject, html }) {
  if (!isMailConfigured()) throw new Error('Email is not configured: set BREVO_API_KEY and MAIL_FROM_EMAIL');
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': process.env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      sender: { name: process.env.MAIL_FROM_NAME || 'Farm Flow', email: process.env.MAIL_FROM_EMAIL },
      to: [{ email: to }],
      subject,
      htmlContent: html,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Brevo rejected the email: ${res.status} ${body.slice(0, 300)}`);
  }
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function verificationEmail({ name, code, minutes }) {
  return {
    subject: `Your Farm Flow code: ${code}`,
    html: `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;padding:24px;color:#1f2d27">
  <h2 style="margin:0 0 12px">Welcome to Farm Flow, ${escapeHtml(name)}</h2>
  <p>Enter this code to finish creating your farm account:</p>
  <p style="font-size:34px;letter-spacing:8px;font-weight:bold;background:#f3f1ea;padding:16px;text-align:center;border-radius:12px">${code}</p>
  <p>It works once and expires in ${minutes} minutes. If you did not ask for it, ignore this email.</p>
</div>`,
  };
}

function resetEmail({ name, code, minutes }) {
  return {
    subject: `Your Farm Flow password reset code: ${code}`,
    html: `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;padding:24px;color:#1f2d27">
  <h2 style="margin:0 0 12px">Reset your Farm Flow password</h2>
  <p>Hi ${escapeHtml(name)}, enter this code to choose a new password:</p>
  <p style="font-size:34px;letter-spacing:8px;font-weight:bold;background:#f3f1ea;padding:16px;text-align:center;border-radius:12px">${code}</p>
  <p>It works once and expires in ${minutes} minutes. If you did not ask to reset your password, ignore this email. Your password has not changed.</p>
</div>`,
  };
}

module.exports = { sendMail, isMailConfigured, verificationEmail, resetEmail };
