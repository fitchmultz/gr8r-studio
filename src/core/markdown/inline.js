/* DOM-free inline Markdown to HTML conversion. */
import { esc } from '../dates.js';
import { matchBareUrlAt } from './plain-text.js';
import { ESCAPABLE, codeSpanAt, isEscapedAt } from './syntax.js';

/**
 * @typedef {{ brackets: Map<number, number>; parens: Map<number, number> }} DelimiterPairs
 */

/**
 * @param {string} text
 * @returns {string}
 */
const unescapeMarkdown = text => text.replace(/\\(.)/g, (escaped, char) => (ESCAPABLE.test(String(char)) ? String(char) : escaped));

/**
 * @param {string} s
 * @param {number} start
 * @param {number} end
 * @param {number[]} openParens
 * @param {Map<number, number>} parens
 */
function scanCodeSpanParens(s, start, end, openParens, parens) {
  for (let j = start; j < end; j++) {
    if (isEscapedAt(s, j)) {
      j++;
    } else if (s[j] === '(') {
      openParens.push(j);
    } else if (s[j] === ')') {
      const open = openParens.pop();
      if (open !== undefined) {
        parens.set(open, j);
      }
    }
  }
}

/**
 * @param {string} s
 * @returns {DelimiterPairs}
 */
function buildDelimiterPairs(s) {
  /** @type {Map<number, number>} */
  const brackets = new Map();
  /** @type {Map<number, number>} */
  const parens = new Map();
  /** @type {number[]} */
  const openBrackets = [];
  /** @type {number[]} */
  const openParens = [];
  for (let i = 0; i < s.length; i++) {
    if (isEscapedAt(s, i)) {
      i++;
      continue;
    }
    if (s[i] === '`') {
      const span = codeSpanAt(s, i);
      scanCodeSpanParens(s, i, span.end, openParens, parens);
      i = span.end - 1;
      continue;
    }
    if (s[i] === '[') {
      openBrackets.push(i);
    } else if (s[i] === ']') {
      const open = openBrackets.pop();
      if (open !== undefined) {
        brackets.set(open, i);
      }
    } else if (s[i] === '(') {
      openParens.push(i);
    } else if (s[i] === ')') {
      const open = openParens.pop();
      if (open !== undefined) {
        parens.set(open, i);
      }
    }
  }
  return { brackets, parens };
}

/**
 * @param {string} marker
 * @returns {string[]}
 */
function emphasisTags(marker) {
  if (marker[0] === '~') {
    return ['del'];
  }
  if (marker.length === 3) {
    return ['b', 'i'];
  }
  return [marker.length === 2 ? 'b' : 'i'];
}

/**
 * @param {string} s
 * @param {string} marker
 * @param {number} searchStart
 * @returns {number}
 */
function findEmphasisClose(s, marker, searchStart) {
  for (let end = searchStart; end < s.length; end++) {
    if (isEscapedAt(s, end)) {
      end++;
    } else if (s[end] === '`') {
      end = codeSpanAt(s, end).end - 1;
    } else if (s.startsWith(marker, end) && end > searchStart && /\S/.test(s[end - 1] ?? '')) {
      if (marker[0] === '_' && /[\p{L}\p{N}]/u.test(s[end + marker.length] ?? '')) {
        continue;
      }
      if (marker === '*' && s[end + 1] === '*') {
        end++;
        continue;
      }
      return end;
    }
  }
  return -1;
}

/**
 * @param {string} s
 * @param {number} i
 * @param {DelimiterPairs} pairs
 * @returns {{ html: string; nextIndex: number } | null}
 */
