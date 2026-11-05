// Encrypts small secrets kept in the database (a farm's Africa's Talking API key) with AES-256-GCM.
// The key comes from CREDENTIALS_SECRET (falls back to JWT_SECRET). Changing it makes saved
// secrets unreadable: farms then simply re-enter their API key.
const crypto = require('crypto');

const key = () => {
  const secret = process.env.CREDENTIALS_SECRET || process.env.JWT_SECRET;
  if (!secret) throw new Error('CREDENTIALS_SECRET (or JWT_SECRET) is needed to store secrets');
  return crypto.createHash('sha256').update(`farm-flow-credentials:${secret}`).digest();
};

function seal(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return `v1.${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${data.toString('base64')}`;
}

function open(sealed) {
  if (!sealed) return null;
  try {
    const [v, iv, tag, data] = String(sealed).split('.');
    if (v !== 'v1') return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

module.exports = { seal, open };
