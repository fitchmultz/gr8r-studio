import { PCOLORS, PICONS, PSTAT } from '../constants.js';
import { dOff, todayDate, uid } from '../dates.js';
import { DomainError, isPlainObject, hasText, nonEmpty, rowsOf, optionalString, optionalArray } from './base.js';
import { tasksOfProject, requireProject, resolveMember, scrubViewFilters, validMemberId } from './lookups.js';
import { validateOptionalDate, validateMilestone, clearClaim } from './validation.js';
import { logActivity } from './activity.js';
import { docsOfProject, createDoc } from './files.js';
import { createTask, duplicateTask, deleteTasks } from './tasks.js';
/** @import { WorkspaceProject, WorkspaceTask, WorkspaceData, WorkspaceState, ProjectRef, MutationOptions, ProjectInput } from '../../../types/fork-domain.js' */

/* ---------- projects ---------- */
/** @param {WorkspaceData} data @param {string} name @param {string} [preferredKey] */
export function makeProjectKey(data, name, preferredKey) {
  const rawKey = optionalString(preferredKey, 'Project key must be a string');
  if (hasText(rawKey)) {
    const clean = rawKey
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '');
    if (clean.length < 2 || clean.length > 8) {
      throw new DomainError('Project key must be 2–8 alphanumeric characters');
    }
    if (data.projects.some(p => p.key.toUpperCase() === clean)) {
      throw new DomainError(`Project key "${clean}" already exists`, 409);
    }
    return clean;
  }
  let k = name
    .split(/\s+/)
    .map(w => w[0] ?? '')
    .join('')
    .toUpperCase()
    .replace(/[^A-Z]/g, '')
    .slice(0, 3);
  if (k.length < 2) {
    k =
      nonEmpty(
        name
          .replace(/[^A-Za-z]/g, '')
          .slice(0, 3)
          .toUpperCase(),
      ) ?? 'PRJ';
  }
  while (data.projects.some(p => p.key === k)) {
    k += 'X';
  }
  return k;
}

/** @param {WorkspaceData} data @param {ProjectInput} fields @param {MutationOptions} opts @returns {WorkspaceProject} */
export function createProject(data, fields = {}, opts = {}) {
  const now = opts.now ?? Date.now();
  const by = opts.by ?? data.me;
  const today = todayDate(now, opts.tz);
  const { name, status, color, icon } = projectIdentity();
  const { lead, start, due, milestones } = projectDefaults();
  const starterTaskTitles = validateStarterTasks();
  const p = buildProject();
  data.projects.push(p);
  data.projOrder = [p.id, ...rowsOf(data.projOrder).filter(id => id !== p.id)];
  logActivity(data, 'created project', null, '', { by, projectId: p.id, now });
  starterTaskTitles.forEach((title, i) => {
    createTask(
      data,
      {
        project: p.id,
        title,
        status: i === 0 ? 'todo' : 'backlog',
        assignee: i === 0 ? by : null,
        priority: i === 0 ? 'high' : 'medium',
        due: dOff(5 + i * 5, today),
        start: dOff(i * 5, today),
      },
      { by, now },
    );
  });
  return p;
  function validateStarterTasks() {
    if (opts.starterTasks === undefined) {
      return [];
    }
    if (!Array.isArray(opts.starterTasks)) {
      throw new DomainError('starterTasks must be an array');
    }
    /** @type {string[]} */
    const titles = [];
    for (const rawTitle of opts.starterTasks) {
      if (typeof rawTitle !== 'string' || rawTitle.trim() === '') {
        throw new DomainError('Task title is required');
      }
      titles.push(rawTitle.trim());
    }
    return titles;
  }

  function buildProject() {
    const rawMembers = optionalArray(fields.members, 'Project members must be an array');
    const rawDesc = optionalString(fields.desc, 'Project description must be a string') ?? '';
    const nextP = {
      id: nonEmpty(fields.id) ?? uid('p'),
      key: makeProjectKey(data, name, fields.key),
      name,
      icon,
      color,
      status,
      team: fields.team ?? '',
      lead,
      due,
      start,
      fav: Boolean(fields.fav),
      private: Boolean(fields.private),
      members: [...new Set([by, lead, ...rawMembers.map(m => resolveMember(data, m))].filter(item => item !== null).filter(item => item !== ''))],
      desc: nonEmpty(rawDesc.trim()) ?? 'No description yet.',
      milestones,
      seq: typeof fields.seq === 'number' ? fields.seq : 200,
      last: now,
    };

    return nextP;
  }

  function projectDefaults() {
    const nextLead = fields.lead !== undefined ? (nonEmpty(resolveMember(data, fields.lead)) ?? by) : by;
    const nextStart = fields.start !== undefined ? validateOptionalDate(fields.start, 'start') : dOff(0, today);
    const nextDue = fields.due !== undefined ? validateOptionalDate(fields.due, 'due') : null;
    const nextMilestones = optionalArray(fields.milestones, 'milestones must be an array').map(validateMilestone);

    return { lead: nextLead, start: nextStart, due: nextDue, milestones: nextMilestones };
  }

  function projectIdentity() {
    const nextName = (optionalString(fields.name, 'Project name must be a string') ?? '').trim();
    if (nextName === '') {
      throw new DomainError('Project name is required');
    }
    const nextStatus = optionalString(fields.status, `Invalid project status. Expected one of: ${Object.keys(PSTAT).join(', ')}`) ?? 'planning';
    if (!Object.hasOwn(PSTAT, nextStatus)) {
      throw new DomainError(`Invalid project status "${nextStatus}". Expected one of: ${Object.keys(PSTAT).join(', ')}`);
    }
    const nextColor = optionalString(fields.color, `Invalid project color. Expected one of: ${Object.keys(PCOLORS).join(', ')}`) ?? 'indigo';
    if (!Object.hasOwn(PCOLORS, nextColor)) {
      throw new DomainError(`Invalid project color "${nextColor}". Expected one of: ${Object.keys(PCOLORS).join(', ')}`);
    }
    const nextIcon = optionalString(fields.icon, 'Invalid project icon') ?? 'folder';
    if (!PICONS.includes(nextIcon)) {
      throw new DomainError(`Invalid project icon "${nextIcon}"`);
    }

    return { name: nextName, status: nextStatus, color: nextColor, icon: nextIcon };
  }
}

