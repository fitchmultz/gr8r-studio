/* ---------- small render helpers ---------- */
import { TODAY, diffD, esc, parse, relDate } from '../core/utils.js';
import { ic } from '../core/icons.js';
import { LB, PR, PSTAT, ST, isClosedStatus } from '../core/constants.js';
import { buildAttachmentBlobUrl, fileTypeFromName, formatByteSize } from '../core/domain/files.js';
import { matchBareUrlAt } from '../core/markdown/plain-text.js';
import { D, S, labelOf, mem, pColor } from '../core/store.js';

/**
 * @typedef {import('../../types/fork-domain.js').WorkspaceFile} WorkspaceFile
 * @typedef {import('../../types/fork-domain.js').WorkspaceProject} WorkspaceProject
 * @typedef {import('../../types/fork-domain.js').WorkspaceTask} WorkspaceTask
 * @typedef {{ readonly c: string; readonly i: string; readonly n: string }} FileTypeMeta
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @template T
 * @param {Record<string, T>} map
 * @param {string} key
 * @returns {T | undefined}
 */
function lookup(map, key) {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/**
 * @param {string | null | undefined} id
 * @param {string} [cls]
 * @param {boolean} [tip]
 * @returns {string}
 */
export function av(id, cls = '', tip = true) {
  const m = mem(id);
  if (!m) {
    return `<span class="av empty ${cls}" ${tip ? 'data-tip="Unassigned"' : ''}>${ic('user', 11)}</span>`;
  }
  const ini = m.name
    .split(' ')
    .map(x => x.charAt(0))
    .join('')
    .slice(0, 2);
  return `<span class="av ${cls}" style="--c:${esc(m.c ?? '')}" ${tip ? `data-tip="${esc(m.name)}"` : ''} aria-label="${esc(m.name)}">${esc(ini)}</span>`;
}

/**
 * @param {ReadonlyArray<string>} ids
 * @param {number} [max]
 * @param {string} [cls]
 * @returns {string}
 */
export function avStack(ids, max = 4, cls = 'sm') {
  const v = ids.slice(0, max);
  const overflow = ids.length > max ? `<span class="av ${cls} more" style="--c:var(--gray)">+${ids.length - max}</span>` : '';
  return `<span class="avs">${v.map(i => av(i, cls)).join('')}${overflow}</span>`;
}

/**
 * @param {string} st
 * @param {number} [s]
 * @returns {string}
 */
export function stIcon(st, s = 14) {
  const c = `var(--st-${st})`;
  const r = 5.4;
  /** @type {string} */
  let inner;
  if (st === 'backlog') {
    inner = `<circle cx="7" cy="7" r="${r}" fill="none" stroke="${c}" stroke-width="1.5" stroke-dasharray="1.9 2.1"/>`;
  } else if (st === 'todo') {
    inner = `<circle cx="7" cy="7" r="${r}" fill="none" stroke="${c}" stroke-width="1.5"/>`;
  } else if (st === 'progress') {
    inner = `<circle cx="7" cy="7" r="${r}" fill="none" stroke="${c}" stroke-width="1.5"/><path d="M7 3.4A3.6 3.6 0 0 1 7 10.6Z" fill="${c}"/>`;
  } else if (st === 'review') {
    inner = `<circle cx="7" cy="7" r="${r}" fill="none" stroke="${c}" stroke-width="1.5"/><path d="M7 3.4A3.6 3.6 0 1 1 3.4 7L7 7Z" fill="${c}"/>`;
  } else if (st === 'canceled') {
    inner = `<circle cx="7" cy="7" r="${r}" fill="none" stroke="${c}" stroke-width="1.5"/><path d="M4.8 4.8 9.2 9.2" fill="none" stroke="${c}" stroke-width="1.5" stroke-linecap="round"/>`;
  } else {
    inner = `<circle cx="7" cy="7" r="6.2" fill="${c}"/><path d="M4.4 7.2 6.2 9 9.7 5.3" fill="none" stroke="var(--surface)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`;
  }
  return `<svg width="${s}" height="${s}" viewBox="0 0 14 14" aria-hidden="true" style="flex-shrink:0">${inner}</svg>`;
}

/**
 * @param {string | null | undefined} p
 * @param {number} [s]
 * @returns {string}
 */
export function prIcon(p, s = 14) {
  if (p === 'urgent') {
    return `<svg width="${s}" height="${s}" viewBox="0 0 14 14" aria-hidden="true" style="flex-shrink:0"><rect x="1" y="1" width="12" height="12" rx="3" fill="var(--red)"/><path d="M7 3.8v4" stroke="#fff" stroke-width="1.7" stroke-linecap="round"/><circle cx="7" cy="10.1" r=".95" fill="#fff"/></svg>`;
  }
  if (typeof p !== 'string' || p.length === 0 || p === 'none') {
    return `<svg width="${s}" height="${s}" viewBox="0 0 14 14" aria-hidden="true" style="flex-shrink:0"><path d="M2.5 7h2M6 7h2M9.5 7h2" stroke="var(--text-3)" stroke-width="1.5" stroke-linecap="round"/></svg>`;
  }
  const w = lookup(PR, p)?.w ?? 0;
  /**
   * @param {number} x
   * @param {number} h
   * @param {boolean} on
   * @returns {string}
   */
  const bar = (x, h, on) => `<rect x="${x}" y="${12 - h}" width="2.6" height="${h}" rx="1" fill="${on ? 'var(--text-2)' : 'var(--border-strong)'}"/>`;
  return `<svg width="${s}" height="${s}" viewBox="0 0 14 14" aria-hidden="true" style="flex-shrink:0">${bar(1.8, 4.5, w >= 1)}${bar(5.7, 7.5, w >= 2)}${bar(9.6, 10.5, w >= 3)}</svg>`;
}

/**
 * @param {string} st
 * @returns {string}
 */
export const stPill = st => `${stIcon(st)}<span>${lookup(ST, st)?.name ?? esc(st)}</span>`;

/**
 * @param {string | null | undefined} p
 * @returns {string}
 */
export const prPill = p => {
  const key = typeof p === 'string' && p.length > 0 ? p : 'none';
  return `${prIcon(p)}<span>${lookup(PR, key)?.name ?? esc(key)}</span>`;
};

/**
 * @param {string} id
 * @returns {string}
 */
export const lbl = id => {
  const l = labelOf(id) ?? lookup(LB, id);
  return l ? `<span class="lbl" style="--c:${esc(l.c)}"><i></i>${esc(l.name)}</span>` : '';
};

/**
 * @param {string | null | undefined} agent
 * @returns {string}
 */
export function formatAgentLabel(agent) {
  if (typeof agent !== 'string' || agent.length === 0) {
    return '';
  }
  const s = agent.trim();
  const prefixedUuid = /^([a-z0-9_-]+:)([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(s);
  if (prefixedUuid) {
    const prefix = prefixedUuid.at(1) ?? '';
    const shortId = prefixedUuid.at(2) ?? '';
    if (prefix.length > 0 && shortId.length > 0) {
      return `${prefix}${shortId}`;
    }
  }
  const bareUuid = /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(s);
  if (bareUuid) {
    const shortId = bareUuid.at(1) ?? '';
    if (shortId.length > 0) {
      return shortId;
    }
  }
  return s.length > 28 ? `${s.slice(0, 27)}…` : s;
}

/**
 * @param {string | null | undefined} agent
 * @returns {string}
 */
export const agentBadge = agent =>
  typeof agent === 'string' && agent.length > 0
    ? `<span class="badge agent-badge" style="gap:4px;font-family:var(--mono);font-size:10.5px;height:18px;padding:0 6px;max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="Agent: ${esc(agent)}">${ic('bot', 11)}<span class="trunc">${esc(formatAgentLabel(agent))}</span></span>`
    : '';

/**
 * @param {WorkspaceProject} p
 * @param {string} [cls]
 * @param {number} [s]
 * @returns {string}
 */
export const pIcon = (p, cls = '', s = 15) => `<span class="picon ${cls}" style="--c:${pColor(p)}">${ic(p.icon ?? 'folder', s)}</span>`;

/**
 * @param {string | null | undefined} s
 * @returns {string}
 */
export const pStatus = s => {
  const meta = typeof s === 'string' ? lookup(PSTAT, s) : undefined;
  if (!meta) {
    return '';
  }
  return `<span class="pstatus" style="--c:${meta.c}"><i></i>${meta.name}</span>`;
};

/**
 * @param {WorkspaceTask} t
 * @param {boolean} [withIcon]
 * @returns {string}
 */
export function dueHtml(t, withIcon = true) {
  if (typeof t.due !== 'string' || t.due.length === 0) {
    return '';
  }
  const parsed = parse(t.due);
  if (!parsed) {
    return '';
  }
  const n = diffD(parsed, TODAY);
  let cls = '';
  if (!isClosedStatus(t.status)) {
    if (n < 0) {
      cls = 'over';
    } else if (n <= 1) {
      cls = 'soon';
    }
  }
  return `<span class="due ${cls}">${withIcon ? ic('calendar', 12) : ''}${relDate(t.due)}</span>`;
}

/**
 * @param {number} v
 * @param {string} [cls]
 * @returns {string}
 */
export function progBar(v, cls = '') {
  return `<span class="prog ${cls}" role="progressbar" aria-valuenow="${v}" aria-valuemin="0" aria-valuemax="100"><i style="--p:${v / 100}"></i></span>`;
}

/**
 * @param {string} icon
 * @param {string} title
 * @param {string} text
 * @param {string} [btn]
 * @param {string} [cls]
 * @param {number} [level]
 * @returns {string}
 */
export function empty(icon, title, text, btn = '', cls = '', level = 2) {
  return `<div class="empty-state ${cls}"><div class="glyph">${ic(icon, 20)}</div><h${level} class="es-h">${esc(title)}</h${level}><p>${esc(text)}</p>${btn}</div>`;
}

/**
 * @param {string | null | undefined} text
 * @param {string | null | undefined} q
 * @returns {string}
 */
export function hl(text, q) {
  const source = text ?? '';
  const tokens = (q ?? '')
    .trim()
    .split(/\s+/)
    .filter(tok => tok.length > 0);
  if (tokens.length === 0 || source.length === 0) {
    return esc(source);
  }
  const re = new RegExp(
    [...new Set(tokens)]
      .sort((a, b) => b.length - a.length)
      .map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('|'),
    'gi',
  );
  let out = '';
  let pos = 0;
  for (const m of source.matchAll(re)) {
    const idx = m.index;
    out += `${esc(source.slice(pos, idx))}<mark>${esc(m[0])}</mark>`;
    pos = idx + m[0].length;
  }
  return out + esc(source.slice(pos));
}

/** @returns {string} */
export function mentionList() {
  const mention = S.ui['mention'];
  if (!isRecord(mention) || typeof mention['inputId'] !== 'string' || mention['inputId'].length === 0) {
    return '';
  }
  const inputId = mention['inputId'];
  const q = typeof mention['q'] === 'string' ? mention['q'].toLowerCase() : '';
  const members = D()
    .members.filter(m => m.name.toLowerCase().startsWith(q) || m.name.split(' ').at(1)?.toLowerCase().startsWith(q) === true)
    .slice(0, 5);
  if (members.length === 0) {
    return '';
  }
  return `<div class="pop" data-mention-pop="${esc(inputId)}" style="position:fixed;z-index:95">${members.map(m => `<button class="mi" data-a="pickMention" data-name="${esc(m.name)}">${av(m.id, 'sm', false)}${esc(m.name)}<span class="r">${esc(m.title ?? '')}</span></button>`).join('')}</div>`;
}

/**
 * @param {string} seg
 * @returns {string}
 */
function escWithMentions(seg) {
  let h = esc(seg);
  for (const m of D().members) {
    h = h.split(`@${esc(m.name)}`).join(`<span class="mention">@${esc(m.name)}</span>`);
  }
  return h;
}

/**
 * @param {string | null | undefined} txt
 * @returns {string}
 */
export function fmtComment(txt) {
  const s = txt ?? '';
  let out = '';
  let i = 0;
  let plainStart = 0;
  while (i < s.length) {
    if (s[i] === 'h' || s[i] === 'H') {
      const url = matchBareUrlAt(s, i);
      if (url.length > 0) {
        if (i > plainStart) {
          out += escWithMentions(s.slice(plainStart, i));
        }
        out += `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer" class="link">${esc(url)}</a>`;
        i += url.length;
        plainStart = i;
        continue;
      }
    }
    i++;
  }
  if (plainStart < s.length) {
    out += escWithMentions(s.slice(plainStart));
  }
  return out;
}

/** @type {FileTypeMeta} */
const OTHER_FILE_TYPE = { c: '#6B7280', i: 'file', n: 'File' };

/** @type {Record<string, FileTypeMeta>} */
export const FT = {
  fig: { c: '#8662C9', i: 'pen-tool', n: 'Figma' },
  pdf: { c: '#C4473A', i: 'file-text', n: 'PDF' },
  zip: { c: '#6B7280', i: 'folder-archive', n: 'Archive' },
  img: { c: '#23918A', i: 'image', n: 'Image' },
  sheet: { c: '#3D8E5F', i: 'file-spreadsheet', n: 'Spreadsheet' },
  doc: { c: '#3B82C4', i: 'file-text', n: 'Document' },
  code: { c: '#C48A1E', i: 'file-code', n: 'Code' },
  other: OTHER_FILE_TYPE,
};

export const fileType = fileTypeFromName;
export const fsize = formatByteSize;

/** @type {Map<string, { file: Blob; url: string }>} */
const localFileUrls = new Map();

/**
 * @param {WorkspaceFile} f
 * @returns {string}
 */
function localAttachmentUrl(f) {
  const id = f.id;
  if (id.length === 0) {
    return '';
  }
  const fileRecord = D().files.find(x => x.id === id);
  const file = fileRecord?.['file'];
  if (!(file instanceof Blob)) {
    return '';
  }
  const cached = localFileUrls.get(id);
  if (cached && cached.file === file) {
    return cached.url;
  }
  if (cached) {
    URL.revokeObjectURL(cached.url);
  }
  const url = URL.createObjectURL(file);
  localFileUrls.set(id, { file, url });
  return url;
}

/**
 * @param {string} id
 * @returns {void}
 */
export function revokeAttachmentUrl(id) {
  const cached = localFileUrls.get(id);
  if (!cached) {
    return;
  }
  URL.revokeObjectURL(cached.url);
  localFileUrls.delete(id);
}

/** @returns {void} */
export function revokeAllAttachmentUrls() {
  for (const cached of localFileUrls.values()) {
    URL.revokeObjectURL(cached.url);
  }
  localFileUrls.clear();
}

/**
 * @param {WorkspaceFile | null | undefined} f
 * @returns {string}
 */
export function resolveAttachmentPreviewUrl(f) {
  if (!f) {
    return '';
  }
  if (typeof f.blobId === 'string' && f.blobId.length > 0) {
    return buildAttachmentBlobUrl(f);
  }
  const fileRecord = D().files.find(x => x.id === f.id);
  if (fileRecord && typeof fileRecord.blobId === 'string' && fileRecord.blobId.length > 0) {
    return buildAttachmentBlobUrl(fileRecord);
  }
  const localUrl = localAttachmentUrl(f);
  if (localUrl.length > 0) {
    return localUrl;
  }
  if (typeof f.url === 'string' && f.url.startsWith('/api/blobs/')) {
    return f.url;
  }
  return '';
}

/**
 * @param {WorkspaceFile} f
 * @param {FileTypeMeta} meta
 * @param {string} blobUrl
 * @returns {string}
 */
function filePrevArt(f, meta, blobUrl) {
  const name = f.name ?? '';
  const imgFallbackSvg = `<svg viewBox="0 0 100 60" preserveAspectRatio="none" style="position:absolute;inset:0;width:100%;height:100%"><path d="M0 60 L30 28 L52 46 L70 32 L100 58 L100 60Z" fill="color-mix(in srgb,${meta.c} 45%,var(--surface))"/><circle cx="76" cy="16" r="7" fill="color-mix(in srgb,${meta.c} 30%,var(--surface))"/></svg>`;
  if (f.type === 'img' && blobUrl.length > 0) {
    return `<div class="art" style="padding:0;overflow:hidden;background:linear-gradient(135deg,color-mix(in srgb,${meta.c} 35%,var(--surface)),color-mix(in srgb,${meta.c} 10%,var(--surface)))">${imgFallbackSvg}<img src="${esc(blobUrl)}" alt="${esc(name)}" loading="lazy" data-fprev-img style="position:relative;width:100%;height:100%;object-fit:cover;display:block;background:var(--surface-2)"></div>`;
  }
  if (f.type === 'img') {
    return `<div class="art" style="padding:0;overflow:hidden;background:linear-gradient(135deg,color-mix(in srgb,${meta.c} 35%,var(--surface)),color-mix(in srgb,${meta.c} 10%,var(--surface)))">${imgFallbackSvg}</div>`;
  }
  if (f.type === 'sheet') {
    return `<div class="art" style="display:grid;grid-template-columns:repeat(4,1fr);gap:3px">${'<i></i>'.repeat(20)}</div>`;
  }
  if (f.type === 'fig') {
    return `<div class="art" style="flex-direction:row;gap:6px"><div style="flex:1;display:flex;flex-direction:column;gap:5px"><i class="h"></i><i></i><i style="width:70%"></i><i style="height:18px;background:color-mix(in srgb,${meta.c} 20%,var(--surface))"></i></div><div style="width:34%;border-radius:3px;background:color-mix(in srgb,${meta.c} 14%,var(--surface))"></div></div>`;
  }
  if (f.type === 'zip') {
    return `<div style="color:${meta.c}">${ic('folder-archive', 30)}</div>`;
  }
  return '<div class="art"><i class="h"></i><i></i><i></i><i style="width:80%"></i><i></i><i style="width:60%"></i></div>';
}

/**
 * @param {WorkspaceFile} f
 * @returns {string}
 */
export function filePrev(f) {
  const meta = (typeof f.type === 'string' ? lookup(FT, f.type) : undefined) ?? OTHER_FILE_TYPE;
  const blobUrl = resolveAttachmentPreviewUrl(f);
  const art = filePrevArt(f, meta, blobUrl);
  const ext = ((f.name ?? '').split('.').pop() ?? '').slice(0, 4);
  return `<div class="fprev">${art}<span class="ext" style="--c:${meta.c}">${esc(ext)}</span></div>`;
}
