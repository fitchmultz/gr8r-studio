/* DOM-free rich-text HTML to Markdown conversion and description normalization. */
import { toText } from '../dates.js';
import { unescapeHtml } from './plain-text.js';
import { codeSpanAt, isEscapedAt, isRule, itemAt, language, matchHeading, matchList, matchQuote, matchTable, openingFence } from './syntax.js';

/**
 * @typedef {{ tag: string; attrs: Map<string, string>; children: HtmlNode[] }} HtmlElement
 * @typedef {string | HtmlElement} HtmlNode
 */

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
    const attrName = itemAt(attr, 1);
    if (attrName.length > 0) {
      const doubleQuoted = itemAt(attr, 2);
      const singleQuoted = itemAt(attr, 3);
      let rawValue = itemAt(attr, 4);
      if (doubleQuoted.length > 0) {
        rawValue = doubleQuoted;
      } else if (singleQuoted.length > 0) {
        rawValue = singleQuoted;
      }
      attrs.set(attrName.toLowerCase(), unescapeHtml(rawValue));
    }
  }
  return attrs;
}

/**
 * @param {HtmlElement[]} stack
 * @param {string} tag
 * @returns {number}
 */
function findLastTagIndex(stack, tag) {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i]?.tag === tag) {
      return i;
    }
  }
  return -1;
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
    const name = itemAt(m, 2);
    if (name.length === 0) {
      continue;
    }
    const tag = name.toLowerCase();
    if (itemAt(m, 1).length > 0) {
      const index = findLastTagIndex(open, tag);
      if (index > 0) {
        open.length = index;
      }
      continue;
    }
    const rawAttrs = itemAt(m, 3);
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
  const firstRow = rows.at(0);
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
    return /^\d/.test(itemAt(list, 2)) ? line.replace(/^( *\d{1,9})([.)])/, '$1\\$2') : line.replace(/^( *)([-*+])/, '$1\\$2');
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
      const prev = blocks.at(i - 1);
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
