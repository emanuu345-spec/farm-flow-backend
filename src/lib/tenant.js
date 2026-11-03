// Every farm query goes through scoped(). It adds the signed-in user's farmId
// to the query and throws if there is none.
//
// Why it throws: Prisma treats `where: { farmId: undefined }` as "no filter",
// which would return EVERY farm's rows. A missing farmId must be a crash, never
// an empty filter.
//
//   prisma.cow.findMany({ where: scoped(req) })
//   prisma.cow.findMany({ where: scoped(req, { status: 'ACTIVE' }) })
//
// Also use scoped() when reading ONE record by id, so Farm A cannot fetch
// Farm B's record just by guessing its id:
//
//   prisma.cow.findFirst({ where: scoped(req, { id: req.params.id }) })

function scoped(req, where = {}) {
  const farmId = req.farmId;
  if (typeof farmId !== 'string' || farmId.length === 0) {
    throw new Error('scoped(): no farmId on the request. Is farmAuth missing on this route?');
  }
  // farmId goes last so nothing in `where` can override it.
  return { ...where, farmId };
}

// For creating records: the farm is set by the server, whatever the client sent.
function withFarm(req, data = {}) {
  return { ...data, ...scoped(req) };
}

module.exports = { scoped, withFarm };
