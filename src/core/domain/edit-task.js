import { PR, ST, isClosedStatus } from '../constants.js';
import { addD, formatDateWith, iso, parse, todayDate, uid } from '../dates.js';
import { stripHtml } from '../markdown/plain-text.js';
import { markdownToHtml } from '../markdown/to-html.js';
import { DomainError, RECUR_DAYS, notificationPreferences, hasText, nonEmpty, rowsOf, nonZero, optionalString } from './base.js';
import { findMember, findProject, findTask, isArchived, requireProject, resolveTask, requireTask, resolveMember, validMemberId } from './lookups.js';
import {
  validateStatus,
  validatePriority,
  validateLabels,
  validateOptionalDate,
  validateRecur,
  resolveDepIds,
  activeProjectDeps,
  assertAcyclicDeps,
  resolveParentId,
  activeProjectParent,
  resolveDescInput,
  taskDescription,
  discoveredFromId,
  resolveTaskReceipt,
  normalizeAgentName,
  releasesClaim,
  assertClaimNotArchived,
  clearClaim,
  setClaim,
} from './validation.js';
import { mentionsWorkspaceOwner, pushNotif, touchTask, logActivity } from './activity.js';
import { normalizeTaskPrLinks, attachMentionedPullRequests } from './links.js';
import { nextTaskKey, normalizeSubtaskInput, createTask } from './tasks.js';
/** @import { WorkspaceTask, WorkspaceData, TaskRef, MutationOptions, TaskInput } from '../../../types/fork-domain.js' */

