import { asRecord, errorMessage, errorPayload, errorStatus, isOutcomeUnknown, optStr, str, strList } from '../../cli/json.js';
import { isClosedStatus } from '../../src/core/constants.js';
import { parseToolArgs } from '../gr8r-action-args.js';
import { executeGr8rAction } from '../gr8r-action-core.js';
import { buildErrorResult, formatPageBadge, selectCandidateRows, truncateHeadPure } from '../gr8r-action-format.js';
import {
  ACTIVE_RECOVERY_ACTIONS,
  DEFAULT_LINE_LIMIT,
  GR8R_PROMPT_GUIDELINES,
  GR8R_PROMPT_SNIPPET,
  GR8R_TOOL_DESCRIPTION,
  PAGE_SIZE,
  REMOVE_RECOVERY_ACTIONS,
  actionFields,
  createGr8rOutputSchema,
  createGr8rParameters,
  isMutatingAction,
} from '../gr8r-schema.js';
import { clip, keyPattern, keysOf, PREVIEW_LENGTH, short } from '../gr8r-shared.js';
import { FetchGr8rClient } from './http-client.js';

/** @import { JsonRecord } from '../../cli/json.js' */
/** @import { CallContext, DurableExtension, DurablePrimitives, ExecutionApi, SessionDoc } from './index.js' */
/** @import { FetchOptions } from './http-client.js' */

/**
 * @typedef {Omit<FetchOptions, 'sessionId' | 'sessionName' | 'signal'> & {
 *   host?: 'durable' | 'roam';
 *   extensionName?: string;
 *   toolName?: string;
 *   sectionKey?: string;
 *   direct?: boolean;
 *   deferred?: boolean;
 *   createClient?: typeof FetchGr8rClient.create;
 * }} DurableOptions
 * @typedef {DurableOptions & { createClient: typeof FetchGr8rClient.create }} ClientOptions
 * @typedef {ReturnType<typeof parseToolArgs>} ActionArgs
 * @typedef {Awaited<ReturnType<typeof executeGr8rAction>>} ActionResult
 * @typedef {{ key: string; status: string; title: string; rev: number; apiBase: string; checkedAt: string }} ActiveTask
 * @typedef {{ endpoint: string; active: ActiveTask[] }} Gr8rSession
 * @typedef {{ action: string; keys: string[]; count: number; rev?: number }} Details
 * @typedef {Details & {
 *   apiBase?: string; httpStatus?: number; outcomeUnknown?: boolean;
 *   page?: { offset: number; shownLines: number; totalLines: number }; truncated?: boolean; nextOffset?: number;
 * }} DisplayDetails
 * @typedef {{ output: Array<{type: 'text'; text: string}>; details: DisplayDetails; structuredOutput?: Details & {text: string; nextOffset?: number}; isError?: boolean }} Receipt
 * @typedef {{ action: string; agent: string | null; apiBase: string; idempotencyKey: string; operationId: number; conversationId: number; recoverable?: boolean; serverIdempotent?: boolean }} Intent
 * @typedef {{ args: ActionArgs; api: ExecutionApi; context: CallContext; client: FetchGr8rClient; sessionDoc: SessionDoc }} Invocation
 */

export const GR8R_DURABLE_EXTENSION_NAME = 'fitchmultz.gr8r';
export const GR8R_SESSION_DOC_NAME = 'fitchmultz.gr8r.session';
export const GR8R_SECTION_KEY = 'gr8r';

const encoder = new TextEncoder();

// Durable drops a nested subject whole above 1,024 JSON characters (pi-durable/harness/tool).
/** @param {unknown} rawArgs */
function gr8rToolSubject(rawArgs) {
  const args = asRecord(rawArgs);
  const action = short(args['action']);
  const keys = keysOf(args);
  /** @type {Record<string, string | number | boolean | string[]>} */
  const subject = { action };
  if (keys.length > 0) {
    if (JSON.stringify({ ...subject, keys }).length <= 1024) {
      subject['keys'] = keys;
    } else {
      subject['keyCount'] = keys.length;
    }
  }
  for (const field of actionFields[action] ?? []) {
    const value = args[field];
    if (typeof value === 'string') {
      subject[field] = clip(value, PREVIEW_LENGTH);
    } else if (typeof value === 'boolean') {
      subject[field] = value;
    } else if (field === 'subtasks' && Array.isArray(value)) {
      subject[field] = strList(args, field);
    } else {
      continue;
    }
    if (JSON.stringify(subject).length > 1024) {
      delete subject[field];
    }
  }
  return subject;
}

