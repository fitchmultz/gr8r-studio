/* DOM-free block Markdown to rich-text HTML conversion. */
import { esc, toText } from '../dates.js';
import { inlineToHtml } from './inline.js';
import { closesFence, isRule, itemAt, language, matchFence, matchHeading, matchList, matchQuote, matchTable, tableCells } from './syntax.js';

/**
 * @import { TableHeader } from './syntax.js'
 */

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
  const mBullet = itemAt(marker, 2);
  const gap = itemAt(marker, 3);
  const width = base + mBullet.length + (gap.length > 0 ? gap.length : 1);
  let text = itemAt(marker, 4);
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
  const mIndent = itemAt(marker, 1);
  const mBullet = itemAt(marker, 2);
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
  const base = itemAt(first, 1).length;
  const firstBullet = itemAt(first, 2);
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
  const rawMarker = itemAt(fence, 1);
  const marker = rawMarker.length > 0 ? rawMarker : '```';
  const info = itemAt(fence, 2).trim().split(/\s+/, 1)[0] ?? '';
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
    quote.push(itemAt(row, 1));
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
      const hashes = itemAt(h, 1);
      const tag = `h${hashes.length > 0 ? hashes.length : 1}`;
      blocks.push(
        `<${tag}>${inlineToHtml(
          itemAt(h, 2)
            .replace(/(?:^|[ \t]+)#+[ \t]*$/, '')
            .trim(),
        )}</${tag}>`,
      );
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