function tryInlineLink(s, i, pairs) {
  const labelEnd = pairs.brackets.get(i) ?? -1;
  if (labelEnd < 0 || s[labelEnd + 1] !== '(') {
    return null;
  }
  const urlEnd = pairs.parens.get(labelEnd + 1) ?? -1;
  if (urlEnd < 0) {
    return null;
  }
  const url = unescapeMarkdown(s.slice(labelEnd + 2, urlEnd));
  if (!/^https?:\/\/[^\s<>"']+$/i.test(url)) {
    return null;
  }
  return {
    html: `<a href="${esc(url)}">${inlineToHtml(s.slice(i + 1, labelEnd), true)}</a>`,
    nextIndex: urlEnd + 1,
  };
}

/**
 * @param {string} s
 * @param {number} i
 * @param {boolean} inLink
 * @param {Map<string, number>} noCloserFrom
 * @returns {{ html: string; nextIndex: number } | null}
 */
function tryInlineEmphasis(s, i, inLink, noCloserFrom) {
  const marker = /^(?:\*{1,3}|_{1,3}|~~?)/.exec(s.slice(i))?.[0];
  if (marker === undefined || !/\S/.test(s[i + marker.length] ?? '') || (marker[0] === '_' && /[\p{L}\p{N}]/u.test(s[i - 1] ?? ''))) {
    return null;
  }
  const searchStart = i + marker.length;
  if ((noCloserFrom.get(marker) ?? Infinity) > searchStart) {
    const end = findEmphasisClose(s, marker, searchStart);
    if (end >= 0) {
      const inner = inlineToHtml(s.slice(searchStart, end), inLink);
      const tags = emphasisTags(marker);
      const open = tags.map(tag => `<${tag}>`).join('');
      const close = tags
        .reverse()
        .map(tag => `</${tag}>`)
        .join('');
      return { html: `${open}${inner}${close}`, nextIndex: end + marker.length };
    }
    noCloserFrom.set(marker, searchStart);
  }
  return { html: esc(marker), nextIndex: i + marker.length };
}

/**
 * @param {string} s
 * @param {number} i
 * @returns {{ html: string; nextIndex: number }}
 */
function renderCodeSpan(s, i) {
  const { marker, bodyStart, bodyEnd, end } = codeSpanAt(s, i);
  if (bodyStart !== undefined && bodyEnd !== undefined) {
    let body = s.slice(bodyStart, bodyEnd);
    if (body.startsWith(' ') && body.endsWith(' ') && body.trim().length > 0) {
      body = body.slice(1, -1);
    }
    return { html: `<code>${esc(body)}</code>`, nextIndex: end };
  }
  return { html: marker, nextIndex: end };
}

/**
 * @param {string} s
 * @param {number} i
 * @returns {{ html: string; nextIndex: number } | null}
 */
function tryInlineBareUrl(s, i) {
  if (s[i] !== 'h' && s[i] !== 'H') {
    return null;
  }
  const url = matchBareUrlAt(s, i);
  if (url.length === 0) {
    return null;
  }
  const encoded = esc(unescapeMarkdown(url));
  return {
    html: `<a href="${encoded}" target="_blank" rel="noopener noreferrer">${encoded}</a>`,
    nextIndex: i + url.length,
  };
}

/**
 * @param {string} s
 * @param {boolean} [inLink]
 * @returns {string}
 */
export function inlineToHtml(s, inLink = false) {
  const nextSpecial = inLink ? /[\\`*_~]/g : /[\\`[*_~]|https?:\/\//gi;
  let out = '';
  let i = 0;
  /** @type {Map<string, number>} */
  const noCloserFrom = new Map();
  /** @type {DelimiterPairs | null} */
  let pairs = null;
  while (i < s.length) {
    if (isEscapedAt(s, i)) {
      out += esc(s[i + 1]);
      i += 2;
      continue;
    }
    if (s[i] === '`') {
      const span = renderCodeSpan(s, i);
      out += span.html;
      i = span.nextIndex;
      continue;
    }
    if (!inLink && s[i] === '[') {
      pairs ??= buildDelimiterPairs(s);
      const link = tryInlineLink(s, i, pairs);
      if (link) {
        out += link.html;
        i = link.nextIndex;
        continue;
      }
    }
    const emph = tryInlineEmphasis(s, i, inLink, noCloserFrom);
    if (emph) {
      out += emph.html;
      i = emph.nextIndex;
      continue;
    }
    const bare = inLink ? null : tryInlineBareUrl(s, i);
    if (bare) {
      out += bare.html;
      i = bare.nextIndex;
      continue;
    }
    nextSpecial.lastIndex = i + 1;
    const hit = nextSpecial.exec(s);
    const chunk = hit ? s.slice(i, hit.index) : s.slice(i);
    out += esc(chunk);
    i += chunk.length;
  }
  return out;
}
