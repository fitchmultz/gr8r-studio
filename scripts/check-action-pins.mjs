#!/usr/bin/env node
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LineCounter, isAlias, isMap, isScalar, isSeq, parseDocument } from 'yaml';

const SHA_RE = /^[0-9a-f]{40}$/u;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/u;
const DOCKER_REF_RE = /^docker:\/\/([^@\s]+)@(sha256:[0-9a-f]{64})$/u;
const ACTION_REF_RE = /^([^@\s]+)@([0-9a-f]{40})$/u;
const FROM_LINE_RE = /^\s*FROM\s+(.+)$/iu;
const IMAGE_DIGEST_RE = /^([^@\s]+)@(sha256:[0-9a-f]{64})$/u;

/**
 * @typedef {{
 *   actions: Record<string, string>;
 *   dockerImages: Record<string, string>;
 * }} PinLock
 * @typedef {import('yaml').Document.Parsed} ParsedYamlDocument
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
export function loadLockfile(lockPath, errors) {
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
 * @param {string} imageSpec
 * @param {string} location
 * @param {string} kind
 * @param {PinLock} lock
 * @param {string[]} errors
 * @returns {void}
 */
function validateImageDigest(imageSpec, location, kind, lock, errors) {
  const digestMatch = IMAGE_DIGEST_RE.exec(imageSpec);
  if (digestMatch === null) {
    errors.push(`${location}: ${kind} "${imageSpec}" must be pinned with @sha256:<64 hex>.`);
    return;
  }
  assertLockedValue(lock.dockerImages, digestMatch[1] ?? '', digestMatch[2] ?? '', location, kind, errors);
}

/**
 * @param {ParsedYamlDocument} doc
 * @param {unknown} node
 * @returns {unknown}
 */
export function resolveYamlNode(doc, node) {
  if (!isAlias(node)) {
    return node;
  }

  let alias = node;
  /** @type {Set<import('yaml').Alias> | undefined} */
  let visited;
  for (;;) {
    /** @type {unknown} */
    const target = alias.resolve(doc);
    if (!isAlias(target)) {
      return target;
    }

    visited ??= new Set();
    visited.add(alias);
    if (visited.has(target)) {
      return;
    }
    alias = target;
  }
}

/**
 * @param {LineCounter} lineCounter
 * @param {unknown} node
 * @returns {number}
 */
function lineOfNode(lineCounter, node) {
  if (isRecord(node) && Array.isArray(node['range'])) {
    /** @type {unknown} */
    const start = node['range'][0];
    if (typeof start === 'number') {
      return lineCounter.linePos(start).line;
    }
  }
  return 1;
}

/**
 * @param {ParsedYamlDocument} doc
 * @param {unknown} rawNode
 * @param {string} relPath
 * @param {LineCounter} lineCounter
 * @param {string} kind
 * @param {PinLock} lock
 * @param {string[]} errors
 * @returns {void}
 */
function validateContainerSpec(doc, rawNode, relPath, lineCounter, kind, lock, errors) {
  const node = resolveYamlNode(doc, rawNode);
  const location = `${relPath}:${String(lineOfNode(lineCounter, rawNode))}`;
  if (isScalar(node) && typeof node.value === 'string') {
    validateImageDigest(node.value.trim(), location, kind, lock, errors);
    return;
  }
  if (isMap(node)) {
    const rawImage = node.get('image', true);
    const imageNode = resolveYamlNode(doc, rawImage);
    const imageLocation = rawImage === undefined ? location : `${relPath}:${String(lineOfNode(lineCounter, rawImage))}`;
    if (isScalar(imageNode) && typeof imageNode.value === 'string') {
      validateImageDigest(imageNode.value.trim(), imageLocation, kind, lock, errors);
      return;
    }
    errors.push(`${imageLocation}: ${kind} mapping must contain a pinned string "image".`);
    return;
  }
  errors.push(`${location}: ${kind} must be a pinned image string or mapping with "image".`);
}

/**
 * @param {ParsedYamlDocument} doc
 * @param {unknown} rawUses
 * @param {string} relPath
 * @param {LineCounter} lineCounter
 * @param {PinLock} lock
 * @param {string[]} errors
 * @returns {void}
 */
function validateUsesNode(doc, rawUses, relPath, lineCounter, lock, errors) {
  const usesNode = resolveYamlNode(doc, rawUses);
  const location = `${relPath}:${String(lineOfNode(lineCounter, rawUses))}`;
  if (!isScalar(usesNode) || typeof usesNode.value !== 'string') {
    errors.push(`${location}: "uses" must be a string scalar.`);
    return;
  }
  validateUsesRef(usesNode.value.trim(), location, lock, errors);
}

/**
 * @param {ParsedYamlDocument} doc
 * @param {unknown} rawServices
 * @param {string} relPath
 * @param {LineCounter} lineCounter
 * @param {PinLock} lock
 * @param {string[]} errors
 * @returns {void}
 */
