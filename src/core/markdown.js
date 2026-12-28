/* DOM-free Markdown and rich-text HTML conversion for tasks and project docs. */
import { esc } from './dates.js';

/**
 * @typedef {{ marker: string; bodyStart?: number; bodyEnd?: number; end: number }} CodeSpanMatch
 * @typedef {{ brackets: Map<number, number>; parens: Map<number, number> }} DelimiterPairs
 * @typedef {{ cells: string[]; alignment: string[] }} TableHeader
 * @typedef {{ tag: string; attrs: Map<string, string>; children: HtmlNode[] }} HtmlElement
 * @typedef {string | HtmlElement} HtmlNode
 */

/**
 * @param {unknown} s
 * @returns {string}
 */
function toText(s) {
  if (typeof s === 'string') {
    return s;
  }
  if (s === null || s === undefined) {
    return '';
  }
  /** @type {unknown} */
  const value = s;
  return String(value);
}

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
 * @param {unknown} html
 * @returns {string}
 */
export function stripHtml(html) {
  const raw = toText(html);
  if (raw.length === 0) {
    return '';
  }
  return unescapeHtml(
    raw
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<\/(p|h[1-6]|li|div|pre|blockquote|th|td)>/gi, ' ')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/\s+/g, ' ')
    .trim();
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
export function trimTrailingUrlPunct(raw) {
  let url = toText(raw);
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (last === undefined || !shouldTrimTrailingChar(url, last)) {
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
  const prev = s[i - 1];
  if (i > 0 && prev !== undefined && /[a-z0-9]/i.test(prev)) {
    return '';
  }
  const m = /^https?:\/\/[^\s<>"']+/i.exec(s.slice(i));
  return m ? trimTrailingUrlPunct(m[0]) : '';
}

/**
 * @param {string} s
 * @param {number} start
 * @returns {CodeSpanMatch}
 */
function codeSpanAt(s, start) {
  const match = /^`+/.exec(s.slice(start));
  const marker = match ? match[0] : '`';
  const bodyStart = start + marker.length;
  for (const run of s.slice(bodyStart).matchAll(/`+/g)) {
    if (run[0].length === marker.length) {
      const bodyEnd = bodyStart + run.index;
      return { marker, bodyStart, bodyEnd, end: bodyEnd + marker.length };
    }
  }
  return { marker, end: bodyStart };
}

const ESCAPABLE = /[!-/:-@[-`{-~]/;
/** @param {string} text */
const unescapeMarkdown = text => text.replace(/\\(.)/g, (escaped, char) => (ESCAPABLE.test(String(char)) ? String(char) : escaped));
const NEXT_SPECIAL_LINK = /[\\`*_~]/g;
const NEXT_SPECIAL_ROOT = /[\\`[*_~]|https?:\/\//gi;

/**
 * @param {string} s
 * @param {number} i
 * @returns {boolean}
 */
function isEscapedAt(s, i) {
  return s[i] === '\\' && ESCAPABLE.test(s[i + 1] ?? '');
}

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
function inlineToHtml(s, inLink = false) {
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
    const re = inLink ? NEXT_SPECIAL_LINK : NEXT_SPECIAL_ROOT;
    re.lastIndex = i + 1;
    const hit = re.exec(s);
    const chunk = hit ? s.slice(i, hit.index) : s.slice(i);
    out += esc(chunk);
    i += chunk.length;
  }
  return out;
}

/** @param {string} line */
const matchFence = line => /^ {0,3}(`{3,}(?!`)(?=[^`]*$)|~{3,})([^\n]*)$/.exec(line);
/**
 * @param {string} line
 * @param {string} marker
 */
const closesFence = (line, marker) => new RegExp(`^ {0,3}${marker[0] ?? ''}{${marker.length},}[ \\t]*$`).test(line);
/** @param {string} line */
const matchHeading = line => /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/.exec(line);
/** @param {string} line */
const matchQuote = line => /^ {0,3}>[ \t]?(.*)$/.exec(line);
/** @param {string} line */
const isRule = line => /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line);
/** @param {string} line */
const matchList = line => /^( *)([-*+]|\d{1,9}[.)])(?:([ \t]+)(.*)|$)/.exec(line);
/** @param {string} value */
const language = value => (/^[a-z0-9_+-]+$/i.test(value) ? value.toLowerCase() : '');
/** @param {string} line */
const fenceLine = line => line.replace(/^(?: {0,3}>[ \t]?)+/, '').trimStart();
/** @param {string} line */
const openingFence = line => {
  const content = fenceLine(line);
  return matchFence(matchList(content)?.[4] ?? content)?.[1];
};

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

/**
 * @param {string} line
 * @returns {{ cells: string[]; hasPipe: boolean }}
 */
function tableCells(line) {
  const cells = [''];
  const s = line.trim();
  const startsWithPipe = s.startsWith('|');
  let endsWithPipe = false;
  for (let i = 0; i < s.length; i++) {
    const lastIdx = cells.length - 1;
    if (isEscapedAt(s, i)) {
      cells[lastIdx] = (cells[lastIdx] ?? '') + s.slice(i, i + 2);
      i++;
    } else if (s[i] === '`') {
      const { end } = codeSpanAt(s, i);
      cells[lastIdx] = (cells[lastIdx] ?? '') + s.slice(i, end).replace(/\\\|/g, '|');
      i = end - 1;
    } else if (s[i] === '|') {
      cells.push('');
      endsWithPipe = i === s.length - 1;
    } else {
      cells[lastIdx] = (cells[lastIdx] ?? '') + (s[i] ?? '');
    }
  }
  if (startsWithPipe) {
    cells.shift();
  }
  if (endsWithPipe) {
    cells.pop();
  }
  return { cells: cells.map(cell => cell.trim()), hasPipe: startsWithPipe || endsWithPipe || cells.length > 1 };
}

/**
 * @param {string} cell
 * @returns {string}
 */
function columnAlignment(cell) {
  if (cell.startsWith(':')) {
    return cell.endsWith(':') ? 'center' : 'left';
  }
  return cell.endsWith(':') ? 'right' : '';
}

/**
 * @param {string[]} lines
 * @param {number} i
 * @returns {TableHeader | null}
 */
function matchTable(lines, i) {
  const current = lines[i];
  const next = lines[i + 1];
  if (current === undefined || next === undefined || !next.includes('-') || !current.includes('|')) {
    return null;
  }
  const header = tableCells(current);
  const separator = tableCells(next).cells;
  if (!header.hasPipe || header.cells.length !== separator.length || separator.length === 0 || !separator.every(cell => /^:?-+:?$/.test(cell))) {
    return null;
  }
  return { cells: header.cells, alignment: separator.map(columnAlignment) };
}

// Matches markdown-it 15.0.3's default preset (`maxNesting: 100`), well under V8's recursion limit.
const MAX_BLOCK_DEPTH = 100;

/**
 * @param {string} line
 * @returns {number}
 */
function leadingSpaces(line) {
  return (/^ */.exec(line)?.[0] ?? '').length;
}

/**
 * @param {string[]} lines
 * @param {number} start
 * @param {number} base
 * @param {RegExpExecArray} marker
 * @param {number} depth
 * @returns {{ html: string; nextIndex: number }}
 */
function renderListItem(lines, start, base, marker, depth) {
  const mBullet = marker[2] ?? '';
  const width = base + mBullet.length + (marker[3]?.length ?? 1);
  let text = marker[4] ?? '';
  const checkbox = /^\[([ xX])\](?:[ \t]+|$)/.exec(text);
  if (checkbox) {
    text = text.slice(checkbox[0].length);
  }
  const continuation = start + 1;
  let i = continuation;
  let indentation = width;
  for (; i < lines.length; i++) {
    const contLine = lines[i] ?? '';
    if (contLine.trim().length === 0) {
      continue;
    }
    const indent = leadingSpaces(contLine);
    if (indent < base + 2) {
      break;
    }
    // Dedent the whole item equally to keep deeper lists and fenced code aligned.
    indentation = Math.min(indentation, indent);
  }
  const content = [text, ...lines.slice(continuation, i).map(l => l.slice(indentation))];
  const body = renderBlocks(content, depth + 1).replace(/^<p>(.*?)<\/p>/, '$1');
  const input = checkbox ? `<input type="checkbox" disabled${checkbox[1] === ' ' ? '' : ' checked'}>${body.length > 0 ? ' ' : ''}` : '';
  return { html: `<li${checkbox ? ' class="task-li"' : ''}>${input}${body}</li>`, nextIndex: i };
}

/**
 * @param {string} line
 * @param {number} base
 * @param {boolean} ordered
 * @returns {RegExpExecArray | null}
 */
function matchListItemAt(line, base, ordered) {
  const marker = matchList(line);
  if (!marker || isRule(line)) {
    return null;
  }
  const mIndent = marker[1] ?? '';
  const mBullet = marker[2] ?? '';
  if (mIndent.length !== base || /^\d/.test(mBullet) !== ordered) {
    return null;
  }
  return marker;
}

/**
 * @param {string[]} lines
 * @param {RegExpExecArray} first
 * @param {number} start
 * @param {number} [depth]
 * @returns {{ html: string; end: number }}
 */
function renderList(lines, first, start, depth = 0) {
  const base = (first[1] ?? '').length;
  const firstBullet = first[2] ?? '';
  const ordered = /^\d/.test(firstBullet);
  const number = ordered ? Number(firstBullet.slice(0, -1)) : 1;
  const tag = ordered ? 'ol' : 'ul';
  /** @type {string[]} */
  const items = [];
  let i = start;
  while (i < lines.length) {
    const marker = matchListItemAt(lines[i] ?? '', base, ordered);
    if (!marker) {
      break;
    }
    const rendered = renderListItem(lines, i, base, marker, depth);
    items.push(rendered.html);
    i = rendered.nextIndex;
  }
  const startAttr = number !== 1 ? ` start="${number}"` : '';
  return { html: `<${tag}${startAttr}>${items.join('')}</${tag}>`, end: i };
}

/**
 * @param {string} line
 * @returns {boolean}
 */
function startsBlock(line) {
  return Boolean(matchFence(line) || matchHeading(line) || matchQuote(line) || isRule(line) || matchList(line));
}

/**
 * @param {string[]} lines
 * @param {number} start
 * @param {RegExpExecArray} fence
 * @returns {{ html: string; nextIndex: number }}
 */
function renderFenceBlock(lines, start, fence) {
  const indent = leadingSpaces(lines[start] ?? '');
  const marker = fence[1] ?? '```';
  const info = (fence[2] ?? '').trim().split(/\s+/, 1)[0] ?? '';
  const lang = language(info);
  let i = start + 1;
  /** @type {string[]} */
  const code = [];
  while (i < lines.length && !closesFence(lines[i] ?? '', marker)) {
    const row = lines[i++] ?? '';
    code.push(row.slice(Math.min(indent, leadingSpaces(row))));
  }
  if (i < lines.length) {
    i++;
  }
  const langAttr = lang.length > 0 ? ` data-lang="${lang}"` : '';
  const clsAttr = lang.length > 0 ? ` class="language-${lang}"` : '';
  return { html: `<pre${langAttr}><code${clsAttr}>${esc(code.join('\n'))}</code></pre>`, nextIndex: i };
}

/**
 * @param {string[]} lines
 * @param {number} start
 * @param {TableHeader} table
 * @returns {{ html: string; nextIndex: number }}
 */
function renderTableBlock(lines, start, table) {
  /**
   * @param {string} tag
   * @param {string[]} cells
   */
  const row = (tag, cells) =>
    `<tr>${table.alignment.map((align, n) => `<${tag}${align.length > 0 ? ` style="text-align:${align}"` : ''}>${inlineToHtml(cells[n] ?? '')}</${tag}>`).join('')}</tr>`;
  const head = row('th', table.cells);
  /** @type {string[]} */
  const body = [];
  let i = start + 2;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (line.trim().length === 0 || startsBlock(line)) {
      break;
    }
    body.push(row('td', tableCells(line).cells));
    i++;
  }
  return { html: `<table><thead>${head}</thead><tbody>${body.join('')}</tbody></table>`, nextIndex: i };
}

/**
 * @param {string[]} lines
 * @param {number} start
 * @param {number} depth
 * @returns {{ html: string; nextIndex: number }}
 */
function renderQuoteBlock(lines, start, depth) {
  /** @type {string[]} */
  const quote = [];
  let i = start;
  while (i < lines.length) {
    const row = matchQuote(lines[i] ?? '');
    if (!row) {
      break;
    }
    quote.push(row[1] ?? '');
    i++;
  }
  return { html: `<blockquote>${renderBlocks(quote, depth + 1)}</blockquote>`, nextIndex: i };
}

/**
 * @param {string[]} lines
 * @param {number} start
 * @returns {{ html: string; nextIndex: number }}
 */
function renderParagraphBlock(lines, start) {
  const para = [inlineToHtml((lines[start] ?? '').trim())];
  let i = start + 1;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (line.trim().length === 0 || startsBlock(line) || matchTable(lines, i)) {
      break;
    }
    para.push(inlineToHtml(line.trim()));
    i++;
  }
  return { html: `<p>${para.join('<br>')}</p>`, nextIndex: i };
}

/**
 * @param {string[]} lines
 * @param {number} [depth]
 * @returns {string}
 */
function renderBlocks(lines, depth = 0) {
  if (depth >= MAX_BLOCK_DEPTH) {
    const flat = lines
      .filter(l => l.trim().length > 0)
      .map(l => inlineToHtml(l.trim()))
      .join('<br>');
    return flat.length > 0 ? `<p>${flat}</p>` : '';
  }
  /** @type {string[]} */
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (line.trim().length === 0) {
      i++;
      continue;
    }
    const fence = matchFence(line);
    if (fence) {
      const rendered = renderFenceBlock(lines, i, fence);
      blocks.push(rendered.html);
      i = rendered.nextIndex;
      continue;
    }
    const h = matchHeading(line);
    if (h) {
      const tag = `h${(h[1] ?? '#').length}`;
      blocks.push(`<${tag}>${inlineToHtml((h[2] ?? '').replace(/(?:^|[ \t]+)#+[ \t]*$/, '').trim())}</${tag}>`);
      i++;
      continue;
    }
    if (isRule(line)) {
      blocks.push('<hr>');
      i++;
      continue;
    }
    if (matchQuote(line)) {
      const rendered = renderQuoteBlock(lines, i, depth);
      blocks.push(rendered.html);
      i = rendered.nextIndex;
      continue;
    }
    const list = matchList(line);
    if (list) {
      const rendered = renderList(lines, list, i, depth);
      blocks.push(rendered.html);
      i = rendered.end;
      continue;
    }
    const table = matchTable(lines, i);
    if (table) {
      const rendered = renderTableBlock(lines, i, table);
      blocks.push(rendered.html);
      i = rendered.nextIndex;
      continue;
    }
    const para = renderParagraphBlock(lines, i);
    blocks.push(para.html);
    i = para.nextIndex;
  }
  return blocks.join('');
}

/**
 * @param {unknown} md
 * @returns {string}
 */
export function markdownToHtml(md) {
  return renderBlocks(toText(md).replace(/\r\n?/g, '\n').split('\n'));
}

const HTML_BLOCK = /^(?:p|h[1-6]|ul|ol|pre|div|blockquote|table|hr)$/;
const VOID_TAGS = new Set(['br', 'hr', 'input', 'img', 'wbr', 'col', 'meta', 'link', 'area', 'base', 'embed', 'param', 'source', 'track']);

/**
 * @param {string} rawAttrs
 * @returns {Map<string, string>}
 */
function parseHtmlAttrs(rawAttrs) {
  /** @type {Map<string, string>} */
  const attrs = new Map();
  for (const attr of rawAttrs.matchAll(/([^\s=/'"]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+)))?/g)) {
    const attrName = attr[1];
    if (attrName !== undefined) {
      attrs.set(attrName.toLowerCase(), unescapeHtml(attr[2] ?? attr[3] ?? attr[4]));
    }
  }
  return attrs;
}

/**
 * @param {string} html
 * @returns {HtmlNode[]}
 */
function htmlNodes(html) {
  /** @type {HtmlElement} */
  const root = { tag: '', attrs: new Map(), children: [] };
  /** @type {HtmlElement[]} */
  const open = [root];
  const tags = /<!--[\s\S]*?-->|<(\/?)([a-z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
  let offset = 0;
  for (const m of html.matchAll(tags)) {
    const parent = open.at(-1);
    if (m.index > offset && parent) {
      parent.children.push(unescapeHtml(html.slice(offset, m.index)));
    }
    offset = m.index + m[0].length;
    const name = m[2] ?? '';
    if (name.length === 0) {
      continue;
    }
    const tag = name.toLowerCase();
    if ((m[1] ?? '').length > 0) {
      const index = open.findLastIndex(node => node.tag === tag);
      if (index > 0) {
        open.length = index;
      }
      continue;
    }
    const rawAttrs = m[3] ?? '';
    /** @type {HtmlElement} */
    const node = { tag, attrs: parseHtmlAttrs(rawAttrs), children: [] };
    parent?.children.push(node);
    if (!VOID_TAGS.has(tag) && !rawAttrs.endsWith('/')) {
      open.push(node);
    }
  }
  const tail = open.at(-1);
  if (offset < html.length && tail) {
    tail.children.push(unescapeHtml(html.slice(offset)));
  }
  return root.children;
}

/**
 * @param {HtmlNode} node
 * @returns {string}
 */
function textOf(node) {
  if (typeof node === 'string') {
    return node;
  }
  return node.tag === 'br' ? '\n' : node.children.map(textOf).join('');
}

/**
 * @param {string} s
 * @param {number} [min]
 * @returns {string}
 */
function backtickDelimiter(s, min = 1) {
  let length = min;
  for (const run of s.matchAll(/`+/g)) {
    length = Math.max(length, run[0].length + 1);
  }
  return '`'.repeat(length);
}

const INLINE_MARKERS = new Map([
  ['b', '**'],
  ['strong', '**'],
  ['i', '*'],
  ['em', '*'],
  ['del', '~~'],
  ['s', '~~'],
  ['strike', '~~'],
]);

/**
 * @param {HtmlElement} node
 * @param {boolean} inTable
 * @returns {string}
 */
function inlineCodeToMd(node, inTable) {
  const body = textOf(node);
  if (body.length === 0) {
    return '';
  }
  const marker = backtickDelimiter(body);
  const needsPad = body.startsWith('`') || body.endsWith('`') || (body.startsWith(' ') && body.endsWith(' ') && body.trim().length > 0);
  const pad = needsPad ? ' ' : '';
  return `${marker}${pad}${inTable ? body.replace(/\|/g, '\\|') : body}${pad}${marker}`;
}

/**
 * @param {HtmlElement} node
 * @param {string} md
 * @param {boolean} inTable
 * @returns {string}
 */
function inlineLinkToMd(node, md, inTable) {
  const href = node.attrs.get('href') ?? '';
  if (!/^https?:\/\/[^\s<>"']+$/i.test(href)) {
    return md;
  }
  const url = inTable ? href.replace(/\|/g, '\\|') : href;
  return textOf(node) === href && node.attrs.has('target') ? url : `[${md}](${url})`;
}

/**
 * @param {HtmlNode} node
 * @param {boolean} [inTable]
 * @returns {string}
 */
function inlineHtmlToMd(node, inTable = false) {
  if (typeof node === 'string') {
    return node.replace(inTable ? /[\\`*_[~|]/g : /[\\`*_[~]/g, '\\$&');
  }
  const { tag, children } = node;
  if (tag === 'br') {
    return inTable ? ' ' : '\n';
  }
  if (tag === 'code') {
    return inlineCodeToMd(node, inTable);
  }
  const md = children.map(child => inlineHtmlToMd(child, inTable)).join('');
  if (md.length === 0) {
    return '';
  }
  if (tag === 'a') {
    return inlineLinkToMd(node, md, inTable);
  }
  const marker = INLINE_MARKERS.get(tag);
  return marker !== undefined ? `${marker}${md}${marker}` : md;
}

/**
 * @param {HtmlNode} node
 * @returns {node is HtmlElement}
 */
function isHtmlElement(node) {
  return typeof node !== 'string';
}

/**
 * @param {HtmlElement} table
 * @returns {string}
 */
function tableToMarkdown(table) {
  /** @type {HtmlElement[]} */
  const rows = table.children.filter(isHtmlElement).flatMap(node => {
    if (node.tag === 'tr') {
      return [node];
    }
    if (['thead', 'tbody', 'tfoot'].includes(node.tag)) {
      return node.children.filter(isHtmlElement).filter(child => child.tag === 'tr');
    }
    return [];
  });
  const firstRow = rows[0];
  if (!firstRow) {
    return '';
  }
  /** @param {HtmlElement} row */
  const cellsOf = row => row.children.filter(isHtmlElement).filter(cell => cell.tag === 'th' || cell.tag === 'td');
  const head = cellsOf(firstRow);
  if (head.length === 0) {
    return '';
  }
  const align = head.map(cell => {
    const side = /text-align\s*:\s*(left|center|right)/i.exec(cell.attrs.get('style') ?? '')?.[1]?.toLowerCase() ?? cell.attrs.get('align');
    if (side === 'left') {
      return ':---';
    }
    if (side === 'right') {
      return '---:';
    }
    return side === 'center' ? ':---:' : '---';
  });
  /** @param {string[]} cells */
  const rowMd = cells => `| ${cells.join(' | ')} |`;
  return [
    rowMd(head.map(cell => inlineHtmlToMd(cell, true).trim())),
    rowMd(align),
    ...rows.slice(1).map(row => rowMd(cellsOf(row).map(cell => inlineHtmlToMd(cell, true).trim()))),
  ].join('\n');
}

/**
 * @param {string} line
 * @returns {string}
 */
function escapeInlineLine(line) {
  if (matchHeading(line) || matchQuote(line) || isRule(line)) {
    return line.replace(/^( {0,3})([#>-])/, '$1\\$2');
  }
  const list = matchList(line);
  if (list) {
    return /^\d/.test(list[2] ?? '') ? line.replace(/^( *\d{1,9})([.)])/, '$1\\$2') : line.replace(/^( *)([-*+])/, '$1\\$2');
  }
  return line;
}

/**
 * @param {string} line
 * @returns {string}
 */
function escapeOutsideCodeSpans(line) {
  let out = '';
  for (let i = 0; i < line.length; i++) {
    if (isEscapedAt(line, i)) {
      out += line.slice(i, i + 2);
      i++;
    } else if (line[i] === '`') {
      const span = codeSpanAt(line, i);
      out += line.slice(i, span.end);
      i = span.end - 1;
    } else if (line[i] === '|') {
      out += '\\|';
    } else {
      out += line[i] ?? '';
    }
  }
  return out;
}

/**
 * @param {string} md
 * @returns {string}
 */
function escapeParagraphLines(md) {
  const lines = md.split('\n').map(escapeInlineLine);
  for (let i = 0; i < lines.length - 1; i++) {
    if (matchTable(lines, i)) {
      lines[i] = escapeOutsideCodeSpans(lines[i] ?? '');
    }
  }
  return lines.join('\n');
}

/**
 * @param {string} tag
 * @param {Map<string, string>} attrs
 * @param {HtmlNode[]} children
 * @returns {string}
 */
function listToMarkdown(tag, attrs, children) {
  const startAttr = attrs.get('start') ?? '';
  let number = /^\d{1,9}$/.test(startAttr) ? Number(startAttr) : 1;
  return children
    .filter(isHtmlElement)
    .filter(li => li.tag === 'li')
    .map(li => {
      const marker = tag === 'ol' ? `${number++}. ` : '- ';
      const checkbox = li.children.filter(isHtmlElement).find(child => child.tag === 'input' && child.attrs.get('type')?.toLowerCase() === 'checkbox');
      let prefix = '';
      if (checkbox) {
        prefix = checkbox.attrs.has('checked') ? '[x] ' : '[ ] ';
      }
      const body = prefix + blocksToMarkdown(li.children, true);
      return marker + body.replace(/\n(?=.)/g, `\n${' '.repeat(marker.length)}`);
    })
    .join('\n');
}

/**
 * @param {HtmlElement} node
 * @returns {string}
 */
function blockElementToMarkdown(node) {
  const { tag, attrs, children } = node;
  if (tag === 'pre') {
    const code = children.filter(isHtmlElement).find(child => child.tag === 'code');
    const dataLang = attrs.get('data-lang');
    const lang = language(dataLang !== undefined && dataLang.length > 0 ? dataLang : (/\blanguage-([\w+-]+)/i.exec(code?.attrs.get('class') ?? '')?.[1] ?? ''));
    const body = textOf(code ?? node);
    const fence = backtickDelimiter(body, 3);
    return `${fence}${lang}\n${body}\n${fence}`;
  }
  if (/^h[1-6]$/.test(tag)) {
    return `${'#'.repeat(Number(tag[1]))} ${inlineHtmlToMd(node)
      .replace(/\s*\n\s*/g, ' ')
      .trim()}`.trimEnd();
  }
  if (tag === 'ul' || tag === 'ol') {
    return listToMarkdown(tag, attrs, children);
  }
  if (tag === 'blockquote') {
    return blocksToMarkdown(children)
      .split('\n')
      .map(line => (line.length > 0 ? `> ${line}` : '>'))
      .join('\n');
  }
  if (tag === 'hr') {
    return '---';
  }
  if (tag === 'table') {
    return tableToMarkdown(node);
  }
  return blocksToMarkdown(children);
}

/**
 * @param {HtmlNode[]} nodes
 * @param {boolean} [inItem]
 * @returns {string}
 */
function blocksToMarkdown(nodes, inItem = false) {
  /** @type {Array<{ md: string; inline: boolean }>} */
  const blocks = [];
  let inline = '';
  const flush = () => {
    if (inline.trim().length > 0) {
      blocks.push({ md: escapeParagraphLines(inline.trim()), inline: true });
    }
    inline = '';
  };
  for (const node of nodes) {
    if (!isHtmlElement(node) || !HTML_BLOCK.test(node.tag)) {
      inline += inlineHtmlToMd(node);
      continue;
    }
    flush();
    const md = blockElementToMarkdown(node);
    if (md.length > 0) {
      blocks.push({ md, inline: false });
    }
  }
  flush();
  return blocks
    .map((block, i) => {
      if (i === 0) {
        return block.md;
      }
      const prev = blocks[i - 1];
      const tight = inItem && prev?.inline === true && i === 1 && !block.inline && /^(?:```|[-*+] |\d+[.)] )/.test(block.md);
      return (tight ? '\n' : '\n\n') + block.md;
    })
    .join('');
}

/**
 * @param {unknown} html
 * @returns {string}
 */
export function htmlToMarkdown(html) {
  return blocksToMarkdown(htmlNodes(toText(html).trim()));
}

/**
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeDescriptionMarkdown(raw) {
  const text = toText(raw);
  const firstTag = /^\s*<([a-z][\w-]*)\b/i.exec(text)?.[1]?.toLowerCase() ?? '';
  return HTML_BLOCK.test(firstTag) && !text.split(/\r?\n/).some(line => openingFence(line) !== undefined) ? htmlToMarkdown(text) : text;
}
