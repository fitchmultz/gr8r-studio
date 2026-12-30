import { uid } from '../dates.js';
import { markdownToHtml } from '../markdown/to-html.js';
import { htmlToMarkdown } from '../markdown/to-markdown.js';
import { DomainError, UNSAFE_OBJECT_IDS, nonZero, hasText, nonEmpty, rowsOf, optionalString } from './base.js';
import { findMember, findProject, findTask, visibleProjectsOf, resolveProject, requireProject, resolveTask, requireTask, resolveMember } from './lookups.js';
import { normalizeAgentName } from './validation.js';
import { logActivity, memberName } from './activity.js';
/** @import { WorkspaceDoc, WorkspaceFile, WorkspaceData, ProjectRef, DocRef, MutationOptions, DocInput, FileInput, QueryFilters } from '../../../types/fork-domain.js' */

/* ---------- persisted attachments / files & project docs ---------- */
/** @param {unknown} name */
export function fileTypeFromName(name) {
  const e = String(name).split('.').pop()?.toLowerCase() ?? '';
  if (e === 'fig') {
    return 'fig';
  }
  if (e === 'pdf') {
    return 'pdf';
  }
  if (['zip', 'rar', '7z', 'tar', 'gz', 'tgz'].includes(e)) {
    return 'zip';
  }
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'heic', 'avif'].includes(e)) {
    return 'img';
  }
  if (['xlsx', 'xls', 'csv', 'tsv', 'numbers'].includes(e)) {
    return 'sheet';
  }
  if (['doc', 'docx', 'txt', 'md', 'pages', 'rtf'].includes(e)) {
    return 'doc';
  }
  if (['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'json', 'html', 'css', 'py', 'go', 'rs', 'sh'].includes(e)) {
    return 'code';
  }
  return 'other';
}

/** @param {unknown} bytes */
export function formatByteSize(bytes) {
  const b = Math.max(0, nonZero(Number(bytes)) ?? 0);
  if (b < 1024) {
    return `${b} B`;
  }
  if (b < 1048576) {
    return `${Math.round(b / 1024)} KB`;
  }
  return `${(b / 1048576).toFixed(1)} MB`;
}

/** @param {{blobId?:string,name?:string,mime?:string|undefined}|null|undefined} file */
export function buildAttachmentBlobUrl(file) {
  if (!hasText(file?.blobId)) {
    return '';
  }
  const qp = new URLSearchParams();
  if (hasText(file.name)) {
    qp.set('name', file.name);
  }
  if (hasText(file.mime)) {
    qp.set('mime', file.mime);
  }
  const qs = qp.toString();
  return `/api/blobs/${file.blobId}${qs !== '' ? '?' + qs : ''}`;
}

