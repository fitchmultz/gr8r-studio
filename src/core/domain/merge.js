import { addD, iso, parse } from '../dates.js';
import { DomainError, RECUR_DAYS, UNSAFE_OBJECT_IDS, isPlainObject, rowsOf, hasText, nonEmpty, hasNumber, nonZero } from './base.js';
import { isArchived, findMember, findProject, mutableTeams, mutableLabels, scrubViewFilters, resolveTask, removeMember } from './lookups.js';
import { activeProjectDeps, dropDependencyCycles, activeProjectParent, releasesClaim, clearClaim, taskDescription } from './validation.js';
import { touchProject } from './activity.js';
import { makeProjectKey, deleteProject } from './projects.js';
import { slugifyDocSlug } from './files.js';
import { attachMentionedPullRequests, mergeMentionStubs, reconcileTaskDescription } from './links.js';
import { nextTaskKey, deleteTasks } from './tasks.js';
import { indexById } from './query.js';
import { KEYED_DATA_LISTS, KNOWN_DATA_KEYS, deepEqual, applyObjectMap, applyPlainFields, reorderByIds, applyGenericKeyedList } from './diff.js';
/** @import { WorkspaceTask, WorkspaceDoc, WorkspaceState, FieldPatch, ListPatch, TaskPatch, WorkspacePatch } from '../../../types/fork-domain.js' */

/** @param {unknown} a @param {unknown} b */
const sameOpt = (a, b) => (a ?? null) === (b ?? null);

/** @param {WorkspaceTask} raw @param {WorkspaceTask} src */
function matchesSpawnSubtasks(raw, src) {
  const rawSubs = rowsOf(raw.subtasks);
  const srcSubs = rowsOf(src.subtasks);
  if (rawSubs.length !== srcSubs.length) {
    return false;
  }
  return rawSubs.every((s, i) => {
    const ref = srcSubs[i];
    return ref !== undefined && !s.done && s.title === ref.title && sameOpt(s.assignee, ref.assignee);
  });
}

/** @param {WorkspaceTask} raw @param {WorkspaceTask|undefined} src */
function matchesUntouchedSpawn(raw, src) {
  if (!src || !hasText(src.recur) || !hasText(src.due)) {
    return false;
  }
  const expectedDue = iso(addD(parse(src.due) ?? 0, nonZero(RECUR_DAYS[src.recur]) ?? 7));
  const pairs = [
    [raw.status, 'todo'],
    [raw.updated ?? raw.created, raw.created],
    [raw.title, src.title],
    [raw.project, src.project],
    [raw.due, expectedDue],
    [raw.start, expectedDue],
    [raw.priority, src.priority],
    [raw.recur, src.recur],
    [raw.estimate, src.estimate],
    [raw.assignee, src.assignee],
    [raw.fav, false],
    [taskDescription(raw), taskDescription(src)],
    [raw.receipt, null],
    [raw.discoveredFrom, null],
    [rowsOf(raw.attachments).length, 0],
    [rowsOf(raw.prs).length, 0],
  ];
  return pairs.every(([a, b]) => sameOpt(a, b)) && deepEqual(rowsOf(raw.labels), rowsOf(src.labels)) && matchesSpawnSubtasks(raw, src);
}

/** @param {Record<string, unknown>} obj @param {string} taskId */
const refsTaskId = (obj, taskId) =>
  obj['repeatOf'] === taskId || obj['parent'] === taskId || obj['discoveredFrom'] === taskId || (Array.isArray(obj['deps']) && obj['deps'].includes(taskId));

/** @param {unknown} value */
function hasSafeId(value) {
  return isPlainObject(value) && typeof value['id'] === 'string' && value['id'] !== '' && !UNSAFE_OBJECT_IDS.has(value['id']);
}

/** @param {unknown} value */
function validateTarget(value) {
  if (!isPlainObject(value) || !isPlainObject(value['data'])) {
    throw new DomainError('Invalid target workspace state', 500);
  }
}

/** @param {WorkspacePatch} patch @param {string} taskId */
function hasPatchTaskReferences(patch, taskId) {
  const createdHit = rowsOf(patch.tasks?.created)
    .filter(isPlainObject)
    .some(raw => raw.id !== taskId && refsTaskId(raw, taskId));
  if (createdHit) {
    return true;
  }
  const updated = isPlainObject(patch.tasks?.updated) ? Object.entries(patch.tasks.updated) : [];
  const updatedHit = updated.some(([tid, tDiff]) => tid !== taskId && isPlainObject(tDiff.fields?.set) && refsTaskId(tDiff.fields.set, taskId));
  if (updatedHit) {
    return true;
  }
  return [...rowsOf(patch.comments?.created), ...rowsOf(patch.files?.created)].filter(isPlainObject).some(item => item.task === taskId);
}

