// Who can do what on a farm. This is the single source of truth: every farm route
// is gated by it (see makeAuth().gate in middleware/authenticate.js), and the web app
// mirrors the same table in src/permissions.ts only to hide buttons and pages.
//
// Roles (modelled on how farm software such as farmOS and dairy platforms split access:
// an owner, a manager, hands-on workers, finance, and read-only outsiders):
//
//   OWNER       everything, including team, settings, imports/exports. One per farm.
//   MANAGER     runs the farm day to day: all records, deletes, confirms payments.
//               Cannot change settings, the team, or import/export.
//   STAFF       general farm hand: records milk, herd, sales, costs and contacts. No deletes.
//   MILKER      parlour worker: records milk, sees the herd and health records (which cows' milk is
//               on hold). Sees no money at all.
//   ACCOUNTANT  money side: sales, costs, contacts, payments (can confirm). Milk and herd are read-only.
//   VIEWER      read-only on everything, e.g. a co-owner, vet, or bank officer.

const ROLES = ['OWNER', 'MANAGER', 'STAFF', 'MILKER', 'ACCOUNTANT', 'VIEWER'];
// Roles an owner can hand out (there is exactly one OWNER per farm).
const INVITABLE_ROLES = ROLES.filter((r) => r !== 'OWNER');

const RESOURCES = ['milk', 'herd', 'health', 'sales', 'expenses', 'contacts'];
const rw = (...r) => r.flatMap((x) => [`${x}:view`, `${x}:write`]);
const view = (...r) => r.map((x) => `${x}:view`);
const del = (...r) => r.map((x) => `${x}:delete`);

const MATRIX = {
  OWNER: ['*'],
  MANAGER: [...rw(...RESOURCES), ...del(...RESOURCES), 'payments:view', 'payments:confirm', 'money:view'],
  STAFF: [...rw(...RESOURCES), 'payments:view', 'money:view'],
  MILKER: [...rw('milk'), ...view('herd', 'health')],
  ACCOUNTANT: [...rw('sales', 'expenses', 'contacts'), ...view('milk', 'herd', 'health'), 'payments:view', 'payments:confirm', 'money:view'],
  VIEWER: [...view(...RESOURCES), 'payments:view', 'money:view'],
};

const can = (role, permission) => {
  const list = MATRIX[role];
  return Boolean(list && (list.includes('*') || list.includes(permission)));
};

const LABELS = {
  OWNER: 'Owner',
  MANAGER: 'Manager',
  STAFF: 'Farm hand',
  MILKER: 'Milker',
  ACCOUNTANT: 'Accountant',
  VIEWER: 'Viewer (read only)',
};

// HTTP method -> the action it needs on a resource.
const actionFor = (method, resource) => {
  if (method === 'GET' || method === 'HEAD') return 'view';
  if (method === 'DELETE') return 'delete';
  if (resource === 'payments') return 'confirm';
  return 'write';
};

module.exports = { ROLES, INVITABLE_ROLES, MATRIX, LABELS, can, actionFor };