/** @param {WorkspaceData} data @param {FileInput} fields @param {MutationOptions} opts */
export function attachFileRecord(data, fields = {}, opts = {}) {
  const now = opts.now ?? Date.now();
  const by = opts.by !== undefined ? (nonEmpty(resolveMember(data, opts.by)) ?? data.me) : data.me;
  const agent = normalizeAgentName(opts.agent);
  const name = (optionalString(fields.name, 'Attachment file name must be a string') ?? '').trim().replace(/[/\\]/g, '_');
  if (name === '') {
    throw new DomainError('Attachment file name is required');
  }
  const { taskObj, projObj: target } = attachmentTarget();
  const projObj = attachmentProject();
  function attachmentProject() {
    let resolved = target;
    if (!resolved && taskObj) {
      resolved = requireProject(data, taskObj.project);
    }
    if (!resolved) {
      throw new DomainError('Attachment requires a project or task');
    }
    if (taskObj && taskObj.project !== resolved.id) {
      throw new DomainError(`Task ${taskObj.key} belongs to a different project than ${resolved.key}`);
    }
    return resolved;
  }
  const blobId = attachmentBlobId();
  const { sizeBytes, size, mime, url } = attachmentMetadata();
  const base = attachmentRecord();
  data.files = Array.isArray(data.files) ? data.files : [];
  const fileRec = { ...base, project: projObj.id, task: nonEmpty(taskObj?.id) ?? null };
  data.files.unshift(fileRec);
  if (taskObj) {
    taskObj.attachments = Array.isArray(taskObj.attachments) ? taskObj.attachments : [];
    taskObj.attachments.push({ ...base });
    logActivity(data, 'added a file to', taskObj, `“${name}”`, { by, agent, now });
  } else {
    logActivity(data, 'uploaded file', null, `“${name}”`, { by, agent, projectId: projObj.id, now });
  }
  return fileRec;
  function attachmentRecord() {
    const id = nonEmpty(fields.id) ?? uid('f');
    const nextBase = {
      id,
      name,
      type: nonEmpty(fields.type) ?? fileTypeFromName(name),
      size,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      ...(hasText(mime) ? { mime } : {}),
      ...(hasText(blobId) ? { blobId } : {}),
      ...(hasText(url) ? { url } : {}),
      by,
      ...(hasText(agent) ? { agent } : {}),
      at: now,
    };

    return nextBase;
  }

  function attachmentMetadata() {
    const nextSizeBytes = fields.sizeBytes !== undefined ? Math.max(0, nonZero(fields.sizeBytes) ?? 0) : undefined;
    const nextSize = hasText(fields.size) ? fields.size : formatByteSize(nextSizeBytes ?? 0);
    const nextMime = hasText(fields.mime) ? fields.mime.trim() : undefined;
    const rawUrl = !hasText(blobId) && hasText(fields.url) && !fields.url.startsWith('blob:') ? fields.url : undefined;
    const nextUrl = hasText(blobId) ? buildAttachmentBlobUrl({ blobId, name, mime: nextMime }) : rawUrl;

    return { sizeBytes: nextSizeBytes, size: nextSize, mime: nextMime, url: nextUrl };
  }

  function attachmentBlobId() {
    let nextBlobId = null;
    if (fields.blobId !== undefined && fields.blobId !== null && fields.blobId !== '') {
      if (typeof fields.blobId !== 'string') {
        throw new DomainError('Invalid blobId: expected 64-char sha256 hex');
      }
      const bid = fields.blobId.trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(bid)) {
        throw new DomainError('Invalid blobId: expected 64-char sha256 hex');
      }
      nextBlobId = bid;
    }

    return nextBlobId;
  }

  function attachmentTarget() {
    const hasTask = Boolean(fields.task);
    let nextTaskObj = hasTask ? requireTask(data, fields.task) : null;
    const hasProject = Boolean(fields.project);
    let nextProjObj = hasProject ? requireProject(data, fields.project) : null;
    if (!nextTaskObj && hasText(fields.target)) {
      const targetStr = fields.target.trim();
      if (/^[A-Z][A-Z0-9]*-\d+$/i.test(targetStr) || findTask(data, targetStr)) {
        nextTaskObj = requireTask(data, targetStr);
      } else if (nextProjObj) {
        const targetProj = resolveProject(data, targetStr);
        if (targetProj) {
          if (targetProj.id !== nextProjObj.id) {
            throw new DomainError(`Project target "${targetStr}" conflicts with -p ${nextProjObj.key}`, 400);
          }
        } else {
          nextTaskObj = requireTask(data, targetStr);
        }
      } else {
        nextProjObj = resolveProject(data, targetStr);
        if (!nextProjObj) {
          nextTaskObj = resolveTask(data, targetStr);
        }
        if (!nextProjObj && !nextTaskObj) {
          throw new DomainError(`Task or project not found: ${targetStr}`, 404);
        }
      }
    }

    return { taskObj: nextTaskObj, projObj: nextProjObj };
  }
}

/** @param {WorkspaceData} data @param {WorkspaceFile} f */
export function formatFileForApi(data, f) {
  const p = hasText(f.project) ? findProject(data, f.project) : null;
  const t = hasText(f.task) ? findTask(data, f.task) : null;
  const publicUrl = hasText(f.url) && !f.url.startsWith('blob:') ? f.url : null;
  return {
    ...f,
    url: hasText(f.blobId) ? buildAttachmentBlobUrl(f) : publicUrl,
    byName: memberName(data, f.by),
    projectKey: nonEmpty(p?.key) ?? null,
    projectName: nonEmpty(p?.name) ?? null,
    taskKey: nonEmpty(t?.key) ?? null,
    taskTitle: nonEmpty(t?.title) ?? null,
  };
}