/** @param {WorkspaceState} targetState @param {WorkspacePatch} patch */
export function applyWorkspacePatch(targetState, patch, { now = Date.now() } = {}) {
  if (!isPlainObject(patch)) {
    throw new DomainError('patch must be an object', 400);
  }
  validateTarget(targetState);
  const d = targetState.data;
  // A synced snapshot can omit collections and preferences that a new workspace seeds.
  /** @type {Partial<WorkspaceState['data']>} */
  const stored = d;
  let rekeyed = false;
  let reconciled = false;
  /** @param {WorkspaceDoc|null|undefined} doc */
  function hasDocId(doc) {
    return doc !== null && doc !== undefined && typeof doc.id === 'string' && doc.id !== '';
  }
  const prevDocLoc = new Map(
    rowsOf(d.docs)
      .filter(hasDocId)
      .map(doc => [doc.id, `${String(doc.project)}:${String(doc.slug)}`]),
  );

  rescueBeforeCascades();

  // 1. Projects
  mergeProjects();

  // 2. Members
  mergeMembers();

  // Index after cascading deletions. Keep the task index in sync with creates
  // so later comments, files and notifications see exactly the surviving rows.
  const projects = indexById(d.projects);
  const members = indexById(d.members);
  const tasks = indexById(d.tasks);

  // 3. Tasks & nested subtasks
  mergeTasks();

  // Ensure member references across surviving tasks/projects remain valid if a member was concurrently removed.
  repairAssignees();
  repairMembership();

  // 4. Comments & emoji reactions
  mergeComments();

  // 5. Generic keyed lists
  mergeCollections();
  repairLabels();
  repairClaims();
  repairFiles();
  repairDocs();
  repairNotifications();
  if (Array.isArray(stored.events)) {
    const kept = d.events.filter(e => !hasText(e.project) || projects.has(e.project));
    if (kept.length !== d.events.length) {
      d.events = kept;
      rekeyed = true;
    }
  }

  // 6. Activity
  mergeActivity();

  // 7. Project sidebar order
  mergeOrder();

  // 8. Maps & scalars
  mergeMetadata();
  mergePreferences(targetState);

  return { state: targetState, rekeyed, reconciled };
  /** @param {Partial<WorkspaceState>} previous */
  function mergePreferences(previous) {
    if (patch.prefs) {
      targetState.prefs = applyObjectMap(isPlainObject(previous.prefs) ? previous.prefs : {}, patch.prefs);
    }
    if (patch.views) {
      targetState.views = applyObjectMap(isPlainObject(previous.views) ? previous.views : {}, patch.views);
    }
    if (Array.isArray(stored.labels) && scrubViewFilters(d.savedViews, targetState.views, 'labels', new Set(stored.labels.map(l => l.id)))) {
      rekeyed = true;
    }
    if (scrubViewFilters(d.savedViews, targetState.views, 'project', new Set(projects.keys()))) {
      rekeyed = true;
    }
    if (patch.collapsed !== undefined) {
      targetState.collapsed = patch.collapsed;
    }
  }

  function mergeMetadata() {
    if (patch.ws) {
      d.ws = applyObjectMap(isPlainObject(d.ws) ? d.ws : { name: '', c: '' }, patch.ws);
    }
    if (patch.notifPrefs) {
      d.notifPrefs = applyObjectMap(isPlainObject(stored.notifPrefs) ? stored.notifPrefs : {}, patch.notifPrefs);
    }
    if (patch.me !== undefined) {
      if (members.has(patch.me)) {
        d.me = patch.me;
      } else {
        rekeyed = true;
      }
    }
    if (Array.isArray(patch.recentSearches)) {
      d.recentSearches = structuredClone(patch.recentSearches);
    }
    if (isPlainObject(patch.extraData)) {
      for (const [k, v] of Object.entries(patch.extraData ?? {})) {
        if (!KNOWN_DATA_KEYS.has(k) && !UNSAFE_OBJECT_IDS.has(k)) {
          d[k] = structuredClone(v);
        }
      }
    }
  }

  function mergeOrder() {
    if (Array.isArray(patch.projOrder)) {
      const current = rowsOf(d.projects);
      const valid = new Set(current.map(p => p.id));
      const seen = new Set();
      const ordered = [];
      for (const id of patch.projOrder) {
        if (valid.has(id) && !seen.has(id)) {
          ordered.push(id);
          seen.add(id);
        }
      }
      for (const p of current) {
        if (!seen.has(p.id)) {
          ordered.push(p.id);
        }
      }
      d.projOrder = ordered;
    }
  }

  function mergeActivity() {
    if (patch.activityCleared === true) {
      d.activity = [];
    }
    if (Array.isArray(patch.activityAdded) && patch.activityAdded.length > 0) {
      const merged = rowsOf(d.activity).filter(isPlainObject);
      const existing = new Set(merged.map(a => a.id).filter(Boolean));
      for (const raw of patch.activityAdded) {
        if (!hasSafeId(raw) || existing.has(raw.id)) {
          continue;
        }
        merged.push(structuredClone(raw));
        existing.add(raw.id);
      }
      merged.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
      d.activity = merged;
    }
  }

  function repairNotifications() {
    if (Array.isArray(stored.notifs)) {
      const kept = [];
      for (const n of stored.notifs.filter(isPlainObject)) {
        if ((hasText(n.task) && !tasks.has(n.task)) || (hasText(n.project) && !projects.has(n.project))) {
          rekeyed = true;
          continue;
        }
        if (hasText(n.task)) {
          const pt = tasks.get(n.task);
          if (pt && n.project !== pt.project) {
            n.project = pt.project;
            rekeyed = true;
          }
        }
        if (hasText(n.by) && !members.has(n.by)) {
          n.by = null;
          rekeyed = true;
        }
        kept.push(n);
      }
      if (kept.length !== d.notifs.length) {
        d.notifs = kept;
      }
    }
  }

  function repairDocs() {
    if (Array.isArray(stored.docs)) {
      /** @type {WorkspaceDoc[]} */
      const keptDocs = [];
      const createdDocIds = createdIds(patch.docs?.created);
      for (const doc of d.docs) {
        if (!hasDocId(doc) || !hasText(doc.project) || !projects.has(doc.project)) {
          rekeyed = true;
          continue;
        }
        repairDocOwnership(doc, doc.project);
        keptDocs.push(doc);
      }
      uniqueSlugs();
      if (keptDocs.length !== d.docs.length) {
        d.docs = keptDocs;
      }
      /** @param {WorkspaceDoc} doc @param {string} projectId */
      function repairDocOwnership(doc, projectId) {
        for (const key of /** @type {const} */ (['by', 'updatedBy'])) {
          const id = doc[key];
          if (hasText(id) && !members.has(id)) {
            doc[key] = d.me;
            rekeyed = true;
          }
        }
        const update = patch.docs?.updated?.[doc.id];
        if (update || createdDocIds.has(doc.id)) {
          touchProject(d, projectId, update ? (update.set?.['updated'] ?? now) : (doc.updated ?? doc.created ?? now));
        }
      }
      function uniqueSlugs() {
        /* Assign unique slugs to pre-existing untouched docs first so a racing
       concurrent create (even when unshifted to index 0 via docs.order) never
       steals an existing document's stable slug. */
        /** @type {Map<string|undefined|null,Set<string>>} */
        const seenSlugsByProject = new Map();
        const slugPriorityOrder = [
          ...keptDocs.filter(doc => prevDocLoc.has(doc.id) && prevDocLoc.get(doc.id) === `${String(doc.project)}:${String(doc.slug)}`),
          ...keptDocs.filter(doc => prevDocLoc.has(doc.id) && prevDocLoc.get(doc.id) !== `${String(doc.project)}:${String(doc.slug)}`),
          ...keptDocs.filter(doc => !prevDocLoc.has(doc.id)),
        ];
        for (const doc of slugPriorityOrder) {
          let projSlugs = seenSlugsByProject.get(doc.project);
          if (!projSlugs) {
            projSlugs = new Set();
            seenSlugsByProject.set(doc.project, projSlugs);
          }
          const safeBase = slugifyDocSlug(nonEmpty(doc.slug) ?? doc.title);
          let nextSlug = safeBase;
          let suffix = 2;
          while (projSlugs.has(nextSlug)) {
            nextSlug = `${safeBase}-${suffix++}`;
          }
          if (nextSlug !== doc.slug) {
            doc.slug = nextSlug;
            rekeyed = true;
          }
          projSlugs.add(doc.slug);
        }
      }
    }
  }

  /** @param {unknown} url */
  function isBlobUrl(url) {
    return typeof url === 'string' && url.startsWith('blob:');
  }
  function repairFiles() {
    if (Array.isArray(stored.files)) {
      const keptFiles = [];
      for (const f of stored.files.filter(isPlainObject)) {
        if ((hasText(f.project) && !projects.has(f.project)) || (hasText(f.task) && !tasks.has(f.task))) {
          rekeyed = true;
          continue;
        }
        if (isBlobUrl(f.url)) {
          delete f.url;
          rekeyed = true;
        }
        const parent = tasks.get(f.task ?? '');
        if (parent && f.project !== parent.project) {
          f.project = parent.project;
          rekeyed = true;
        }
        if (hasText(f.by) && !members.has(f.by)) {
          f.by = d.me;
          rekeyed = true;
        }
        keptFiles.push(f);
      }
      if (keptFiles.length !== d.files.length) {
        d.files = keptFiles;
      }
    }
  }

  function repairClaims() {
    for (const t of d.tasks) {
      if ((isArchived(t) || releasesClaim(t.status) || isArchived(projects.get(t.project))) && clearClaim(t)) {
        rekeyed = true;
      }
    }
  }

  function repairLabels() {
    if (Array.isArray(stored.labels)) {
      const validLabelIds = new Set(d.labels.map(l => l.id));
      for (const t of d.tasks) {
        if (rowsOf(t.labels).length > 0) {
          const clean = t.labels.filter(id => validLabelIds.has(id));
          if (clean.length !== t.labels.length) {
            t.labels = clean;
            rekeyed = true;
          }
        }
      }
    }
  }

  function mergeCollections() {
    for (const key of KEYED_DATA_LISTS) {
      if (patch[key] === undefined) {
        continue;
      }
      if (key === 'labels') {
        mutableLabels(d);
      }
      if (key === 'teams') {
        mutableTeams(d);
      }
      /** @type {Array<{id?:string,project?:string|null,task?:string|null}>} */
      const rows = d[key];
      /** @type {ListPatch<{id?:string,project?:string|null,task?:string|null}>} */
      const update = patch[key];
      const merged = applyGenericKeyedList(rows, update, {
        filterCreated: raw => (!hasText(raw.project) || projects.has(raw.project)) && (!hasText(raw.task) || tasks.has(raw.task)),
        onAdjust: () => {
          rekeyed = true;
        },
      });
      Object.assign(d, { [key]: merged });
      if (key === 'notifs' && Array.isArray(patch.notifs?.created) && patch.notifs.created.length > 0 && !Array.isArray(patch.notifs.order)) {
        d.notifs.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
      }
    }
  }

  function mergeComments() {
    if (patch.comments !== undefined) {
      const commentsPatch = patch.comments;
      if (!isPlainObject(patch.comments)) {
        throw new DomainError('Invalid comments patch', 400);
      }
      if (Array.isArray(patch.comments.deleted) && patch.comments.deleted.length > 0) {
        const rm = new Set(patch.comments.deleted);
        d.comments = rowsOf(d.comments).filter(c => !rm.has(c.id));
      }
      updateComments();
      insertComments();
      if (Array.isArray(patch.comments.order)) {
        d.comments = reorderByIds(d.comments, patch.comments.order);
      }
      function insertComments() {
        if (Array.isArray(commentsPatch.created)) {
          const existing = new Set(rowsOf(d.comments).map(c => c.id));
          for (const raw of commentsPatch.created) {
            if (!hasSafeId(raw) || existing.has(raw.id)) {
              continue;
            }
            const task = tasks.get(raw.task);
            if (!task) {
              rekeyed = true;
              continue;
            }
            if (attachMentionedPullRequests(task, raw.text)) {
              rekeyed = true;
            }
            touchProject(d, task.project, raw.at ?? now);
            d.comments = rowsOf(d.comments);
            d.comments.push(structuredClone(raw));
            existing.add(raw.id);
          }
        }
      }

      function updateComments() {
        if (isPlainObject(commentsPatch.updated)) {
          const byId = new Map(rowsOf(d.comments).map(c => [c.id, c]));
          for (const [cid, cDiff] of Object.entries(commentsPatch.updated ?? {})) {
            if (UNSAFE_OBJECT_IDS.has(cid) || !isPlainObject(cDiff)) {
              continue;
            }
            const c = byId.get(cid);
            if (!c) {
              rekeyed = true;
              continue;
            }
            if (cDiff.fields) {
              applyPlainFields(c, cDiff.fields);
              const task = tasks.get(c.task);
              if (task) {
                rekeyed = attachMentionedPullRequests(task, c.text) || rekeyed;
                touchProject(d, task.project, cDiff.fields.set?.['editedAt'] ?? now);
              }
            }
            if (cDiff.re) {
              c.re = applyObjectMap(isPlainObject(c.re) ? c.re : {}, cDiff.re);
            }
          }
        }
      }
    }
  }

  function repairMembership() {
    for (const p of rowsOf(d.projects)) {
      if (Array.isArray(p.members)) {
        const cleanMembers = p.members.filter(id => members.has(id));
        if (cleanMembers.length !== p.members.length) {
          p.members = cleanMembers;
          rekeyed = true;
        }
      }
      if (hasText(p.lead) && !members.has(p.lead)) {
        p.lead = d.me;
        if (d.me !== '' && Array.isArray(p.members) && !p.members.includes(d.me)) {
          p.members.push(d.me);
        }
        rekeyed = true;
      }
    }
  }

  function repairAssignees() {
    for (const t of d.tasks) {
      if (hasText(t.assignee) && !members.has(t.assignee)) {
        t.assignee = null;
        rekeyed = true;
      }
      for (const s of rowsOf(t.subtasks)) {
        if (hasText(s.assignee) && !members.has(s.assignee)) {
          s.assignee = null;
          rekeyed = true;
        }
      }
    }
  }

  function mergeTasks() {
    if (patch.tasks !== undefined) {
      const tasksPatch = patch.tasks;
      if (!isPlainObject(patch.tasks)) {
        throw new DomainError('Invalid tasks patch', 400);
      }
      removeTasks();
      /** @type {Map<string,Set<string>>} */
      const previousDeps = new Map();
      /** @type {Map<string,number>} */
      const keyCounts = new Map();
      /** @param {string} key @param {number} delta */
      const countKey = (key, delta) => keyCounts.set(key, (keyCounts.get(key) ?? 0) + delta);
      for (const t of d.tasks) {
        previousDeps.set(t.id, new Set(rowsOf(t.deps)));
        countKey(t.key, 1);
      }
      updateTasks();
      insertTasks();
      if (Array.isArray(patch.tasks.order)) {
        d.tasks = reorderByIds(d.tasks, patch.tasks.order);
      }
      repairTaskLinks();
      if (dropDependencyCycles(d.tasks, previousDeps)) {
        rekeyed = true;
      }
      function repairTaskLinks() {
        for (const t of d.tasks) {
          const rawDeps = rowsOf(t.deps);
          const nextDeps = activeProjectDeps(d, t.project, rawDeps, t.id, tasks);
          if (rawDeps.length !== nextDeps.length) {
            rekeyed = true;
          }
          if (rawDeps.length !== nextDeps.length || rawDeps !== t.deps) {
            t.deps = nextDeps;
          }
          const rawParent = nonEmpty(t.parent) ?? null;
          const nextParent = activeProjectParent(d, t.project, rawParent, t.id, tasks);
          if (rawParent !== nextParent) {
            rekeyed = true;
          }
          t.parent = nextParent;
          repairSource(t);
          /** @param {WorkspaceTask} task */
          function repairSource(task) {
            if (task.discoveredFrom !== null && task.discoveredFrom !== undefined) {
              const ref = isPlainObject(task.discoveredFrom) && typeof task.discoveredFrom['id'] === 'string' ? task.discoveredFrom['id'] : task.discoveredFrom;
              const source = (tasks.get(ref) ?? resolveTask(d, ref))?.id ?? null;
              if (source !== task.discoveredFrom) {
                rekeyed = true;
              }
              task.discoveredFrom = source;
            }
          }
        }
      }

      /** @param {WorkspaceTask} raw */
      function isDuplicateRecurrence(raw) {
        return (
          hasText(raw.repeatOf) &&
          raw.status !== 'canceled' &&
          !isArchived(raw) &&
          d.tasks.some(other => other.repeatOf === raw.repeatOf && other.status !== 'canceled' && !isArchived(other)) &&
          matchesUntouchedSpawn(raw, tasks.get(raw.repeatOf)) &&
          !hasPatchTaskReferences(patch, raw.id)
        );
      }

      function insertTasks() {
        if (Array.isArray(tasksPatch.created)) {
          for (const raw of tasksPatch.created) {
            if (!hasSafeId(raw) || tasks.has(raw.id)) {
              continue;
            }
            const p = projects.get(raw.project);
            if (!p) {
              rekeyed = true;
              continue;
            }
            if (isDuplicateRecurrence(raw)) {
              rekeyed = true;
              continue;
            }
            const t = structuredClone(raw);
            t.subtasks = rowsOf(t.subtasks);
            ensureTaskKey(t);
            if (reconcileTaskDescription(t)) {
              reconciled = true;
            }
            touchProject(d, t.project, t.updated ?? t.created ?? now);
            d.tasks.push(t);
            tasks.set(t.id, t);
            countKey(t.key, 1);
          }
        }
      }

      function updateTasks() {
        if (isPlainObject(tasksPatch.updated)) {
          for (const [tid, tDiff] of Object.entries(tasksPatch.updated ?? {})) {
            if (UNSAFE_OBJECT_IDS.has(tid) || !isPlainObject(tDiff)) {
              continue;
            }
            const t = tasks.get(tid);
            if (!t) {
              rekeyed = true;
              continue;
            }
            if (tDiff.fields) {
              const { labels, deps, attachments } = t;
              mergeTaskFields(t, tDiff.fields);
              mergeTaskLists(t, tDiff, { labels, deps, attachments });
            }
            if (tDiff.subtasks) {
              t.subtasks = applyGenericKeyedList(rowsOf(t.subtasks), tDiff.subtasks, {
                onAdjust: () => {
                  rekeyed = true;
                },
              });
            }
            if (tDiff.fields || tDiff.subtasks) {
              touchProject(d, t.project, tDiff.fields?.set?.['updated'] ?? now);
            }
          }
        }
      }

      /** @param {WorkspaceTask} t @param {TaskPatch} patchItem @param {Pick<WorkspaceTask, 'labels'|'deps'|'attachments'>} current */
      function mergeTaskLists(t, patchItem, current) {
        for (const key of /** @type {const} */ (['labels', 'deps'])) {
          const base = patchItem.base?.[key];
          const values = rowsOf(t[key]);
          if (Array.isArray(base) && values === t[key] && !deepEqual(base, current[key])) {
            const original = new Set(base);
            const incoming = new Set(values);
            const existing = new Set(current[key]);
            t[key] = [...existing.difference(original.difference(incoming)).union(incoming.difference(original))];
          }
        }
        if (patchItem.attachments) {
          t.attachments = applyGenericKeyedList(rowsOf(current.attachments), patchItem.attachments, {
            onAdjust: () => {
              rekeyed = true;
            },
          });
        } else if (Array.isArray(patchItem.fields?.set?.['attachments']) && patch.files) {
          keepConcurrentUploads(t, rowsOf(current.attachments), patch.files);
        }
      }

      // Older clients upload a file and replace the whole attachment array.
      /** @param {WorkspaceTask} t @param {WorkspaceTask['attachments']} before @param {NonNullable<WorkspacePatch['files']>} files */
      function keepConcurrentUploads(t, before, files) {
        if (!rowsOf(files.created).some(f => f.task === t.id)) {
          return;
        }
        const known = new Set([...rowsOf(files.deleted), ...rowsOf(files.order), ...t.attachments.map(a => a.id)]);
        const uploads = new Set(
          rowsOf(d.files)
            .filter(f => f.task === t.id)
            .map(f => f.id),
        );
        for (const a of before) {
          if (hasText(a.id) && !known.has(a.id) && uploads.has(a.id)) {
            t.attachments.push(a);
          }
        }
      }

      function removeTasks() {
        if (Array.isArray(tasksPatch.deleted) && tasksPatch.deleted.length > 0) {
          const existingIds = tasksPatch.deleted.filter(id => tasks.has(id));
          if (existingIds.length > 0) {
            deleteTasks(
              d,
              existingIds.map(id => tasks.get(id)).filter(t => t !== undefined),
            );
            for (const id of existingIds) {
              tasks.delete(id);
            }
          }
        }
      }

      /** @param {WorkspaceTask} t @param {FieldPatch} fields */
      function mergeTaskFields(t, fields) {
        if (!isPlainObject(fields)) {
          throw new DomainError('Invalid task fields patch', 400);
        }
        countKey(t.key, -1);
        const previousClaim = t.claimedBy;
        const previousPrs = t.prs;
        const nextProjId = fields.set?.['project'];
        if (nextProjId !== undefined && (typeof nextProjId !== 'string' || !projects.has(nextProjId))) {
          rekeyed = true;
          const clonedFields = structuredClone(fields);
          if (isPlainObject(clonedFields.set)) {
            delete clonedFields.set['project'];
            delete clonedFields.set['key'];
          }
          applyPlainFields(t, clonedFields, { monotonicKeys: ['updated'] });
        } else {
          applyPlainFields(t, fields, { monotonicKeys: ['updated'] });
        }
        if (fields.set?.['prs'] !== undefined) {
          const prs = mergeMentionStubs(previousPrs, t.prs);
          if (prs !== undefined && !deepEqual(prs, t.prs)) {
            t.prs = prs;
            rekeyed = true;
          }
        }
        reconcileClaim(t, fields, previousClaim);
        reconcileDescription(t, fields);
        ensureTaskKey(t);
        countKey(t.key, 1);
      }

      /** @param {WorkspaceTask} t @param {FieldPatch} fields @param {string|null|undefined} previousClaim */
      function reconcileClaim(t, fields, previousClaim) {
        const patchedStatus = fields.set?.['status'];
        if (releasesClaim(t.status) && patchedStatus !== undefined) {
          if (clearClaim(t, null, nonEmpty(previousClaim) ?? t.claimedBy)) {
            rekeyed = true;
          }
        } else if ((patchedStatus === 'todo' || patchedStatus === 'backlog') && fields.set?.['claimedBy'] === undefined && clearClaim(t)) {
          rekeyed = true;
        }
      }

      /** @param {WorkspaceTask} t @param {FieldPatch} fields */
      function reconcileDescription(t, fields) {
        const deletedFields = Array.isArray(fields.deleted) ? fields.deleted : [];
        const descChanged = fields.set?.['desc'] !== undefined || deletedFields.includes('desc');
        const mdChanged = fields.set?.['descMd'] !== undefined || deletedFields.includes('descMd');
        if ((descChanged || mdChanged) && reconcileTaskDescription(t, descChanged && fields.set?.['descMd'] === undefined)) {
          reconciled = true;
        }
      }

      /** @param {WorkspaceTask} t */
      function ensureTaskKey(t) {
        const p = projects.get(t.project);
        if (!p) {
          return;
        }
        if (typeof t.key !== 'string' || !t.key.startsWith(p.key + '-') || hasNumber(keyCounts.get(t.key))) {
          t.key = nextTaskKey(d, p);
          rekeyed = true;
          return;
        }
        const num = Number(t.key.slice(p.key.length + 1));
        if (Number.isInteger(num) && num > (nonZero(p.seq) ?? 200)) {
          p.seq = num;
        }
      }
    }
  }

  function mergeMembers() {
    if (patch.members !== undefined) {
      if (!isPlainObject(patch.members)) {
        throw new DomainError('Invalid members patch', 400);
      }
      if (Array.isArray(patch.members.deleted)) {
        for (const mid of patch.members.deleted) {
          if (mid === d.me) {
            rekeyed = true;
          } else if (findMember(d, mid)) {
            removeMember(d, mid);
          }
        }
      }
      d.members = applyGenericKeyedList(
        d.members,
        { ...patch.members, deleted: [] },
        {
          onAdjust: () => {
            rekeyed = true;
          },
        },
      );
    }
  }

  function mergeProjects() {
    if (patch.projects !== undefined) {
      const projectsPatch = patch.projects;
      if (!isPlainObject(patch.projects)) {
        throw new DomainError('Invalid projects patch', 400);
      }
      if (Array.isArray(patch.projects.deleted)) {
        for (const pid of patch.projects.deleted) {
          if (findProject(d, pid)) {
            deleteProject(d, pid);
          }
        }
      }
      updateProjects();
      insertProjects();
      if (Array.isArray(patch.projects.order)) {
        d.projects = reorderByIds(d.projects, patch.projects.order);
      }
      function insertProjects() {
        if (Array.isArray(projectsPatch.created)) {
          for (const raw of projectsPatch.created) {
            if (!hasSafeId(raw) || findProject(d, raw.id)) {
              continue;
            }
            const p = structuredClone(raw);
            const key = typeof p.key === 'string' ? p.key.toUpperCase() : '';
            d.projects = rowsOf(d.projects);
            if (key === '' || d.projects.some(other => typeof other.key === 'string' && other.key.toUpperCase() === key)) {
              p.key = makeProjectKey(d, nonEmpty(p.name) ?? 'Project');
              p.seq = 200;
              rekeyed = true;
            }
            d.projects.push(p);
            d.projOrder = [p.id, ...rowsOf(d.projOrder).filter(id => id !== p.id)];
          }
        }
      }

      function updateProjects() {
        if (isPlainObject(projectsPatch.updated)) {
          for (const [pid, pDiff] of Object.entries(projectsPatch.updated ?? {})) {
            if (UNSAFE_OBJECT_IDS.has(pid)) {
              continue;
            }
            const p = findProject(d, pid);
            if (!p) {
              rekeyed = true;
              continue;
            }
            applyPlainFields(p, pDiff, { monotonicKeys: ['seq', 'last'] });
            const key = typeof p.key === 'string' ? p.key.toUpperCase() : '';
            if (d.projects.some(other => other.id !== p.id && typeof other.key === 'string' && other.key.toUpperCase() === key)) {
              p.key = makeProjectKey(d, p.name);
              rekeyed = true;
            }
          }
        }
      }
    }
  }

  /** @param {Array<{id:string}|null|undefined>|undefined} rows */
  function createdIds(rows) {
    /** @type {Set<string>} */ const ids = new Set();
    if (Array.isArray(rows)) {
      for (const p of rows) {
        if (p !== null && p !== undefined && typeof p.id === 'string' && p.id !== '') {
          ids.add(p.id);
        }
      }
    }
    return ids;
  }
  function rescueBeforeCascades() {
    const deletedProjIds = new Set(Array.isArray(patch.projects?.deleted) ? patch.projects.deleted : []);
    const deletedTaskIds = new Set(Array.isArray(patch.tasks?.deleted) ? patch.tasks.deleted : []);
    const createdProjIds = createdIds(patch.projects?.created);
    /** @param {unknown} pid @returns {pid is string} */
    const willHaveProject = pid =>
      typeof pid === 'string' && Boolean(pid) && !deletedProjIds.has(pid) && (Boolean(findProject(d, pid)) || createdProjIds.has(pid));

    // Pre-rescue tasks and project records moved out of a project before deleteProject cascades.
    if (deletedProjIds.size > 0) {
      const beforeTasks = indexById(d.tasks);
      rescueTasks();
      rescueProjectRecords();
      rescueAttachments();
      function rescueAttachments() {
        // Also rescue files attached to a task that itself moved out of a deleted project.
        for (const list of [stored.files, stored.notifs]) {
          if (!Array.isArray(list)) {
            continue;
          }
          for (const row of list.filter(isPlainObject)) {
            if (!hasText(row.task) || !deletedProjIds.has(row.project ?? '')) {
              continue;
            }
            const parentTask = beforeTasks.get(row.task);
            if (parentTask && !deletedProjIds.has(parentTask.project)) {
              row.project = parentTask.project;
            }
          }
        }
      }
      function rescueProjectRecords() {
        for (const key of /** @type {const} */ (['files', 'savedViews', 'docs', 'events'])) {
          const upd = patch[key]?.updated;
          if (!isPlainObject(upd) || !Array.isArray(stored[key])) {
            continue;
          }
          for (const item of d[key].filter(isPlainObject)) {
            const nextPid = upd[item.id]?.set?.['project'];
            if (deletedProjIds.has(item.project ?? '') && willHaveProject(nextPid)) {
              item.project = nextPid;
            }
          }
        }
      }

      function rescueTasks() {
        /** @type {Record<string, TaskPatch | null | undefined> | undefined} */
        const updates = patch.tasks?.updated;
        if (isPlainObject(updates)) {
          for (const [tid, tDiff] of Object.entries(updates)) {
            if (UNSAFE_OBJECT_IDS.has(tid) || deletedTaskIds.has(tid)) {
              continue;
            }
            const nextPid = tDiff?.fields?.set?.['project'];
            const t = beforeTasks.get(tid);
            if (t && deletedProjIds.has(t.project) && willHaveProject(nextPid)) {
              t.project = nextPid;
            }
          }
        }
      }
    }
  }
}
