// Who did what. Written for every platform-admin change and every support read.
// Never put passwords, tokens or record contents in `detail`.
const record = (prisma, { actorType, actorId, farmId = null, action, detail = null, ip = null }) =>
  prisma.auditLog.create({ data: { actorType, actorId, farmId, action, detail, ip } });

// Convenience for routes behind adminAuth.
const byAdmin = (prisma, req, { farmId, action, detail }) =>
  record(prisma, { actorType: 'PLATFORM_ADMIN', actorId: req.admin.id, farmId, action, detail, ip: req.ip });

// Convenience for routes behind farmAuth.
const byFarmUser = (prisma, req, { action, detail }) =>
  record(prisma, { actorType: 'FARM_USER', actorId: req.user.id, farmId: req.farmId, action, detail, ip: req.ip });

module.exports = { record, byAdmin, byFarmUser };
