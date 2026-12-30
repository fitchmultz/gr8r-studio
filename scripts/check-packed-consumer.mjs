#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {string} command
 * @param {readonly string[]} args
 * @param {string} cwd
 * @returns {string}
 */
function runCommand(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    throw new Error(`Failed to run ${command} ${args.join(' ')}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = [result.stdout.trim(), result.stderr.trim()].filter(part => part.length > 0).join('\n');
    throw new Error(`${command} ${args.join(' ')} exited ${String(result.status)}${detail.length > 0 ? `:\n${detail}` : ''}`);
  }
  return result.stdout;
}

/**
 * @param {string} packStdout
 * @returns {string}
 */
function parseTarballFilename(packStdout) {
  /** @type {unknown} */
  const parsed = JSON.parse(packStdout);
  /** @type {unknown} */
  let entry;
  if (Array.isArray(parsed)) {
    entry = parsed[0];
  } else if (isRecord(parsed)) {
    entry = Object.values(parsed)[0];
  }
  if (!isRecord(entry) || typeof entry['filename'] !== 'string' || entry['filename'].length === 0) {
    throw new Error('npm pack --json output is missing a valid filename.');
  }
  return entry['filename'];
}

/**
 * @param {string} filePath
 * @param {string} label
 * @returns {void}
 */
function assertExists(filePath, label) {
  if (!existsSync(filePath)) {
    throw new Error(`Missing packed ${label}: ${filePath}`);
  }
}

/**
 * @param {string} installedDir
 * @param {unknown} entries
 * @param {string} label
 * @returns {void}
 */
function assertPackedPathList(installedDir, entries, label) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error(`Packed package.json is missing ${label}.`);
  }
  for (const relPath of entries) {
    if (typeof relPath !== 'string') {
      throw new Error(`Packed ${label} must contain strings.`);
    }
    assertExists(path.join(installedDir, relPath), `${label} entry "${relPath}"`);
  }
}

/**
 * @param {string} installedDir
 * @param {unknown} chordField
 * @returns {void}
 */
function verifyChordPlugins(installedDir, chordField) {
  if (!isRecord(chordField) || !Array.isArray(chordField['plugins']) || chordField['plugins'].length === 0) {
    throw new Error('Packed package.json is missing chord.plugins.');
  }
  for (const pluginDir of chordField['plugins']) {
    if (typeof pluginDir !== 'string') {
      throw new Error('Packed chord.plugins must contain strings.');
    }
    const manifestPath = path.join(installedDir, pluginDir, 'plugin.json');
    assertExists(manifestPath, `chord plugin manifest (${pluginDir}/plugin.json)`);
    /** @type {unknown} */
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (!isRecord(manifest) || typeof manifest['name'] !== 'string' || manifest['name'].length === 0) {
      throw new Error(`Invalid Roam plugin manifest at ${manifestPath}.`);
    }
  }
}

/**
 * @param {string} installedDir
 * @param {Record<string, unknown>} pkg
 * @returns {void}
 */
function verifyPackageMetadata(installedDir, pkg) {
  const exportsField = pkg['exports'];
  if (!isRecord(exportsField)) {
    throw new Error('Packed package.json is missing an exports map.');
  }
  for (const [subpath, target] of Object.entries(exportsField)) {
    if (typeof target !== 'string') {
      throw new Error(`Unexpected non-string export target for "${subpath}".`);
    }
    assertExists(path.join(installedDir, target), `exports["${subpath}"]`);
  }

  const binField = pkg['bin'];
  if (!isRecord(binField) || typeof binField['gr8r'] !== 'string') {
    throw new Error('Packed package.json is missing bin.gr8r.');
  }
  assertExists(path.join(installedDir, binField['gr8r']), 'bin.gr8r');

  const piField = pkg['pi'];
  if (!isRecord(piField)) {
    throw new Error('Packed package.json is missing pi metadata.');
  }
  assertPackedPathList(installedDir, piField['extensions'], 'pi.extensions');
  assertPackedPathList(installedDir, piField['skills'], 'pi.skills');
  assertExists(path.join(installedDir, 'skills', 'gr8r-studio', 'SKILL.md'), 'Gr8r skill');

  verifyChordPlugins(installedDir, pkg['chord']);
}

/**
 * @param {string} consumerDir
 * @param {string} installedDir
 * @param {string} repoRoot
 * @returns {Promise<void>}
 */
async function verifyRuntimeEntrypoints(consumerDir, installedDir, repoRoot) {
  const cliBin = path.join(consumerDir, 'node_modules', '.bin', 'gr8r');
  assertExists(cliBin, 'installed .bin/gr8r');
  const helpOut = runCommand(process.execPath, [path.join(installedDir, 'cli', 'gr8r.js'), '--help'], consumerDir);
  if (!helpOut.includes('gr8r')) {
    throw new Error('Packed gr8r --help output did not include expected CLI usage.');
  }

  /** @type {unknown} */
  const clientMod = await import(pathToFileURL(path.join(installedDir, 'cli', 'client.js')).href);
  if (!isRecord(clientMod) || typeof clientMod['Gr8rClient'] !== 'function') {
    throw new Error('Packed cli/client.js did not export Gr8rClient.');
  }

  /** @type {unknown} */
  const durableCoreMod = await import(pathToFileURL(path.join(installedDir, 'extensions', 'durable', 'core.js')).href);
  if (!isRecord(durableCoreMod) || typeof durableCoreMod['createGr8rDurableExtensionWithPrimitives'] !== 'function') {
    throw new Error('Packed extensions/durable/core.js did not export createGr8rDurableExtensionWithPrimitives.');
  }

  const repoScopeDir = path.join(repoRoot, 'node_modules', '@earendil-works');
  if (existsSync(path.join(repoScopeDir, 'pi-durable'))) {
    const consumerScopeDir = path.join(consumerDir, 'node_modules', '@earendil-works');
    symlinkSync(repoScopeDir, consumerScopeDir, 'dir');
    runCommand(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        [
          "import { createGr8rDurableExtension } from 'gr8r-studio/durable';",
          "if (typeof createGr8rDurableExtension !== 'function') throw new Error('missing createGr8rDurableExtension');",
        ].join(' '),
      ],
      consumerDir,
    );
  }
}

/**
 * @returns {Promise<number>}
 */
async function main() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  /** @type {string | undefined} */
  let scratchDir;

  const cleanup = () => {
    if (scratchDir !== undefined) {
      rmSync(scratchDir, { recursive: true, force: true });
      scratchDir = undefined;
    }
  };

  /** @param {number} exitCode */
  const handleSignal = exitCode => {
    cleanup();
    process.exit(exitCode);
  };

  const onSigint = () => {
    handleSignal(130);
  };
  const onSigterm = () => {
    handleSignal(143);
  };

  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  try {
    scratchDir = mkdtempSync(path.join(tmpdir(), 'gr8r-packed-consumer-'));
    const packStdout = runCommand('npm', ['pack', '--json', '--pack-destination', scratchDir], repoRoot);
    const tarballName = parseTarballFilename(packStdout);
    const tarballPath = path.join(scratchDir, tarballName);
    assertExists(tarballPath, 'tarball');

    const consumerDir = path.join(scratchDir, 'consumer');
    mkdirSync(consumerDir, { recursive: true });
    writeFileSync(
      path.join(consumerDir, 'package.json'),
      `${JSON.stringify({ name: 'gr8r-packed-consumer-smoke', private: true, type: 'module' }, null, 2)}\n`,
      'utf8',
    );

    runCommand('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--omit=peer', '--offline', tarballPath], consumerDir);

    const installedDir = path.join(consumerDir, 'node_modules', 'gr8r-studio');
    const pkgPath = path.join(installedDir, 'package.json');
    assertExists(pkgPath, 'installed package.json');
    /** @type {unknown} */
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (!isRecord(pkg)) {
      throw new Error('Installed package.json is not a JSON object.');
    }

    verifyPackageMetadata(installedDir, pkg);
    await verifyRuntimeEntrypoints(consumerDir, installedDir, repoRoot);
    return 0;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Packed consumer check failed: ${detail}\n`);
    return 1;
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    cleanup();
  }
}

process.exitCode = await main();