function checkJobServices(doc, rawServices, relPath, lineCounter, lock, errors) {
  const services = resolveYamlNode(doc, rawServices);
  if (!isMap(services)) {
    errors.push(`${relPath}:${String(lineOfNode(lineCounter, rawServices))}: "services" must be a YAML mapping.`);
    return;
  }
  for (const servicePair of services.items) {
    validateContainerSpec(doc, servicePair.value, relPath, lineCounter, 'service image', lock, errors);
  }
}

/**
 * @param {ParsedYamlDocument} doc
 * @param {unknown} rawSteps
 * @param {string} relPath
 * @param {LineCounter} lineCounter
 * @param {PinLock} lock
 * @param {string[]} errors
 * @returns {void}
 */
function checkJobSteps(doc, rawSteps, relPath, lineCounter, lock, errors) {
  const steps = resolveYamlNode(doc, rawSteps);
  if (!isSeq(steps)) {
    errors.push(`${relPath}:${String(lineOfNode(lineCounter, rawSteps))}: "steps" must be a YAML sequence.`);
    return;
  }
  for (const rawStep of steps.items) {
    const step = resolveYamlNode(doc, rawStep);
    if (!isMap(step)) {
      errors.push(`${relPath}:${String(lineOfNode(lineCounter, rawStep))}: step entry must be a YAML mapping.`);
      continue;
    }
    const stepUses = step.get('uses', true);
    if (stepUses !== undefined) {
      validateUsesNode(doc, stepUses, relPath, lineCounter, lock, errors);
    }
  }
}

/**
 * @param {ParsedYamlDocument} doc
 * @param {import('yaml').YAMLMap<unknown, unknown>} jobMap
 * @param {string} relPath
 * @param {LineCounter} lineCounter
 * @param {PinLock} lock
 * @param {string[]} errors
 * @returns {void}
 */
function checkJobMap(doc, jobMap, relPath, lineCounter, lock, errors) {
  const jobUses = jobMap.get('uses', true);
  if (jobUses !== undefined) {
    validateUsesNode(doc, jobUses, relPath, lineCounter, lock, errors);
  }

  const containerNode = jobMap.get('container', true);
  if (containerNode !== undefined) {
    validateContainerSpec(doc, containerNode, relPath, lineCounter, 'container image', lock, errors);
  }

  const rawServices = jobMap.get('services', true);
  if (rawServices !== undefined) {
    checkJobServices(doc, rawServices, relPath, lineCounter, lock, errors);
  }

  const rawSteps = jobMap.get('steps', true);
  if (rawSteps !== undefined) {
    checkJobSteps(doc, rawSteps, relPath, lineCounter, lock, errors);
  }
}

/**
 * @param {string} content
 * @param {string} relPath
 * @param {PinLock} lock
 * @param {string[]} errors
 * @returns {void}
 */
export function checkWorkflowContent(content, relPath, lock, errors) {
  const lineCounter = new LineCounter();
  const doc = parseDocument(content, { lineCounter });

  if (doc.errors.length > 0) {
    for (const err of doc.errors) {
      const line = err.linePos?.[0]?.line ?? 1;
      errors.push(`${relPath}:${String(line)}: YAML parse error: ${err.message}`);
    }
    return;
  }

  const root = resolveYamlNode(doc, doc.contents);
  if (!isMap(root)) {
    errors.push(`${relPath}:1: workflow root must be a YAML mapping.`);
    return;
  }

  const rawJobs = root.get('jobs', true);
  const jobs = resolveYamlNode(doc, rawJobs);
  if (!isMap(jobs)) {
    errors.push(`${relPath}:1: workflow must define a "jobs" mapping.`);
    return;
  }

  for (const jobPair of jobs.items) {
    const jobMap = resolveYamlNode(doc, jobPair.value);
    if (!isMap(jobMap)) {
      errors.push(`${relPath}:${String(lineOfNode(lineCounter, jobPair.value ?? jobPair.key))}: job entry must be a YAML mapping.`);
      continue;
    }
    checkJobMap(doc, jobMap, relPath, lineCounter, lock, errors);
  }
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
    const content = readFileSync(path.join(workflowsDir, name), 'utf8');
    checkWorkflowContent(content, relPath, lock, errors);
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
 * @param {string} content
 * @param {PinLock} lock
 * @param {string[]} errors
 * @returns {void}
 */
export function checkDockerfileContent(content, lock, errors) {
  const lines = content.split(/\r?\n/u);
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
    validateImageDigest(imageSpec, location, 'FROM image', lock, errors);
  }

  if (fromCount === 0) {
    errors.push('Dockerfile: no FROM instructions found.');
  }
}

/**
 * @param {string} repoRoot
 * @param {PinLock} lock
 * @param {string[]} errors
 * @returns {void}
 */
function checkDockerfile(repoRoot, lock, errors) {
  const dockerfilePath = path.join(repoRoot, 'Dockerfile');
  checkDockerfileContent(readFileSync(dockerfilePath, 'utf8'), lock, errors);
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

if (import.meta.main) {
  process.exitCode = main();
}
