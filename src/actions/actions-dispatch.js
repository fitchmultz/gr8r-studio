/** @template {object} Table @param {Table} table @returns {Table} */
export function dispatchTable(table) {
  Object.setPrototypeOf(table, null);
  return table;
}

/** @type {Record<string, unknown> & { exportWorkspace?: () => Promise<void> }} */
const actions = {};
export const A = dispatchTable(actions);
