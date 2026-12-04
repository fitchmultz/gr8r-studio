/* DOM-free Markdown and rich-text HTML conversion for tasks and project docs. */
import { esc } from './dates.js';

export function unescapeHtml(s) {
  return String(s ?? '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&gt;/gi, '>')
    .replace(/&lt;/gi, '<')
    .replace(/&amp;/gi, '&');
}

export function stripHtml(html) {
  if (!html) return '';
  return unescapeHtml(
    String(html)
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<\/(p|h[1-6]|li|div|pre|blockquote|th|td)>/gi, ' ')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

export function trimTrailingUrlPunct(raw) {
  let url = String(raw ?? '');
  while (url.length) {
    const last = url[url.length - 1];
    if (/[.,;:!?]/.test(last)) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const opens = (url.match(/\(/g) || []).length;
      const closes = (url.match(/\)/g) || []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    if (last === ']') {
      const opens = (url.match(/\[/g) || []).length;
      const closes = (url.match(/\]/g) || []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return /^https?:\/\/.+/i.test(url) ? url : '';
}

export function matchBareUrlAt(s, i) {
  if (i > 0 && /[a-z0-9]/i.test(s[i - 1])) return '';
  const m = /^https?:\/\/[^\s<>"']+/i.exec(s.slice(i));
  return m ? trimTrailingUrlPunct(m[0]) : '';
}

function codeSpanAt(s, start) {
  const marker = /^`+/.exec(s.slice(start))[0];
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
const unescapeMarkdown = text => text.replace(/\\(.)/g, (escaped, char) => (ESCAPABLE.test(char) ? char : escaped));
const NEXT_SPECIAL_LINK = /[\\`*_~]/g;
const NEXT_SPECIAL_ROOT = /[\\`[*_~]|https?:\/\//gi;

function buildDelimiterPairs(s) {
  const brackets = new Map();
  const parens = new Map();
  const openBrackets = [];
  const openParens = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && ESCAPABLE.test(s[i + 1] || '')) {
      i++;
      continue;
    }
    if (s[i] === '`') {
      const span = codeSpanAt(s, i);
      for (let j = i; j < span.end; j++) {
        if (s[j] === '\\' && ESCAPABLE.test(s[j + 1] || '')) j++;
        else if (s[j] === '(') openParens.push(j);
        else if (s[j] === ')' && openParens.length) parens.set(openParens.pop(), j);
      }
      i = span.end - 1;
      continue;
    }
    if (s[i] === '[') openBrackets.push(i);
    else if (s[i] === ']' && openBrackets.length) brackets.set(openBrackets.pop(), i);
    else if (s[i] === '(') openParens.push(i);
    else if (s[i] === ')' && openParens.length) parens.set(openParens.pop(), i);
  }
  return { brackets, parens };
}

function inlineToHtml(s, inLink = false) {
  let out = '';
  let i = 0;
  const noCloserFrom = new Map();
  let pairs = null;
  while (i < s.length) {
    if (s[i] === '\\' && ESCAPABLE.test(s[i + 1] || '')) {
      out += esc(s[i + 1]);
      i += 2;
      continue;
    }
    if (s[i] === '`') {
      const { marker, bodyStart, bodyEnd, end } = codeSpanAt(s, i);
      if (bodyEnd !== undefined) {
        let body = s.slice(bodyStart, bodyEnd);
        if (body.startsWith(' ') && body.endsWith(' ') && body.trim()) body = body.slice(1, -1);
        out += `<code>${esc(body)}</code>`;
      } else {
        out += marker;
      }
      i = end;
      continue;
    }
    if (!inLink && s[i] === '[') {
      if (!pairs) pairs = buildDelimiterPairs(s);
      const labelEnd = pairs.brackets.get(i) ?? -1;
      if (labelEnd >= 0 && s[labelEnd + 1] === '(') {
        const urlEnd = pairs.parens.get(labelEnd + 1) ?? -1;
        const url = urlEnd >= 0 ? unescapeMarkdown(s.slice(labelEnd + 2, urlEnd)) : '';
        if (urlEnd >= 0 && /^https?:\/\/[^\s<>"']+$/i.test(url)) {
          out += `<a href="${esc(url)}">${inlineToHtml(s.slice(i + 1, labelEnd), true)}</a>`;
          i = urlEnd + 1;
          continue;
        }
      }
    }
    const marker = /^(?:\*{1,3}|_{1,3}|~~?)/.exec(s.slice(i))?.[0];
    if (marker && /\S/.test(s[i + marker.length] || '') && !(marker[0] === '_' && /[\p{L}\p{N}]/u.test(s[i - 1] || ''))) {
      let matched = false;
      const searchStart = i + marker.length;
      if ((noCloserFrom.get(marker) ?? Infinity) > searchStart) {
        for (let end = searchStart; end < s.length; end++) {
          if (s[end] === '\\' && ESCAPABLE.test(s[end + 1] || '')) end++;
          else if (s[end] === '`') end = codeSpanAt(s, end).end - 1;
          else if (s.startsWith(marker, end) && end > searchStart && /\S/.test(s[end - 1])) {
            if (marker[0] === '_' && /[\p{L}\p{N}]/u.test(s[end + marker.length] || '')) continue;
            if (marker === '*' && s[end + 1] === '*') {
              end++;
              continue;
            }
            const inner = inlineToHtml(s.slice(searchStart, end), inLink);
            const tags = marker[0] === '~' ? ['del'] : marker.length === 3 ? ['b', 'i'] : [marker.length === 2 ? 'b' : 'i'];
            out +=
              tags.map(tag => `<${tag}>`).join('') +
              inner +
              tags
                .reverse()
                .map(tag => `</${tag}>`)
                .join('');
            i = end + marker.length;
            matched = true;
            break;
          }
        }
        if (!matched) noCloserFrom.set(marker, searchStart);
      }
      if (matched) continue;
      out += esc(marker);
      i += marker.length;
      continue;
    }
    if (!inLink && (s[i] === 'h' || s[i] === 'H')) {
      const url = matchBareUrlAt(s, i);
      if (url) {
        const encoded = esc(unescapeMarkdown(url));
        out += `<a href="${encoded}" target="_blank" rel="noopener noreferrer">${encoded}</a>`;
        i += url.length;
        continue;
      }
    }
    const re = inLink ? NEXT_SPECIAL_LINK : NEXT_SPECIAL_ROOT;
    re.lastIndex = i + 1;
    const hit = re.exec(s);
    const chunk = !hit ? s.slice(i) : s.slice(i, hit.index);
    out += esc(chunk);
    i += chunk.length;
  }
  return out;
}

const matchFence = line => /^ {0,3}(`{3,}(?!`)(?=[^`]*$)|~{3,})([^\n]*)$/.exec(line);
const closesFence = (line, marker) => new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \\t]*$`).test(line);
const matchHeading = line => /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/.exec(line);
const matchQuote = line => /^ {0,3}>[ \t]?(.*)$/.exec(line);
const isRule = line => /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line);
const matchList = line => /^( *)([-*+]|\d{1,9}[.)])(?:([ \t]+)(.*)|$)/.exec(line);
const language = value => (/^[a-z0-9_+-]+$/i.test(value) ? value.toLowerCase() : '');
const fenceLine = line => line.replace(/^(?: {0,3}>[ \t]?)+/, '').trimStart();
const openingFence = line => {
  const content = fenceLine(line);
  return matchFence(matchList(content)?.[4] ?? content)?.[1];
};

export function stripMarkdownCodeAndComments(markdown, { inline = true } = {}) {
  const lines = String(markdown ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .split(/\r?\n/);
  let fence;
  return lines
    .map(line => {
      if (fence) {
        if (closesFence(fenceLine(line), fence)) fence = null;
        return '';
      }
      fence = openingFence(line);
      if (fence) return '';
      if (!inline) return line;
      let out = '';
      let start = 0;
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '\\' && ESCAPABLE.test(line[i + 1] || '')) i++;
        else if (line[i] === '`') {
          const { bodyEnd, end } = codeSpanAt(line, i);
          if (bodyEnd !== undefined) {
            out += line.slice(start, i) + ' ';
            start = end;
          }
          i = end - 1;
        }
      }
      return out + line.slice(start);
    })
    .join('\n');
}

function tableCells(line) {
  const cells = [''];
  const s = line.trim();
  const startsWithPipe = s.startsWith('|');
  let endsWithPipe = false;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && ESCAPABLE.test(s[i + 1] || '')) {
      cells[cells.length - 1] += s.slice(i, i + 2);
      i++;
    } else if (s[i] === '`') {
      const { end } = codeSpanAt(s, i);
      cells[cells.length - 1] += s.slice(i, end).replace(/\\\|/g, '|');
      i = end - 1;
    } else if (s[i] === '|') {
      cells.push('');
      endsWithPipe = i === s.length - 1;
    } else {
      cells[cells.length - 1] += s[i];
    }
  }
  if (startsWithPipe) cells.shift();
  if (endsWithPipe) cells.pop();
  return { cells: cells.map(cell => cell.trim()), hasPipe: startsWithPipe || endsWithPipe || cells.length > 1 };
}

function matchTable(lines, i) {
  if (!lines[i + 1]?.includes('-') || !lines[i].includes('|')) return null;
  const header = tableCells(lines[i]);
  const separator = tableCells(lines[i + 1]).cells;
  if (!header.hasPipe || header.cells.length !== separator.length || !separator.length || !separator.every(cell => /^:?-+:?$/.test(cell))) return null;
  const alignment = separator.map(cell => (cell.startsWith(':') ? (cell.endsWith(':') ? 'center' : 'left') : cell.endsWith(':') ? 'right' : ''));
  return { cells: header.cells, alignment };
}

// Matches markdown-it 15.0.3's default preset (`maxNesting: 100`), well under V8's recursion limit.
const MAX_BLOCK_DEPTH = 100;

function renderList(lines, first, start, depth = 0) {
  const base = first[1].length;
  const ordered = /^\d/.test(first[2]);
  const number = ordered ? Number(first[2].slice(0, -1)) : 1;
  const tag = ordered ? 'ol' : 'ul';
  const items = [];
  let i = start;
  while (i < lines.length) {
    const marker = matchList(lines[i]);
    if (!marker || marker[1].length !== base || /^\d/.test(marker[2]) !== ordered || isRule(lines[i])) break;
    const width = base + marker[2].length + (marker[3]?.length || 1);
    let text = marker[4] || '';
    const checkbox = /^\[([ xX])\](?:[ \t]+|$)/.exec(text);
    if (checkbox) text = text.slice(checkbox[0].length);
    const continuation = ++i;
    let indentation = width;
    for (; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      const indent = /^ */.exec(lines[i])[0].length;
      if (indent < base + 2) break;
      // Dedent the whole item equally to keep deeper lists and fenced code aligned.
      indentation = Math.min(indentation, indent);
    }
    const content = [text, ...lines.slice(continuation, i).map(line => line.slice(indentation))];
    const body = renderBlocks(content, depth + 1).replace(/^<p>(.*?)<\/p>/, '$1');
    const input = checkbox ? `<input type="checkbox" disabled${checkbox[1] === ' ' ? '' : ' checked'}>${body ? ' ' : ''}` : '';
    items.push(`<li${checkbox ? ' class="task-li"' : ''}>${input}${body}</li>`);
  }
  return { html: `<${tag}${number !== 1 ? ` start="${number}"` : ''}>${items.join('')}</${tag}>`, end: i };
}

function startsBlock(line) {
  return Boolean(matchFence(line) || matchHeading(line) || matchQuote(line) || isRule(line) || matchList(line));
}

function renderBlocks(lines, depth = 0) {
  if (depth >= MAX_BLOCK_DEPTH) {
    const flat = lines
      .filter(l => l.trim())
      .map(l => inlineToHtml(l.trim()))
      .join('<br>');
    return flat ? `<p>${flat}</p>` : '';
  }
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = matchFence(line);
    if (fence) {
      const indent = /^ */.exec(line)[0].length;
      const lang = language(fence[2].trim().split(/\s+/, 1)[0]);
      i++;
      const code = [];
      while (i < lines.length && !closesFence(lines[i], fence[1])) {
        const row = lines[i++];
        code.push(row.slice(Math.min(indent, /^ */.exec(row)[0].length)));
      }
      if (i < lines.length) i++;
      blocks.push(`<pre${lang ? ` data-lang="${lang}"` : ''}><code${lang ? ` class="language-${lang}"` : ''}>${esc(code.join('\n'))}</code></pre>`);
      continue;
    }
    const h = matchHeading(line);
    if (h) {
      const tag = `h${h[1].length}`;
      blocks.push(`<${tag}>${inlineToHtml((h[2] || '').replace(/(?:^|[ \t]+)#+[ \t]*$/, '').trim())}</${tag}>`);
      i++;
      continue;
    }
    if (isRule(line)) {
      blocks.push('<hr>');
      i++;
      continue;
    }
    if (matchQuote(line)) {
      const quote = [];
      while (i < lines.length) {
        const row = matchQuote(lines[i]);
        if (!row) break;
        quote.push(row[1]);
        i++;
      }
      blocks.push(`<blockquote>${renderBlocks(quote, depth + 1)}</blockquote>`);
      continue;
    }
    const list = matchList(line);
    if (list) {
      const { html, end } = renderList(lines, list, i, depth);
      blocks.push(html);
      i = end;
      continue;
    }
    const table = matchTable(lines, i);
    if (table) {
      const row = (tag, cells) =>
        `<tr>${table.alignment.map((align, n) => `<${tag}${align ? ` style="text-align:${align}"` : ''}>${inlineToHtml(cells[n] || '')}</${tag}>`).join('')}</tr>`;
      const head = row('th', table.cells);
      const body = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && !startsBlock(lines[i])) body.push(row('td', tableCells(lines[i++]).cells));
      blocks.push(`<table><thead>${head}</thead><tbody>${body.join('')}</tbody></table>`);
      continue;
    }
    const para = [inlineToHtml(line.trim())];
    i++;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines[i]) && !matchTable(lines, i)) {
      para.push(inlineToHtml(lines[i++].trim()));
    }
    blocks.push(`<p>${para.join('<br>')}</p>`);
  }
  return blocks.join('');
}

