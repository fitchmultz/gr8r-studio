#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  cleanHostEnv,
  createShortTempDir,
  DEFAULT_FITCH_DIR,
  DEFAULT_HOSTS_DIR,
  DEFAULT_VANILLA_DIR,
  errorMessage,
  isRecord,
  killProcessGroup,
  parseCellsArg,
  removeTempDir,
  resolveFitchCodingAgentHost,
  resolveFitchDurableHost,
  resolveFitchRoamHost,
  resolveOfficialDurableHost,
  resolveOfficialRoamHost,
  resolveVanillaCodingAgentHost,
  runNodeChild,
} from './compat-matrix/common.mjs';

/**
 * @import { CellId, PlainRecord, ProcessOutput } from './compat-matrix/common.mjs';
 */

const REPO_ROOT = realpathSync(fileURLToPath(new URL('../', import.meta.url)));

class CliError extends Error {}

/** @returns {void} */
function usage() {
  console.log(
    `Usage: node scripts/verify-6cell-matrix.mjs [options]

Verify gr8r-studio across all 6 real Pi 1.12.0 host/companion cells:
  1  Vanilla / Official Pi 1.12.0 (coding-agent)
  2  Fitch Pi 1.12.0 (coding-agent)
  3  Official Durable 1.12.0 (@earendil-works/pi-durable)
  4  Fitch Durable 1.12.0 (fitchmultz/pi packages/durable)
  5  Official Roam 1.12.0 (@earendil-works/pi-roam)
  6  Fitch Roam 1.12.0 (fitchmultz/pi apps/roam)

Options:
  --cells <list>        Comma-separated cell numbers 1-6, or "all" (default: all cells)
  --hosts-dir <path>    Provisioned hosts directory (default: ${DEFAULT_HOSTS_DIR})
  --vanilla-dir <path>  Official Pi coding-agent dir (default: repo node_modules/@earendil-works/pi-coding-agent, then ${DEFAULT_VANILLA_DIR})
  --fitch-dir <path>    Fitch Pi coding-agent dir (default: <hosts-dir>/fitch-fork/packages/coding-agent, then ${DEFAULT_FITCH_DIR})
  --json                Emit machine-readable JSON summary to stdout
  --keep-temp           Preserve temporary fixture directories for debugging
  -h, --help            Show this help

Exit codes:
  0  All selected cells passed
  1  One or more selected cells failed
  2  Invalid CLI arguments`,
  );
}

/**
 * @param {string[]} argv
 * @returns {{
 *   readonly cells: readonly CellId[];
 *   readonly hostsDir: string | undefined;
 *   readonly vanillaDir: string | undefined;
 *   readonly fitchDir: string | undefined;
 *   readonly json: boolean;
 *   readonly keepTemp: boolean;
 *   readonly help: boolean;
 * }}
 */
function parseCli(argv) {
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        cells: { type: 'string' },
        'hosts-dir': { type: 'string' },
        'vanilla-dir': { type: 'string' },
        'fitch-dir': { type: 'string' },
        json: { type: 'boolean', default: false },
        'keep-temp': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
    return {
      cells: parsed.values.help ? [] : parseCellsArg(parsed.values.cells),
      hostsDir: parsed.values['hosts-dir'],
      vanillaDir: parsed.values['vanilla-dir'],
      fitchDir: parsed.values['fitch-dir'],
      json: parsed.values.json,
      keepTemp: parsed.values['keep-temp'],
      help: parsed.values.help,
    };
  } catch (error) {
    throw new CliError(errorMessage(error), { cause: error });
  }
}

/**
 * @param {CellId} cell
 * @param {{
 *   readonly hostsDir: string;
 *   readonly vanillaDir: string | undefined;
 *   readonly fitchDir: string | undefined;
 *   readonly reportFile: string;
 *   readonly tmpRoot: string;
 *   readonly keepTemp: boolean;
 * }} cfg
 * @returns {{ readonly label: string; readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv }}
 */