/** @param {WorkspaceData} data @param {QueryFilters} filters */
export function queryFiles(data, filters = {}) {
  let list = Array.isArray(data.files) ? data.files.slice() : [];
  const hasProject = Boolean(filters.project);
  if (hasProject) {
    const p = requireProject(data, filters.project);
    list = list.filter(f => f.project === p.id);
  }
  const hasTask = Boolean(filters.task);
  if (hasTask) {
    const t = requireTask(data, filters.task);
    list = list.filter(f => f.task === t.id);
  }
  if (hasText(filters.type) && filters.type !== 'all') {
    list = list.filter(f => f.type === filters.type);
  }
  list.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  return list;
}

/** @param {WorkspaceData} data @param {string} fileId @param {MutationOptions} opts */
export function deleteWorkspaceFile(data, fileId, opts = {}) {
  const now = opts.now ?? Date.now();
  const by = opts.by ?? data.me;
  const agent = normalizeAgentName(opts.agent);
  const list = rowsOf(data.files);
  const idx = list.findIndex(x => x.id === fileId);
  if (idx < 0) {
    throw new DomainError(`File not found: ${fileId}`, 404);
  }
  const [removed] = list.splice(idx, 1);
  if (!removed) {
    throw new DomainError('Removal failed', 500);
  }
  const t = hasText(removed.task) ? findTask(data, removed.task) : null;
  if (t) {
    t.attachments = rowsOf(t.attachments).filter(a => a.id !== removed.id && (hasText(a.id) || a.name !== removed.name));
    logActivity(data, 'removed a file from', t, `“${String(removed.name)}”`, { by, agent, now });
  } else {
    logActivity(data, 'removed file', null, `“${String(removed.name)}”`, { by, agent, now, projectId: removed.project });
  }
  return removed;
}

/** @param {unknown} raw */
function normalizedDocSlug(raw) {
  const text = String(raw);
  if (raw === null || raw === undefined) {
    return '';
  }
  const base = text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return UNSAFE_OBJECT_IDS.has(base) ? `doc-${base}` : base;
}

/** @param {unknown} raw */
export function slugifyDocSlug(raw) {
  return nonEmpty(normalizedDocSlug(raw)) ?? 'doc';
}

/** @param {DocInput} input */
function normalizeDocFields(input) {
  const fields = typeof input.doc === 'string' && input.doc.trim() === '' ? { ...input, doc: null } : input;
  if (fields.slug === undefined) {
    return fields;
  }
  const slug = typeof fields.slug === 'string' && normalizedDocSlug(fields.slug);
  if (slug === false || slug === '') {
    throw new DomainError('Document slug must contain a letter (a-z) or digit');
  }
  return { ...fields, slug };
}

/** @param {WorkspaceData} data @param {string|null|undefined} projectId @param {string} safeBase @param {string|null|undefined} excludeId */
function uniqueDocSlug(data, projectId, safeBase, excludeId = null) {
  const docs = rowsOf(data.docs).filter(d => d.project === projectId && d.id !== excludeId);
  if (!docs.some(d => d.slug === safeBase)) {
    return safeBase;
  }
  let i = 2;
  while (docs.some(d => d.slug === `${safeBase}-${i}`)) {
    i++;
  }
  return `${safeBase}-${i}`;
}

/** @param {WorkspaceData} data @param {string} pid */
export function docsOfProject(data, pid) {
  return rowsOf(data.docs)
    .filter(d => d.project === pid)
    .slice()
    .sort((a, b) => nonZero(Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))) ?? (b.updated ?? 0) - (a.updated ?? 0));
}

/** @param {DocInput} fields */
function resolveDocBodyInput(fields) {
  if (fields.bodyMarkdown !== undefined) {
    return optionalString(fields.bodyMarkdown, 'bodyMarkdown must be a string') ?? '';
  }
  if (fields.body !== undefined) {
    return optionalString(fields.body, 'body must be a string') ?? '';
  }
  if (fields.bodyHtml !== undefined) {
    return htmlToMarkdown(optionalString(fields.bodyHtml, 'bodyHtml must be a string') ?? '');
  }
  return;
}

/** @param {WorkspaceData} data @param {DocRef|null|undefined} ref @param {ProjectRef|null} [projectRef] */
function resolveDoc(data, ref, projectRef, { slugOnly = false } = {}) {
  if (ref === null || ref === undefined || ref === '') {
    return null;
  }
  const docs = rowsOf(data.docs);
  const hasProject = Boolean(projectRef);
  const projFilter = hasProject ? requireProject(data, projectRef).id : null;
  const scoped = hasText(projFilter) ? docs.filter(d => d.project === projFilter) : docs;
  if (typeof ref === 'object') {
    return scoped.find(d => d.id === ref.id) || null;
  }
  if (typeof ref !== 'string') {
    return null;
  }
  return resolveDocByText(scoped, ref, projFilter, slugOnly);
}

