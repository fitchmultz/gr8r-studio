// Workspace snapshots are trees of JSON records and arrays. Give the domain
// mutable, shallow copies on demand, including nested lists and records.
// Never put a proxy in the committed snapshot or in a batch response.
export function editWorkspace(state, edit) {
  const drafts = new WeakMap();
  function draft(base) {
    const copy = Array.isArray(base) ? base.slice() : { ...base };
    const row = { base, copy, shared: base };
    const proxy = new Proxy(copy, {
      get(target, key) {
        // Native unshift through a proxy would read and draft every historical
        // feed row. Shift the borrowed slots alongside the shallow copy instead.
        if (key === 'unshift' && Array.isArray(target))
          return (...items) => {
            row.shared = new Array(items.length).concat(row.shared);
            return target.unshift(...items);
          };
        const value = target[key];
        if (value && typeof value === 'object' && Object.hasOwn(target, key) && value === row.shared[key]) {
          return (target[key] = draft(value));
        }
        return value;
      },
    });
    drafts.set(proxy, row);
    return proxy;
  }

  // Reads alone don't change identity. Also resolve drafts that were moved
  // into a new array (filter, reorder) or returned in a response object.
  const resolved = new WeakMap();
  function finish(value) {
    if (!value || typeof value !== 'object') return value;
    if (resolved.has(value)) return resolved.get(value);
    const { base, copy, shared } = drafts.get(value) ?? { copy: value };
    const keys = Object.keys(copy);
    const originalKeys = base && !Array.isArray(base) ? Object.keys(base) : null;
    let changed =
      !base ||
      shared !== base ||
      (originalKeys ? keys.length !== originalKeys.length || keys.some((k, i) => k !== originalKeys[i]) : copy.length !== base.length);
    for (const key of keys) {
      if (shared && copy[key] === shared[key] && Object.hasOwn(shared, key)) continue;
      const child = finish(copy[key]);
      if (child !== copy[key]) copy[key] = child;
      if (!base || copy[key] !== base[key] || !Object.hasOwn(base, key)) changed = true;
    }
    const result = changed ? copy : base;
    resolved.set(value, result);
    return result;
  }

  const workspace = draft(state);
  const result = edit(workspace);
  return { state: finish(workspace), result: finish(result) };
}