function buildCellInvocation(cell, cfg) {
  const isolatedHome = join(cfg.tmpRoot, `home-cell-${cell}`);
  mkdirSync(isolatedHome, { recursive: true });
  const baseEnv = {
    ...cleanHostEnv(),
    HOME: isolatedHome,
    COMPAT_CELL: String(cell),
    COMPAT_REPO_ROOT: REPO_ROOT,
    COMPAT_REPORT_FILE: cfg.reportFile,
    GR8R_COMPAT_TMP_ROOT: cfg.tmpRoot,
    TMPDIR: cfg.tmpRoot,
    GR8R_CONFIG: join(cfg.tmpRoot, 'gr8r-config-isolated.json'),
    ...(cfg.keepTemp ? { COMPAT_KEEP_TEMP: '1' } : {}),
  };

  const hostHookUrl = pathToFileURL(join(REPO_ROOT, 'scripts/compat-matrix/fork-host-hook.mjs')).href;
  if (cell === 1) {
    const vanilla = resolveVanillaCodingAgentHost(REPO_ROOT, cfg.vanillaDir);
    return {
      label: 'Official Pi 1.12.0 (coding-agent)',
      args: [`--import=${hostHookUrl}`, join(REPO_ROOT, 'scripts/compat-matrix/cell-coding-agent.mjs')],
      env: { ...baseEnv, COMPAT_HOST_ROOT: vanilla.baseRoot, PI_PACKAGE_DIR: vanilla.baseRoot, PI_FORK_DIR: vanilla.baseRoot },
    };
  }
  if (cell === 2) {
    const fitch = resolveFitchCodingAgentHost(cfg.hostsDir, cfg.fitchDir);
    return {
      label: 'Fitch Pi 1.12.0 (coding-agent)',
      args: [`--import=${hostHookUrl}`, join(REPO_ROOT, 'scripts/compat-matrix/cell-coding-agent.mjs')],
      env: { ...baseEnv, COMPAT_HOST_ROOT: fitch.baseRoot, PI_PACKAGE_DIR: fitch.baseRoot, PI_FORK_DIR: fitch.baseRoot },
    };
  }
  if (cell === 3 || cell === 4) {
    const durable = cell === 3 ? resolveOfficialDurableHost(cfg.hostsDir) : resolveFitchDurableHost(cfg.hostsDir);
    return {
      label: cell === 3 ? 'Official Durable 1.12.0' : 'Fitch Durable 1.12.0',
      args: [`--import=${hostHookUrl}`, join(REPO_ROOT, 'scripts/compat-matrix/cell-durable.mjs')],
      env: {
        ...baseEnv,
        COMPAT_HOST_ROOT: durable.durableRoot,
        COMPAT_DURABLE_ROOT: durable.durableRoot,
        COMPAT_EXPECTED_ANCESTOR: durable.expectedAncestor,
      },
    };
  }
  const roam = cell === 5 ? resolveOfficialRoamHost(cfg.hostsDir) : resolveFitchRoamHost(cfg.hostsDir);
  const registerHook = pathToFileURL(join(roam.roamRoot, 'dist/src/api/v1/testing-register.js')).href;
  return {
    label: cell === 5 ? 'Official Roam 1.12.0' : 'Fitch Roam 1.12.0',
    args: [`--import=${registerHook}`, join(REPO_ROOT, 'scripts/compat-matrix/cell-roam.mjs')],
    env: {
      ...baseEnv,
      COMPAT_ROAM_ROOT: roam.roamRoot,
      COMPAT_ROAM_CLI: roam.roamCli,
      COMPAT_EXPECTED_ANCESTOR: roam.expectedAncestor,
    },
  };
}

/**
 * @param {CellId} cell
 * @param {string} label
 * @param {string} reportFile
 * @param {number} durationMs
 * @param {ProcessOutput} childResult
 * @returns {PlainRecord}
 */
function readCellReport(cell, label, reportFile, durationMs, childResult) {
  if (existsSync(reportFile)) {
    try {
      /** @type {unknown} */
      const parsed = JSON.parse(readFileSync(reportFile, 'utf8'));
      if (isRecord(parsed) && typeof parsed['passed'] === 'boolean') {
        return parsed;
      }
    } catch (error) {
      return {
        cell,
        label,
        passed: false,
        durationMs,
        graph: {},
        checks: [],
        error: `Malformed cell ${cell} report JSON: ${errorMessage(error)}`,
      };
    }
  }
  return {
    cell,
    label,
    passed: false,
    durationMs,
    graph: {},
    checks: [],
    error: `Cell ${cell} exited with status ${String(childResult.status)}\n${childResult.stdout}\n${childResult.stderr}`.trim(),
  };
}

/**
 * @param {PlainRecord} report
 * @returns {void}
 */
