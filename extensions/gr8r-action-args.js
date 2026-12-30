import { isRecord, optStr } from '../cli/json.js';
import { actionFields } from './gr8r-schema.js';

/**
 * @import { JsonRecord } from '../cli/json.js'
 */

/**
 * @typedef {{
 *   action: string;
 *   keys?: string[] | undefined;
 *   agent?: string | undefined;
 *   project?: string | undefined;
 *   title?: string | undefined;
 *   description?: string | undefined;
 *   appendDescription?: string | undefined;
 *   status?: string | undefined;
 *   priority?: string | undefined;
 *   assignee?: string | undefined;
 *   parent?: string | undefined;
 *   due?: string | undefined;
 *   labels?: string[] | undefined;
 *   deps?: string[] | undefined;
 *   discoveredFrom?: string | undefined;
 *   subtasks?: string[] | undefined;
 *   commit?: string | undefined;
 *   pr?: string | undefined;
 *   verified?: string | undefined;
 *   comment?: string | undefined;
 *   needsOwner?: boolean | undefined;
 *   ttlMs?: number | undefined;
 *   force?: boolean | undefined;
 *   text?: string | undefined;
 *   commentId?: string | undefined;
 *   targets?: string[] | undefined;
 *   all?: boolean | undefined;
 *   note?: string | undefined;
 *   doc?: string | undefined;
 *   slug?: string | undefined;
 *   body?: string | undefined;
 *   pinned?: boolean | undefined;
 *   query?: string | undefined;
 *   archived?: boolean | undefined;
 *   unread?: boolean | undefined;
 *   type?: string | undefined;
 *   ready?: boolean | undefined;
 *   offset?: number | undefined;
 *   limit?: number | undefined;
 * }} Gr8rActionArgs
 */

/**
 * @param {JsonRecord} record
 * @param {string} key
 * @returns {boolean | undefined}
 */
function optBool(record, key) {
  const value = record[key];
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * @param {JsonRecord} record
 * @param {string} key
 * @returns {string[] | undefined}
 */
function optStrArray(record, key) {
  const value = record[key];
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
    throw new Error(`${key} must be an array of strings.`);
  }
  return value;
}

/**
 * @param {JsonRecord} record
 * @param {string} key
 * @param {number} min
 * @returns {number | undefined}
 */
function optInteger(record, key, min) {
  const value = record[key];
  if (value === undefined) {
    return;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new Error(`${key} must be an integer greater than or equal to ${min}.`);
  }
  return value;
}

/**
 * @param {unknown} rawArgs
 * @returns {Gr8rActionArgs}
 */
export function parseToolArgs(rawArgs) {
  const args = isRecord(rawArgs) ? rawArgs : {};
  const action = optStr(args, 'action') ?? '';
  if (Object.hasOwn(actionFields, action)) {
    const allowed = new Set(['action', 'agent', ...(actionFields[action] ?? [])]);
    const unexpected = Object.keys(args).find(field => !allowed.has(field));
    if (unexpected !== undefined) {
      throw new Error(`${unexpected} does not apply to ${action}; omit it or choose another action.`);
    }
  }
  return {
    action,
    keys: optStrArray(args, 'keys'),
    agent: optStr(args, 'agent'),
    project: optStr(args, 'project'),
    title: optStr(args, 'title'),
    description: optStr(args, 'description'),
    appendDescription: optStr(args, 'appendDescription'),
    status: optStr(args, 'status'),
    priority: optStr(args, 'priority'),
    assignee: optStr(args, 'assignee'),
    parent: optStr(args, 'parent'),
    due: optStr(args, 'due'),
    labels: optStrArray(args, 'labels'),
    deps: optStrArray(args, 'deps'),
    discoveredFrom: optStr(args, 'discoveredFrom'),
    subtasks: optStrArray(args, 'subtasks'),
    commit: optStr(args, 'commit'),
    pr: optStr(args, 'pr'),
    verified: optStr(args, 'verified'),
    comment: optStr(args, 'comment'),
    needsOwner: optBool(args, 'needsOwner'),
    ttlMs: optInteger(args, 'ttlMs', 1),
    force: optBool(args, 'force'),
    text: optStr(args, 'text'),
    commentId: optStr(args, 'commentId'),
    targets: optStrArray(args, 'targets'),
    all: optBool(args, 'all'),
    note: optStr(args, 'note'),
    doc: optStr(args, 'doc'),
    slug: optStr(args, 'slug'),
    body: optStr(args, 'body'),
    pinned: optBool(args, 'pinned'),
    query: optStr(args, 'query'),
    archived: optBool(args, 'archived'),
    unread: optBool(args, 'unread'),
    type: optStr(args, 'type'),
    ready: optBool(args, 'ready'),
    offset: optInteger(args, 'offset', 0),
    limit: optInteger(args, 'limit', 1),
  };
}

/**
 * @param {Gr8rActionArgs} args
 * @param {readonly (keyof Gr8rActionArgs)[]} fields
 * @returns {JsonRecord}
 */
export function pick(args, fields) {
  /** @type {JsonRecord} */
  const out = {};
  for (const field of fields) {
    const value = args[field];
    if (value !== undefined) {
      out[field] = value;
    }
  }
  return out;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export const isBlank = value => typeof value !== 'string' || value.trim() === '';

/**
 * @param {string} field
 * @param {string | undefined} value
 * @returns {string}
 */
export function requireText(field, value) {
  if (isBlank(value) || value === undefined) {
    throw new Error(`${field} was ${value === undefined ? 'omitted' : JSON.stringify(value)}; send a non-empty ${field}.`);
  }
  return value.trim();
}

/**
 * @param {Gr8rActionArgs} p
 * @returns {string[]}
 */
export function requireKeys(p) {
  if (!p.keys || p.keys.length === 0) {
    throw new Error('keys was omitted or empty; send at least one task key.');
  }
  return [...new Set(p.keys.map(item => requireText('task key', item)))];
}

/**
 * @param {Gr8rActionArgs} p
 * @returns {string}
 */
export function requireSingleKey(p) {
  const refs = requireKeys(p);
  const single = refs[0];
  if (refs.length !== 1 || single === undefined) {
    throw new Error(`keys received ${refs.length} task keys; send exactly one.`);
  }
  return single;
}
