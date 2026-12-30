import { Gr8rClient, resolveSessionAgent } from '../cli/client.js';
import { activeTasksWithClient, executeGr8rAction, taskDetailsWithClient } from './gr8r-action-core.js';

/**
 * @typedef {import('../cli/transports.js').Gr8rTransports} Gr8rTransports
 * @typedef {import('./gr8r-action-core.js').ActionResult} ActionResult
 * @typedef {import('./gr8r-action-core.js').ActionRow} ActionRow
 * @typedef {import('./gr8r-action-core.js').ActiveTaskSummary} ActiveTaskSummary
 * @typedef {import('./gr8r-action-core.js').ExecuteGr8rActionOptions} ExecuteGr8rActionOptions
 * @typedef {import('./gr8r-action-args.js').Gr8rActionArgs} Gr8rActionArgs
 * @typedef {import('./gr8r-action-core.js').RecordMutation} RecordMutation
 * @typedef {{
 *   getSessionId: () => string;
 *   getSessionName: () => string | undefined;
 * }} SessionManagerLike
 */

/**
 * @param {SessionManagerLike} manager
 * @param {Gr8rTransports} transports
 * @param {AbortSignal} [signal]
 * @param {string} [override]
 * @returns {Gr8rClient}
 */
function sessionClient(manager, transports, signal, override) {
  const rawId = manager.getSessionId().trim();
  const sessionId = rawId !== '' ? rawId : undefined;
  const agent = override ?? resolveSessionAgent({ name: manager.getSessionName(), id: sessionId }) ?? null;
  return new Gr8rClient({ agent, sessionId, signal, transports });
}

/**
 * @param {string | undefined} project
 * @param {SessionManagerLike} manager
 * @param {Gr8rTransports} transports
 * @param {AbortSignal} [signal]
 * @returns {Promise<ActiveTaskSummary[]>}
 */
export async function activeTasks(project, manager, transports, signal) {
  return await activeTasksWithClient(project, sessionClient(manager, transports, signal));
}

/**
 * @param {string} key
 * @param {SessionManagerLike} manager
 * @param {Gr8rTransports} transports
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>}
 */
export async function taskDetails(key, manager, transports, signal) {
  return await taskDetailsWithClient(key, sessionClient(manager, transports, signal));
}

/**
 * @param {Gr8rActionArgs} args
 * @param {SessionManagerLike} manager
 * @param {AbortSignal | undefined} signal
 * @param {RecordMutation} record
 * @param {Gr8rTransports} transports
 * @param {ExecuteGr8rActionOptions} [options]
 * @returns {Promise<ActionResult & { apiBase: string }>}
 */
export async function runAction(args, manager, signal, record, transports, options) {
  const client = sessionClient(manager, transports, signal, args.agent);
  const result = await executeGr8rAction(args, client, record, options);
  return { ...result, apiBase: client.apiBase };
}