/** @param {WorkspaceData} data @param {TaskRef} taskOrRef @param {TaskInput} rawPatch @param {MutationOptions} opts @returns {{task: WorkspaceTask,changed:boolean,completed:boolean,spawned:WorkspaceTask|null,messages:string[]}} */
export function applyTaskPatch(data, taskOrRef, rawPatch = {}, opts = {}) {
  const now = opts.now ?? Date.now();
  const by = opts.by ?? data.me;
  const agent = normalizeAgentName(opts.agent);
  const fmt = opts.fmtDate || (s => formatDateWith(s, 'MMM d', false, todayDate(now, opts.tz)));
  const t = requireTask(data, taskOrRef);
  const previousDescription = taskDescription(t);
  const comment = rawPatch.comment ?? opts.comment;
  /** @type {Partial<WorkspaceTask>} */
  const patch = {};

  prepareTaskFields();
  prepareDates();
  prepareLabels();
  const targetProject = patch.project ?? t.project;
  prepareParent();
  prepareDependencies();
  prepareSchedule();
  prepareLists();
  prepareDescriptionAndStatus();
  prepareReceipt();
  prepareClaim();

  /** @type {string[]} */
  const messages = [];
  let completed = false;
  /** @type {WorkspaceTask|null} */
  let spawned = null;
  let changed = false;
  const isExternalActor = Boolean(agent) || by !== data.me || opts.source === 'github';

  applyChanges();
  finishTaskEdit();

  return { task: t, changed, completed, spawned, messages };
  function finishTaskEdit() {
    if (patch.descMd !== undefined && attachMentionedPullRequests(t, t.descMd)) {
      changed = true;
    }
    if (hasText(comment) && attachMentionedPullRequests(t, comment)) {
      changed = true;
    }
    if (changed) {
      touchTask(data, t, now);
    }
    if (opts.needsOwner === true && opts.skipNeedsOwnerNotif !== true) {
      pushNotif(
        data,
        { type: 'blocker', by, task: t, text: 'needs your input on', snippet: nonEmpty(opts.snippet) ?? nonEmpty(stripHtml(t.desc)) ?? t.title },
        { now, agent },
      );
    }
  }

  function applyChanges() {
    for (const k of Object.keys(patch)) {
      if (JSON.stringify(t[k]) === JSON.stringify(patch[k])) {
        continue;
      }
      const previousStatus = t.status;
      const previousClaim = t.claimedBy;
      changed = true;
      t[k] = patch[k];
      switch (k) {
        case 'status':
          recordStatus(previousStatus, t.status);
          notifyStatus(t.status);
          repeatTask(t.status);
          break;
        case 'claimedBy':
          recordClaim(previousClaim, t.claimedBy);
          break;
        case 'assignee':
          recordAssignment(t.assignee);
          break;
        case 'descMd':
          notifyMention(t.descMd);
          break;
        case 'priority':
          logActivity(data, 'changed priority of', t, `to ${PR[t.priority ?? 'none']?.name ?? t.priority ?? 'none'}`, { by, agent, now });
          break;
        case 'due':
          logActivity(data, 'changed due date of', t, hasText(t.due) ? `to ${fmt(t.due)}` : '(cleared)', { by, agent, now });
          break;
        case 'start':
          logActivity(data, 'changed start date of', t, hasText(t.start) ? `to ${fmt(t.start)}` : '(cleared)', { by, agent, now });
          break;
        case 'project':
          moveTask(t.project);
          break;
        case 'parent':
          logActivity(data, 'set parent of', t, hasText(t.parent) ? `to ${findTask(data, t.parent)?.key ?? 'undefined'}` : '(none)', { by, agent, now });
          break;
        case 'labels':
          logActivity(data, 'updated labels on', t, '', { by, agent, now });
          break;
        case 'title':
          logActivity(data, 'renamed', t, `to “${t.title}”`, { by, agent, now });
          break;
        case 'recur':
          logActivity(data, 'set repeat on', t, hasText(t.recur) ? t.recur.toLowerCase() : 'off', { by, agent, now });
          break;
        case 'estimate':
          logActivity(data, 'estimated', t, nonEmpty(t.estimate) ?? 'none', { by, agent, now });
          break;
        case 'deps':
          logActivity(data, 'updated dependencies of', t, '', { by, agent, now });
          break;
        case 'archived':
          recordArchive(t.archived);
          break;
      }
    }
  }

  /** @param {boolean|undefined} nv */
  function recordArchive(nv) {
    t.archivedAt = nv === true ? now : null;
    if (nv === true) {
      clearClaim(t, agent);
      for (const other of data.tasks) {
        if (other.id !== t.id) {
          if (Array.isArray(other.deps) && other.deps.includes(t.id)) {
            other.deps = other.deps.filter(d => d !== t.id);
          }
          if (other.parent === t.id) {
            other.parent = null;
          }
        }
      }
    } else if (hasText(t.parent)) {
      t.parent = activeProjectParent(data, t.project, t.parent, t.id);
    }
    logActivity(data, nv === true ? 'archived' : 'restored', t, '', { by, agent, now });
  }

  /** @param {string} nv */
  function moveTask(nv) {
    const p = requireProject(data, nv);
    if (isArchived(p)) {
      clearClaim(t);
    }
    t.key = nextTaskKey(data, p);
    t.deps = activeProjectDeps(data, p.id, t.deps, t.id);
    t.parent = activeProjectParent(data, p.id, t.parent, t.id);
    for (const n of rowsOf(data.notifs)) {
      if (n.task === t.id) {
        n.project = p.id;
      }
    }
    for (const f of rowsOf(data.files)) {
      if (f.task === t.id) {
        f.project = p.id;
      }
    }
    for (const other of data.tasks) {
      if (other.id !== t.id && other.project !== p.id) {
        if (Array.isArray(other.deps) && other.deps.includes(t.id)) {
          other.deps = other.deps.filter(d => d !== t.id);
        }
        if (other.parent === t.id) {
          other.parent = null;
        }
      }
    }
    logActivity(data, 'moved', t, `to ${p.name}`, { by, agent, now });
  }

  /** @param {string|null|undefined} nv */
  function notifyMention(nv) {
    if (
      isExternalActor &&
      opts.needsOwner !== true &&
      notificationPreferences(data).push_mention !== false &&
      !mentionsWorkspaceOwner(data, previousDescription) &&
      mentionsWorkspaceOwner(data, nv)
    ) {
      pushNotif(data, { type: 'mention', by, task: t, text: 'mentioned you in', snippet: stripHtml(patch.desc) }, { now, agent });
    }
  }

  /** @param {string|null|undefined} nv */
  function recordAssignment(nv) {
    logActivity(data, 'assigned', t, hasText(nv) ? `to ${findMember(data, nv)?.name ?? 'undefined'}` : '(unassigned)', { by, agent, now });
    if (
      isExternalActor &&
      opts.skipAssignNotif !== true &&
      hasText(nv) &&
      nv === data.me &&
      notificationPreferences(data).assign_self !== false &&
      notificationPreferences(data).push_assign !== false &&
      opts.needsOwner !== true
    ) {
      pushNotif(data, { type: 'assign', by, task: t, text: 'assigned you', snippet: '' }, { now, agent });
    }
  }

  /** @param {string|null|undefined} old @param {string|null|undefined} nv */
  function recordClaim(old, nv) {
    if (hasText(nv)) {
      setClaim(t, nv, now, rawPatch.claimedSessionId ?? opts.sessionId);
    } else {
      t.claimedBy = old ?? null;
      clearClaim(t, agent);
    }
    logActivity(data, hasText(nv) ? 'claimed' : 'released', t, hasText(nv) ? `(${nv})` : '', { by, agent: nonEmpty(nv) ?? agent, now });
  }

  /** @param {string} nv */
  function repeatTask(nv) {
    if (nv === 'done' && hasText(t.recur) && hasText(t.due)) {
      if (data.tasks.some(other => other.repeatOf === t.id && other.status !== 'canceled' && !isArchived(other))) {
        return;
      }
      const nd = iso(addD(parse(t.due) ?? 0, nonZero(RECUR_DAYS[t.recur]) ?? 7));
      spawned = createTask(
        data,
        {
          ...t,
          id: undefined,
          key: undefined,
          status: 'todo',
          created: now,
          updated: now,
          order: undefined,
          fav: false,
          assignee: validMemberId(data, t.assignee),
          due: nd,
          start: nd,
          deps: activeProjectDeps(data, t.project, t.deps, t.id),
          parent: activeProjectParent(data, t.project, t.parent, null),
          subtasks: t.subtasks.map(s => ({
            ...s,
            id: uid('s'),
            done: false,
            assignee: validMemberId(data, s.assignee),
          })),
          completedAt: null,
          canceledAt: null,
          claimedBy: null,
          claimedAt: null,
          attachments: [],
          prs: [],
          receipt: undefined,
          discoveredFrom: undefined,
          descMd: taskDescription(t),
        },
        { by, agent, now, skipNotifs: true },
      );
      spawned.repeatOf = t.id;
      delete spawned.prevStatus;
      delete spawned.claimedBy;
      delete spawned.claimedAt;
      messages.push(`Next “${t.title}” scheduled for ${fmt(nd)}`);
    }
  }

  /** @param {string} nv */
  function notifyStatus(nv) {
    if (isExternalActor && notificationPreferences(data).assign_status !== false && opts.needsOwner !== true && opts.skipStatusNotif !== true) {
      if (nv === 'review') {
        pushNotif(
          data,
          { type: 'update', by, task: t, text: 'moved to In Review:', snippet: nonEmpty(opts.snippet) ?? 'Ready for review' },
          { now, agent, source: opts.source },
        );
      } else if (nv === 'done') {
        pushNotif(data, { type: 'update', by, task: t, text: 'completed', snippet: opts.snippet ?? '' }, { now, agent, source: opts.source });
      } else if (nv === 'canceled') {
        pushNotif(data, { type: 'update', by, task: t, text: 'canceled', snippet: opts.snippet ?? '' }, { now, agent, source: opts.source });
      }
    }
  }

  /** @param {string} old @param {string} nv */
  function recordStatus(old, nv) {
    if (releasesClaim(nv)) {
      clearClaim(t, agent);
    } else if ((nv === 'backlog' || nv === 'todo') && rawPatch.claimedBy === undefined) {
      clearClaim(t);
    }
    if (nv === 'done') {
      t.completedAt = now;
      t.canceledAt = null;
      if (!isClosedStatus(old)) {
        t.prevStatus = old;
      }
      completed = true;
      logActivity(data, 'completed', t, '', { by, agent, now });
    } else if (nv === 'canceled') {
      t.canceledAt = now;
      t.completedAt = null;
      if (!isClosedStatus(old)) {
        t.prevStatus = old;
      }
      logActivity(data, 'canceled', t, '', { by, agent, now });
    } else {
      if (old === 'done') {
        t.completedAt = null;
      }
      if (old === 'canceled') {
        t.canceledAt = null;
      }
      logActivity(data, 'moved', t, `from ${ST[old]?.name ?? old} to ${ST[nv]?.name ?? nv}`, { by, agent, now });
    }
  }

  function prepareClaim() {
    if (rawPatch.claimedBy !== undefined) {
      const nextClaim = normalizeAgentName(rawPatch.claimedBy);
      const nextStatus = patch.status ?? t.status;
      if (hasText(nextClaim)) {
        assertClaimNotArchived(t.key, patch.archived ?? t.archived, findProject(data, targetProject));
        if (releasesClaim(nextStatus)) {
          throw new DomainError(`Cannot claim task ${t.key} in ${nextStatus} state`, 409);
        }
      }
      patch.claimedBy = nextClaim;
    }
  }

  function prepareReceipt() {
    const reopening = t.status === 'done' && patch.status !== undefined && patch.status !== 'done';
    const receipt = resolveTaskReceipt(reopening ? null : t.receipt, rawPatch, {
      completed: patch.status === 'done' && t.status !== 'done',
      comment,
      agent: nonEmpty(agent) ?? t.claimedBy,
      sessionId: opts.sessionId ?? t.claimedSessionId,
      now,
    });
    if (receipt !== undefined) {
      patch.receipt = receipt;
    } else if (reopening) {
      patch.receipt = null;
    }
  }

  function prepareDescriptionAndStatus() {
    const resolvedDesc = resolveDescInput(rawPatch);
    if (resolvedDesc !== undefined) {
      patch.descMd = resolvedDesc;
    } else {
      const appendDesc = optionalString(rawPatch.appendDesc, 'appendDesc must be a string');
      if (appendDesc !== undefined && appendDesc.trim() !== '') {
        let separator = '';
        if (previousDescription !== '' && !/\n[ \t]*\r?\n$/.test(previousDescription)) {
          separator = previousDescription.endsWith('\n') ? '\n' : '\n\n';
        }
        patch.descMd = previousDescription + separator + appendDesc;
      }
    }
    if (patch.descMd !== undefined) {
      patch.desc = markdownToHtml(patch.descMd);
    }
    if (rawPatch.discoveredFrom !== undefined) {
      patch.discoveredFrom = discoveredFromId(data, rawPatch.discoveredFrom);
    }
    if (rawPatch.archived !== undefined) {
      patch.archived = Boolean(rawPatch.archived);
    }
    if (rawPatch.status !== undefined) {
      patch.status = validateStatus(rawPatch.status);
    }
  }

  function prepareLists() {
    if (rawPatch.subtasks !== undefined) {
      if (!Array.isArray(rawPatch.subtasks)) {
        throw new DomainError('subtasks must be an array');
      }
      patch.subtasks = rawPatch.subtasks.map(s => normalizeSubtaskInput(data, s));
    }
    if (rawPatch.prs !== undefined) {
      if (!Array.isArray(rawPatch.prs)) {
        throw new DomainError('prs must be an array');
      }
      patch.prs = normalizeTaskPrLinks(rawPatch.prs);
    }
  }

  function prepareSchedule() {
    if (rawPatch.recur !== undefined) {
      patch.recur = validateRecur(rawPatch.recur);
    }
    if (rawPatch.estimate !== undefined) {
      patch.estimate = rawPatch.estimate !== null && rawPatch.estimate !== '' ? String(rawPatch.estimate) : null;
    }
    if (rawPatch.fav !== undefined) {
      patch.fav = rawPatch.fav;
    }
    if (rawPatch.order !== undefined) {
      if (typeof rawPatch.order !== 'number' || Number.isNaN(rawPatch.order)) {
        throw new DomainError('order must be a number');
      }
      patch.order = rawPatch.order;
    }
  }

  function prepareDependencies() {
    if (rawPatch.deps !== undefined || rawPatch.addDeps !== undefined || rawPatch.removeDeps !== undefined) {
      let next = rawPatch.deps !== undefined ? resolveDepIds(data, targetProject, rawPatch.deps) : activeProjectDeps(data, targetProject, t.deps, t.id);
      if (rawPatch.addDeps !== undefined) {
        for (const d of resolveDepIds(data, targetProject, rawPatch.addDeps)) {
          if (!next.includes(d)) {
            next.push(d);
          }
        }
      }
      if (rawPatch.removeDeps !== undefined) {
        if (!Array.isArray(rawPatch.removeDeps)) {
          throw new DomainError('removeDeps must be an array');
        }
        const rm = new Set(
          rawPatch.removeDeps.map(r => {
            const resolved = resolveTask(data, r);
            if (resolved) {
              return resolved.id;
            }
            if (typeof r === 'string') {
              return r.trim();
            }
            return typeof r?.id === 'string' ? r.id.trim() : '';
          }),
        );
        next = next.filter(d => !rm.has(d));
      }
      assertAcyclicDeps(data, { ...t, project: targetProject, deps: next });
      patch.deps = next;
    }
  }

  function prepareParent() {
    if (rawPatch.parent !== undefined) {
      patch.parent = resolveParentId(data, targetProject, t.id, rawPatch.parent);
    } else if (patch.project !== undefined && hasText(t.parent)) {
      patch.parent = activeProjectParent(data, targetProject, t.parent, t.id);
    }
  }

  function prepareLabels() {
    if (rawPatch.labels !== undefined || rawPatch.addLabels !== undefined || rawPatch.removeLabels !== undefined) {
      let next = rawPatch.labels !== undefined ? validateLabels(data, rawPatch.labels) : [...t.labels];
      if (rawPatch.addLabels !== undefined) {
        for (const l of validateLabels(data, rawPatch.addLabels)) {
          if (!next.includes(l)) {
            next.push(l);
          }
        }
      }
      if (rawPatch.removeLabels !== undefined) {
        const rm = new Set(validateLabels(data, rawPatch.removeLabels));
        next = next.filter(l => !rm.has(l));
      }
      patch.labels = next;
    }
  }

  function prepareDates() {
    if (rawPatch.due !== undefined) {
      patch.due = validateOptionalDate(rawPatch.due, 'due');
      const effStart = rawPatch.start !== undefined ? validateOptionalDate(rawPatch.start, 'start') : t.start;
      if (hasText(patch.due) && hasText(effStart) && effStart > patch.due) {
        patch.start = patch.due;
      }
    }
    if (rawPatch.start !== undefined && patch.start === undefined) {
      const start = validateOptionalDate(rawPatch.start, 'start');
      const effDue = patch.due !== undefined ? patch.due : t.due;
      patch.start = hasText(start) && hasText(effDue) && start > effDue ? effDue : start;
    }
  }

  function prepareTaskFields() {
    if (rawPatch.project !== undefined) {
      patch.project = requireProject(data, rawPatch.project).id;
    }
    if (rawPatch.title !== undefined) {
      if (typeof rawPatch.title !== 'string') {
        throw new DomainError('Task title must be a string');
      }
      const title = rawPatch.title.trim();
      if (title === '') {
        throw new DomainError('Task title cannot be empty');
      }
      patch.title = title;
    }
    if (rawPatch.priority !== undefined) {
      patch.priority = validatePriority(rawPatch.priority);
    }
    if (rawPatch.assignee !== undefined) {
      patch.assignee = resolveMember(data, rawPatch.assignee);
    }
  }
}
