import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

/**
 * @typedef {1 | 2 | 3 | 4 | 5 | 6} CellId
 * @typedef {Record<string, unknown>} PlainRecord
 * @typedef {(...args: unknown[]) => unknown} DynamicFn
 * @typedef {new (...args: unknown[]) => unknown} DynamicCtor
 * @typedef {{
 *   readonly name: string;
 *   readonly passed: boolean;
 *   readonly durationMs: number;
 *   readonly detail?: string | undefined;
 * }} CellCheckResult
 * @typedef {{
 *   readonly cell: CellId;
 *   readonly label: string;
 *   readonly passed: boolean;
 *   readonly durationMs: number;
 *   readonly graph: Readonly<Record<string, string>>;
 *   readonly checks: readonly CellCheckResult[];
 *   readonly error?: string | undefined;
 * }} CellReport
 * @typedef {{ readonly status: number | null; readonly stdout: string; readonly stderr: string }} ProcessOutput
 * @typedef {{ readonly baseRoot: string; readonly isFitch: boolean; readonly commit: string | null }} CodingAgentHostInfo
 * @typedef {{ readonly durableRoot: string; readonly expectedAncestor: string }} DurableHostPaths
 * @typedef {{ readonly roamRoot: string; readonly roamCli: string; readonly expectedAncestor: string }} RoamHostPaths
 * @typedef {{ readonly method: string; readonly url: string; readonly statusCode: number }} RecordedHttpRequest
 * @typedef {{
 *   readonly url: string;
 *   readonly token: string;
 *   readonly port: number;
 *   readonly dataFile: string;
 *   readonly dir: string;
 *   readonly requests: readonly RecordedHttpRequest[];
 *   readonly api: (method: string, apiPath: string, body?: unknown) => Promise<PlainRecord>;
 *   readonly close: () => Promise<void>;
 * }} EphemeralGr8rServer
 */

/** @type {(actual: unknown, expected: unknown, message?: string | Error) => void} */
const strictEqual = assert.strictEqual;

/** @type {readonly CellId[]} */
const ALL_CELLS = [1, 2, 3, 4, 5, 6];
const HOME_DIR = homedir();
export const DEFAULT_HOSTS_DIR = process.env['GR8R_COMPAT_HOSTS_DIR'] ?? '/Volumes/Scratch/pi-subagents-6cell-hosts';
export const DEFAULT_VANILLA_DIR =
  process.env['GR8R_COMPAT_VANILLA_DIR'] ?? join(HOME_DIR, '.local/share/pi-vanilla/lib/node_modules/@earendil-works/pi-coding-agent');
export const DEFAULT_FITCH_DIR =
  process.env['GR8R_COMPAT_FITCH_DIR'] ?? join(HOME_DIR, '.local/share/npm-global/lib/node_modules/@earendil-works/pi-coding-agent');

const STRIPPED_ENV_KEYS = new Set([
  'NODE_OPTIONS',
  'ANTHROPIC_AUTH_TOKEN',
  'HF_TOKEN',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
]);

/**
 * @param {unknown} value
 * @returns {value is PlainRecord}
 */
export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is DynamicFn}
 */
export function isCallable(value) {
  return typeof value === 'function';
}

/**
 * @param {unknown} error
 * @returns {string}
 */
