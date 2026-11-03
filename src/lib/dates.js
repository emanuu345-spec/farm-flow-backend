// Farm days are Kenyan days (Africa/Nairobi), whatever time zone the server is in.
const TIME_ZONE = 'Africa/Nairobi';

const localDate = (date = new Date()) => date.toLocaleDateString('en-CA', { timeZone: TIME_ZONE });
const dayStart = (iso) => new Date(`${iso}T00:00:00Z`); // how @db.Date columns are written
const fromDbDate = (date) => (date ? date.toISOString().slice(0, 10) : null);

function addDays(iso, days) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const daysBetween = (from, to) => Math.round((new Date(`${to}T12:00:00Z`) - new Date(`${from}T12:00:00Z`)) / 86_400_000);

// "Today · 08:15", "Yesterday · 17:40" or "3 Nov · 06:05", as the dashboard shows it.
function activityTime(createdAt) {
  const created = new Date(createdAt);
  const clock = created.toLocaleTimeString('en-GB', { timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit' });
  const age = daysBetween(localDate(created), localDate());
  if (age === 0) return `Today · ${clock}`;
  if (age === 1) return `Yesterday · ${clock}`;
  return `${created.toLocaleDateString('en-KE', { timeZone: TIME_ZONE, day: 'numeric', month: 'short' })} · ${clock}`;
}

module.exports = { localDate, dayStart, fromDbDate, addDays, daysBetween, activityTime };
