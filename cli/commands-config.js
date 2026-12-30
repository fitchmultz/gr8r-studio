import { normalizeApiBase, parseApiBase } from './client-helpers.js';
import { configFilePath, Gr8rClient, normalizeProxyUrl, readUserConfig, writeUserConfig } from './client.js';
import { formatTable } from './format.js';
import { setNonEmptyField } from './help.js';
import { asRecord, displayValue, errorMessage, firstNonEmptyField, num, optStr, rec, recs, str } from './json.js';

/**
 * @typedef {import('./gr8r.js').CliContext} CliContext
 */

/**
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
async function handleConfigShow({ opts, stdout, outJson, env }) {
  using client = new Gr8rClient({ url: opts.url, token: opts.token, proxy: opts.proxy, env });
  /** @type {{ reachable: true; rev: unknown; workspace: string | undefined; projects: number } | { reachable: false; error: string }} */
  let statusInfo;
  try {
    const ws = asRecord(await client.request('GET', '/workspace'));
    statusInfo = {
      reachable: true,
      rev: ws['rev'],
      workspace: optStr(rec(ws, 'ws'), 'name'),
      projects: recs(ws, 'projects').length,
    };
  } catch (err) {
    statusInfo = { reachable: false, error: errorMessage(err) };
  }
  const info = {
    configFile: configFilePath(env),
    apiBase: client.apiBase,
    proxy: client.proxy !== '' ? client.proxy : null,
    ...statusInfo,
  };
  if (opts.json === true) {
    return outJson(info);
  }
  stdout(`API:       ${info.apiBase}`);
  stdout(`Config:    ${info.configFile}`);
  stdout(`Proxy:     ${info.proxy ?? '(direct)'}`);
  stdout(
    statusInfo.reachable
      ? `Status:    connected (workspace "${statusInfo.workspace ?? ''}", rev ${displayValue(statusInfo.rev)}, ${statusInfo.projects} projects)`
      : `Status:    unreachable (${statusInfo.error})`,
  );
  return statusInfo.reachable ? 0 : 1;
}

/**
 * @param {CliContext} ctx
 * @returns {number}
 */
function handleConfigSet({ opts, stdout, outJson, env }) {
  const cur = readUserConfig(env);
  if (opts.url !== undefined) {
    const next = normalizeApiBase(opts.url);
    if (cur.url === undefined || parseApiBase(cur.url) !== next) {
      delete cur.token;
    }
    cur.url = opts.url.trim().replace(/\/+$/, '');
  }
  setNonEmptyField(cur, 'token', opts.token);
  if (opts['clear-token'] === true) {
    delete cur.token;
  }
  if (opts['clear-proxy'] === true) {
    delete cur.proxy;
  } else if (opts.proxy !== undefined && opts.proxy !== '') {
    const proxy = normalizeProxyUrl(opts.proxy);
    cur.proxy = proxy === '' ? 'direct' : proxy;
  }
  const savedPath = writeUserConfig(cur, env);
  if (opts.json === true) {
    const hasToken = Boolean(cur.token);
    return outJson({ saved: savedPath, config: { ...cur, ...(hasToken ? { token: '***' } : {}) } });
  }
  stdout(`Saved configuration to ${savedPath}`);
  return 0;
}

/**
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
export async function handleConfig(ctx) {
  const sub = ctx.pos[1];
  if (sub === undefined || sub === '' || sub === 'show') {
    return await handleConfigShow(ctx);
  }
  if (sub === 'set') {
    return handleConfigSet(ctx);
  }
  throw new Error(`Unknown config subcommand: ${sub}`);
}

/**
 * @param {Gr8rClient} client
 * @param {CliContext} ctx
 * @returns {Promise<number>}
 */
export async function handleStatus(client, { opts, stdout, outJson }) {
  const raw = await client.request('GET', '/workspace');
  if (opts.json === true) {
    return outJson(raw);
  }
  const ws = asRecord(raw);
  const vocab = rec(ws, 'vocab');
  stdout(`Workspace: ${str(rec(ws, 'ws'), 'name')} (rev ${displayValue(ws['rev'])})`);
  stdout(
    `Statuses:  ${recs(vocab, 'statuses')
      .map(s => str(s, 'id'))
      .join(', ')}`,
  );
  stdout(
    `Labels:    ${recs(vocab, 'labels')
      .map(l => str(l, 'id'))
      .join(', ')}`,
  );
  stdout('');
  stdout(
    formatTable(recs(ws, 'projects'), [
      ['KEY', p => str(p, 'key')],
      ['NAME', p => str(p, 'name')],
      ['STATUS', p => str(p, 'status')],
      ['OPEN', p => num(p, 'openCount')],
      ['DONE', p => num(p, 'doneCount')],
      ['PROGRESS', p => `${num(p, 'progress')}%`],
      ['DUE', p => firstNonEmptyField(p, ['due'], '-')],
    ]),
  );
  return 0;
}
