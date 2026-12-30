import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {string} manifestPath
 * @param {Map<string, string>} cohort
 * @param {Set<string>} cohortRoots
 * @param {string} scope
 * @returns {void}
 */
function registerPackageManifest(manifestPath, cohort, cohortRoots, scope) {
  if (!existsSync(manifestPath)) {
    return;
  }
  const realManifest = realpathSync(manifestPath);
  /** @type {unknown} */
  const parsed = JSON.parse(readFileSync(realManifest, 'utf8'));
  if (isRecord(parsed) && typeof parsed['name'] === 'string' && parsed['name'].startsWith(scope)) {
    cohort.set(parsed['name'], pathToFileURL(realManifest).href);
    cohortRoots.add(dirname(realManifest));
  }
}

/**
 * @param {string} directory
 * @param {Map<string, string>} cohort
 * @param {Set<string>} cohortRoots
 * @param {string} scope
 * @returns {void}
 */
function registerDirectoryPackages(directory, cohort, cohortRoots, scope) {
  if (!existsSync(directory)) {
    return;
  }
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) {
      continue;
    }
    registerPackageManifest(join(directory, entry.name, 'package.json'), cohort, cohortRoots, scope);
  }
}

/**
 * @param {string | undefined} parentURL
 * @param {ReadonlySet<string>} roots
 * @returns {boolean}
 */
function isParentInsideCohort(parentURL, roots) {
  if (parentURL === undefined || !parentURL.startsWith('file:')) {
    return false;
  }
  let parentPath;
  try {
    parentPath = fileURLToPath(parentURL);
  } catch {
    return false;
  }
  const resolvedParent = existsSync(parentPath) ? realpathSync(parentPath) : parentPath;
  for (const root of roots) {
    const rel = relative(root, resolvedParent);
    if (rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'))) {
      return true;
    }
  }
  return false;
}

// PI_PACKAGE_DIR can change inside a child process. Keep the preloaded host cohort pinned.
const rawHostDir = process.env['PI_FORK_DIR'] ?? process.env['COMPAT_HOST_ROOT'];
assert.ok(rawHostDir !== undefined && rawHostDir !== '', 'PI_FORK_DIR or COMPAT_HOST_ROOT must select a built Pi package');
const hostDir = realpathSync(rawHostDir);

/** @type {Map<string, string>} */
const cohort = new Map();
/** @type {Set<string>} */
const cohortRoots = new Set([hostDir]);
const piScope = '@earendil-works/';

// Lowest to highest precedence: monorepo node_modules -> sibling packages -> host's own nested deps -> pinned host root.
const parentName = basename(dirname(hostDir));
if (parentName === 'packages' || parentName === 'apps') {
  const monorepoRoot = dirname(dirname(hostDir));
  registerDirectoryPackages(join(monorepoRoot, 'node_modules/@earendil-works'), cohort, cohortRoots, piScope);
  registerDirectoryPackages(join(monorepoRoot, 'apps'), cohort, cohortRoots, piScope);
  registerDirectoryPackages(join(monorepoRoot, 'packages'), cohort, cohortRoots, piScope);
} else {
  registerDirectoryPackages(dirname(hostDir), cohort, cohortRoots, piScope);
}
registerDirectoryPackages(join(hostDir, 'node_modules/@earendil-works'), cohort, cohortRoots, piScope);
registerPackageManifest(join(hostDir, 'package.json'), cohort, cohortRoots, piScope);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!specifier.startsWith(piScope)) {
      return nextResolve(specifier, context);
    }
    // Preserve host-nested dependencies cleanly: imports originating inside the selected host cohort resolve natively,
    // while still failing closed if an @earendil-works/* import escapes the selected host cohort.
    if (isParentInsideCohort(context.parentURL, cohortRoots)) {
      const resolved = nextResolve(specifier, context);
      if (resolved.url.startsWith('file://') && !isParentInsideCohort(resolved.url, cohortRoots)) {
        throw new Error(`fork-host-hook: "${specifier}" from ${context.parentURL ?? 'unknown'} escaped host cohort ${hostDir} -> ${resolved.url}`);
      }
      return resolved;
    }
    const packageName = specifier.split('/', 2).join('/');
    const parentURL = cohort.get(packageName);
    if (parentURL === undefined) {
      throw new Error(
        `fork-host-hook: ${packageName} (requested "${specifier}" from ${context.parentURL ?? 'unknown'}) is not present in host cohort ${hostDir}`,
      );
    }
    return nextResolve(specifier, { ...context, parentURL });
  },
});