/** @param {WorkspaceData} data @param {ProjectRef} projectOrRef @param {ProjectInput} patch @param {MutationOptions} opts */
export function updateProject(data, projectOrRef, patch = {}, opts = {}) {
  const now = opts.now ?? Date.now();
  const by = opts.by ?? data.me;
  const project = requireProject(data, projectOrRef);
  const p = { ...project };
  updateProjectDetails();
  updateProjectSettings();
  updateMilestones();
  if (patch.archived !== undefined && patch.archived !== Boolean(p.archived)) {
    p.archived = patch.archived;
    p.archivedAt = p.archived ? now : null;
    if (p.archived) {
      for (const t of data.tasks) {
        if (t.project === p.id) {
          clearClaim(t);
        }
      }
    }
  }
  const previousStatus = project.status;
  Object.assign(project, p);
  if (p.status !== undefined && p.status !== previousStatus) {
    logActivity(data, 'changed status of project', null, 'to ' + (PSTAT[p.status]?.name ?? p.status), { by, projectId: p.id, now });
  }
  return project;
  function updateMilestones() {
    if (patch.milestones !== undefined || patch.addMilestones !== undefined || patch.removeMilestones !== undefined) {
      let next =
        patch.milestones !== undefined
          ? (() => {
              if (!Array.isArray(patch.milestones)) {
                throw new DomainError('milestones must be an array');
              }
              return patch.milestones.map(validateMilestone);
            })()
          : [...(p.milestones || [])];
      if (patch.removeMilestones !== undefined) {
        if (!Array.isArray(patch.removeMilestones)) {
          throw new DomainError('removeMilestones must be an array');
        }
        const rm = new Set(
          patch.removeMilestones.map(s => {
            if (typeof s !== 'string') {
              throw new DomainError('removeMilestones entries must be strings');
            }
            return s.trim().toLowerCase();
          }),
        );
        next = next.filter(m => !rm.has(m.name.toLowerCase()));
      }
      if (patch.addMilestones !== undefined) {
        if (!Array.isArray(patch.addMilestones)) {
          throw new DomainError('addMilestones must be an array');
        }
        for (const raw of patch.addMilestones) {
          const m = validateMilestone(raw);
          const idx = next.findIndex(x => x.name.toLowerCase() === m.name.toLowerCase());
          if (idx >= 0) {
            next[idx] = m;
          } else {
            next.push(m);
          }
        }
      }
      p.milestones = next;
    }
  }

  function updateProjectSettings() {
    if (patch.team !== undefined) {
      p.team = patch.team ?? '';
    }
    if (patch.lead !== undefined) {
      const lead = resolveMember(data, patch.lead);
      if (hasText(lead)) {
        p.lead = lead;
        p.members = [...new Set([...(p.members || []), lead])];
      }
    }
    if (patch.due !== undefined) {
      p.due = validateOptionalDate(patch.due, 'due');
    }
    if (patch.start !== undefined) {
      p.start = validateOptionalDate(patch.start, 'start');
    }
    if (patch.fav !== undefined) {
      p.fav = patch.fav;
    }
    if (patch.private !== undefined) {
      p.private = patch.private;
    }
  }

  function updateProjectDetails() {
    if (patch.name !== undefined) {
      if (typeof patch.name !== 'string') {
        throw new DomainError('Project name must be a string');
      }
      const name = patch.name.trim();
      if (name === '') {
        throw new DomainError('Project name cannot be empty');
      }
      p.name = name;
    }
    if (patch.desc !== undefined) {
      p.desc = patch.desc;
    }
    if (patch.icon !== undefined) {
      if (!PICONS.includes(patch.icon)) {
        throw new DomainError(`Invalid project icon "${patch.icon}"`);
      }
      p.icon = patch.icon;
    }
    if (patch.color !== undefined) {
      if (!Object.hasOwn(PCOLORS, patch.color)) {
        throw new DomainError(`Invalid project color "${patch.color}"`);
      }
      p.color = patch.color;
    }
    if (patch.status !== undefined && patch.status !== p.status) {
      if (!Object.hasOwn(PSTAT, patch.status)) {
        throw new DomainError(`Invalid project status "${patch.status}". Expected one of: ${Object.keys(PSTAT).join(', ')}`);
      }
      p.status = patch.status;
    }
  }
}

