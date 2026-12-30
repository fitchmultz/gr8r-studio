import { isClosedStatus } from '../constants.js';
import { stripMarkdownCodeAndComments } from '../markdown/plain-text.js';
import { DomainError, isPlainObject, nonZero, rowsOf, hasText, hasNumber } from './base.js';
import { findTask, resolveTask } from './lookups.js';
import { touchTask, logActivity } from './activity.js';
import { normalizeTaskPrLink, pullRequestKey, mentionedPullRequests, isMentionStub } from './links.js';
import { applyTaskPatch } from './edit-task.js';
import { deepEqual } from './diff.js';
/** @import { TaskPrLink, WorkspaceTask, WorkspaceData, MutationOptions } from '../../../types/fork-domain.js' */

/* =====================================================================
   GITHUB PULL REQUEST AUTO-LINKING
   ===================================================================== */
/** @param {unknown} val */
function parseTimestampMs(val) {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return val;
  }
  if (typeof val === 'string' && val.trim() !== '') {
    const ms = Date.parse(val);
    if (Number.isFinite(ms) && ms > 0) {
      return ms;
    }
  }
  return 0;
}

/** @param {unknown} title */
function parseStackPart(title) {
  const m = /\((\d+)\s*(?:\/|of)\s*(\d+)\)/i.exec(String(title));
  if (!m) {
    return null;
  }
  const index = Number(m[1]);
  const total = Number(m[2]);
  if (!Number.isInteger(index) || !Number.isInteger(total) || index < 1 || total < 2 || index > total) {
    return null;
  }
  return { index, total };
}

const VALID_PR_STATES = new Set(['open', 'closed', 'merged']);

/** @param {unknown} raw */
function normalizeIncomingPullRequest(raw) {
  if (!isPlainObject(raw)) {
    throw new DomainError('Pull request payload must be an object', 400);
  }
  const payload = raw;
  const pr = isPlainObject(raw['pull_request']) ? raw['pull_request'] : raw;
  const repo = repositoryName();
  const number = Number(pr['number'] ?? payload['number']);
  if (repo === '' || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !Number.isInteger(number) || number <= 0) {
    throw new DomainError('Pull request requires valid repo ("owner/name") and positive integer number', 400);
  }
  const mergedAt = parseTimestampMs(pr['mergedAt'] ?? pr['merged_at'] ?? payload['mergedAt']);

  return {
    repo,
    number,
    ...pullRequestText(),
    url: pullRequestUrl(),
    ...pullRequestState(),
    updatedAt: parseTimestampMs(pr['updatedAt'] ?? pr['updated_at'] ?? payload['updatedAt']),
    createdAt: parseTimestampMs(pr['createdAt'] ?? pr['created_at'] ?? payload['createdAt']),
    mergedAt,
  };
  function pullRequestText() {
    const title = pr['title'] ?? payload['title'];
    const body = pr['body'] ?? payload['body'];
    const headRef = pr['headRef'] ?? pr['headRefName'] ?? (isPlainObject(pr['head']) ? pr['head']['ref'] : undefined) ?? payload['headRef'];
    return {
      title: typeof title === 'string' ? title.trim() : undefined,
      body: typeof body === 'string' ? body : '',
      bodyProvided: pr['body'] !== undefined || payload['body'] !== undefined,
      headRef: typeof headRef === 'string' ? headRef.trim() : undefined,
    };
  }
  function pullRequestUrl() {
    const candidate =
      typeof pr['url'] === 'string' && pr['url'] !== '' && !pr['url'].includes('api.github.com/')
        ? pr['url']
        : [pr['html_url'], pr['htmlUrl'], payload['url'], payload['htmlUrl']].find(Boolean);
    return typeof candidate === 'string' ? candidate.trim() : undefined;
  }

  function pullRequestState() {
    const state = pr['state'] ?? payload['state'];
    const draft = pr['draft'] ?? pr['isDraft'] ?? payload['draft'];
    if (state !== undefined && state !== null && typeof state !== 'string') {
      throw new DomainError('Invalid pull request state. Expected one of: open, closed, merged', 400);
    }
    const normalized = typeof state === 'string' && state.trim() !== '' ? state.trim().toLowerCase() : undefined;
    if (normalized !== undefined && !VALID_PR_STATES.has(normalized)) {
      throw new DomainError(`Invalid pull request state "${normalized}". Expected one of: open, closed, merged`, 400);
    }
    const merged = pr['merged'] === true || payload['merged'] === true || mergedAt > 0;
    return { state: merged ? 'merged' : normalized, draft: draft === undefined ? undefined : Boolean(draft) };
  }

  function repositoryName() {
    const repository = isPlainObject(payload['repository']) ? payload['repository'] : {};
    const prRepository = isPlainObject(pr['repository']) ? pr['repository'] : {};
    const baseRepo = isPlainObject(pr['base']) && isPlainObject(pr['base']['repo']) ? pr['base']['repo'] : {};
    const fullName =
      payload['repo'] ?? pr['repo'] ?? repository['full_name'] ?? repository['nameWithOwner'] ?? prRepository['nameWithOwner'] ?? baseRepo['full_name'];

    return typeof fullName === 'string' ? fullName.trim() : '';
  }
}