/** @param {DurablePrimitives} primitives @returns {SessionDoc} */
function defineSession(primitives) {
  return primitives.defineDoc({
    kind: GR8R_SESSION_DOC_NAME,
    version: 1,
    scope: 'conversation',
    history: 'rewindable',
    fork: 'asOf',
    /** @returns {Gr8rSession} */
    initial: () => ({ endpoint: '', active: [] }),
    checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 16,
  });
}

/** @param {ExecutionApi} api @param {DurablePrimitives} primitives @param {CallContext} context */
async function providerSession(api, primitives, context) {
  if (primitives.ProviderDoc) {
    try {
      const provider = await api.snapshot(primitives.ProviderDoc, api.conversationId, context);
      return provider?.sessionId;
    } catch {
      context.abortSignal?.throwIfAborted();
      // A host without a provider identity can still use the conversation identity.
    }
  }
  return;
}

/** @param {DurablePrimitives} primitives */
function defineIdentity(primitives) {
  const identityDoc = primitives.defineDoc({
    kind: 'fitchmultz.gr8r.identity',
    version: 1,
    scope: 'conversation',
    history: 'latest',
    fork: 'initial',
    initial: () => ({ sessionId: '' }),
    checkpointWhen: () => true,
  });
  /** @param {ExecutionApi} api @param {CallContext} context */
  return async function resolveSessionId(api, context) {
    const providerId = await providerSession(api, primitives, context);
    if (providerId !== undefined && providerId.trim() !== '') {
      return providerId;
    }
    const existing = await api.snapshot(identityDoc, api.conversationId, context);
    if (existing && existing.sessionId !== '') {
      return existing.sessionId;
    }
    const candidate = globalThis.crypto.randomUUID();
    return api.commit(async tx => {
      const identity = await tx.doc(identityDoc, api.conversationId);
      if (identity.sessionId === '') {
        identity.sessionId = candidate;
      }
      return identity.sessionId;
    }, context);
  };
}

/** @param {Invocation} call @param {string} sessionId @returns {Promise<Intent>} */
async function recordIntent({ api, client, args, context }, sessionId) {
  // Task and conversation IDs are local to one Durable store.
  const scope = /^[a-zA-Z0-9_-]{1,128}$/.test(sessionId) ? sessionId : globalThis.crypto.randomUUID();
  const recoverable = args.action !== 'subtask_done';
  const serverIdempotent = recoverable && (await client.supportsIdempotencyReplayOnly(context.abortSignal));
  return api.memo(
    'gr8r.intent',
    {
      operationId: api.taskId,
      conversationId: api.conversationId,
      action: args.action,
      agent: client.agent,
      apiBase: client.apiBase,
      idempotencyKey: `gr8r-durable-${scope}-${api.conversationId}-${api.taskId}`,
      recoverable,
      serverIdempotent,
    },
    context,
  );
}

/** @param {Intent} intent @param {Invocation} call */
async function canRecover(intent, { args, client, context }) {
  return (
    intent.recoverable === true &&
    intent.serverIdempotent === true &&
    intent.apiBase === client.apiBase &&
    intent.agent === client.agent &&
    intent.action === args.action &&
    (await client.supportsIdempotencyReplayOnly(context.abortSignal))
  );
}

/** @param {string} action */
function verificationActions(action) {
  switch (action) {
    case 'task_create':
      return '"search" or "tasks"';
    case 'doc_upsert':
      return '"doc_view" or "search"';
    default:
      return '"task_view"';
  }
}

/** @param {unknown} error */
function isIdempotencyMiss(error) {
  return errorStatus(error) === 404 && optStr(asRecord(errorPayload(error)), 'code') === 'idempotency_miss';
}