/** @param {WorkspaceData} data @param {ProjectRef} projectOrRef @param {{views?: WorkspaceState["views"]}} opts */
export function deleteProject(data, projectOrRef, opts = {}) {
  const p = requireProject(data, projectOrRef);
  const taskIds = data.tasks.filter(t => t.project === p.id).map(t => t.id);
  deleteTasks(data, taskIds);
  data.projects = data.projects.filter(x => x.id !== p.id);
  data.projOrder = rowsOf(data.projOrder).filter(id => id !== p.id);
  data.files = rowsOf(data.files).filter(f => isPlainObject(f) && f.project !== p.id);
  data.docs = rowsOf(data.docs).filter(doc => isPlainObject(doc) && doc.project !== p.id);
  data.notifs = rowsOf(data.notifs).filter(n => isPlainObject(n) && n.project !== p.id);
  data.events = rowsOf(data.events).filter(e => e.project !== p.id);
  if (Array.isArray(data.savedViews)) {
    data.savedViews = data.savedViews.filter(v => isPlainObject(v) && v.project !== p.id);
  }
  scrubViewFilters(data.savedViews, opts.views, 'project', new Set(data.projects.map(x => x.id)));
  return p;
}

/** @param {WorkspaceData} data @param {ProjectRef} projectOrRef @param {MutationOptions} opts */
export function duplicateProject(data, projectOrRef, opts = {}) {
  const now = opts.now ?? Date.now();
  const by = opts.by ?? data.me;
  const p = requireProject(data, projectOrRef);
  const copy = createProject(
    data,
    {
      name: opts.name ?? `${p.name} copy`,
      icon: p.icon,
      color: p.color,
      status: p.status,
      team: p.team,
      lead: nonEmpty(validMemberId(data, p.lead)) ?? by,
      due: p.due,
      start: p.start,
      desc: p.desc,
      private: p.private,
      members: (p.members || []).filter(id => validMemberId(data, id) !== null),
      milestones: structuredClone(p.milestones || []),
    },
    { by, now },
  );
  copyProjectTasks();
  function copyProjectTasks() {
    const srcTasks = tasksOfProject(data, p.id);
    /** @type {Map<string, WorkspaceTask>} */
    const idMap = new Map();
    for (const src of srcTasks) {
      const dup = duplicateTask(data, src, {
        project: copy.id,
        title: src.title,
        status: 'todo',
        deps: [],
        parent: null,
        by,
        now,
      });
      idMap.set(src.id, dup);
    }
    for (const src of srcTasks) {
      const dup = idMap.get(src.id);
      if (!dup) {
        continue;
      }
      dup.deps = rowsOf(src.deps)
        .map(d => idMap.get(d)?.id)
        .filter(item => item !== undefined)
        .filter(item => item !== '');
      dup.parent = hasText(src.parent) ? (nonEmpty(idMap.get(src.parent)?.id) ?? null) : null;
    }
  }
  for (const srcDoc of docsOfProject(data, p.id)) {
    createDoc(
      data,
      {
        project: copy.id,
        title: srcDoc.title,
        slug: srcDoc.slug,
        bodyMarkdown: srcDoc.body,
        pinned: srcDoc.pinned,
      },
      { by, now },
    );
  }
  /** @type {(WorkspaceData['files'][number] | null | undefined)[]} */
  const files = rowsOf(data.files);
  const projOnlyFiles = files.filter(f => f !== null && f !== undefined).filter(f => f.project === p.id && !hasText(f.task));
  if (projOnlyFiles.length > 0) {
    data.files = Array.isArray(data.files) ? data.files : [];
    for (const original of projOnlyFiles.reverse()) {
      data.files.unshift({
        ...structuredClone(original),
        id: uid('f'),
        project: copy.id,
        task: null,
        by,
        at: now,
      });
    }
  }
  return copy;
}
