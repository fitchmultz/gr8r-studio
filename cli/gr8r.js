#!/usr/bin/env node
/* Zero-dependency CLI for Gr8r Studio's domain API. */
import fs from 'node:fs';
import { text as readStreamText } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { Gr8rClient } from './client.js';
import { handleConfig, handleStatus } from './commands-config.js';
import { handleAttach, handleDoc, handleDocs, handleFile, handleFiles } from './commands-files-docs.js';
import { handleActivity, handleInbox, handleSearch } from './commands-inbox-search.js';
import { handlePrSync } from './commands-pr-sync.js';
import { handleLabel, handleLabels, handleProject, handleProjects } from './commands-projects-labels.js';
import { handleComment, handleSubtask } from './commands-subtasks-comments.js';
import { handleTask, handleTasks } from './commands-task-items.js';
import { CliUsageError, HELP, normalizeFlagAliases, parseCliArgs, resolveCommand, showCommandHelp, validateCommandFlags, validateOperands } from './help.js';
import { errorCode, errorMessage, isOutcomeUnknown } from './json.js';

const commands = new Map([
  ['status', handleStatus],
  ['projects', handleProjects],
  ['project', handleProject],
  ['labels', handleLabels],
  ['label', handleLabel],
  ['inbox', handleInbox],
  ['attach', handleAttach],
  ['files', handleFiles],
  ['file', handleFile],
  ['docs', handleDocs],
  ['doc', handleDoc],
  ['search', handleSearch],
  ['activity', handleActivity],
  ['tasks', handleTasks],
  ['task', handleTask],
  ['subtask', handleSubtask],
  ['comment', handleComment],
  ['pr-sync', handlePrSync],
]);

/**
 * @typedef {{
 *   stdout?: ((output: string | Buffer) => void) | undefined;
 *   stderr?: ((line: string) => void) | undefined;
 *   env?: import('./client.js').EnvMap | undefined;
 *   readStdin?: (() => Promise<string>) | undefined;
 * }} CliIo
 * @typedef {{
 *   pos: string[];
 *   opts: import('./help.js').CliOpts;
 *   stdout: (output: string | Buffer) => void;
 *   outJson: (data: unknown) => number;
 *   readStdin: (implicit?: boolean) => Promise<string>;
 *   env: import('./client.js').EnvMap;
 *   prUrls: string[];
 * }} CliContext
 */

/**
 * @param {string[]} argv
 * @param {CliIo} [io]
 * @returns {Promise<number>}
 */
export async function runCli(argv, io = {}) {
  const stdout =
    io.stdout ??
    (s => {
      process.stdout.write(typeof s === 'string' ? `${s}\n` : s);
    });
  const stderr =
    io.stderr ??
    (s => {
      process.stderr.write(`${s}\n`);
    });
  const env = io.env ?? process.env;
  /** @type {string | undefined} */
  let stdin;
  const readStdin = async (implicit = false) => {
    if (implicit && !io.readStdin && process.stdin.isTTY) {
      return '';
    }
    if (stdin !== undefined) {
      return stdin;
    }
    stdin = io.readStdin ? await io.readStdin() : await readStreamText(process.stdin);
    return stdin;
  };

  const { opts: parsedOpts, positionals, tokens } = parseCliArgs(argv);
  const { pos, alias } = resolveCommand(positionals);

  if (pos.length === 0) {
    stdout(HELP.trimEnd());
    return 0;
  }
  if (parsedOpts.help === true) {
    return showCommandHelp(pos, { stdout, stderr }, alias);
  }

  /** @param {unknown} data */
  const outJson = data => {
    stdout(JSON.stringify(data, null, 2));
    return 0;
  };

  const cmd = pos[0] ?? '';
  const sub = pos[1];
  const commandToken = tokens.find(token => token.kind === 'positional');
  const commandIndex = commandToken ? commandToken.index : -1;
  /** @type {string[]} */
  const prUrls = [];
  let rawUrls = parsedOpts.url;
  if (cmd === 'pr-sync') {
    const urls = tokens.filter(token => token.kind === 'option' && token.name === 'url');
    rawUrls = urls.filter(token => token.index < commandIndex).map(token => (typeof token.value === 'string' ? token.value : ''));
    prUrls.push(...urls.filter(token => token.index > commandIndex).map(token => (typeof token.value === 'string' ? token.value : '')));
  }
  /** @type {import('./help.js').CliOpts} */
  const opts = { ...parsedOpts, url: rawUrls?.at(-1) };
  normalizeFlagAliases(cmd, sub, opts);
  validateCommandFlags(cmd, sub, opts);
  validateOperands(pos, opts);

  /** @type {CliContext} */
  const ctx = { pos, opts, stdout, outJson, readStdin, env, prUrls };
  if (cmd === 'config') {
    return await handleConfig(ctx);
  }

  const handle = commands.get(cmd);
  if (!handle) {
    stderr(`Unknown command: ${cmd}. Run "gr8r --help" for usage.`);
    return 1;
  }
  using client = new Gr8rClient({ url: opts.url, token: opts.token, proxy: opts.proxy, agent: opts.agent, env });
  return await handle(client, ctx);
}

/**
 * @param {string} p
 * @returns {string}
 */
function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

const entryArg = process.argv[1];
if (entryArg !== undefined && entryArg !== '' && safeRealpath(entryArg) === safeRealpath(fileURLToPath(import.meta.url))) {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (/** @type {unknown} */ err) => {
      if (errorCode(err) === 'EPIPE') {
        process.exit(0);
      }
      throw err instanceof Error ? err : new Error(errorMessage(err));
    });
  }
  runCli(process.argv.slice(2))
    .then(code => {
      process.exitCode = code;
    })
    .catch((/** @type {unknown} */ err) => {
      const hint = isOutcomeUnknown(err) ? ' The write may have reached the server; verify before retrying.' : '';
      process.stderr.write(`gr8r: ${errorMessage(err)}${hint}\n`);
      process.exitCode = err instanceof CliUsageError ? 2 : 1;
    });
}
