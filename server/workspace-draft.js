/**
 * @typedef {{
 *   base: object;
 *   copy: object;
 *   shared: object;
 * }} DraftRow
 */

/**
 * Workspace snapshots contain plain JSON objects and arrays; keep non-plain
 * built-ins (Date, RegExp, Map, Set, Buffer) intact instead of cloning them.
 * @param {unknown} value
 * @returns {value is object}
 */
function isObjectValue(value) {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  if (Array.isArray(value)) {
    return true;
  }
  const proto = /** @type {unknown} */ (Object.getPrototypeOf(value));
  return proto === Object.prototype || proto === null;
}

/**
 * @param {object} obj
 * @param {PropertyKey} key
 * @returns {unknown}
 */
function readProp(obj, key) {
  if (!Object.hasOwn(obj, key)) {
    return;
  }
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  return desc?.value;
}

/**
 * @param {object} obj
 * @param {PropertyKey} key
 * @param {unknown} value
 * @returns {void}
 */
function writeProp(obj, key, value) {
  Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
}

/**
 * @param {object | undefined} base
 * @param {object} copy
 * @param {object | undefined} shared
 * @param {string[]} keys
 * @returns {boolean}
 */
function hasShapeChange(base, copy, shared, keys) {
  if (!base || shared !== base) {
    return true;
  }
  if (Array.isArray(base)) {
    return Array.isArray(copy) ? copy.length !== base.length : true;
  }
  const originalKeys = Object.keys(base);
  return keys.length !== originalKeys.length || keys.some((k, i) => k !== originalKeys[i]);
}

/**
 * @template {object} T
 * @param {T} base
 * @returns {T}
 */
function shallowClone(base) {
  if (Array.isArray(base)) {
    return Object.assign([], base);
  }
  return { ...base };
}

/**
 * Every entry in `drafts` maps a draft proxy of type `U` to its `{ base: U, copy: U }`.
 * @template U
 * @param {WeakMap<object, DraftRow>} drafts
 * @param {U} value
 * @param {unknown} candidate
 * @returns {candidate is U}
 */
function isUnwrappedDraft(drafts, value, candidate) {
  if (!isObjectValue(value)) {
    return false;
  }
  const row = drafts.get(value);
  return row !== undefined && (candidate === row.copy || candidate === row.base);
}

// Workspace snapshots are trees of JSON records and arrays. Give the domain
// mutable, shallow copies on demand, including nested lists and records.
// Never put a proxy in the committed snapshot or in a batch response.
/**
 * @template {object} T
 * @template R
 * @param {T} state
 * @param {(draft: T) => R} edit
 * @returns {{ state: T; result: R }}
 */
export function editWorkspace(state, edit) {
  /** @type {WeakMap<object, DraftRow>} */
  const drafts = new WeakMap();

  /**
   * @template {object} U
   * @param {U} base
   * @returns {{ proxy: U; copy: U; row: DraftRow }}
   */
  function createDraft(base) {
    const copy = shallowClone(base);
    /** @type {DraftRow} */
    const row = { base, copy, shared: base };
    const proxy = new Proxy(copy, {
      get(target, key) {
        // Native unshift through a proxy would read and draft every historical
        // feed row. Shift the borrowed slots alongside the shallow copy instead.
        if (key === 'unshift' && Array.isArray(target) && Array.isArray(row.shared)) {
          /** @param {...unknown} items */
          return (...items) => {
            /** @type {unknown[]} */
            const holes = [];
            holes.length = items.length;
            row.shared = holes.concat(row.shared);
            return target.unshift(...items);
          };
        }
        const value = readProp(target, key);
        if (isObjectValue(value) && value === readProp(row.shared, key)) {
          const nested = createDraft(value).proxy;
          writeProp(target, key, nested);
          return nested;
        }
        if (Object.hasOwn(target, key)) {
          return value;
        }
        return /** @type {unknown} */ (Reflect.get(target, key, target));
      },
    });
    drafts.set(proxy, row);
    return { proxy, copy, row };
  }

  // Reads alone don't change identity. Also resolve drafts that were moved
  // into a new array (filter, reorder) or returned in a response object.
  /** @type {WeakMap<object, object>} */
  const resolved = new WeakMap();
  /** @type {WeakSet<object>} */
  const visiting = new WeakSet();

  /**
   * @param {object} copy
   * @param {object | undefined} base
   * @param {object | undefined} shared
   * @param {string[]} keys
   * @returns {boolean}
   */
  function finalizeChildren(copy, base, shared, keys) {
    let changed = hasShapeChange(base, copy, shared, keys);
    for (const key of keys) {
      const current = readProp(copy, key);
      if (shared && current === readProp(shared, key) && Object.hasOwn(shared, key)) {
        continue;
      }
      const child = finish(current);
      if (child !== current) {
        writeProp(copy, key, child);
      }
      if (!base || child !== readProp(base, key) || !Object.hasOwn(base, key)) {
        changed = true;
      }
    }
    return changed;
  }

  /**
   * @param {unknown} value
   * @returns {unknown}
   */
  function finish(value) {
    if (!isObjectValue(value)) {
      return value;
    }
    const cached = resolved.get(value);
    if (cached !== undefined) {
      return cached;
    }
    const row = drafts.get(value);
    const base = row?.base;
    const copy = row ? row.copy : value;
    if (visiting.has(copy)) {
      return copy;
    }
    visiting.add(copy);
    try {
      const shared = row?.shared;
      const changed = finalizeChildren(copy, base, shared, Object.keys(copy));
      const out = changed || !base ? copy : base;
      resolved.set(value, out);
      return out;
    } finally {
      visiting.delete(copy);
    }
  }

  const root = createDraft(state);
  const rawResult = edit(root.proxy);
  const rootChanged = finalizeChildren(root.copy, state, root.row.shared, Object.keys(root.copy));
  const nextState = rootChanged ? root.copy : state;
  resolved.set(root.proxy, nextState);
  const unwrapped = finish(rawResult);
  const nextResult = isUnwrappedDraft(drafts, rawResult, unwrapped) ? unwrapped : rawResult;
  return { state: nextState, result: nextResult };
}