/** @param {Intent} intent @param {string} [currentApiBase] @param {unknown} [error] @param {Details} [completed] */
function uncertain({ action, operationId, apiBase, idempotencyKey }, currentApiBase, error, completed) {
  let guidance = `Inspect ${apiBase}`;
  if (error !== undefined && currentApiBase === undefined) {
    guidance = `The current endpoint configuration is invalid: ${short(errorMessage(error))} Restore or use ${apiBase} and verify state there`;
  } else if (currentApiBase !== undefined && currentApiBase !== apiBase) {
    guidance = `The configured endpoint changed from ${apiBase} to ${currentApiBase}. Inspect ${apiBase}`;
  } else if (isIdempotencyMiss(error)) {
    guidance = `Server has no stored receipt for this operation (it may not have reached the server or the receipt was pruned).\nInspect ${apiBase}`;
  } else if (error !== undefined) {
    guidance = `Could not confirm the original write: ${short(errorMessage(error))}\nInspect ${apiBase}`;
  }
  const prefix = completed ? `${completed.count} subtask${completed.count === 1 ? '' : 's'} already completed on ${completed.keys.join(', ')}. ` : '';
  const text = `${action} interrupted after dispatch (operation ${operationId}); outcome is uncertain. ${prefix}${guidance} with gr8r action ${verificationActions(action)} before retrying.`;
  return {
    output: [{ type: /** @type {const} */ ('text'), text }],
    isError: true,
    details: { ...completed, status: 'uncertain', outcomeUnknown: true, operationId, action, apiBase, idempotencyKey },
  };
}

/** @param {ActionArgs} args @param {number} next */
function continuation(args, next) {
  const followup = `gr8r(${JSON.stringify({ ...args, offset: next })})`;
  return encoder.encode(followup).length <= 1500 ? `[Continue with ${followup}.]` : `[Repeat this gr8r call with offset ${next}.]`;
}

/** @param {ReturnType<typeof selectCandidateRows>['candidate']} candidate @param {number} maxBytes */
function boundedRows(candidate, maxBytes) {
  const cut = truncateHeadPure(candidate.map(row => row.text).join('\n'), DEFAULT_LINE_LIMIT, maxBytes);
  const first = candidate[0];
  if (first && cut.truncated && cut.outputLines === 0) {
    // A continuation must advance even if one entire row exceeds the page budget.
    const suffix = '… [truncated]';
    const bytes = new Uint8Array(Math.max(0, maxBytes - encoder.encode(suffix).length));
    const { read } = encoder.encodeInto(first.text, bytes);
    return { content: first.text.slice(0, read) + suffix, shown: [first] };
  }
  return { content: cut.content, shown: cut.truncated ? candidate.slice(0, cut.outputLines) : candidate };
}

/** @param {ActionResult} result @param {ActionArgs} args @param {Details} details @returns {Receipt} */
function renderResult(result, args, details) {
  const { offset, total, paged, candidate } = selectCandidateRows(result, args);
  const headingBytes = encoder.encode(result.heading).length;
  const { content, shown } = boundedRows(candidate, 48 * 1024 - headingBytes - 2048);
  const next = offset + shown.length;
  const lines = [result.heading + formatPageBadge(paged, offset, next, shown.length, total)];
  if (content !== '') {
    lines.push(content);
  }
  if (next < total) {
    lines.push(paged ? continuation(args, next) : '[Output truncated. Use gr8r task_view to inspect the updated tasks.]');
  }
  if (result.rev !== undefined) {
    details.rev = result.rev;
  }
  if (paged) {
    details.keys = result.keys ?? [...new Set(shown.flatMap(row => (row.key !== undefined && row.key !== '' ? [row.key] : [])))];
    details.count = result.count ?? total;
  }
  const text = lines.join('\n');
  const nextPage = paged && next < total ? { nextOffset: next } : {};
  return {
    output: [{ type: 'text', text }],
    details: {
      ...details,
      ...(paged ? { page: { offset, shownLines: shown.length, totalLines: total } } : {}),
      ...(next < total ? { truncated: true } : {}),
      ...nextPage,
    },
    structuredOutput: { ...details, text, ...nextPage },
  };
}