function printHumanReport(report) {
  const icon = report['passed'] === true ? 'PASS' : 'FAIL';
  const duration = typeof report['durationMs'] === 'number' ? `${report['durationMs']}ms` : '';
  console.log(`[${icon}] Cell ${String(report['cell'])}: ${String(report['label'])} (${duration})`);
  if (Array.isArray(report['checks'])) {
    for (const check of report['checks']) {
      if (!isRecord(check)) {
        continue;
      }
      const mark = check['passed'] === true ? '  ok  ' : '  FAIL';
      const firstLine = typeof check['detail'] === 'string' ? (check['detail'].split('\n')[0] ?? '') : '';
      const detail = firstLine !== '' ? ` - ${firstLine}` : '';
      console.log(`${mark} ${String(check['name'])} (${String(check['durationMs'])}ms)${detail}`);
    }
  }
  if (report['passed'] !== true && typeof report['error'] === 'string') {
    console.error(`  error: ${report['error']}`);
  }
}

/**
 * @param {readonly PlainRecord[]} results
 * @returns {void}
 */
function printMatrixTable(results) {
  console.log('\nCell | Status | Checks | Duration | Host');
  console.log('-----|--------|--------|----------|-------------------------------------');
  for (const report of results) {
    const status = report['passed'] === true ? 'PASS' : 'FAIL';
    const checks = Array.isArray(report['checks']) ? report['checks'] : [];
    const passedChecks = checks.filter(item => isRecord(item) && item['passed'] === true).length;
    const duration = typeof report['durationMs'] === 'number' ? `${report['durationMs']}ms` : '-';
    console.log(
      `${String(report['cell']).padEnd(4)} | ${status.padEnd(6)} | ${`${passedChecks}/${checks.length}`.padEnd(6)} | ${duration.padEnd(8)} | ${String(report['label'])}`,
    );
  }
  const passedCount = results.filter(report => report['passed'] === true).length;
  console.log(`\nSummary: ${passedCount}/${results.length} cells passed.`);
}

let emittedJson = false;

/**
 * @param {CellId} cell
 * @param {string} reportsDir
 * @param {{
 *   readonly hostsDir: string;
 *   readonly vanillaDir: string | undefined;
 *   readonly fitchDir: string | undefined;
 *   readonly tmpRoot: string;
 *   readonly keepTemp: boolean;
 *   readonly activePids: Set<number>;
 *   readonly isInterrupted: () => boolean;
 * }} cfg
 * @returns {Promise<PlainRecord>}
 */
async function executeCell(cell, reportsDir, cfg) {
  const reportFile = join(reportsDir, `cell-${cell}.json`);
  const startedAt = Date.now();
  if (cfg.isInterrupted()) {
    return { cell, label: `Cell ${cell}`, passed: false, durationMs: 0, graph: {}, checks: [], error: 'Interrupted before start' };
  }
  try {
    const invocation = buildCellInvocation(cell, { ...cfg, reportFile });
    const childRes = await runNodeChild(invocation.args, {
      cwd: REPO_ROOT,
      env: invocation.env,
      timeoutMs: 240_000,
      inheritStderr: false,
      activePids: cfg.activePids,
    });
    const report = readCellReport(cell, invocation.label, reportFile, Date.now() - startedAt, childRes);
    if (childRes.status !== 0 && report['passed'] === true) {
      report['passed'] = false;
      report['error'] = `Non-zero exit ${String(childRes.status)} despite passed report`;
    }
    return report;
  } catch (error) {
    return { cell, label: `Cell ${cell}`, passed: false, durationMs: Date.now() - startedAt, graph: {}, checks: [], error: errorMessage(error) };
  }
}

/**
 * @param {{
 *   readonly json: boolean;
 *   readonly keepTemp: boolean;
 *   readonly runTmpRoot: string | undefined;
 *   readonly cleanupError: string | undefined;
 *   readonly results: readonly PlainRecord[];
 *   readonly interruptedExitCode: number | undefined;
 * }} summary
 * @returns {void}
 */
