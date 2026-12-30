/* Shared Markdown lexical and block matchers internal to src/core/markdown/. */

/**
 * @typedef {{ marker: string; bodyStart?: number; bodyEnd?: number; end: number }} CodeSpanMatch
 * @typedef {{ cells: string[]; alignment: string[] }} TableHeader
 */

export const ESCAPABLE = /[!-/:-@[-`{-~]/;

/**
 * @param {readonly (string | undefined)[]} list
 * @param {number} index
 * @returns {string}
 */
export function itemAt(list, index) {
  return index >= 0 && index < list.length ? (list[index] ?? '') : '';
}

/**
 * @param {string} s
 * @param {number} i
 * @returns {boolean}
 */
export function isEscapedAt(s, i) {
  return s[i] === '\\' && ESCAPABLE.test(s[i + 1] ?? '');
}

/**
 * @param {string} s
 * @param {number} start
 * @returns {CodeSpanMatch}
 */
export function codeSpanAt(s, start) {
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

/**
 * @param {string} line
 * @returns {RegExpExecArray | null}
 */
export const matchFence = line => /^ {0,3}(`{3,}(?!`)(?=[^`]*$)|~{3,})([^\n]*)$/.exec(line);

/**
 * @param {string} line
 * @param {string} marker
 * @returns {boolean}
 */
export const closesFence = (line, marker) => new RegExp(`^ {0,3}${marker.charAt(0)}{${marker.length},}[ \\t]*$`).test(line);

/**
 * @param {string} line
 * @returns {RegExpExecArray | null}
 */
export const matchHeading = line => /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/.exec(line);

/**
 * @param {string} line
 * @returns {RegExpExecArray | null}
 */
export const matchQuote = line => /^ {0,3}>[ \t]?(.*)$/.exec(line);

/**
 * @param {string} line
 * @returns {boolean}
 */
export const isRule = line => /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line);

/**
 * @param {string} line
 * @returns {RegExpExecArray | null}
 */
export const matchList = line => /^( *)([-*+]|\d{1,9}[.)])(?:([ \t]+)(.*)|$)/.exec(line);

/**
 * @param {string} value
 * @returns {string}
 */
export const language = value => (/^[a-z0-9_+-]+$/i.test(value) ? value.toLowerCase() : '');

/**
 * @param {string} line
 * @returns {string}
 */
export const fenceLine = line => line.replace(/^(?: {0,3}>[ \t]?)+/, '').trimStart();

/**
 * @param {string} line
 * @returns {string | undefined}
 */
export const openingFence = line => {
  const content = fenceLine(line);
  return matchFence(matchList(content)?.[4] ?? content)?.[1];
};

/**
 * @param {string} line
 * @returns {{ cells: string[]; hasPipe: boolean }}
 */
export function tableCells(line) {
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
export function matchTable(lines, i) {
  if (i + 1 >= lines.length) {
    return null;
  }
  const current = itemAt(lines, i);
  const next = itemAt(lines, i + 1);
  if (!next.includes('-') || !current.includes('|')) {
    return null;
  }
  const header = tableCells(current);
  const separator = tableCells(next).cells;
  if (!header.hasPipe || header.cells.length !== separator.length || separator.length === 0 || !separator.every(cell => /^:?-+:?$/.test(cell))) {
    return null;
  }
  return { cells: header.cells, alignment: separator.map(columnAlignment) };
}