/** @param {Details} details @param {unknown} error @param {CallContext} context @returns {Receipt} */
function failure(details, error, context) {
  const result = buildErrorResult(details.action, details, error, context.abortSignal);
  const httpStatus = errorStatus(error);
  return {
    output: result.content,
    isError: true,
    details: {
      ...details,
      ...(httpStatus === undefined ? {} : { httpStatus }),
      ...(isOutcomeUnknown(error) ? { outcomeUnknown: true } : {}),
    },
  };
}

/** @param {Invocation} call @param {Map<string, ActiveTask>} changes */
async function updateSession({ api, sessionDoc, client, context, args }, changes) {
  await api.commit(async tx => {
    const session = await tx.doc(sessionDoc, api.conversationId);
    const active = session.active.filter(task => task.apiBase !== client.apiBase || !changes.has(task.key));
    if (ACTIVE_RECOVERY_ACTIONS.has(args.action)) {
      for (const change of changes.values()) {
        if (!isClosedStatus(change.status)) {
          // Comment receipts can omit the task itself.
          const known = session.active.find(task => task.apiBase === client.apiBase && task.key === change.key);
          active.unshift({
            ...change,
            title: change.title === '' ? (known?.title ?? '') : change.title,
            status: change.status === '' ? (known?.status ?? '') : change.status,
          });
        }
      }
    }
    session.endpoint = client.apiBase;
    session.active = active.slice(0, 8);
  }, context);
}

/** @param {Invocation} call @param {Details} details @param {Intent} [intent] @param {boolean} [recovering] @returns {Promise<Receipt>} */
async function runAction(call, details, intent, recovering = false) {
  const { args, client, context } = call;
  /** @type {Map<string, ActiveTask>} */
  const changes = new Map();
  /** @param {number} rev @param {string} key @param {JsonRecord} [task] */
  function record(rev, key, task = {}) {
    details.rev = rev;
    if (!details.keys.includes(key)) {
      details.keys.push(key);
    }
    details.count += 1;
    if (keyPattern.test(key) && (ACTIVE_RECOVERY_ACTIONS.has(args.action) || REMOVE_RECOVERY_ACTIONS.has(args.action))) {
      changes.set(key, {
        key,
        rev,
        apiBase: client.apiBase,
        checkedAt: new Date().toISOString(),
        status: str(task, 'status', args.status),
        title: short(str(task, 'title', args.title)),
      });
    }
  }
  let receipt;
  try {
    const actionArgs = args.action === 'inbox' ? { ...args, limit: args.limit ?? PAGE_SIZE } : args;
    const writeOptions = intent ? { idempotencyKey: intent.idempotencyKey, ...(recovering ? { replayOnly: true } : {}) } : undefined;
    const result = await executeGr8rAction(actionArgs, client, record, writeOptions);
    receipt = renderResult(result, args, details);
  } catch (error) {
    context.abortSignal?.throwIfAborted();
    // Only a definitive first-attempt failure can be saved as a receipt.
    if (recovering || (intent && isOutcomeUnknown(error))) {
      if (args.action === 'subtask_done' && changes.size > 0) {
        await updateSession(call, changes);
      }
      throw error;
    }
    receipt = failure(details, error, context);
  }
  receipt.details.apiBase = client.apiBase;
  if (intent && changes.size > 0) {
    await updateSession(call, changes);
  }
  return receipt;
}

/**
 * @param {unknown} rawArgs
 * @param {ExecutionApi} api
 * @param {CallContext} context
 * @param {ReturnType<typeof defineIdentity>} resolveSessionId
 * @param {ClientOptions} options
 * @param {SessionDoc} sessionDoc
 */