function emitMatrixOutcome(summary) {
  const { json, keepTemp, runTmpRoot, cleanupError, results, interruptedExitCode } = summary;
  const retainedTempRoot = keepTemp ? runTmpRoot : undefined;
  const payloadBase = {
    repo: REPO_ROOT,
    ...(retainedTempRoot !== undefined ? { tempRoot: retainedTempRoot } : {}),
    ...(cleanupError !== undefined ? { cleanupError } : {}),
    cells: results,
  };
  if (interruptedExitCode !== undefined) {
    if (json) {
      emittedJson = true;
      console.log(JSON.stringify({ ...payloadBase, passed: false, interrupted: true }, null, 2));
    } else if (retainedTempRoot !== undefined) {
      console.log(`Retained temp root: ${retainedTempRoot}`);
    }
    process.exitCode = interruptedExitCode;
    return;
  }
  const passed = results.every(report => report['passed'] === true) && cleanupError === undefined;
  if (json) {
    emittedJson = true;
    console.log(JSON.stringify({ ...payloadBase, passed }, null, 2));
  } else {
    for (const report of results) {
      printHumanReport(report);
    }
    printMatrixTable(results);
    if (retainedTempRoot !== undefined) {
      console.log(`Retained temp root: ${retainedTempRoot}`);
    }
  }
  if (!passed) {
    process.exitCode = 1;
  }
}

/** @returns {Promise<void>} */
async function main() {
  const options = parseCli(process.argv.slice(2));
  if (options.help) {
    usage();
    process.exit(0);
  }
  const { cells } = options;
  const hostsDir = resolve(options.hostsDir ?? DEFAULT_HOSTS_DIR);
  /** @type {Set<number>} */
  const activePids = new Set();
  /** @type {number | undefined} */
  let interruptedExitCode;
  /** @type {string | undefined} */
  let runTmpRoot;
  /** @type {PlainRecord[]} */
  let results;
  /** @type {string | undefined} */
  let cleanupError;

  /**
   * @param {'SIGINT' | 'SIGTERM'} signal
   * @returns {void}
   */
  const onSignal = signal => {
    interruptedExitCode ??= signal === 'SIGINT' ? 130 : 143;
    for (const pid of activePids) {
      killProcessGroup(pid);
    }
  };
  const onSigInt = () => onSignal('SIGINT');
  const onSigTerm = () => onSignal('SIGTERM');
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  try {
    runTmpRoot = createShortTempDir('g6-');
    const reportsDir = join(runTmpRoot, 'reports');
    const childTmpRoot = join(runTmpRoot, 'tmp');
    mkdirSync(reportsDir, { recursive: true });
    mkdirSync(childTmpRoot, { recursive: true });
    if (!options.json) {
      console.log(`Gr8r Studio 6-Cell Compatibility Matrix - repo ${REPO_ROOT}`);
      console.log(`Selected cells: ${cells.join(', ')}`);
    }
    const settled = await Promise.allSettled(
      cells.map(cell =>
        executeCell(cell, reportsDir, {
          hostsDir,
          vanillaDir: options.vanillaDir,
          fitchDir: options.fitchDir,
          tmpRoot: childTmpRoot,
          keepTemp: options.keepTemp,
          activePids,
          isInterrupted: () => interruptedExitCode !== undefined,
        }),
      ),
    );
    results = settled.map((outcome, index) => {
      if (outcome.status === 'fulfilled') {
        return outcome.value;
      }
      const cell = cells[index] ?? 1;
      return {
        cell,
        label: `Cell ${cell}`,
        passed: false,
        durationMs: 0,
        graph: {},
        checks: [],
        error: errorMessage(outcome.reason),
      };
    });
  } finally {
    try {
      if (runTmpRoot !== undefined && !options.keepTemp) {
        try {
          removeTempDir(runTmpRoot);
        } catch (error) {
          cleanupError = `Failed to remove temp dir ${runTmpRoot}: ${errorMessage(error)}`;
          console.error(`[verify-6cell-matrix] ${cleanupError}`);
        }
      }
    } finally {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
    }
  }

  emitMatrixOutcome({
    json: options.json,
    keepTemp: options.keepTemp,
    runTmpRoot,
    cleanupError,
    results,
    interruptedExitCode,
  });
}

main().catch((/** @type {unknown} */ error) => {
  if (process.argv.includes('--json') && !emittedJson) {
    emittedJson = true;
    console.log(JSON.stringify({ ok: false, error: errorMessage(error) }, null, 2));
  } else {
    console.error(`[verify-6cell-matrix] ${errorMessage(error)}`);
  }
  process.exitCode = error instanceof CliError ? 2 : 1;
});
