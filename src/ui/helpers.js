/* ---------- small render helpers ---------- */
import { TODAY, diffD, esc, parse, relDate } from '../core/utils.js';
import { ic } from '../core/icons.js';
import { LB, PR, PSTAT, ST, isClosedStatus } from '../core/constants.js';
import { buildAttachmentBlobUrl, fileTypeFromName, formatByteSize } from '../core/domain.js';
import { matchBareUrlAt } from '../core/markdown.js';
import { D, S, labelOf, mem, pColor } from '../core/store.js';

export function av(id, cls = '', tip = true) {
  const m = mem(id);
  if (!m) return `<span class="av empty ${cls}" ${tip ? 'data-tip="Unassigned"' : ''}>${ic('user', 11)}</span>`;
  const ini = m.name
    .split(' ')
    .map(x => x[0])
    .join('')
    .slice(0, 2);
  return `<span class="av ${cls}" style="--c:${esc(m.c)}" ${tip ? `data-tip="${esc(m.name)}"` : ''} aria-label="${esc(m.name)}">${esc(ini)}</span>`;
}
export function avStack(ids, max = 4, cls = 'sm') {
  const v = ids.slice(0, max);
  return `<span class="avs">${v.map(i => av(i, cls)).join('')}${ids.length > max ? `<span class="av ${cls} more" style="--c:var(--gray)">+${ids.length - max}</span>` : ''}</span>`;
}
export function stIcon(st, s = 14) {
  const c = `var(--st-${st})`;
  const r = 5.4;
  let inner;
  if (st === 'backlog') inner = `<circle cx="7" cy="7" r="${r}" fill="none" stroke="${c}" stroke-width="1.5" stroke-dasharray="1.9 2.1"/>`;
  else if (st === 'todo') inner = `<circle cx="7" cy="7" r="${r}" fill="none" stroke="${c}" stroke-width="1.5"/>`;
  else if (st === 'progress')
    inner = `<circle cx="7" cy="7" r="${r}" fill="none" stroke="${c}" stroke-width="1.5"/><path d="M7 3.4A3.6 3.6 0 0 1 7 10.6Z" fill="${c}"/>`;
  else if (st === 'review')
    inner = `<circle cx="7" cy="7" r="${r}" fill="none" stroke="${c}" stroke-width="1.5"/><path d="M7 3.4A3.6 3.6 0 1 1 3.4 7L7 7Z" fill="${c}"/>`;
  else if (st === 'canceled')
    inner = `<circle cx="7" cy="7" r="${r}" fill="none" stroke="${c}" stroke-width="1.5"/><path d="M4.8 4.8 9.2 9.2" fill="none" stroke="${c}" stroke-width="1.5" stroke-linecap="round"/>`;
  else
    inner = `<circle cx="7" cy="7" r="6.2" fill="${c}"/><path d="M4.4 7.2 6.2 9 9.7 5.3" fill="none" stroke="var(--surface)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`;
  return `<svg width="${s}" height="${s}" viewBox="0 0 14 14" aria-hidden="true" style="flex-shrink:0">${inner}</svg>`;
}
export function prIcon(p, s = 14) {
  if (p === 'urgent')
    return `<svg width="${s}" height="${s}" viewBox="0 0 14 14" aria-hidden="true" style="flex-shrink:0"><rect x="1" y="1" width="12" height="12" rx="3" fill="var(--red)"/><path d="M7 3.8v4" stroke="#fff" stroke-width="1.7" stroke-linecap="round"/><circle cx="7" cy="10.1" r=".95" fill="#fff"/></svg>`;
  if (!p || p === 'none')
    return `<svg width="${s}" height="${s}" viewBox="0 0 14 14" aria-hidden="true" style="flex-shrink:0"><path d="M2.5 7h2M6 7h2M9.5 7h2" stroke="var(--text-3)" stroke-width="1.5" stroke-linecap="round"/></svg>`;
  const w = PR[p].w;
  const bar = (x, h, on) => `<rect x="${x}" y="${12 - h}" width="2.6" height="${h}" rx="1" fill="${on ? 'var(--text-2)' : 'var(--border-strong)'}"/>`;
  return `<svg width="${s}" height="${s}" viewBox="0 0 14 14" aria-hidden="true" style="flex-shrink:0">${bar(1.8, 4.5, w >= 1)}${bar(5.7, 7.5, w >= 2)}${bar(9.6, 10.5, w >= 3)}</svg>`;
}
export const stPill = st => `${stIcon(st)}<span>${ST[st].name}</span>`;
export const prPill = p => `${prIcon(p)}<span>${PR[p || 'none'].name}</span>`;
export const lbl = id => {
  const l = labelOf(id) || LB[id];
  return l ? `<span class="lbl" style="--c:${esc(l.c)}"><i></i>${esc(l.name)}</span>` : '';
};
export function formatAgentLabel(agent) {
  if (!agent) return '';
  const s = String(agent).trim();
  const prefixedUuid = /^([a-z0-9_-]+:)([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(s);
  if (prefixedUuid) return `${prefixedUuid[1]}${prefixedUuid[2]}`;
  const bareUuid = /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(s);
  if (bareUuid) return bareUuid[1];
  return s.length > 28 ? s.slice(0, 27) + '…' : s;
}
export const agentBadge = agent =>
  agent
    ? `<span class="badge agent-badge" style="gap:4px;font-family:var(--mono);font-size:10.5px;height:18px;padding:0 6px;max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="Agent: ${esc(agent)}">${ic('bot', 11)}<span class="trunc">${esc(formatAgentLabel(agent))}</span></span>`
    : '';
export const pIcon = (p, cls = '', s = 15) => `<span class="picon ${cls}" style="--c:${pColor(p)}">${ic(p.icon, s)}</span>`;
export const pStatus = s => `<span class="pstatus" style="--c:${PSTAT[s].c}"><i></i>${PSTAT[s].name}</span>`;
export function dueHtml(t, withIcon = true) {
  if (!t.due) return '';
  const n = diffD(parse(t.due), TODAY);
  const cls = isClosedStatus(t.status) ? '' : n < 0 ? 'over' : n <= 1 ? 'soon' : '';
  return `<span class="due ${cls}">${withIcon ? ic('calendar', 12) : ''}${relDate(t.due)}</span>`;
}
export function progBar(v, cls = '') {
  return `<span class="prog ${cls}" role="progressbar" aria-valuenow="${v}" aria-valuemin="0" aria-valuemax="100"><i style="--p:${v / 100}"></i></span>`;
}
export function empty(icon, title, text, btn = '', cls = '', level = 2) {
  return `<div class="empty-state ${cls}"><div class="glyph">${ic(icon, 20)}</div><h${level} class="es-h">${esc(title)}</h${level}><p>${esc(text)}</p>${btn}</div>`;
}
export function hl(text, q) {
  const tokens = String(q || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!tokens.length || !text) return esc(text || '');
  const re = new RegExp(
    [...new Set(tokens)]
      .sort((a, b) => b.length - a.length)
      .map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('|'),
    'gi',
  );
  let out = '';
  let pos = 0;
  for (const m of text.matchAll(re)) {
    out += esc(text.slice(pos, m.index)) + '<mark>' + esc(m[0]) + '</mark>';
    pos = m.index + m[0].length;
  }
  return out + esc(text.slice(pos));
}
export function mentionList() {
  const mention = S.ui.mention;
  if (!mention?.inputId) return '';
  const q = mention.q.toLowerCase();
  const members = D()
    .members.filter(m => m.name.toLowerCase().startsWith(q) || m.name.split(' ')[1]?.toLowerCase().startsWith(q))
    .slice(0, 5);
  if (!members.length) return '';
  return `<div class="pop" data-mention-pop="${esc(mention.inputId)}" style="position:fixed;z-index:95">${members.map(m => `<button class="mi" data-a="pickMention" data-name="${esc(m.name)}">${av(m.id, 'sm', false)}${esc(m.name)}<span class="r">${esc(m.title)}</span></button>`).join('')}</div>`;
}
function escWithMentions(seg) {
  let h = esc(seg);
  D().members.forEach(m => {
    h = h.split('@' + esc(m.name)).join(`<span class="mention">@${esc(m.name)}</span>`);
  });
  return h;
}
export function fmtComment(txt) {
  const s = String(txt ?? '');
  let out = '';
  let i = 0;
  let plainStart = 0;
  while (i < s.length) {
    if (s[i] === 'h' || s[i] === 'H') {
      const url = matchBareUrlAt(s, i);
      if (url) {
        if (i > plainStart) out += escWithMentions(s.slice(plainStart, i));
        out += `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer" class="link">${esc(url)}</a>`;
        i += url.length;
        plainStart = i;
        continue;
      }
    }
    i++;
  }
  if (plainStart < s.length) out += escWithMentions(s.slice(plainStart));
  return out;
}
export const FT = {
  fig: { c: '#8662C9', i: 'pen-tool', n: 'Figma' },
  pdf: { c: '#C4473A', i: 'file-text', n: 'PDF' },
  zip: { c: '#6B7280', i: 'folder-archive', n: 'Archive' },
  img: { c: '#23918A', i: 'image', n: 'Image' },
  sheet: { c: '#3D8E5F', i: 'file-spreadsheet', n: 'Spreadsheet' },
  doc: { c: '#3B82C4', i: 'file-text', n: 'Document' },
  code: { c: '#C48A1E', i: 'file-code', n: 'Code' },
  other: { c: '#6B7280', i: 'file', n: 'File' },
};
export const fileType = fileTypeFromName;
export const fsize = formatByteSize;
const localFileUrls = new Map();
function localAttachmentUrl(f) {
  const id = f?.id;
  if (!id) return '';
  const file = D().files?.find(x => x.id === id)?.file;
  if (!(file instanceof Blob) || typeof URL.createObjectURL !== 'function') return '';
  const cached = localFileUrls.get(id);
  if (cached && cached.file === file) return cached.url;
  if (cached) URL.revokeObjectURL(cached.url);
  const url = URL.createObjectURL(file);
  localFileUrls.set(id, { file, url });
  return url;
}
export function revokeAttachmentUrl(id) {
  const cached = localFileUrls.get(id);
  if (!cached) return;
  URL.revokeObjectURL(cached.url);
  localFileUrls.delete(id);
}
export function resolveAttachmentPreviewUrl(f) {
  if (!f) return '';
  if (f.blobId) return buildAttachmentBlobUrl(f);
  const fileRecord = D().files?.find(x => x.id === f.id);
  if (fileRecord?.blobId) return buildAttachmentBlobUrl(fileRecord);
  const localUrl = localAttachmentUrl(f);
  if (localUrl) return localUrl;
  if (typeof f.url === 'string' && f.url.startsWith('/api/blobs/')) return f.url;
  return '';
}
export function filePrev(f) {
  const t = FT[f.type] || FT.other;
  const blobUrl = resolveAttachmentPreviewUrl(f);
  let art;
  const imgFallbackSvg = `<svg viewBox="0 0 100 60" preserveAspectRatio="none" style="position:absolute;inset:0;width:100%;height:100%"><path d="M0 60 L30 28 L52 46 L70 32 L100 58 L100 60Z" fill="color-mix(in srgb,${t.c} 45%,var(--surface))"/><circle cx="76" cy="16" r="7" fill="color-mix(in srgb,${t.c} 30%,var(--surface))"/></svg>`;
  if (f.type === 'img' && blobUrl)
    art = `<div class="art" style="padding:0;overflow:hidden;background:linear-gradient(135deg,color-mix(in srgb,${t.c} 35%,var(--surface)),color-mix(in srgb,${t.c} 10%,var(--surface)))">${imgFallbackSvg}<img src="${esc(blobUrl)}" alt="${esc(f.name)}" loading="lazy" data-fprev-img style="position:relative;width:100%;height:100%;object-fit:cover;display:block;background:var(--surface-2)"></div>`;
  else if (f.type === 'img')
    art = `<div class="art" style="padding:0;overflow:hidden;background:linear-gradient(135deg,color-mix(in srgb,${t.c} 35%,var(--surface)),color-mix(in srgb,${t.c} 10%,var(--surface)))">${imgFallbackSvg}</div>`;
  else if (f.type === 'sheet') art = `<div class="art" style="display:grid;grid-template-columns:repeat(4,1fr);gap:3px">${'<i></i>'.repeat(20)}</div>`;
  else if (f.type === 'fig')
    art = `<div class="art" style="flex-direction:row;gap:6px"><div style="flex:1;display:flex;flex-direction:column;gap:5px"><i class="h"></i><i></i><i style="width:70%"></i><i style="height:18px;background:color-mix(in srgb,${t.c} 20%,var(--surface))"></i></div><div style="width:34%;border-radius:3px;background:color-mix(in srgb,${t.c} 14%,var(--surface))"></div></div>`;
  else if (f.type === 'zip') art = `<div style="color:${t.c}">${ic('folder-archive', 30)}</div>`;
  else art = `<div class="art"><i class="h"></i><i></i><i></i><i style="width:80%"></i><i></i><i style="width:60%"></i></div>`;
  const ext = (f.name.split('.').pop() || '').slice(0, 4);
  return `<div class="fprev">${art}<span class="ext" style="--c:${t.c}">${esc(ext)}</span></div>`;
}
