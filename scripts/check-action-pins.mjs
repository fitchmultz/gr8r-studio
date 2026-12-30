#!/usr/bin/env node
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA_RE = /^[0-9a-f]{40}$/u;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/u;
const USES_LINE_RE = /^\s*(?:-\s*)?uses:\s*(.+)$/u;
const DOCKER_REF_RE = /^docker:\/\/([^@\s]+)@(sha256:[0-9a-f]{64})$/u;
const ACTION_REF_RE = /^([^@\s]+)@([0-9a-f]{40})$/u;
const FROM_LINE_RE = /^\s*FROM\s+(.+)$/iu;
const IMAGE_DIGEST_RE = /^([^@\s]+)@(sha256:[0-9a-f]{64})$/u;

/**
 * @typedef {{
 *   actions: Record<string, string>;
 *   dockerImages: Record<string, string>;
 * }} PinLock
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} raw
 * @param {string} label
 * @param {RegExp} pattern
 * @param {string[]} errors
 * @returns {Record<string, string>}
 */
function parseStringMap(raw, label, pattern, errors) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!isRecord(raw)) {
    errors.push(`actions.lock.json: "${label}" must be an object.`);
    return out;
  }
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val !== 'string' || !pattern.test(val)) {
      errors.push(`actions.lock.json: ${label}["${key}"] must match ${pattern.source}.`);
      continue;
    }
    out[key] = val;
  }
  return out;
}

/**
 * @param {string} lockPath
 * @param {string[]} errors
 * @returns {PinLock | null}
 */
function loadLockfile(lockPath, errors) {
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    errors.push(`Failed to read ${lockPath}: ${detail}`);
    return null;
  }
  if (!isRecord(parsed)) {
    errors.push('actions.lock.json: root must be a JSON object.');
    return null;
  }
  const actions = parseStringMap(parsed['actions'], 'actions', SHA_RE, errors);
  const dockerImages = parseStringMap(parsed['dockerImages'], 'dockerImages', DIGEST_RE, errors);
  return { actions, dockerImages };
}

/**
 * @param {string} rawValue
 * @returns {string}
 */
function parseYamlScalar(rawValue) {
  const trimmed = rawValue.trim();
  if (trimmed.startsWith('"')) {
    const endQuote = trimmed.indexOf('"', 1);
    return endQuote > 0 ? trimmed.slice(1, endQuote).trim() : trimmed;
  }
  if (trimmed.startsWith("'")) {
    const endQuote = trimmed.indexOf("'", 1);
    return endQuote > 0 ? trimmed.slice(1, endQuote).trim() : trimmed;
  }
  const commentIdx = trimmed.indexOf('#');
  const withoutComment = commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed;
  return withoutComment.trim();
}

/**
 * @param {Record<string, string>} map
 * @param {string} key
 * @param {string} actual
 * @param {string} location
 * @param {string} kind
 * @param {string[]} errors
 * @returns {void}
 */
function assertLockedValue(map, key, actual, location, kind, errors) {
  const locked = Object.hasOwn(map, key) ? map[key] : undefined;
  if (locked === undefined) {
    errors.push(`${location}: ${kind} "${key}" is missing from actions.lock.json.`);
  } else if (locked !== actual) {
    errors.push(`${location}: ${kind} "${key}" pin ${actual} does not match actions.lock.json (${locked}).`);
  }
}

/**
 * @param {string} ref
 * @param {string} location
 * @param {PinLock} lock
 * @param {string[]} errors
 * @returns {void}
 */
function validateUsesRef(ref, location, lock, errors) {
  if (ref.startsWith('./') || ref.startsWith('../')) {
    return;
  }
  if (ref.startsWith('docker://')) {
    const match = DOCKER_REF_RE.exec(ref);
    if (match === null) {
      errors.push(`${location}: docker:// action "${ref}" must be pinned with @sha256:<64 hex>.`);
      return;
    }
    assertLockedValue(lock.dockerImages, match[1] ?? '', match[2] ?? '', location, 'docker image', errors);
    return;
  }

  const match = ACTION_REF_RE.exec(ref);
  if (match === null) {
    errors.push(`${location}: action "${ref}" must be pinned to a 40-char lowercase commit SHA.`);
    return;
  }
  assertLockedValue(lock.actions, match[1] ?? '', match[2] ?? '', location, 'action', errors);
}