/** @param {WorkspaceDoc[]} scoped @param {string} ref @param {string|null} projFilter @param {boolean} slugOnly */
function resolveDocByText(scoped, ref, projFilter, slugOnly) {
  const s = ref.trim();
  const byId = slugOnly ? undefined : scoped.find(d => d.id === s);
  if (byId) {
    return byId;
  }
  const lower = s.toLowerCase();
  const slugMatches = scoped.filter(d => d.slug === lower);
  if (slugMatches.length === 1) {
    return slugMatches[0];
  }
  if (slugMatches.length > 1) {
    throw new DomainError(`Ambiguous doc reference "${ref}" across multiple projects; pass -p <project>`, 409);
  }
  if (slugOnly) {
    return null;
  }
  return resolveTitle();
  function resolveTitle() {
    const titleMatches = scoped.filter(d => d.title.toLowerCase() === lower);
    if (titleMatches.length === 1) {
      return titleMatches[0];
    }
    if (titleMatches.length > 1) {
      const hint = hasText(projFilter) ? 'use doc id or unique slug' : 'pass -p <project> or use doc id';
      throw new DomainError(`Ambiguous doc title "${s}"; ${hint}`, 409);
    }
    return null;
  }
}

/** @param {WorkspaceData} data @param {DocRef|null|undefined} ref @param {ProjectRef|null} projectRef */
export function requireDoc(data, ref, projectRef = null) {
  const doc = resolveDoc(data, ref, projectRef);
  if (!doc) {
    throw new DomainError(`Doc not found: ${typeof ref === 'object' && ref !== null ? ref.id : String(ref)}`, 404);
  }
  return doc;
}

/** @param {WorkspaceData} data @param {DocInput} fields @param {MutationOptions} opts */
export function createDoc(data, fields = {}, opts = {}) {
  return insertDoc(data, normalizeDocFields(fields), opts);
}

/** @param {WorkspaceData} data @param {DocInput} fields @param {MutationOptions} opts */
function insertDoc(data, fields, opts) {
  const now = opts.now ?? Date.now();
  const by = opts.by !== undefined ? (nonEmpty(resolveMember(data, opts.by)) ?? data.me) : data.me;
  const agent = normalizeAgentName(opts.agent);
  const hasProject = Boolean(fields.project);
  const p = hasProject ? requireProject(data, fields.project) : visibleProjectsOf(data, by)[0] || data.projects[0];
  if (!p) {
    throw new DomainError('No project available for doc creation');
  }
  const title = (optionalString(fields.title, 'Doc title must be a string') ?? '').trim();
  if (title === '') {
    throw new DomainError('Doc title is required');
  }
  data.docs = Array.isArray(data.docs) ? data.docs : [];
  const rawId = hasText(fields.id) ? fields.id.trim() : uid('doc');
  if (UNSAFE_OBJECT_IDS.has(rawId)) {
    throw new DomainError(`Invalid doc id "${rawId}"`);
  }
  const slug = uniqueDocSlug(data, p.id, fields.slug ?? slugifyDocSlug(title));
  const body = resolveDocBodyInput(fields) ?? '';
  const doc = {
    id: rawId,
    project: p.id,
    slug,
    title,
    body,
    pinned: Boolean(fields.pinned),
    by,
    updatedBy: by,
    ...(hasText(agent) ? { agent } : {}),
    created: now,
    updated: now,
  };
  data.docs.unshift(doc);
  logActivity(data, 'created doc', null, `“${title}”`, { by, agent, projectId: p.id, now });
  return doc;
}

/** @param {WorkspaceData} data @param {DocRef} ref @param {DocInput} patch @param {MutationOptions} opts */
export function updateDoc(data, ref, patch = {}, opts = {}) {
  const doc = requireDoc(data, ref, opts.project ?? patch.project);
  return editDoc(data, doc, normalizeDocFields(patch), opts);
}