export function errorMessage(error) {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {PlainRecord}
 */
export function assertRecord(value, label) {
  assert.ok(isRecord(value), `${label}: expected object, got ${typeof value}`);
  return value;
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
export function assertString(value, label) {
  assert.ok(typeof value === 'string', `${label}: expected string, got ${typeof value}`);
  return value;
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {number}
 */
function assertNumber(value, label) {
  assert.ok(typeof value === 'number', `${label}: expected number, got ${typeof value}`);
  return value;
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {boolean}
 */
export function assertBoolean(value, label) {
  assert.ok(typeof value === 'boolean', `${label}: expected boolean, got ${typeof value}`);
  return value;
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {readonly unknown[]}
 */
export function assertArray(value, label) {
  assert.ok(Array.isArray(value), `${label}: expected array`);
  return value;
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {DynamicFn}
 */
export function assertFunction(value, label) {
  assert.ok(isCallable(value), `${label}: expected function, got ${typeof value}`);
  return value;
}

/**
 * @param {unknown} value
 * @returns {value is DynamicCtor}
 */
function isConstructor(value) {
  return typeof value === 'function';
}

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {DynamicCtor}
 */
export function assertConstructor(value, label) {
  assert.ok(isConstructor(value), `${label}: expected constructor, got ${typeof value}`);
  return value;
}

/**
 * @param {unknown} obj
 * @param {string} key
 * @returns {unknown}
 */
export function getProp(obj, key) {
  if (!isRecord(obj)) {
    return;
  }
  return obj[key];
}

/**
 * @param {unknown} obj
 * @param {string} method
 * @param {...unknown} args
 * @returns {unknown}
 */
export function callMethod(obj, method, ...args) {
  const target = assertRecord(obj, method);
  const fn = assertFunction(target[method], method);
  return fn.call(target, ...args);
}

/**
 * @param {unknown} obj
 * @param {string} method
 * @param {...unknown} args
 * @returns {Promise<unknown>}
 */
export async function callAsyncMethod(obj, method, ...args) {
  return await Promise.resolve(callMethod(obj, method, ...args));
}

/**
 * @template T
 * @param {Readonly<Record<string, string | undefined>>} overrides
 * @param {() => Promise<T> | T} fn
 * @returns {Promise<T>}
 */
export async function withEnv(overrides, fn) {
  /** @type {Array<readonly [string, string | undefined]>} */
  const previous = [];
  for (const [key, value] of Object.entries(overrides)) {
    previous.push([key, process.env[key]]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return await fn();
  } finally {
    for (let i = previous.length - 1; i >= 0; i -= 1) {
      const entry = previous[i];
      if (entry === undefined) {
        continue;
      }
      const [key, value] = entry;
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

/**
 * @param {string} filePath
 * @returns {Promise<PlainRecord>}
 */
export async function importDynamicModule(filePath) {
  const real = realpathSync(filePath);
  /** @type {unknown} */
  const loaded = await import(pathToFileURL(real).href);
  return assertRecord(loaded, `module ${real}`);
}

/**
 * @param {string} prefix
 * @returns {string}
 */
export function createShortTempDir(prefix) {
  const overrideBase = process.env['GR8R_COMPAT_TMP_ROOT'];
  let base;
  if (overrideBase !== undefined && overrideBase !== '') {
    mkdirSync(overrideBase, { recursive: true });
    base = overrideBase;
  } else if (process.platform === 'darwin' && existsSync('/Volumes/Scratch')) {
    base = '/Volumes/Scratch';
  } else if (process.platform === 'android' || process.platform === 'win32') {
    base = tmpdir();
  } else {
    base = '/tmp';
  }
  const created = mkdtempSync(join(base, prefix));
  try {
    return realpathSync(created);
  } catch (error) {
    removeTempDir(created);
    throw error;
  }
}

/**
 * @param {string | undefined} dir
 * @returns {void}
 */
export function removeTempDir(dir) {
  if (dir === undefined || !existsSync(dir)) {
    return;
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}

/**
 * @returns {NodeJS.ProcessEnv}
 */
export function cleanHostEnv() {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (STRIPPED_ENV_KEYS.has(key) || key.startsWith('PI_') || key.startsWith('GR8R_') || key.endsWith('_API_KEY')) {
      delete env[key];
    }
  }
  env['NO_PROXY'] = '127.0.0.1,localhost';
  env['no_proxy'] = '127.0.0.1,localhost';
  return env;
}

/**
 * @param {string} candidate
 * @param {string} ancestor
 * @returns {boolean}
 */
function isPathUnder(candidate, ancestor) {
  const realCandidate = realpathSync(candidate);
  const realAncestor = realpathSync(ancestor);
  const rel = relative(realAncestor, realCandidate);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'));
}

/**
 * @param {string} candidate
 * @param {string} ancestor
 * @param {string} label
 * @returns {string}
 */
function assertPathUnder(candidate, ancestor, label) {
  const realCandidate = realpathSync(candidate);
  const realAncestor = realpathSync(ancestor);
  assert.ok(isPathUnder(realCandidate, realAncestor), `${label}: expected ${realCandidate} inside ${realAncestor}`);
  return realCandidate;
}

/**
 * @param {string} packageName
 * @param {string} anchorFile
 * @returns {string}
 */
export function resolvePackageDir(packageName, anchorFile) {
  const manifest = findPackageJSON(packageName, pathToFileURL(anchorFile).href);
  assert.ok(manifest !== undefined, `Failed to resolve ${packageName} from anchor ${anchorFile}`);
  return realpathSync(dirname(manifest));
}

/**
 * @param {string} packageDir
 * @returns {string}
 */
export function readPackageVersion(packageDir) {
  /** @type {unknown} */
  const parsed = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  const manifest = assertRecord(parsed, `${packageDir}/package.json`);
  return assertString(manifest['version'], `${packageDir}/package.json version`);
}

/**
 * @param {string} rootDir
 * @returns {ReadonlyMap<string, string>}
 */
function discoverWorkspacePackages(rootDir) {
  /** @type {Map<string, string>} */
  const workspaces = new Map();
  for (const subdir of ['packages', 'apps']) {
    const parent = join(rootDir, subdir);
    if (!existsSync(parent)) {
      continue;
    }
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const pkgDir = join(parent, entry.name);
      const pkgJsonPath = join(pkgDir, 'package.json');
      if (!existsSync(pkgJsonPath)) {
        continue;
      }
      /** @type {unknown} */
      const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
      if (isRecord(parsed) && typeof parsed['name'] === 'string') {
        workspaces.set(parsed['name'], realpathSync(pkgDir));
      }
    }
  }
  return workspaces;
}

/**
 * @param {string} packageDir
 * @returns {readonly { readonly name: string; readonly version: string; readonly required: boolean }[]}
 */
function readScopedDependencies(packageDir) {
  /** @type {unknown} */
  const raw = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  const manifest = assertRecord(raw, `${packageDir}/package.json`);
  /** @type {Map<string, { readonly name: string; readonly version: string; readonly required: boolean }>} */
  const seen = new Map();
  /** @type {readonly (readonly [string, boolean])[]} */
  const sections = [
    ['dependencies', true],
    ['optionalDependencies', false],
    ['peerDependencies', false],
  ];
  for (const [sectionName, required] of sections) {
    const section = manifest[sectionName];
    if (!isRecord(section)) {
      continue;
    }
    for (const [name, version] of Object.entries(section)) {
      if (!name.startsWith('@earendil-works/') || typeof version !== 'string') {
        continue;
      }
      const existing = seen.get(name);
      if (existing === undefined || (required && !existing.required)) {
        seen.set(name, { name, version, required });
      }
    }
  }
  return [...seen.values()];
}

/**
 * @param {string} name
 * @param {string} dir
 * @param {string | undefined} expectedWorkspaceDir
 * @param {string} expectedVersion
 * @param {string | undefined} depVersion
 * @returns {string}
 */
function assertPackageVersionAndWorkspace(name, dir, expectedWorkspaceDir, expectedVersion, depVersion) {
  if (expectedWorkspaceDir !== undefined) {
    strictEqual(dir, expectedWorkspaceDir, `Fitch workspace ${name} must resolve to ${expectedWorkspaceDir}, got ${dir}`);
  }
  const version = readPackageVersion(dir);
  if (expectedWorkspaceDir !== undefined || depVersion === expectedVersion) {
    strictEqual(version, expectedVersion, `${name}: expected version ${expectedVersion}, got ${version}`);
  } else if (depVersion !== undefined && /^\d+\.\d+\.\d+$/.test(depVersion)) {
    strictEqual(version, depVersion, `${name}: expected pinned version ${depVersion}, got ${version}`);
  }
  return version;
}

/**
 * @param {string} anchorFile
 * @param {string} expectedAncestor
 * @param {readonly string[]} packageNames
 * @param {string} [expectedVersion]
 * @param {string} [fitchForkRoot]
 * @returns {Record<string, string>}
 */
export function verifyPackageGraph(anchorFile, expectedAncestor, packageNames, expectedVersion = '1.12.0', fitchForkRoot) {
  const fitchWorkspaces = fitchForkRoot === undefined ? undefined : discoverWorkspacePackages(fitchForkRoot);
  /** @type {Record<string, string>} */
  const resolved = {};
  const queue = packageNames.map(name => ({
    name,
    fromAnchor: anchorFile,
    expectedDepVersion: /** @type {string | undefined} */ (expectedVersion),
    required: true,
  }));
  /** @type {Set<string>} */
  const visitedAnchors = new Set();

  while (queue.length > 0) {
    const next = queue.shift();
    if (next === undefined) {
      break;
    }
    let resolvedDir;
    try {
      resolvedDir = resolvePackageDir(next.name, next.fromAnchor);
    } catch (error) {
      if (!next.required) {
        continue;
      }
      throw error;
    }
    const dir = realpathSync(resolvedDir);
    assertPathUnder(dir, expectedAncestor, `${next.name} (from ${next.fromAnchor})`);
    const version = assertPackageVersionAndWorkspace(next.name, dir, fitchWorkspaces?.get(next.name), expectedVersion, next.expectedDepVersion);
    resolved[next.name] = `${version}@${dir}`;
    const pkgAnchor = join(dir, 'package.json');
    if (!visitedAnchors.has(pkgAnchor)) {
      visitedAnchors.add(pkgAnchor);
      for (const dep of readScopedDependencies(dir)) {
        queue.push({ name: dep.name, fromAnchor: pkgAnchor, expectedDepVersion: dep.version, required: dep.required });
      }
    }
  }
  return resolved;
}

/**
 * @param {() => boolean | Promise<boolean>} check
 * @param {string} description
 * @param {number} [timeoutMs]
 * @param {number} [intervalMs]
 * @returns {Promise<void>}
 */
export async function pollUntil(check, description, timeoutMs = 30_000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await delay(intervalMs);
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for: ${description}`);
}

/**
 * @param {string} command
 * @param {readonly string[]} args
 * @param {{ readonly cwd?: string | undefined; readonly env?: NodeJS.ProcessEnv | undefined; readonly timeoutMs?: number | undefined }} [options]
 * @returns {ProcessOutput}
 */
export function runCommandSync(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 120_000,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/**
 * @param {number} pid
 * @param {NodeJS.Signals} signal
 * @param {((sig: NodeJS.Signals) => void) | undefined} fallback
 * @returns {boolean}
 */
function signalProcessGroup(pid, signal, fallback) {
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return true;
    } catch {
      // Fall back to direct PID termination if the process group already exited.
    }
  }
  if (fallback !== undefined) {
    fallback(signal);
    return true;
  }
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Send SIGTERM first, then escalate to SIGKILL after `graceMs` if the target has not exited.
 * Returns a cancel function to clear the escalation timer once the child exits cleanly.
 *
 * @param {number} pid
 * @param {(signal: NodeJS.Signals) => void} [fallback]
 * @param {number} [graceMs]
 * @returns {(() => void) | undefined}
 */
export function killProcessGroup(pid, fallback, graceMs = 1500) {
  if (!signalProcessGroup(pid, 'SIGTERM', fallback)) {
    return;
  }
  const escalation = setTimeout(() => {
    signalProcessGroup(pid, 'SIGKILL', fallback);
  }, graceMs);
  escalation.unref();
  return () => {
    clearTimeout(escalation);
  };
}

/**
 * @param {readonly string[]} args
 * @param {{
 *   readonly cwd: string;
 *   readonly env: NodeJS.ProcessEnv;
 *   readonly timeoutMs?: number | undefined;
 *   readonly inheritStderr?: boolean | undefined;
 *   readonly activePids?: Set<number> | undefined;
 * }} options
 * @returns {Promise<ProcessOutput>}
 */
export async function runNodeChild(args, options) {
  const useProcessGroup = process.platform !== 'win32';
  const child = spawn(process.execPath, args, {
    cwd: options.cwd,
    env: options.env,
    detached: useProcessGroup,
    stdio: ['ignore', 'pipe', options.inheritStderr === true ? 'inherit' : 'pipe'],
  });
  const childPid = child.pid;
  if (childPid !== undefined) {
    options.activePids?.add(childPid);
  }
  let stdout = '';
  let stderr = '';
  if (child.stdout !== null) {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (/** @type {string} */ chunk) => {
      stdout += chunk;
    });
  }
  if (child.stderr !== null) {
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (/** @type {string} */ chunk) => {
      stderr += chunk;
    });
  }
  const timeoutMs = options.timeoutMs ?? 240_000;
  /** @type {(() => void) | undefined} */
  let cancelEscalation;
  const timer = setTimeout(() => {
    if (childPid !== undefined) {
      cancelEscalation = killProcessGroup(childPid, signal => {
        child.kill(signal);
      });
    } else {
      child.kill('SIGTERM');
      const fallbackKill = setTimeout(() => {
        child.kill('SIGKILL');
      }, 1500);
      fallbackKill.unref();
      cancelEscalation = () => {
        clearTimeout(fallbackKill);
      };
    }
  }, timeoutMs);
  try {
    await once(child, 'close');
    return { status: child.exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
    if (cancelEscalation !== undefined) {
      cancelEscalation();
    }
    if (childPid !== undefined) {
      options.activePids?.delete(childPid);
    }
  }
}

/**
 * @param {string} stdout
 * @returns {{ readonly isFitch: boolean; readonly commit: string | null }}
 */
function parseBuildInfoPayload(stdout) {
  try {
    /** @type {unknown} */
    const parsed = JSON.parse(stdout);
    if (isRecord(parsed) && isRecord(parsed['package']) && parsed['package']['name'] === '@earendil-works/pi-coding-agent' && 'fork' in parsed) {
      const fork = parsed['fork'];
      const commit = isRecord(fork) && typeof fork['commit'] === 'string' && fork['commit'] !== '' ? fork['commit'] : null;
      return { isFitch: true, commit };
    }
  } catch {
    // Official Pi does not emit Fitch Pi's JSON --build-info payload.
  }
  return { isFitch: false, commit: null };
}

/**
 * @param {string} hostRoot
 * @returns {{ readonly cli: string; readonly isFitch: boolean; readonly commit: string | null; readonly hasForkChangelog: boolean }}
 */
export function probeCodingAgentBuildInfo(hostRoot) {
  const realRoot = realpathSync(hostRoot);
  /** @type {unknown} */
  const parsed = JSON.parse(readFileSync(join(realRoot, 'package.json'), 'utf8'));
  const manifest = assertRecord(parsed, `${realRoot}/package.json`);
  const bin = assertRecord(manifest['bin'], `${realRoot}/package.json#bin`);
  const piBin = assertString(bin['pi'], `${realRoot}/package.json#bin.pi`);
  const cli = realpathSync(join(realRoot, piBin));
  const hasForkChangelog = existsSync(join(realRoot, 'FORK_CHANGELOG.md'));

  const probeDir = createShortTempDir('gr8r-6cell-probe-');
  try {
    const probe = runCommandSync(process.execPath, [cli, '--build-info'], {
      cwd: probeDir,
      env: {
        ...cleanHostEnv(),
        HOME: probeDir,
        PI_CODING_AGENT_DIR: join(probeDir, 'agent'),
        PI_OFFLINE: '1',
      },
      timeoutMs: 30_000,
    });
    const info = probe.status === 0 ? parseBuildInfoPayload(probe.stdout) : { isFitch: false, commit: null };
    return { cli, isFitch: info.isFitch, commit: info.commit, hasForkChangelog };
  } finally {
    removeTempDir(probeDir);
  }
}

/**
 * @param {string} repoRoot
 * @param {string | undefined} explicitVanillaDir
 * @returns {{ readonly baseRoot: string }}
 */
export function resolveVanillaCodingAgentHost(repoRoot, explicitVanillaDir) {
  if (explicitVanillaDir !== undefined) {
    assert.ok(explicitVanillaDir.trim() !== '', '--vanilla-dir must be a non-empty path');
    const explicit = resolve(explicitVanillaDir);
    assert.ok(existsSync(join(explicit, 'dist/index.js')), `Explicit --vanilla-dir lacks dist/index.js: ${explicit}`);
    return { baseRoot: realpathSync(explicit) };
  }
  const candidates = [join(repoRoot, 'node_modules/@earendil-works/pi-coding-agent'), DEFAULT_VANILLA_DIR];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'dist/index.js'))) {
      return { baseRoot: realpathSync(candidate) };
    }
  }
  assert.fail(`Official Pi coding-agent package not found. Checked: ${candidates.join(', ')}`);
}

/**
 * @param {string} hostsDir
 * @param {string | undefined} explicitFitchDir
 * @returns {{ readonly baseRoot: string }}
 */
export function resolveFitchCodingAgentHost(hostsDir, explicitFitchDir) {
  if (explicitFitchDir !== undefined) {
    assert.ok(explicitFitchDir.trim() !== '', '--fitch-dir must be a non-empty path');
    const explicit = resolve(explicitFitchDir);
    assert.ok(existsSync(join(explicit, 'dist/index.js')), `Explicit --fitch-dir lacks dist/index.js: ${explicit}`);
    return { baseRoot: realpathSync(explicit) };
  }
  const candidates = [join(hostsDir, 'fitch-fork/packages/coding-agent'), DEFAULT_FITCH_DIR];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'dist/index.js'))) {
      return { baseRoot: realpathSync(candidate) };
    }
  }
  assert.fail(`Fitch Pi coding-agent package not found. Checked: ${candidates.join(', ')}`);
}

/**
 * @param {string} hostsDir
 * @returns {DurableHostPaths}
 */
export function resolveOfficialDurableHost(hostsDir) {
  const hostDir = join(hostsDir, 'official');
  assert.ok(existsSync(hostDir), `Official host directory not found at ${hostDir}`);
  const realHostDir = realpathSync(hostDir);
  return {
    durableRoot: realpathSync(join(realHostDir, 'node_modules/@earendil-works/pi-durable')),
    expectedAncestor: realpathSync(join(realHostDir, 'node_modules/@earendil-works')),
  };
}

/**
 * @param {string} hostsDir
 * @returns {DurableHostPaths}
 */
export function resolveFitchDurableHost(hostsDir) {
  const forkDir = join(hostsDir, 'fitch-fork');
  assert.ok(existsSync(forkDir), `Fitch fork directory not found at ${forkDir}`);
  const realForkDir = realpathSync(forkDir);
  return {
    durableRoot: realpathSync(join(realForkDir, 'packages/durable')),
    expectedAncestor: realForkDir,
  };
}

/**
 * @param {string} hostsDir
 * @returns {RoamHostPaths}
 */
export function resolveOfficialRoamHost(hostsDir) {
  const hostDir = join(hostsDir, 'official');
  assert.ok(existsSync(hostDir), `Official host directory not found at ${hostDir}`);
  const realHostDir = realpathSync(hostDir);
  return {
    roamRoot: realpathSync(join(realHostDir, 'node_modules/@earendil-works/pi-roam')),
    roamCli: join(realHostDir, 'node_modules/.bin/pi-roam'),
    expectedAncestor: realpathSync(join(realHostDir, 'node_modules/@earendil-works')),
  };
}

/**
 * @param {string} hostsDir
 * @returns {RoamHostPaths}
 */
export function resolveFitchRoamHost(hostsDir) {
  const forkDir = join(hostsDir, 'fitch-fork');
  assert.ok(existsSync(forkDir), `Fitch fork directory not found at ${forkDir}`);
  const realForkDir = realpathSync(forkDir);
  const roamRoot = realpathSync(join(realForkDir, 'apps/roam'));
  const roamCli = join(roamRoot, 'dist/pi-roam.js');
  assert.ok(existsSync(roamCli), `Fitch Roam CLI not built at ${roamCli}`);
  return {
    roamRoot,
    roamCli: realpathSync(roamCli),
    expectedAncestor: realForkDir,
  };
}

/**
 * @param {string | undefined} raw
 * @returns {readonly CellId[]}
 */
export function parseCellsArg(raw) {
  if (raw === undefined || raw.trim() === '' || raw.trim().toLowerCase() === 'all') {
    return ALL_CELLS;
  }
  const parts = raw
    .split(',')
    .map(part => part.trim())
    .filter(part => part !== '');
  assert.ok(parts.length > 0, '--cells must list at least one cell number (1-6)');
  /** @type {Set<CellId>} */
  const seen = new Set();
  for (const part of parts) {
    assert.ok(/^[1-6]$/.test(part), `Invalid cell id "${part}"; expected 1, 2, 3, 4, 5, or 6`);
    const num = Number(part);
    if (num === 1 || num === 2 || num === 3 || num === 4 || num === 5 || num === 6) {
      seen.add(num);
    }
  }
  return [...seen].sort((a, b) => a - b);
}

/**
 * @param {CellCheckResult[]} checks
 * @param {string} name
 * @param {() => Promise<string | undefined>} fn
 * @returns {Promise<void>}
 */
export async function runCheck(checks, name, fn) {
  const startedAt = Date.now();
  try {
    const detail = await fn();
    checks.push({
      name,
      passed: true,
      durationMs: Date.now() - startedAt,
      ...(typeof detail === 'string' ? { detail } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? (error.stack ?? error.message) : errorMessage(error);
    checks.push({
      name,
      passed: false,
      durationMs: Date.now() - startedAt,
      detail: message,
    });
    throw error;
  }
}

/**
 * @param {string | undefined} filePath
 * @param {CellReport} report
 * @returns {void}
 */
export function writeReportFile(filePath, report) {
  if (filePath === undefined || filePath === '') {
    return;
  }
  writeFileSync(filePath, `${JSON.stringify(report, null, 2)}\n`);
}

/**
 * @param {string} repoRoot
 * @param {{ readonly token?: string | undefined; readonly seedProject?: { readonly key: string; readonly name: string } | undefined; readonly keepTemp?: boolean | undefined }} [options]
 * @returns {Promise<EphemeralGr8rServer>}
 */
export async function startEphemeralGr8rServer(repoRoot, options = {}) {
  const serverMod = await importDynamicModule(join(repoRoot, 'server/server.js'));
  const startServer = assertFunction(serverMod['startServer'], 'server/server.js#startServer');
  const dir = createShortTempDir('gr8r-6cell-srv-');
  const distDir = join(dir, 'dist');
  const dataFile = join(dir, 'gr8r.sqlite');
  const token = options.token ?? `compat-token-${Date.now()}`;

  /** @type {DynamicFn | undefined} */
  let closeFn;
  try {
    mkdirSync(distDir, { recursive: true });
    const started = assertRecord(
      await Promise.resolve(
        startServer({
          host: '127.0.0.1',
          port: 0,
          token,
          dataFile,
          distDir,
          trustBootstrap: 'always',
        }),
      ),
      'startServer result',
    );
    const port = assertNumber(started['port'], 'started.port');
    const url = `http://127.0.0.1:${port}`;
    closeFn = assertFunction(started['close'], 'started.close');
    /** @type {RecordedHttpRequest[]} */
    const requests = [];
    const httpServer = started['server'];
    if (isRecord(httpServer) && isCallable(httpServer['on'])) {
      callMethod(httpServer, 'on', 'request', (/** @type {unknown} */ req, /** @type {unknown} */ res) => {
        const method = typeof getProp(req, 'method') === 'string' ? String(getProp(req, 'method')) : '';
        const reqUrl = typeof getProp(req, 'url') === 'string' ? String(getProp(req, 'url')) : '';
        if (isRecord(res) && isCallable(res['on'])) {
          callMethod(res, 'on', 'finish', () => {
            const code = getProp(res, 'statusCode');
            requests.push({ method, url: reqUrl, statusCode: typeof code === 'number' ? code : 0 });
          });
        }
      });
    }

    /**
     * @param {string} method
     * @param {string} apiPath
     * @param {unknown} [body]
     * @returns {Promise<PlainRecord>}
     */
    const api = async (method, apiPath, body) => {
      const res = await fetch(`${url}/api${apiPath}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      assert.ok(res.ok, `Gr8r API ${method} ${apiPath} failed (${res.status}): ${text}`);
      /** @type {unknown} */
      const parsed = JSON.parse(text);
      return assertRecord(parsed, `${method} ${apiPath} JSON`);
    };

    if (options.seedProject !== undefined) {
      await api('POST', '/projects', options.seedProject);
    }

    let closed = false;
    const boundClose = closeFn;
    const close = async () => {
      if (closed) {
        return;
      }
      closed = true;
      try {
        await Promise.resolve(boundClose());
      } finally {
        if (options.keepTemp !== true) {
          removeTempDir(dir);
        }
      }
    };

    return { url, token, port, dataFile, dir, requests, api, close };
  } catch (error) {
    try {
      if (closeFn !== undefined) {
        await Promise.resolve(closeFn());
      }
    } finally {
      if (options.keepTemp !== true) {
        removeTempDir(dir);
      }
    }
    throw error;
  }
}