/** @param {WorkspaceData} data @param {{title?:string|undefined,headRef?:string|undefined,body?:string}} pr */
export function extractPullRequestTaskRefs(data, pr) {
  /** @type {Map<string,{closing:boolean,source?:string}>} */
  const refs = new Map();
  const keys = [
    ...new Set(
      rowsOf(data.projects)
        .map(p => p.key)
        .filter(Boolean),
    ),
  ].sort((a, b) => b.length - a.length);
  if (keys.length === 0) {
    return refs;
  }
  const keyAlt = keys.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const tokenRe = new RegExp(`(?<![A-Za-z0-9])(${keyAlt})-(\\d+)(?![A-Za-z0-9])`, 'gi');

  /** @param {string} rawKey @param {boolean} closing */
  const record = (rawKey, closing) => {
    const t = resolveTask(data, rawKey.toUpperCase());
    if (!t) {
      return;
    }
    const prev = refs.get(t.id);
    refs.set(t.id, { closing: prev?.closing === true || closing });
  };

  for (const src of [pr.title, pr.headRef]) {
    for (const m of (src ?? '').matchAll(tokenRe)) {
      record(`${String(m[1])}-${String(m[2])}`, true);
    }
  }

  if (hasText(pr.body)) {
    const cleanBody = stripMarkdownCodeAndComments(pr.body, { inline: false });
    const key = `[*_\u0060]*(?:${keyAlt})-\\d+(?![A-Za-z0-9])[*_\u0060]*`;
    const listChunk = `${key}(?:\\s*(?:,\\s*(?:and\\s+)?|and\\s+|&\\s*)${key})*`;
    const gap = '(?:\\s*:\\s*|\\s+)';
    const closingClauseRe = new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|complete[sd]?)${gap}(?:gr8r${gap})?(${listChunk})`, 'gi');
    const refClauseRe = new RegExp(`\\b(?:refs?|references?|part\\s+of|relates?\\s+to|task|issue|tracks?|gr8r)${gap}(${listChunk})`, 'gi');
    for (const clause of cleanBody.matchAll(closingClauseRe)) {
      for (const m of (clause[1] ?? '').matchAll(tokenRe)) {
        record(`${String(m[1])}-${String(m[2])}`, true);
      }
    }
    for (const clause of cleanBody.matchAll(refClauseRe)) {
      for (const m of (clause[1] ?? '').matchAll(tokenRe)) {
        record(`${String(m[1])}-${String(m[2])}`, false);
      }
    }
  }

  return refs;
}

/** @param {TaskPrLink[]} taskPrs @param {TaskPrLink} mergedLink @param {Set<string>} preExistingMergedKeys */
function isIncompleteStackMerge(taskPrs, mergedLink, preExistingMergedKeys = new Set()) {
  const part = parseStackPart(mergedLink.title);
  if (!part || part.index >= part.total) {
    return false;
  }
  return !taskPrs.some(other => {
    if (other.state !== 'merged' || other.closing !== true) {
      return false;
    }
    const otherPart = parseStackPart(other.title);
    if (!otherPart || otherPart.total !== part.total || otherPart.index < part.total) {
      return false;
    }
    if (other.repo.toLowerCase() === mergedLink.repo.toLowerCase()) {
      return sameRepoFollows(other);
    }
    if (hasNumber(mergedLink.createdAt)) {
      return hasNumber(other.mergedAt) && other.mergedAt >= mergedLink.createdAt;
    }
    if (hasNumber(mergedLink.observedOpenAt) && hasNumber(other.mergedAt)) {
      return other.mergedAt >= mergedLink.observedOpenAt;
    }
    if (hasNumber(other.mergedSeq) && hasNumber(mergedLink.linkedSeq)) {
      return other.mergedSeq > mergedLink.linkedSeq;
    }
    const otherKey = pullRequestKey(other.repo, other.number);
    return !preExistingMergedKeys.has(otherKey);
  });
  /** @param {TaskPrLink} other */
  function sameRepoFollows(other) {
    return other.number > mergedLink.number || (hasNumber(other.mergedAt) && hasNumber(mergedLink.createdAt) && other.mergedAt >= mergedLink.createdAt);
  }
}

/** @param {TaskPrLink} partial @param {TaskPrLink} link */
function isNewerPartialThan(partial, link) {
  if (partial.repo.toLowerCase() === link.repo.toLowerCase()) {
    return partial.number > link.number;
  }
  if (hasNumber(partial.createdAt)) {
    return !hasNumber(link.mergedAt) || link.mergedAt < partial.createdAt;
  }
  if (hasNumber(partial.observedOpenAt) && hasNumber(link.mergedAt)) {
    return link.mergedAt < partial.observedOpenAt;
  }
  if (hasNumber(partial.linkedSeq) && hasNumber(link.mergedSeq)) {
    return partial.linkedSeq > link.mergedSeq;
  }
  return true;
}

/** @param {TaskPrLink[]} taskPrs @param {Set<string>} preExistingMergedKeys */
function unsatisfiedMergedPartials(taskPrs, preExistingMergedKeys) {
  return taskPrs.filter(p => p.state === 'merged' && p.closing === true && isIncompleteStackMerge(taskPrs, p, preExistingMergedKeys));
}

/** @param {TaskPrLink} link */
const blocksCompletion = link => link.state === 'open' && (link.source !== 'mention' || link.closing === true);

/** @param {WorkspaceData} data @param {Set<string>} incomingKeys */
function findPullRequestMentions(data, incomingKeys) {
  /** @type {Map<string,Set<string>>} */
  const tasksByPr = new Map();
  /** @param {string} taskId @param {unknown} text */
  const record = (taskId, text) => {
    for (const { key } of mentionedPullRequests(text)) {
      if (!incomingKeys.has(key)) {
        continue;
      }
      if (!tasksByPr.has(key)) {
        tasksByPr.set(key, new Set());
      }
      tasksByPr.get(key)?.add(taskId);
    }
  };
  for (const t of data.tasks) {
    record(t.id, t.descMd ?? t.desc);
  }
  for (const c of rowsOf(data.comments)) {
    record(c.task, c.text);
  }
  return tasksByPr;
}

/** @param {WorkspaceData} data @param {unknown} rawInputs @param {MutationOptions} opts */
export function syncGitHubPullRequests(data, rawInputs, opts = {}) {
  const now = opts.now ?? Date.now();
  const by = opts.by ?? data.me;
  const list = Array.isArray(rawInputs) ? rawInputs : [rawInputs];
  const normalized = list.map(normalizeIncomingPullRequest).sort((a, b) => a.updatedAt - b.updatedAt);
  const mentions = findPullRequestMentions(data, new Set(normalized.map(pr => pullRequestKey(pr.repo, pr.number))));
  const preExistingMergedByTask = new Map(
    rowsOf(data.tasks).map(t => [t.id, new Set((t.prs || []).filter(p => p.state === 'merged').map(p => pullRequestKey(p.repo, p.number)))]),
  );
  /** @param {WorkspaceTask} task @param {TaskPrLink} previous */
  function onOpenLinkRemoved(task, previous) {
    const prs = task.prs ?? [];
    if (!blocksCompletion(previous)) {
      return;
    }
    const merges = prs.filter(x => x.state === 'merged' && x.closing === true && (x.mergedSeq ?? 0) > (previous.linkedSeq ?? 0));
    if (task.status === 'review' && previous.draft !== true && merges.length === 0 && !prs.some(x => blocksCompletion(x) && x.draft !== true)) {
      applyTaskPatch(data, task, { status: 'progress' }, { by, agent: opts.agent, now, source: 'github' });
      return;
    }
    if (prs.some(blocksCompletion) || task.status === 'done') {
      return;
    }
    const preMerged = preExistingMergedByTask.get(task.id) ?? new Set();
    const partials = unsatisfiedMergedPartials(prs, preMerged);
    const merged = merges.find(
      m =>
        !isIncompleteStackMerge(prs, m, preMerged) &&
        !partials.some(p => isNewerPartialThan(p, m)) &&
        (task.status !== 'canceled' || (m.mergedAtExact === true && (m.mergedAt ?? 0) > (task.canceledAt ?? 0))),
    );
    if (merged) {
      const snippet = `${merged.repo}#${merged.number}${hasText(merged.title) ? ': ' + merged.title : ''}`;
      applyTaskPatch(data, task, { status: 'done' }, { by, agent: opts.agent, now, source: 'github', snippet });
    }
  }

  /** @type {Set<string>} */
  const touchedIds = new Set();
  let changed = false;

  for (const incoming of normalized) {
    syncRequest(incoming);
  }
  /** @param {ReturnType<typeof normalizeIncomingPullRequest>} incoming */
  function syncRequest(incoming) {
    const prKey = pullRequestKey(incoming.repo, incoming.number);
    const prevWatermark = isPlainObject(data.prWatermarks) ? (data.prWatermarks[prKey] ?? 0) : 0;
    if (prevWatermark > 0 && incoming.updatedAt > 0 && incoming.updatedAt < prevWatermark) {
      return;
    }

    /** @param {TaskPrLink} x */
    const samePr = x => pullRequestKey(x.repo, x.number) === prKey;
    /** @type {TaskPrLink | null} */
    let existingPr = null;
    for (const task of data.tasks) {
      const found = task.prs?.find(samePr);
      if (found && !isMentionStub(found)) {
        existingPr = found;
        break;
      }
    }
    const refs = extractPullRequestTaskRefs(data, referenceFields());
    let unlinkedAny = false;

    collectReferences();

    for (const [taskId, refInfo] of refs) {
      syncReference(taskId, refInfo);
    }
    /** @param {string} taskId @param {{closing:boolean,source?:string}} refInfo */
    function syncReference(taskId, refInfo) {
      const linkedTask = findTask(data, taskId);
      if (!linkedTask) {
        return;
      }
      const t = linkedTask;
      const prs = Array.isArray(t.prs) ? t.prs : [];
      t.prs = prs;
      const prev = prs.find(samePr) || null;
      if (prev && prev.updatedAt !== undefined && prev.updatedAt > 0 && incoming.updatedAt > 0 && incoming.updatedAt < prev.updatedAt) {
        return;
      }

      const fallback = prev ?? existingPr;
      const state = incoming.state ?? fallback?.state ?? 'open';
      const { linkedSeq, mergedSeq } = linkSequence();

      const link = buildLink();
      if (link && !deepEqual(prev, link)) {
        updateLink(link);
      }
      /** @param {TaskPrLink} nextLink */
      function updateLink(nextLink) {
        const preMerged = preExistingMergedByTask.get(t.id) || new Set();
        const gainedMergedAt = nextLink.state === 'merged' && prev?.state === 'merged' && !hasNumber(prev.mergedAt) && Boolean(nextLink.mergedAt);
        const prevUnsatisfied = gainedMergedAt ? unsatisfiedMergedPartials(prs, preMerged) : [];

        const idx = prs.findIndex(samePr);
        if (idx >= 0) {
          prs[idx] = nextLink;
        } else {
          prs.push(nextLink);
        }

        const prLabel = `${nextLink.repo}#${nextLink.number}`;
        const quotedPrLabel = `“${prLabel}”`;
        const prSnippet = hasText(nextLink.title) ? `${prLabel}: ${nextLink.title}` : prLabel;
        recordLinkActivity();

        const mentionOnly = refInfo.source === 'mention';
        const firstMetadata = !prev || isMentionStub(prev) || (prev.source === 'mention' && !mentionOnly);
        const { becameOpenDraft, becameOpenReady } = openTransitions();
        const { becameMerged, allowMergeComplete } = closeTransitions();

        advanceStatus();

        touchTask(data, t, Math.max(t.updated ?? 0, now));
        touchedIds.add(t.id);
        function advanceStatus() {
          if (becameOpenDraft) {
            if (!mentionOnly && (t.status === 'backlog' || t.status === 'todo')) {
              applyTaskPatch(data, t, { status: 'progress' }, { by, agent: opts.agent, now, source: 'github', snippet: prSnippet });
            }
          } else if (becameOpenReady === true) {
            onReady();
          } else if (becameMerged && nextLink.closing === true) {
            onMerged();
          } else if (gainedMergedAt && nextLink.closing === true && prevUnsatisfied.length > 0) {
            onMergeTimestamp();
          }
          if (prev && (!blocksCompletion(nextLink) || becameOpenDraft)) {
            onOpenLinkRemoved(t, prev);
          }
        }

        function closeTransitions() {
          const gainedExactTime = t.status === 'canceled' && nextLink.mergedAtExact === true && prev?.mergedAtExact !== true;
          const nextBecameMerged = nextLink.state === 'merged' && (prev?.state !== 'merged' || prev.closing !== true || gainedExactTime);
          const nextAllowMergeComplete =
            t.status !== 'done' && (t.status !== 'canceled' || (incoming.mergedAt !== 0 && (!hasNumber(t.canceledAt) || incoming.mergedAt > t.canceledAt)));

          return { becameMerged: nextBecameMerged, allowMergeComplete: nextAllowMergeComplete };
        }

        function openTransitions() {
          const nextBecameOpenDraft = nextLink.state === 'open' && nextLink.draft === true && (firstMetadata || prev.state !== 'open' || prev.draft !== true);
          const nextBecameOpenReady =
            nextLink.state === 'open' &&
            nextLink.draft !== true &&
            (firstMetadata || prev.state !== 'open' || prev.draft === true || (prev.closing !== true && nextLink.closing));

          return { becameOpenDraft: nextBecameOpenDraft, becameOpenReady: nextBecameOpenReady };
        }

        function onMergeTimestamp() {
          const hasOpenPr = prs.some(blocksCompletion);
          if (!hasOpenPr) {
            const nowUnsatisfied = unsatisfiedMergedPartials(prs, preMerged);
            const nowKeys = new Set(nowUnsatisfied.map(p => pullRequestKey(p.repo, p.number)));
            const newlySatisfied = prevUnsatisfied.some(p => !nowKeys.has(pullRequestKey(p.repo, p.number)));
            if (newlySatisfied && !nowUnsatisfied.some(p => isNewerPartialThan(p, nextLink)) && allowMergeComplete) {
              applyTaskPatch(data, t, { status: 'done' }, { by, agent: opts.agent, now, source: 'github', snippet: prSnippet });
            }
          }
        }

        function onMerged() {
          const hasOpenPr = prs.some(blocksCompletion);
          if (!hasOpenPr) {
            const nowUnsatisfied = unsatisfiedMergedPartials(prs, preMerged);
            const waitingOnStack = isIncompleteStackMerge(prs, nextLink, preMerged) || nowUnsatisfied.some(p => isNewerPartialThan(p, nextLink));
            if (waitingOnStack) {
              if (t.status === 'backlog' || t.status === 'todo') {
                applyTaskPatch(data, t, { status: 'progress' }, { by, agent: opts.agent, now, source: 'github', snippet: prSnippet });
              }
            } else if (allowMergeComplete) {
              applyTaskPatch(data, t, { status: 'done' }, { by, agent: opts.agent, now, source: 'github', snippet: prSnippet });
            }
          }
        }

        function onReady() {
          if (nextLink.closing === true) {
            const closedAt = t.status === 'done' ? t.completedAt : t.canceledAt;
            const reopenCompleted =
              isClosedStatus(t.status) && (prev?.state === 'closed' || (hasNumber(nextLink.createdAt) && hasNumber(closedAt) && nextLink.createdAt > closedAt));
            if (['backlog', 'todo', 'progress'].includes(t.status) || reopenCompleted) {
              applyTaskPatch(data, t, { status: 'review' }, { by, agent: opts.agent, now, source: 'github', snippet: prSnippet });
            }
          } else if (!mentionOnly && (t.status === 'backlog' || t.status === 'todo')) {
            applyTaskPatch(data, t, { status: 'progress' }, { by, agent: opts.agent, now, source: 'github', snippet: prSnippet });
          }
        }

        function recordLinkActivity() {
          if (!prev || prev.state !== nextLink.state || prev.draft !== nextLink.draft) {
            if (nextLink.state === 'merged') {
              logActivity(data, 'merged PR on', t, quotedPrLabel, { by, agent: opts.agent, now });
            } else if (nextLink.state === 'closed' && prev) {
              logActivity(data, 'closed PR on', t, quotedPrLabel, { by, agent: opts.agent, now });
            } else if (!prev) {
              logActivity(data, 'linked PR to', t, quotedPrLabel, { by, agent: opts.agent, now });
            } else if (prev.draft === true && nextLink.draft !== true) {
              logActivity(data, 'marked PR ready on', t, quotedPrLabel, { by, agent: opts.agent, now });
            }
          }
        }

        changed = true;
      }

      function buildLink() {
        /** @type {Partial<TaskPrLink>} */
        const prior = fallback ?? {};
        return normalizeTaskPrLink({
          repo: incoming.repo,
          number: incoming.number,
          title: incoming.title ?? prior.title,
          url: incoming.url ?? prior.url,
          headRef: incoming.headRef ?? prior.headRef,
          state,
          draft: incoming.draft ?? prior.draft,
          closing: refInfo.closing,
          source: refInfo.source,
          updatedAt: nonZero(incoming.updatedAt) ?? prior.updatedAt,
          createdAt: nonZero(incoming.createdAt) ?? prior.createdAt,
          observedOpenAt: nonZero(prev?.observedOpenAt) ?? (state === 'open' ? (nonZero(incoming.createdAt) ?? now) : undefined),
          linkedSeq,
          mergedSeq,
          mergedAt: mergedTimestamp(),
          mergedAtExact: state === 'merged' && Boolean(nonZero(incoming.mergedAt) ?? prior.mergedAtExact),
        });
      }

      function linkSequence() {
        let maxSeq = prs.reduce((m, x) => Math.max(m, x.linkedSeq ?? 0, x.mergedSeq ?? 0), 0);
        const reopened = prev?.state === 'closed' && state === 'open';
        const nextLinkedSeq = reopened ? ++maxSeq : (nonZero(prev?.linkedSeq) ?? ++maxSeq);
        let nextMergedSeq;
        if (state === 'merged') {
          nextMergedSeq = prev?.state === 'merged' ? nonZero(prev.mergedSeq) : undefined;
          nextMergedSeq ??= maxSeq + 1;
        }

        return { linkedSeq: nextLinkedSeq, mergedSeq: nextMergedSeq };
      }

      function mergedTimestamp() {
        if (state !== 'merged') {
          return;
        }
        if (incoming.mergedAt !== 0) {
          return incoming.mergedAt;
        }
        if (fallback?.state === 'merged') {
          return nonZero(fallback.mergedAt) ?? undefined;
        }
        return nonZero(incoming.updatedAt) ?? (prev?.state === 'open' ? now : undefined);
      }
    }

    updateWatermark();
    function updateWatermark() {
      if (incoming.updatedAt > 0 && (unlinkedAny || refs.size > 0 || prevWatermark > 0)) {
        if (!isPlainObject(data.prWatermarks)) {
          data.prWatermarks = {};
        }
        if ((data.prWatermarks[prKey] ?? 0) < incoming.updatedAt) {
          data.prWatermarks[prKey] = incoming.updatedAt;
        }
      }
    }

    function referenceFields() {
      if (incoming.bodyProvided && existingPr && (incoming.title === undefined || incoming.headRef === undefined)) {
        return { title: incoming.title ?? existingPr.title, headRef: incoming.headRef ?? existingPr.headRef, body: incoming.body };
      }
      return incoming;
    }

    function collectReferences() {
      const linkedByMention = mentions.get(prKey) ?? new Set();
      for (const t of data.tasks) {
        if (refs.has(t.id)) {
          continue;
        }
        const prev = t.prs?.find(samePr);
        if (prev && !incoming.bodyProvided) {
          refs.set(t.id, { closing: prev.closing === true, ...(prev.source === 'mention' ? { source: 'mention' } : {}) });
        } else if (prev?.source === 'mention' || linkedByMention.has(t.id)) {
          refs.set(t.id, { closing: false, source: 'mention' });
        } else if (prev) {
          unlink(t, prev);
        }
      }
    }

    /** @param {WorkspaceTask} t @param {TaskPrLink} prev */
    function unlink(t, prev) {
      if (prev.updatedAt !== undefined && prev.updatedAt > 0 && incoming.updatedAt > 0 && incoming.updatedAt < prev.updatedAt) {
        return;
      }
      t.prs = (t.prs ?? []).filter(x => !samePr(x));
      logActivity(data, 'unlinked PR from', t, `“${prev.repo}#${prev.number}”`, { by, agent: opts.agent, now });
      onOpenLinkRemoved(t, prev);
      touchTask(data, t, Math.max(t.updated ?? 0, now));
      touchedIds.add(t.id);
      changed = true;
      unlinkedAny = true;
    }
  }

  return {
    changed,
    updatedTasks: [...touchedIds].map(id => findTask(data, id)).filter(t => t !== null),
  };
}