async function execute(rawArgs, api, context, resolveSessionId, options, sessionDoc) {
  /** @type {Intent | undefined} */
  let intent;
  /** @type {FetchGr8rClient | undefined} */
  let client;
  /** @type {Details} */
  const details = { action: str(asRecord(rawArgs), 'action'), count: 0, keys: [] };
  try {
    context.abortSignal?.throwIfAborted();
    const args = parseToolArgs(rawArgs);
    const mutating = isMutatingAction(args.action);
    if (mutating) {
      /** @type {Receipt | undefined} */
      const cached = await api.memo('gr8r.receipt', context);
      if (cached) {
        return cached;
      }
      intent = await api.memo('gr8r.intent', context);
    }
    const sessionId = await resolveSessionId(api, context);
    client = await options.createClient(
      {
        ...options,
        agent: args.agent ?? options.agent,
        sessionId,
        signal: context.abortSignal,
      },
      api.env,
      context,
    );
    const call = { api, context, args, client, sessionDoc };
    if (!mutating) {
      return await runAction(call, details);
    }
    if (intent && !(await canRecover(intent, call))) {
      return uncertain(intent, client.apiBase);
    }
    const recovering = intent !== undefined;
    intent ??= await recordIntent(call, sessionId);
    const result = await runAction(call, details, intent, recovering);
    return await api.memo('gr8r.receipt', result, context);
  } catch (error) {
    context.abortSignal?.throwIfAborted();
    if (intent) {
      const completed = intent.action === 'subtask_done' && details.count > 0 ? details : undefined;
      return uncertain(intent, client?.apiBase, error, completed);
    }
    return failure(details, error, context);
  }
}

/** @param {DurablePrimitives} primitives @param {SessionDoc} sessionDoc @param {ClientOptions} options */
function promptSection(primitives, sessionDoc, options) {
  const guidance = [GR8R_PROMPT_SNIPPET, ...GR8R_PROMPT_GUIDELINES].join('\n');
  return primitives.section(
    options.sectionKey ?? GR8R_SECTION_KEY,
    async (input, context) => {
      try {
        const session = await input.read.snapshot(sessionDoc, input.conversationId, context);
        if (!session || session.active.length === 0) {
          return guidance;
        }
        const client = await options.createClient(options, input.env, context);
        const recent = session.active.filter(task => task.apiBase === client.apiBase).slice(0, 3);
        if (recent.length > 0) {
          const lines = recent.map(task => `${task.key}${task.status === '' ? '' : ` [${task.status}]`} ${task.title}`.trim());
          return [guidance, 'Recent tasks (verify before acting):', ...lines].join('\n');
        }
      } catch (error) {
        context.abortSignal?.throwIfAborted();
        if (error instanceof Error && error.name === 'AbortError') {
          throw error;
        }
        // Prompt guidance is useful even when the conversation has no readable state.
      }
      return guidance;
    },
    { tag: true },
  );
}

/**
 * @param {DurablePrimitives} primitives
 * @param {DurableOptions} [options]
 * @returns {DurableExtension}
 */
export function createGr8rDurableExtensionWithPrimitives(primitives, options = {}) {
  for (const key of /** @type {const} */ (['defineExtension', 'defineTool', 'defineDoc', 'section'])) {
    if (typeof primitives[key] !== 'function') {
      throw new TypeError(`Gr8r requires the ${key} primitive.`);
    }
  }
  const sessionDoc = defineSession(primitives);
  const resolveSessionId = defineIdentity(primitives);
  /** @type {ClientOptions} */
  const clientOptions = { ...options, createClient: options.createClient ?? ((...args) => FetchGr8rClient.create(...args)) };
  const durable = options.deferred === true ? { deferred: /** @type {const} */ (true) } : {};
  const placement = options.host === 'roam' ? { direct: options.direct ?? true } : durable;
  const tool = primitives.defineTool({
    name: options.toolName ?? 'gr8r',
    description: GR8R_TOOL_DESCRIPTION,
    parameters: createGr8rParameters(),
    structuredOutputSchema: createGr8rOutputSchema(),
    subject: gr8rToolSubject,
    replay: 'safe',
    ...placement,
    execute: (rawArgs, api, context) => execute(rawArgs, api, context, resolveSessionId, clientOptions, sessionDoc),
  });
  return primitives.defineExtension({
    name: options.extensionName ?? GR8R_DURABLE_EXTENSION_NAME,
    namespace: { name: 'fitchmultz__gr8r', description: GR8R_PROMPT_SNIPPET },
    tools: [tool],
    sections: [promptSection(primitives, sessionDoc, clientOptions)],
  });
}