export function markdownToHtml(md) {
  return renderBlocks(
    String(md ?? '')
      .replace(/\r\n?/g, '\n')
      .split('\n'),
  );
}

const HTML_BLOCK = /^(?:p|h[1-6]|ul|ol|pre|div|blockquote|table|hr)$/;
const VOID_TAGS = new Set(['br', 'hr', 'input', 'img', 'wbr', 'col', 'meta', 'link', 'area', 'base', 'embed', 'param', 'source', 'track']);

function htmlNodes(html) {
  const root = { children: [] };
  const open = [root];
  const tags = /<!--[\s\S]*?-->|<(\/?)([a-z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
  let offset = 0;
  for (const m of html.matchAll(tags)) {
    const [token, closing, name, attrs] = m;
    if (m.index > offset) open.at(-1).children.push(unescapeHtml(html.slice(offset, m.index)));
    offset = m.index + token.length;
    if (!name) continue;
    const tag = name.toLowerCase();
    if (closing) {
      const index = open.findLastIndex(node => node.tag === tag);
      if (index > 0) open.length = index;
    } else {
      const node = { tag, attrs: new Map(), children: [] };
      for (const attr of attrs.matchAll(/([^\s=/'"]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+)))?/g)) {
        node.attrs.set(attr[1].toLowerCase(), unescapeHtml(attr[2] ?? attr[3] ?? attr[4]));
      }
      open.at(-1).children.push(node);
      if (!VOID_TAGS.has(tag) && !attrs.endsWith('/')) open.push(node);
    }
  }
  if (offset < html.length) open.at(-1).children.push(unescapeHtml(html.slice(offset)));
  return root.children;
}

function textOf(node) {
  if (typeof node === 'string') return node;
  return node.tag === 'br' ? '\n' : node.children.map(textOf).join('');
}

function backtickDelimiter(s, min = 1) {
  let length = min;
  for (const run of s.matchAll(/`+/g)) length = Math.max(length, run[0].length + 1);
  return '`'.repeat(length);
}

function inlineHtmlToMd(node, inTable = false) {
  if (typeof node === 'string') return node.replace(inTable ? /[\\`*_[~|]/g : /[\\`*_[~]/g, '\\$&');
  const { tag, children, attrs } = node;
  if (tag === 'br') return inTable ? ' ' : '\n';
  if (tag === 'code') {
    const body = textOf(node);
    if (!body) return '';
    const marker = backtickDelimiter(body);
    const pad = body.startsWith('`') || body.endsWith('`') || (body.startsWith(' ') && body.endsWith(' ') && body.trim()) ? ' ' : '';
    return `${marker}${pad}${inTable ? body.replace(/\|/g, '\\|') : body}${pad}${marker}`;
  }
  const md = children.map(child => inlineHtmlToMd(child, inTable)).join('');
  if (!md) return '';
  if (tag === 'a') {
    const href = attrs.get('href');
    if (!/^https?:\/\/[^\s<>"']+$/i.test(href || '')) return md;
    const url = inTable ? href.replace(/\|/g, '\\|') : href;
    return textOf(node) === href && attrs.has('target') ? url : `[${md}](${url})`;
  }
  const marker = { b: '**', strong: '**', i: '*', em: '*', del: '~~', s: '~~', strike: '~~' }[tag];
  return typeof marker === 'string' ? `${marker}${md}${marker}` : md;
}

function tableToMarkdown(table) {
  const rows = table.children.flatMap(node => {
    if (node.tag === 'tr') return [node];
    if (['thead', 'tbody', 'tfoot'].includes(node.tag)) return node.children.filter(child => child.tag === 'tr');
    return [];
  });
  if (!rows.length) return '';
  const cellsOf = row => row.children.filter(cell => cell.tag === 'th' || cell.tag === 'td');
  const head = cellsOf(rows[0]);
  if (!head.length) return '';
  const align = head.map(cell => {
    const side = /text-align\s*:\s*(left|center|right)/i.exec(cell.attrs.get('style'))?.[1]?.toLowerCase() ?? cell.attrs.get('align');
    if (side === 'left') return ':---';
    if (side === 'right') return '---:';
    return side === 'center' ? ':---:' : '---';
  });
  const rowMd = cells => `| ${cells.join(' | ')} |`;
  return [
    rowMd(head.map(cell => inlineHtmlToMd(cell, true).trim())),
    rowMd(align),
    ...rows.slice(1).map(row => rowMd(cellsOf(row).map(cell => inlineHtmlToMd(cell, true).trim()))),
  ].join('\n');
}

function escapeInlineLine(line) {
  if (matchHeading(line) || matchQuote(line) || isRule(line)) {
    return line.replace(/^( {0,3})([#>-])/, '$1\\$2');
  }
  const list = matchList(line);
  if (list) {
    return /^\d/.test(list[2]) ? line.replace(/^( *\d{1,9})([.)])/, '$1\\$2') : line.replace(/^( *)([-*+])/, '$1\\$2');
  }
  return line;
}

function escapeOutsideCodeSpans(line) {
  let out = '';
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\' && ESCAPABLE.test(line[i + 1] || '')) {
      out += line.slice(i, i + 2);
      i++;
    } else if (line[i] === '`') {
      const span = codeSpanAt(line, i);
      out += line.slice(i, span.end);
      i = span.end - 1;
    } else if (line[i] === '|') {
      out += '\\|';
    } else {
      out += line[i];
    }
  }
  return out;
}

function escapeParagraphLines(md) {
  const lines = md.split('\n').map(escapeInlineLine);
  for (let i = 0; i < lines.length - 1; i++) {
    if (matchTable(lines, i)) lines[i] = escapeOutsideCodeSpans(lines[i]);
  }
  return lines.join('\n');
}

function blocksToMarkdown(nodes, inItem = false) {
  const blocks = [];
  let inline = '';
  const flush = () => {
    if (inline.trim()) blocks.push({ md: escapeParagraphLines(inline.trim()), inline: true });
    inline = '';
  };
  for (const node of nodes) {
    if (!HTML_BLOCK.test(node.tag || '')) {
      inline += inlineHtmlToMd(node);
      continue;
    }
    flush();
    const { tag, attrs, children } = node;
    let md;
    if (tag === 'pre') {
      const code = children.find(child => child.tag === 'code');
      const lang = language(attrs.get('data-lang') || /\blanguage-([\w+-]+)/i.exec(code?.attrs.get('class'))?.[1] || '');
      const body = textOf(code || node);
      const fence = backtickDelimiter(body, 3);
      md = `${fence}${lang}\n${body}\n${fence}`;
    } else if (/^h[1-6]$/.test(tag)) {
      md = `${'#'.repeat(Number(tag[1]))} ${inlineHtmlToMd(node)
        .replace(/\s*\n\s*/g, ' ')
        .trim()}`.trimEnd();
    } else if (tag === 'ul' || tag === 'ol') {
      let number = /^\d{1,9}$/.test(attrs.get('start')) ? Number(attrs.get('start')) : 1;
      md = children
        .filter(li => li.tag === 'li')
        .map(li => {
          const marker = tag === 'ol' ? `${number++}. ` : '- ';
          const checkbox = li.children.find(child => child.tag === 'input' && child.attrs.get('type')?.toLowerCase() === 'checkbox');
          const body = (checkbox ? (checkbox.attrs.has('checked') ? '[x] ' : '[ ] ') : '') + blocksToMarkdown(li.children, true);
          return marker + body.replace(/\n(?=.)/g, '\n' + ' '.repeat(marker.length));
        })
        .join('\n');
    } else if (tag === 'blockquote') {
      md = blocksToMarkdown(children)
        .split('\n')
        .map(line => (line ? `> ${line}` : '>'))
        .join('\n');
    } else if (tag === 'hr') {
      md = '---';
    } else if (tag === 'table') {
      md = tableToMarkdown(node);
    } else {
      md = blocksToMarkdown(children);
    }
    if (md) blocks.push({ md, inline: false });
  }
  flush();
  return blocks
    .map(({ md }, i) => {
      if (i === 0) return md;
      return (inItem && blocks[i - 1].inline && i === 1 && !blocks[i].inline && /^(?:```|[-*+] |\d+[.)] )/.test(md) ? '\n' : '\n\n') + md;
    })
    .join('');
}

export function htmlToMarkdown(html) {
  return blocksToMarkdown(htmlNodes(String(html ?? '').trim()));
}

export function normalizeDescriptionMarkdown(raw) {
  const text = String(raw ?? '');
  const firstTag = /^\s*<([a-z][\w-]*)\b/i.exec(text)?.[1]?.toLowerCase();
  return HTML_BLOCK.test(firstTag || '') && !text.split(/\r?\n/).some(openingFence) ? htmlToMarkdown(text) : text;
}