/** @param {WorkspaceData} data @param {WorkspaceDoc} doc @param {DocInput} patch @param {MutationOptions} opts */
function editDoc(data, doc, patch, opts) {
  const now = opts.now ?? Date.now();
  const by = opts.by !== undefined ? (nonEmpty(resolveMember(data, opts.by)) ?? data.me) : data.me;
  const agent = normalizeAgentName(opts.agent);
  let changed = false;
  if (patch.title !== undefined) {
    if (typeof patch.title !== 'string') {
      throw new DomainError('Doc title must be a string');
    }
    const title = patch.title.trim();
    if (title === '') {
      throw new DomainError('Doc title cannot be empty');
    }
    if (title !== doc.title) {
      doc.title = title;
      changed = true;
    }
  }
  if (patch.slug !== undefined) {
    const nextSlug = uniqueDocSlug(data, doc.project, patch.slug, doc.id);
    if (nextSlug !== doc.slug) {
      doc.slug = nextSlug;
      changed = true;
    }
  }
  updateBody();
  function updateBody() {
    const resolvedBody = resolveDocBodyInput(patch);
    if (resolvedBody !== undefined) {
      if (resolvedBody !== doc.body) {
        doc.body = resolvedBody;
        changed = true;
      }
    } else if (patch.appendBody !== undefined) {
      const extra = (optionalString(patch.appendBody, 'appendBody must be a string') ?? '').trim();
      if (extra !== '') {
        doc.body = hasText(doc.body) ? `${doc.body.replace(/\s+$/, '')}\n\n${extra}` : extra;
        changed = true;
      }
    }
  }
  if (patch.pinned !== undefined && patch.pinned !== Boolean(doc.pinned)) {
    doc.pinned = patch.pinned;
    changed = true;
  }
  if (changed) {
    doc.updated = now;
    doc.updatedBy = by;
    if (hasText(agent)) {
      doc.agent = agent;
    } else {
      delete doc.agent;
    }
    logActivity(data, 'updated doc', null, `“${doc.title}”`, { by, agent, projectId: doc.project, now });
  }
  return doc;
}

/** @param {WorkspaceData} data @param {DocInput} input @param {MutationOptions} opts */
export function upsertDoc(data, input, opts = {}) {
  const { doc, ...fields } = normalizeDocFields(input);
  const missingDoc = doc === null || doc === undefined;
  const ref = doc ?? fields.slug ?? fields.title;
  const existing = resolveDoc(data, ref, fields.project, {
    slugOnly: missingDoc && fields.slug !== undefined,
  });
  if (existing) {
    const updatable = /** @type {const} */ (['title', 'slug', 'pinned', 'body', 'bodyMarkdown', 'appendBody']);
    if (updatable.every(k => fields[k] === undefined)) {
      throw new DomainError('No document changes supplied; send a field to update.', 400);
    }
    return { created: false, doc: editDoc(data, existing, fields, opts) };
  }
  const hasProject = Boolean(fields.project);
  const title = (optionalString(fields.title, 'Doc title must be a string') ?? '').trim();
  if (typeof ref === 'object' || !hasProject || title === '') {
    throw new DomainError(`Doc not found: ${typeof ref === 'object' ? ref.id : String(ref)}`, 404);
  }
  if (fields.slug === undefined && !missingDoc) {
    fields.slug = slugifyDocSlug(doc);
  }
  return { created: true, doc: insertDoc(data, fields, opts) };
}

/** @param {WorkspaceData} data @param {DocRef} ref @param {MutationOptions} opts */
export function deleteDoc(data, ref, opts = {}) {
  const now = opts.now ?? Date.now();
  const by = opts.by ?? data.me;
  const agent = normalizeAgentName(opts.agent);
  const doc = requireDoc(data, ref, opts.project);
  data.docs = rowsOf(data.docs).filter(d => d.id !== doc.id);
  logActivity(data, 'deleted doc', null, `“${doc.title}”`, { by, agent, projectId: doc.project, now });
  return doc;
}

/** @param {WorkspaceData} data @param {WorkspaceDoc} doc */
export function formatDocForApi(data, doc) {
  const p = findProject(data, doc.project);
  const md = doc.body ?? '';
  return {
    ...doc,
    body: md,
    bodyMarkdown: md,
    bodyHtml: markdownToHtml(md),
    projectKey: nonEmpty(p?.key) ?? null,
    projectName: nonEmpty(p?.name) ?? null,
    byName: hasText(doc.by) ? (nonEmpty(findMember(data, doc.by)?.name) ?? null) : null,
    updatedByName: hasText(doc.updatedBy) ? (nonEmpty(findMember(data, doc.updatedBy)?.name) ?? null) : null,
  };
}