/**
 * @param {string} repoRoot
 * @param {PinLock} lock
 * @param {string[]} errors
 * @returns {void}
 */
function checkWorkflows(repoRoot, lock, errors) {
  const workflowsDir = path.join(repoRoot, '.github', 'workflows');
  const entries = readdirSync(workflowsDir).filter(name => name.endsWith('.yml') || name.endsWith('.yaml'));
  if (entries.length === 0) {
    errors.push('.github/workflows: no workflow files found.');
    return;
  }
  for (const name of entries) {
    const relPath = path.join('.github', 'workflows', name);
    const lines = readFileSync(path.join(workflowsDir, name), 'utf8').split(/\r?\n/u);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      if (/^\s*#/u.test(line)) {
        continue;
      }
      const match = USES_LINE_RE.exec(line);
      if (match === null) {
        continue;
      }
      const ref = parseYamlScalar(match[1] ?? '');
      validateUsesRef(ref, `${relPath}:${String(i + 1)}`, lock, errors);
    }
  }
}

/**
 * @param {string} argsText
 * @returns {{ imageSpec: string; alias: string | undefined }}
 */
function parseFromClause(argsText) {
  const tokens = argsText.trim().split(/\s+/u);
  let idx = 0;
  while (idx < tokens.length && (tokens[idx] ?? '').startsWith('--')) {
    idx += 1;
  }
  const imageSpec = tokens[idx] ?? '';
  const asToken = tokens[idx + 1];
  const rawAlias = tokens[idx + 2];
  const alias = asToken !== undefined && asToken.toUpperCase() === 'AS' && rawAlias !== undefined && rawAlias.length > 0 ? rawAlias.toLowerCase() : undefined;
  return { imageSpec, alias };
}

/**
 * @param {string} repoRoot
 * @param {PinLock} lock
 * @param {string[]} errors
 * @returns {void}
 */
function checkDockerfile(repoRoot, lock, errors) {
  const dockerfilePath = path.join(repoRoot, 'Dockerfile');
  const lines = readFileSync(dockerfilePath, 'utf8').split(/\r?\n/u);
  /** @type {Set<string>} */
  const stages = new Set();
  let fromCount = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const match = FROM_LINE_RE.exec(lines[i] ?? '');
    if (match === null) {
      continue;
    }
    fromCount += 1;
    const { imageSpec, alias } = parseFromClause(match[1] ?? '');
    const lowerSpec = imageSpec.toLowerCase();
    const isInternalStage = imageSpec === '' || lowerSpec === 'scratch' || stages.has(lowerSpec);
    if (alias !== undefined) {
      stages.add(alias);
    }
    if (isInternalStage) {
      continue;
    }
    const location = `Dockerfile:${String(i + 1)}`;
    const digestMatch = IMAGE_DIGEST_RE.exec(imageSpec);
    if (digestMatch === null) {
      errors.push(`${location}: FROM image "${imageSpec}" must be pinned with @sha256:<64 hex>.`);
      continue;
    }
    assertLockedValue(lock.dockerImages, digestMatch[1] ?? '', digestMatch[2] ?? '', location, 'FROM image', errors);
  }

  if (fromCount === 0) {
    errors.push('Dockerfile: no FROM instructions found.');
  }
}

/**
 * @returns {number}
 */
function main() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const lockPath = path.join(repoRoot, 'actions.lock.json');
  /** @type {string[]} */
  const errors = [];

  const lock = loadLockfile(lockPath, errors);
  if (lock !== null) {
    checkWorkflows(repoRoot, lock, errors);
    checkDockerfile(repoRoot, lock, errors);
  }

  if (errors.length > 0) {
    for (const message of errors) {
      process.stderr.write(`${message}\n`);
    }
    return 1;
  }
  return 0;
}

process.exitCode = main();
