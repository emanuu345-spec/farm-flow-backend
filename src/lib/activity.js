const { withFarm } = require('./tenant');
const { up } = require('./validate');

// Adds a line to the farm's activity feed (the bell and "recent activity").
const logActivity = (prisma, req, { type, title, detail }) =>
  prisma.activity.create({ data: withFarm(req, { type: up(type), title, detail }) });

module.exports = { logActivity };
