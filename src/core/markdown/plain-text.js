/* DOM-free plain-text extraction, bare-URL matching, and Markdown code/comment stripping. */
import { toText } from '../dates.js';
import { closesFence, codeSpanAt, fenceLine, isEscapedAt, itemAt, openingFence } from './syntax.js';

const BLOCK_CLOSE_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'div', 'pre', 'blockquote', 'th', 'td']);

/**
 * @param {unknown} s
 * @returns {string}
 */
export function unescapeHtml(s) {
  return toText(s)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&gt;/gi, '>')
    .replace(/&lt;/gi, '<')
    .replace(/&amp;/gi, '&');
}

/**
 * @param {string} raw
 * @param {number} start
 * @returns {number}
 */
function findTagEnd(raw, start) {
  for (let i = start + 1; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '"' || ch === "'") {
      const closeQuote = raw.indexOf(ch, i + 1);
      if (closeQuote < 0) {
        return -1;
      }
      i = closeQuote;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

/**
 * @param {string} inside
 * @param {string} next
 * @returns {boolean | null}
 */
function classifyHtmlTag(inside, next) {
  const tagMatch = /^(\/?)([a-z][a-z0-9-]*)(?=[\s/>]|$)/i.exec(inside);
  if (!tagMatch) {
    return next === '!' || next === '?' ? false : null;
  }
  const isClose = itemAt(tagMatch, 1) === '/';
  const tagName = itemAt(tagMatch, 2).toLowerCase();
  return (!isClose && tagName === 'br') || (isClose && BLOCK_CLOSE_TAGS.has(tagName));
}

/**
 * @param {string} raw
 * @param {number} start
 * @returns {{ replacement: string; nextIndex: number } | null}
 */
function matchHtmlTagAt(raw, start) {
  if (raw.startsWith('<!--', start)) {
    const commentEnd = raw.indexOf('-->', start + 4);
    return { replacement: '', nextIndex: commentEnd >= 0 ? commentEnd + 3 : raw.length };
  }
  const next = raw.charAt(start + 1);
  if (next.length === 0 || !/[a-zA-Z/!?]/.test(next)) {
    return null;
  }
  const end = findTagEnd(raw, start);
  if (end <= start + 1) {
    return null;
  }
  const isBreak = classifyHtmlTag(raw.slice(start + 1, end), next);
  if (isBreak === null) {
    return null;
  }
  return { replacement: isBreak ? ' ' : '', nextIndex: end + 1 };
}

/**
 * @param {unknown} html
 * @returns {string}
 */
export function stripHtml(html) {
  const raw = toText(html);
  if (raw.length === 0) {
    return '';
  }
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const open = raw.indexOf('<', i);
    if (open < 0) {
      out += raw.slice(i);
      break;
    }
    out += raw.slice(i, open);
    const tag = matchHtmlTagAt(raw, open);
    if (tag) {
      out += tag.replacement;
      i = tag.nextIndex;
    } else {
      out += '<';
      i = open + 1;
    }
  }
  return unescapeHtml(out).replace(/\s+/g, ' ').trim();
}

/**
 * @param {string} url
 * @param {string} last
 * @returns {boolean}
 */
function shouldTrimTrailingChar(url, last) {
  if (/[.,;:!?]/.test(last)) {
    return true;
  }
  if (last === ')') {
    const opens = (url.match(/\(/g) ?? []).length;
    const closes = (url.match(/\)/g) ?? []).length;
    return closes > opens;
  }
  if (last === ']') {
    const opens = (url.match(/\[/g) ?? []).length;
    const closes = (url.match(/\]/g) ?? []).length;
    return closes > opens;
  }
  return false;
}

/**
 * @param {unknown} raw
 * @returns {string}
 */
function trimTrailingUrlPunct(raw) {
  let url = toText(raw);
  while (url.length > 0) {
    const last = url.charAt(url.length - 1);
    if (!shouldTrimTrailingChar(url, last)) {
      break;
    }
    url = url.slice(0, -1);
  }
  return /^https?:\/\/.+/i.test(url) ? url : '';
}

/**
 * @param {string} s
 * @param {number} i
 * @returns {string}
 */
export function matchBareUrlAt(s, i) {
  const prev = i > 0 ? s.charAt(i - 1) : '';
  if (prev.length > 0 && /[a-z0-9]/i.test(prev)) {
    return '';
  }
  const m = /^https?:\/\/[^\s<>"']+/i.exec(s.slice(i));
  return m ? trimTrailingUrlPunct(m[0]) : '';
}

/**
 * @param {string} line
 * @returns {string}
 */
function stripInlineCodeSpans(line) {
  let out = '';
  let start = 0;
  for (let i = 0; i < line.length; i++) {
    if (isEscapedAt(line, i)) {
      i++;
    } else if (line[i] === '`') {
      const { bodyEnd, end } = codeSpanAt(line, i);
      if (bodyEnd !== undefined) {
        out += `${line.slice(start, i)} `;
        start = end;
      }
      i = end - 1;
    }
  }
  return out + line.slice(start);
}

/**
 * @param {unknown} markdown
 * @param {{ inline?: boolean }} [options]
 * @returns {string}
 */
export function stripMarkdownCodeAndComments(markdown, { inline = true } = {}) {
  const lines = toText(markdown)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .split(/\r?\n/);
  /** @type {string | null} */
  let fence = null;
  return lines
    .map(line => {
      if (fence !== null) {
        if (closesFence(fenceLine(line), fence)) {
          fence = null;
        }
        return '';
      }
      const nextFence = openingFence(line);
      if (nextFence !== undefined) {
        fence = nextFence;
        return '';
      }
      return inline ? stripInlineCodeSpans(line) : line;
    })
    .join('\n');
}
