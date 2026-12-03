/* Minimal, lossless Markdown <-> HTML codec for the task drawer's rich-text subset:
   blocks: <p>, <h4>, <ul><li>, <ol><li>, <pre><code>
   inline: <b>, <i>, <code>, <a href="https://...">, <br> */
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
      .replace(/<\/(p|h[1-6]|li|div|pre)>/gi, ' ')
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

function inlineToHtml(text, inLink = false) {
  let out = '';
  let i = 0;
  const s = String(text ?? '');
  while (i < s.length) {
    if (s[i] === '`') {
      const end = s.indexOf('`', i + 1);
      if (end > i) {
        out += `<code>${esc(s.slice(i + 1, end))}</code>`;
        i = end + 1;
        continue;
      }
    }
    if (!inLink && s[i] === '[') {
      const m = /^\[([^\]]+)\]\((https?:\/\/[^\s)"']+)\)/.exec(s.slice(i));
      if (m) {
        out += `<a href="${esc(m[2])}">${inlineToHtml(m[1], true)}</a>`;
        i += m[0].length;
        continue;
      }
    }
    if (s.startsWith('**', i)) {
      const end = s.indexOf('**', i + 2);
      if (end > i + 2) {
        out += `<b>${inlineToHtml(s.slice(i + 2, end), inLink)}</b>`;
        i = end + 2;
        continue;
      }
    }
    if (s[i] === '*' && s[i + 1] !== '*' && s[i + 1] !== ' ') {
      const end = s.indexOf('*', i + 1);
      if (end > i + 1) {
        out += `<i>${inlineToHtml(s.slice(i + 1, end), inLink)}</i>`;
        i = end + 1;
        continue;
      }
    }
    if (!inLink && (s[i] === 'h' || s[i] === 'H')) {
      const url = matchBareUrlAt(s, i);
      if (url) {
        out += `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>`;
        i += url.length;
        continue;
      }
    }
    const nextSpecial = s.slice(i + 1).search(inLink ? /[`*]/ : /[`[*]|https?:\/\//i);
    const chunk = nextSpecial === -1 ? s.slice(i) : s.slice(i, i + 1 + nextSpecial);
    out += esc(chunk);
    i += chunk.length;
  }
  return out;
}

const isFence = line => /^```/.test(line);
const matchHeading = line => /^#{1,6}\s+(.+)$/.exec(line);
const matchUl = line => /^\s*[-*]\s+(.+)$/.exec(line);
const matchOl = line => /^\s*\d+\.\s+(.+)$/.exec(line);
const isBlockStart = line => isFence(line) || !!matchHeading(line) || !!matchUl(line) || !!matchOl(line);

export function markdownToHtml(md) {
  const raw = String(md ?? '')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (!raw) return '';
  const lines = raw.split('\n');
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    if (isFence(line)) {
      i++;
      const code = [];
      while (i < lines.length && !isFence(lines[i])) code.push(lines[i++]);
      if (i < lines.length && isFence(lines[i])) i++;
      blocks.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
      continue;
    }
    const h = matchHeading(line);
    if (h) {
      blocks.push(`<h4>${inlineToHtml(h[1].trim())}</h4>`);
      i++;
      continue;
    }
    if (matchUl(line)) {
      const items = [];
      while (i < lines.length) {
        const m = matchUl(lines[i]);
        if (!m) break;
        items.push(`<li>${inlineToHtml(m[1].trim())}</li>`);
        i++;
      }
      blocks.push(`<ul>${items.join('')}</ul>`);
      continue;
    }
    if (matchOl(line)) {
      const items = [];
      while (i < lines.length) {
        const m = matchOl(lines[i]);
        if (!m) break;
        items.push(`<li>${inlineToHtml(m[1].trim())}</li>`);
        i++;
      }
      blocks.push(`<ol>${items.join('')}</ol>`);
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      para.push(inlineToHtml(lines[i]));
      i++;
    }
    blocks.push(`<p>${para.join('<br>')}</p>`);
  }
  return blocks.join('');
}

function inlineHtmlToMd(html) {
  const s = String(html ?? '');
  const openTags = [];
  let md = '';
  let offset = 0;
  // Consume inline code as a single token, so its contents are never parsed as tags.
  const tokens = /<code\b[^>]*>([\s\S]*?)<\/code>|<(\/)?(a|b|strong|i|em|br)(?=[\s/>])([^>]*)>|<[^>]+>/gi;
  for (const match of s.matchAll(tokens)) {
    const [token, code, closing, name, attrs] = match;
    md += unescapeHtml(s.slice(offset, match.index));
    offset = match.index + token.length;
    if (code !== undefined) {
      md += '`' + unescapeHtml(code) + '`';
      continue;
    }
    if (!name) continue;
    const tag = name.toLowerCase();
    if (tag === 'br') {
      if (!closing) md += '\n';
    } else if (!closing) {
      const href = tag === 'a' ? /(?:^|\s)href\s*=\s*["'](https?:\/\/[^"']+)["']/i.exec(attrs)?.[1] : undefined;
      openTags.push({ tag, before: md, href: unescapeHtml(href) });
      md = '';
    } else if (openTags.at(-1)?.tag === tag) {
      const { before, href } = openTags.pop();
      if (tag === 'a') {
        if (href && md !== href) md = `[${md}](${href})`;
      } else {
        const marker = tag === 'b' || tag === 'strong' ? '**' : '*';
        md = `${marker}${md}${marker}`;
      }
      md = before + md;
    }
  }
  md += unescapeHtml(s.slice(offset));
  while (openTags.length) md = openTags.pop().before + md;
  return md;
}

const BLOCK_RE = /<(pre|h[1-6]|ul|ol|p|div)\b[^>]*>([\s\S]*?)<\/\1>/gi;

export function htmlToMarkdown(html) {
  const raw = String(html ?? '').trim();
  if (!raw) return '';
  const blocks = [];
  let lastIdx = 0;
  for (const m of raw.matchAll(BLOCK_RE)) {
    const lead = raw.slice(lastIdx, m.index).trim();
    if (lead) {
      const txt = inlineHtmlToMd(lead).trim();
      if (txt) blocks.push(txt);
    }
    lastIdx = m.index + m[0].length;
    const tag = m[1].toLowerCase();
    const inner = m[2];
    if (tag === 'pre') {
      const codeMatch = /^<code\b[^>]*>([\s\S]*?)<\/code>$/i.exec(inner.trim());
      const body = unescapeHtml((codeMatch ? codeMatch[1] : inner).replace(/<[^>]+>/g, ''));
      blocks.push('```\n' + body + '\n```');
    } else if (tag.startsWith('h')) {
      const txt = inlineHtmlToMd(inner)
        .replace(/\s*\n\s*/g, ' ')
        .trim();
      if (txt) blocks.push(`#### ${txt}`);
    } else if (tag === 'ul' || tag === 'ol') {
      const items = [...inner.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)].map((li, idx) => {
        const txt = inlineHtmlToMd(li[1])
          .replace(/\s*\n\s*/g, ' ')
          .trim();
        return tag === 'ol' ? `${idx + 1}. ${txt}` : `- ${txt}`;
      });
      if (items.length) blocks.push(items.join('\n'));
    } else {
      const txt = inlineHtmlToMd(inner).trim();
      if (txt) blocks.push(txt);
    }
  }
  const tail = raw.slice(lastIdx).trim();
  if (tail) {
    const txt = inlineHtmlToMd(tail).trim();
    if (txt) blocks.push(txt);
  }
  return blocks.join('\n\n');
}
