#!/usr/bin/env node
/* Zero-dependency CLI for Gr8r Studio's domain API. */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { text as readStreamText } from 'node:stream/consumers';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { writeFileAtomic } from '../server/atomic-file.js';
import { isClosedStatus, PRIOS, PSTAT, STATUSES } from '../src/core/constants.js';
import { readAllInboxPages } from '../src/core/inbox-pages.js';
import { Gr8rTransports } from './transports.js';

const DEFAULT_URL = 'https://m1-mbp.tail854973.ts.net:8443';
const TAILSCALE_PROXY = 'http://127.0.0.1:1055';
const PROXY_RETRY_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH']);

export function configFilePath(env = process.env) {
  if (env.GR8R_CONFIG) return env.GR8R_CONFIG;
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'gr8r', 'config.json');
}

let cachedConfig;

export function readUserConfig(env = process.env) {
  const file = configFilePath(env);
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat || stat.isCharacterDevice()) return {};
  const { dev, ino, size, mtimeMs, ctimeMs } = stat;
  const key = JSON.stringify([file, dev, ino, size, mtimeMs, ctimeMs]);
  if (cachedConfig?.key !== key) {
    const raw = fs.readFileSync(file, 'utf8');
    try {
      cachedConfig = { key, config: JSON.parse(raw) };
    } catch {
      throw new Error(`Invalid JSON in configuration file: ${file}`);
    }
  }
  return { ...cachedConfig.config };
}

export function writeUserConfig(next, env = process.env) {
  const file = configFilePath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  return file;
}

export function normalizeApiBase(rawUrl) {
  const trimmed = String(rawUrl || DEFAULT_URL)
    .trim()
    .replace(/\/+$/, '');
  return trimmed.endsWith('/api') ? trimmed : `${trimmed}/api`;
}

function probeTcpPort(host, port, signal) {
  signal?.throwIfAborted();
  return new Promise(resolve => {
    const sock = net.connect({ host, port, signal });
    const done = ok => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(250, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function normalizeProxyUrl(raw) {
  const s = String(raw || '').trim();
  if (!s || s.toLowerCase() === 'direct') return '';
  if (/^https?:\/\//i.test(s)) return s;
  const m = /^(?:[a-z0-9]+:\/\/)?([^/]+)$/i.exec(s);
  return m ? `http://${m[1]}` : s;
}

function rawHttpRequest(targetUrl, { method = 'GET', headers = {}, body, agent, timeoutMs = 20000, signal } = {}) {
  const u = new URL(targetUrl);
  const isHttps = u.protocol === 'https:';
  const payload = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(body);
  const reqHeaders = {
    accept: 'application/json',
    ...(payload ? { 'content-length': payload.length } : {}),
    ...headers,
  };
  const mod = isHttps ? https : http;

  return new Promise((resolve, reject) => {
    let connected = false;
    const fail = err => {
      if (connected && method !== 'GET') err.outcomeUnknown = true;
      reject(err);
    };
    const req = mod.request(
      u,
      {
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
        agent,
        signal,
      },
      res => {
        const chunks = [];
        res.on('error', fail);
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          const text = buffer.toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            /* non-JSON response */
          }
          resolve({ status: res.statusCode || 0, headers: res.headers, buffer, text, json });
        });
      },
    );
    req.once('socket', sock => {
      if (!sock.connecting) connected = true;
      else
        sock.once('connect', () => {
          connected = true;
        });
    });
    req.once('timeout', () => {
      const err = new Error(`Request timed out: ${method} ${u.href}`);
      err.code = connected ? 'ERR_HTTP_REQUEST_TIMEOUT' : 'ETIMEDOUT';
      req.destroy(err);
    });
    req.once('error', fail);
    if (payload) req.write(payload);
    req.end();
  });
}

const SESSION_SCAN_CHUNK_BYTES = 65536;

export function resolveSessionNameFromFile(file) {
  if (!file) return undefined;
  try {
    const fd = fs.openSync(file, 'r');
    let latest;
    try {
      const buf = Buffer.allocUnsafe(SESSION_SCAN_CHUNK_BYTES);
      const decoder = new StringDecoder('utf8');
      let carry = '';
      let offset = 0;
      while (true) {
        const n = fs.readSync(fd, buf, 0, buf.length, offset);
        if (!n) break;
        offset += n;
        const text = carry + decoder.write(buf.subarray(0, n));
        const lastNewline = text.lastIndexOf('\n');
        if (lastNewline < 0) {
          carry = text.length > SESSION_SCAN_CHUNK_BYTES ? '' : text;
          continue;
        }
        const complete = text.slice(0, lastNewline);
        carry = text.slice(lastNewline + 1);
        if (!complete.includes('session_info')) continue;
        for (const line of complete.split('\n')) {
          if (!line.includes('session_info')) continue;
          try {
            const entry = JSON.parse(line);
            if (entry?.type === 'session_info' && typeof entry.name === 'string' && entry.name.trim()) {
              latest = entry.name.trim();
            }
          } catch {
            // Ignore malformed or mid-write journal lines.
          }
        }
      }
      carry += decoder.end();
      if (carry.includes('session_info')) {
        try {
          const entry = JSON.parse(carry);
          if (entry?.type === 'session_info' && typeof entry.name === 'string' && entry.name.trim()) {
            latest = entry.name.trim();
          }
        } catch {
          // Trailing incomplete entry while Pi is writing.
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    return latest;
  } catch {
    // PI_SESSION_FILE is optional and may no longer exist.
  }
}

export function resolveSessionId(env = process.env) {
  return env.PI_SESSION_ID?.trim() || undefined;
}

export function resolveSessionAgent({ name, file, id }) {
  const sessionName = name?.trim() || resolveSessionNameFromFile(file?.trim());
  if (sessionName) return `pi:${sessionName}`;
  const sessionId = id?.trim();
  if (sessionId) {
    const shortId = /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(sessionId) ? sessionId.slice(0, 8) : sessionId;
    return `pi:${shortId}`;
  }
}

function resolveDefaultAgent(explicitAgent, env) {
  if (explicitAgent !== undefined) return nullableOpt(explicitAgent);
  if (env.GR8R_AGENT !== undefined) return nullableOpt(env.GR8R_AGENT);
  return resolveSessionAgent({ name: env.PI_SESSION_NAME, file: env.PI_SESSION_FILE, id: resolveSessionId(env) }) ?? null;
}

export class Gr8rClient {
  #ownsTransports;
  #proxyProbe;

  constructor({ url, token, proxy, agent, env = process.env, sessionId = resolveSessionId(env), signal, transports } = {}) {
    const cfg = readUserConfig(env);
    this.apiBase = normalizeApiBase(url || env.GR8R_URL || cfg.url || DEFAULT_URL);
    this.explicitToken = token || env.GR8R_TOKEN || cfg.token || '';
    this.agent = resolveDefaultAgent(agent, env);
    this.sessionId = sessionId;
    this.signal = signal;
    this.#ownsTransports = !transports;
    this.transports = transports ?? new Gr8rTransports();
    const explicitProxy = proxy ?? env.GR8R_PROXY ?? cfg.proxy;
    const ambientProxy = env.HTTPS_PROXY ?? env.HTTP_PROXY ?? env.ALL_PROXY ?? '';
    const rawProxy = explicitProxy !== undefined ? explicitProxy : ambientProxy;
    const proxyUrl = normalizeProxyUrl(rawProxy);
    const noProxy = env.NO_PROXY ?? env.no_proxy ?? (explicitProxy !== undefined ? '' : 'localhost,127.0.0.1,::1');
    this.selectTransport(proxyUrl, proxyUrl ? noProxy : '');
  }

  destroy() {
    if (this.#ownsTransports) this.transports.destroy();
    this.auth = undefined;
    this.explicitToken = '';
  }

  [Symbol.dispose]() {
    this.destroy();
  }

  selectTransport(proxy, noProxy = '') {
    this.proxy = proxy;
    this.transport = this.transports.get(this.apiBase, proxy, noProxy);
    const { explicitToken } = this;
    const { tokens } = this.transport;
    if (!tokens.has(explicitToken)) tokens.set(explicitToken, { explicitToken, token: explicitToken, generation: 0 });
    this.auth = tokens.get(explicitToken);
  }

  get token() {
    return this.auth?.token;
  }

  async tryProxy(err, signal = this.signal, usedProxy = this.proxy) {
    if (signal?.aborted || err.outcomeUnknown || usedProxy || !PROXY_RETRY_CODES.has(err.code)) return false;
    // A sibling may already have switched while this direct request was in flight.
    if (this.proxy) return true;
    if (!new URL(this.apiBase).hostname.endsWith('.ts.net')) return false;
    const direct = this.transport;
    const p = new URL(TAILSCALE_PROXY);
    // The probe belongs to the client, not whichever batch failed first.
    this.#proxyProbe ??= probeTcpPort(p.hostname, +p.port, this.signal).finally(() => {
      this.#proxyProbe = undefined;
    });
    const reachable = await this.#proxyProbe;
    signal?.throwIfAborted();
    if (this.proxy) return true;
    if (!reachable) return false;
    direct.tokens.delete(this.explicitToken);
    this.selectTransport(TAILSCALE_PROXY);
    return true;
  }

  async sendRaw(apiPath, opts = {}, signal = this.signal) {
    signal?.throwIfAborted();
    return rawHttpRequest(this.apiBase + apiPath, { ...opts, agent: this.transport.agent, signal });
  }

  async fetchToken(signal) {
    const res = await this.sendRaw('/config', {}, signal);
    if (res.status === 200 && res.json?.authRequired && !res.json?.token) {
      throw new Error(
        `Server at ${this.apiBase} requires an explicit token on non-Tailscale routes. Set GR8R_TOKEN, pass --token, or run "gr8r config set --token <token>".`,
      );
    }
    if (res.status !== 200 || !res.json?.token) {
      throw new Error(`Failed to obtain token from ${this.apiBase}/config (HTTP ${res.status})`);
    }
    return res.json.token;
  }

  async ensureToken(signal = this.signal) {
    const { auth, proxy } = this;
    signal?.throwIfAborted();
    if (auth.token) return auth.token;

    // The bootstrap belongs to all waiters, not the first Pi call's signal.
    if (!auth.pending) {
      const controller = new AbortController();
      const pending = { controller, waiters: 0 };
      auth.pending = pending;
      pending.promise = this.fetchToken(controller.signal).then(token => {
        if (auth.pending === pending) {
          auth.token = token;
          auth.generation++;
        }
        return token;
      });
    }
    const pending = auth.pending;
    pending.waiters++;
    const cancelled = Promise.withResolvers();
    const abort = () => cancelled.reject(signal.reason);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      return await Promise.race([pending.promise, cancelled.promise]);
    } catch (err) {
      // Each waiter switches routes before joining the proxy's own bootstrap.
      if (await this.tryProxy(err, signal, proxy)) return this.ensureToken(signal);
      throw err;
    } finally {
      signal?.removeEventListener('abort', abort);
      if (--pending.waiters === 0) {
        auth.pending = undefined;
        if (!auth.token) {
          pending.controller.abort();
          auth.token = auth.explicitToken;
        }
      }
    }
  }

  async authorizedRequest(apiPath, opts, signal = this.signal) {
    const writes = opts.method !== 'GET';
    const send = async token => {
      signal?.throwIfAborted();
      const usedProxy = this.proxy;
      try {
        return await this.sendRaw(
          apiPath,
          {
            ...opts,
            headers: {
              authorization: `Bearer ${token}`,
              ...(this.agent ? { 'x-gr8r-agent': encodeURIComponent(this.agent) } : {}),
              ...opts.headers,
            },
          },
          signal,
        );
      } catch (err) {
        if (await this.tryProxy(err, signal, usedProxy)) return this.authorizedRequest(apiPath, opts, signal);
        if (!writes) throw err;
        throw Object.assign(new Error(err?.message ?? String(err), { cause: err }), { outcomeUnknown: true });
      }
    };
    let res;
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.ensureToken(signal);
      signal?.throwIfAborted();
      const generation = this.auth.generation;
      res = await send(token);
      if (res.status !== 401 && res.status !== 403) break;
      // A concurrent request may have already refreshed the rejected token.
      if (this.auth.generation === generation) this.auth.token = attempt === 0 ? '' : this.auth.explicitToken;
    }
    if (res.status < 200 || res.status >= 300) {
      const detail = res.json?.error || res.text?.trim() || `HTTP ${res.status}`;
      const err = new Error(detail);
      err.status = res.status;
      err.payload = res.json;
      if (writes && res.status >= 500) err.outcomeUnknown = true;
      throw err;
    }
    return res;
  }

  async request(method, apiPath, body, signal = this.signal) {
    const res = await this.authorizedRequest(
      apiPath,
      {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : {},
        body: body !== undefined ? JSON.stringify(body) : undefined,
      },
      signal,
    );
    return res.json;
  }

  async taskViews(refs) {
    const views = [];
    // Limit in-flight reads, but report the first failure in argument order,
    // even when a later key fails faster. Never start another batch on error.
    const batchSize = 6;
    const controller = new AbortController();
    const signal = this.signal ? AbortSignal.any([this.signal, controller.signal]) : controller.signal;
    const fetchView = async ref => this.request('GET', `/tasks/${encodeURIComponent(ref)}`, undefined, signal);
    try {
      for (let i = 0; i < refs.length; i += batchSize) {
        const batch = refs.slice(i, i + batchSize).map(ref => {
          const view = fetchView(ref);
          // Observe early rejections until their turn in the ordered loop.
          view.catch(() => {});
          return view;
        });
        for (const view of batch) views.push(await view);
      }
    } catch (err) {
      controller.abort();
      throw err;
    }
    return views;
  }

  async *patchTasks(refs, patch) {
    if (refs.length === 1) {
      yield await this.request('PATCH', `/tasks/${encodeURIComponent(refs[0])}`, patch);
      return;
    }
    try {
      const { results } = await this.request('PATCH', '/tasks', { refs, patch });
      yield* results;
    } catch (err) {
      const { results, failedRef } = err.payload ?? {};
      if (failedRef !== undefined) {
        yield* results;
        err.message = `Stopped at ${failedRef}: ${err.message}`;
      }
      throw err;
    }
  }

  async markSubtasksDone(ref, targets, { all = false, onMarked, ...fields } = {}) {
    if (all === Boolean(targets?.length)) throw new Error('Pass either subtask targets or all, not both');
    const taskPath = `/tasks/${encodeURIComponent(ref)}`;
    const { task, rev } = await this.request('GET', taskPath);
    const subtasks = task.subtasks || [];
    const ids = all
      ? subtasks.filter(s => !s.done).map(s => s.id)
      : targets.map(target => {
          const id = subtasks.find(s => s.id === target)?.id;
          if (id) return id;
          if (/^[1-9]\d*$/.test(target) && subtasks[Number(target) - 1]) return subtasks[Number(target) - 1].id;
          const matches = subtasks.filter(s => s.title.toLowerCase() === target.toLowerCase());
          if (matches.length > 1) throw new Error(`Multiple subtasks match "${target}" on ${task.key}; use an ID or index`);
          if (!matches.length) throw new Error(`Subtask "${target}" not found on ${task.key}; use an ID, index, or exact title`);
          return matches[0].id;
        });
    const results = [];
    for (const id of new Set(ids)) {
      const result = await this.request('PATCH', `${taskPath}/subtasks/${encodeURIComponent(id)}`, { done: true, ...fields });
      results.push(result);
      onMarked?.(result);
    }
    return { rev: results.at(-1)?.rev ?? rev, task: results.at(-1)?.task ?? task, results };
  }

  async uploadBlob(buf, fileName) {
    const res = await this.authorizedRequest('/blobs', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(fileName) },
      body: buf,
      timeoutMs: 60000,
    });
    return res.json;
  }

  async downloadBlob(blobId) {
    const res = await this.authorizedRequest(`/blobs/${encodeURIComponent(blobId)}?download=1`, { method: 'GET', timeoutMs: 60000 });
    return res.buffer;
  }
}

/* ---------- input & formatting helpers ---------- */
async function resolveTextArg(inlineVal, fileVal, readStdin) {
  if (inlineVal !== undefined && fileVal !== undefined) {
    throw new Error('Pass either inline text or file flag, not both');
  }
  if (fileVal !== undefined) return fs.readFileSync(fileVal, 'utf8');
  if (inlineVal === '-') return await readStdin();
  return inlineVal;
}

export function normalizeTaskStatus(value) {
  const aliases = {
    'in-progress': 'progress',
    in_progress: 'progress',
    started: 'progress',
    active: 'progress',
    working: 'progress',
    'in-review': 'review',
    in_review: 'review',
    pr: 'review',
    completed: 'done',
    closed: 'done',
    shipped: 'done',
    cancelled: 'canceled',
    wontfix: 'canceled',
    dropped: 'canceled',
    queued: 'todo',
    next: 'todo',
  };
  return value
    ?.split(',')
    .map(item => {
      const status = item.trim().toLowerCase();
      return Object.hasOwn(aliases, status) ? aliases[status] : status;
    })
    .join(',');
}

export function taskReceiptOptions({ commit, pr, verified }, sessionId, status) {
  const hasReceipt = commit !== undefined || pr !== undefined || verified !== undefined;
  return {
    ...(hasReceipt ? { commit, pr, verified } : {}),
    ...(sessionId && (hasReceipt || status === 'done') ? { sessionId } : {}),
  };
}

function splitCsvList(values) {
  if (!values) return undefined;
  const arr = Array.isArray(values) ? values : [values];
  const out = [];
  for (const item of arr) {
    for (const part of String(item).split(',')) {
      const v = part.trim();
      if (v) out.push(v);
    }
  }
  return out;
}

function nullableOpt(val) {
  if (val === undefined) return undefined;
  const s = String(val).trim();
  return !s || s.toLowerCase() === 'none' || s.toLowerCase() === 'null' || s.toLowerCase() === 'clear' ? null : s;
}

function pad(str, width) {
  const s = String(str ?? '');
  return s.length >= width ? s : s + ' '.repeat(width - s.length);
}

function clipText(str, max = 110) {
  const s = String(str ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function formatTable(rows, columns) {
  if (!rows.length) return '(none)';
  const widths = columns.map(([header, getter]) => Math.min(68, Math.max(header.length, ...rows.map(r => String(getter(r) ?? '').length))));
  const head = columns.map(([h], i) => (i === columns.length - 1 ? h : pad(h, widths[i]))).join('  ');
  const lines = rows.map(r =>
    columns
      .map(([, getter], i) => {
        const raw = String(getter(r) ?? '');
        const clipped = raw.length > 68 && i < columns.length - 1 ? raw.slice(0, 67) + '…' : raw;
        return i === columns.length - 1 ? clipped : pad(clipped, widths[i]);
      })
      .join('  '),
  );
  return [head, ...lines].join('\n');
}

export const projectArchiveNote = p => (p.archived ? ' (archived)' : '');
export const taskArchiveNote = t => `${t.archived ? ' (task archived)' : ''}${t.projectArchived ? ' (project archived)' : ''}`;
const formatTaskStatus = t => t.status + taskArchiveNote(t);

export function formatTaskDetail(payload) {
  const { rev, task: t, subIssues = [], comments = [] } = payload;
  const lines = [
    `${t.key}  ${t.title}`,
    `Status: ${formatTaskStatus(t)} | Priority: ${t.priority} | Project: ${t.projectKey || t.project} (${t.projectName || ''}) | Rev: ${rev}`,
    `Assignee: ${t.assigneeName || 'Unassigned'}${t.due ? ` | Due: ${t.due}` : ''}${t.start ? ` | Start: ${t.start}` : ''}${t.estimate ? ` | Est: ${t.estimate}` : ''}`,
  ];
  if (t.claimedBy) lines.push(`Claimed by: ${t.claimedBy}${t.claimedAt ? ` (${new Date(t.claimedAt).toISOString()})` : ''}`);
  if (t.parentKey) lines.push(`Parent: ${t.parentKey}${t.parentTitle ? ` (${t.parentTitle})` : ''}`);
  if (t.discoveredFromKey) lines.push(`Discovered from: ${t.discoveredFromKey}`);
  if (t.spawnedTasks?.length) lines.push(`Spawned follow-ups: ${t.spawnedTasks.map(other => other.key).join(', ')}`);
  if (t.receipt) {
    const entries = ['summary', 'commit', 'pr', 'verified', 'agent'].filter(key => t.receipt[key]);
    if (entries.length) lines.push('Receipt:', ...entries.map(key => `  ${key}: ${t.receipt[key]}`));
  }
  if (t.labels?.length) lines.push(`Labels: ${t.labels.join(', ')}`);
  if (t.depKeys?.length) {
    const openSuffix = t.openDepKeys?.length ? ` (open: ${t.openDepKeys.join(', ')})` : ' (all resolved)';
    lines.push(`Blocked by: ${t.depKeys.join(', ')}${openSuffix}`);
  }
  if (t.blocksKeys?.length) {
    lines.push(`Blocks: ${t.blocksKeys.join(', ')}`);
  }
  if (t.prs?.length) {
    lines.push('Pull requests:');
    for (const pr of t.prs) {
      const stateTag = pr.state === 'open' && pr.draft ? 'draft' : pr.state;
      lines.push(`  [${stateTag}] ${pr.repo}#${pr.number}  ${pr.title || ''}  ${pr.url}`.replace(/\s{2,}/g, '  '));
    }
  }
  if (t.attachments?.length) {
    lines.push(
      `Attachments (${t.attachments.length}): ${t.attachments
        .map(a => `${a.id ? `[${a.id}] ` : ''}${a.name} (${a.size}${a.blobId ? ', persisted' : ''})`)
        .join(', ')}`,
    );
  }
  if (t.descMarkdown) lines.push('', '--- Description ---', t.descMarkdown);
  if (subIssues.length) {
    lines.push('', `--- Sub-issues (${t.childDoneCount ?? 0}/${t.childCount ?? subIssues.length}) ---`);
    for (const c of subIssues) {
      lines.push(`- [${c.status}] ${c.key}  ${c.title}${c.assigneeName ? ` (@${c.assigneeName})` : ''}`);
    }
  }
  if (t.subtasks?.length) {
    lines.push('', `--- Subtasks (${t.subtaskDoneCount}/${t.subtaskCount}) ---`);
    for (const s of t.subtasks) {
      lines.push(`- [${s.done ? 'x' : ' '}] ${s.id}  ${s.title}${s.due ? ` (due ${s.due})` : ''}`);
      if (s.note) lines.push(`    note: ${s.note}`);
    }
  }
  if (comments.length) {
    lines.push('', `--- Comments (${comments.length}) ---`);
    for (const c of comments) {
      const who = `${c.byName || c.by}${c.agent ? ` [${c.agent}]` : ''}`;
      lines.push(`[${c.id}] ${who}${c.needsOwner ? ' [NEEDS OWNER]' : ''} (${new Date(c.at).toISOString()}): ${c.text}`);
    }
  }
  return lines.join('\n');
}

const HELP = `gr8r — CLI for Gr8r Studio

Usage:
  gr8r [--url URL] [--token TOKEN] [--proxy URL] [--json] <command> ...

Commands:
  status                                    Show workspace overview, projects, and vocabulary
  config show                               Show resolved URL, config path, proxy, and connectivity
  config set [--url URL] [--proxy URL]      Save defaults to ~/.config/gr8r/config.json

  projects [--archived]                     List projects
  project view <key-or-id>                  Inspect a project and its tasks
  project create <name> [--key KEY] ...     Create a project
  project update <ref> [--status ...] ...   Update a project or its milestones
  project delete <ref> --yes                Permanently delete a project and its tasks

  labels                                    List workspace labels
  label create <name> [--id ID] [--color C] Create a custom workspace label
  label update <ref> [--name N] [--color C] Rename or recolor a label
  label delete <ref> --yes                  Delete a label and detach from tasks

  tasks [-p PROJECT] [--ready] ...          List/filter tasks (--ready: unblocked & unclaimed)
  task view <ref> [<ref> ...]                Inspect tasks, Markdown descriptions, subtasks, comments
  task create <title> -p PROJECT ...        Create a task (--dep, --desc - reads Markdown from stdin)
  task update <ref> [<ref> ...] [flags]      Update task fields, one task at a time
  task claim <ref> [--ttl 4h] [--agent NAME] Atomically claim a task for an agent session
  task claim --next [-p PROJECT] [-l LABEL] Atomically claim highest-priority ready task
  task release <ref> [--status todo]        Release an active agent claim
  task start <ref> [-a me]                  Move task to 'progress'
  task done <ref> [<ref> ...]                Complete tasks (and optionally post a comment)
  task cancel <ref> [<ref> ...]              Cancel tasks (and optionally post rationale)
  task reopen <ref> [--status todo]         Reopen a completed task
  task delete <ref> --yes                   Permanently delete a task

  subtask add <task> <title> [--note TEXT]  Add a subtask
  subtask update <task> <sub-id> [flags]    Update a subtask (--done / --undone / --note / --due)
  subtask list <task>                       List subtasks with indices
  subtask done <task> (<target...> | --all) Complete subtasks by ID, index, or exact title
  subtask undone <task> <sub-id>            Mark a subtask incomplete
  subtask promote <task> <sub-id>           Promote a subtask into a standalone task
  subtask remove <task> <sub-id>            Delete a subtask

  comment list <task>                       List task comments
  comment add <task> [text] [--needs-owner] Post a comment (--needs-owner flags owner Inbox)
  comment update <task> <comment-id> [text] Edit a comment or change its owner alert flag
  comment delete <task> <comment-id>        Delete a comment

  inbox [--unread] [--type blocker|...]     List Inbox notifications (blockers, mentions, updates)
  inbox read <id | --all> [-p PROJECT]      Mark one or all Inbox notifications read
  inbox unread <id>                         Mark an Inbox notification unread

  attach <task-or-project> <path> [--name]  Upload & attach a screenshot/file to a task or project
  files [-p PROJECT] [-t TASK]              List project/task attachments
  file download <file-id> [-o PATH]         Download an attachment's persisted blob
  file delete <file-id> --yes               Delete an attachment from project & task

  docs [-p PROJECT]                         List Markdown Project Docs
  doc view <id-or-slug> [-p PROJECT]        Read a Project Doc as Markdown
  doc create <title> -p PROJECT [--body -]  Create a Markdown Project Doc
  doc update <id-or-slug> [-p PROJECT] ...  Update or --append Markdown to a Project Doc
  doc delete <id-or-slug> [-p PROJECT] -y   Delete a Project Doc

  pr-sync --url <PR-URL> [--url <PR-URL>]   Refresh pull requests from GitHub
  pr-sync --task <task-ref>                 Refresh every linked pull request for a task
  pr-sync [--file -] | [--repo R --pr N ..] Link PR metadata to tasks & sync status
  search <query>                            Search tasks, projects, people, files, and comments
  activity [-p PROJECT] [-t TASK] [--limit] Show recent workspace activity
`;

const GLOBAL_FLAGS = new Set(['help', 'json', 'url', 'token', 'proxy', 'agent']);
const RECEIPT_FLAGS = ['commit', 'pr', 'verified'];

const TASK_UPDATE_FLAGS = [
  'title',
  'priority',
  'assignee',
  'project',
  'parent',
  'due',
  'start',
  'estimate',
  'label',
  'labels',
  'add-label',
  'remove-label',
  'deps',
  'dep',
  'add-dep',
  'remove-dep',
  'desc',
  'desc-file',
  'append-desc',
  'recur',
  'fav',
  'no-fav',
  'archive',
  'restore',
  'needs-owner',
  'if-rev',
  'comment',
  'discovered-from',
  ...RECEIPT_FLAGS,
];

const PR_METADATA_FLAGS = ['repo', 'pr', 'merged', 'state', 'draft', 'title', 'head', 'pr-url', 'merged-at', 'body', 'body-file'];

const COMMAND_FLAGS = {
  status: [],
  projects: ['archived'],
  labels: [],
  tasks: ['project', 'parent', 'status', 'priority', 'assignee', 'label', 'labels', 'due', 'query', 'sort', 'dir', 'limit', 'archived', 'ready', 'claimed'],
  attach: ['name', 'task', 'project'],
  files: ['project', 'task', 'type'],
  docs: ['project'],
  'pr-sync': ['task', 'file', ...PR_METADATA_FLAGS],
  search: ['query'],
  activity: ['project', 'task', 'limit'],
  config: {
    '': [],
    show: [],
    set: ['clear-token', 'clear-proxy', 'url', 'token', 'proxy'],
  },
  project: {
    view: ['archived'],
    create: ['name', 'key', 'desc', 'desc-file', 'status', 'color', 'icon', 'lead', 'team', 'start', 'due', 'fav', 'private', 'add-milestone'],
    update: [
      'name',
      'desc',
      'desc-file',
      'status',
      'color',
      'icon',
      'lead',
      'team',
      'start',
      'due',
      'fav',
      'no-fav',
      'archive',
      'restore',
      'remove-milestone',
      'add-milestone',
      'if-rev',
    ],
    delete: ['yes'],
  },
  label: {
    create: ['name', 'id', 'color'],
    update: ['name', 'color'],
    delete: ['yes'],
  },
  task: {
    view: [],
    create: [
      'title',
      'project',
      'parent',
      'status',
      'priority',
      'assignee',
      'due',
      'start',
      'estimate',
      'label',
      'labels',
      'add-label',
      'deps',
      'dep',
      'add-dep',
      'desc',
      'desc-file',
      'subtask',
      'recur',
      'fav',
      'needs-owner',
      'discovered-from',
      ...RECEIPT_FLAGS,
    ],
    claim: ['next', 'force', 'project', 'parent', 'label', 'labels', 'priority', 'assignee', 'status', 'ttl'],
    release: ['status'],
    update: ['status', ...TASK_UPDATE_FLAGS],
    reopen: ['status', ...TASK_UPDATE_FLAGS],
    start: TASK_UPDATE_FLAGS,
    done: TASK_UPDATE_FLAGS,
    cancel: TASK_UPDATE_FLAGS,
    delete: ['yes'],
  },
  subtask: {
    list: [],
    add: ['title', 'note', 'due', 'assignee', 'done'],
    update: ['done', 'undone', 'title', 'note', 'due', 'assignee'],
    done: ['done', 'undone', 'title', 'note', 'due', 'assignee', 'all'],
    undone: ['done', 'undone', 'title', 'note', 'due', 'assignee'],
    promote: [],
    remove: [],
  },
  comment: {
    list: [],
    add: ['body', 'body-file', 'needs-owner'],
    update: ['body', 'body-file', 'needs-owner', 'clear-needs-owner'],
    delete: [],
  },
  inbox: {
    '': ['unread', 'project', 'task', 'type', 'limit'],
    read: ['all', 'project', 'task', 'type'],
    unread: [],
  },
  file: {
    download: ['output'],
    delete: ['yes'],
  },
  doc: {
    view: ['project'],
    create: ['title', 'project', 'slug', 'pinned', 'body', 'desc', 'body-file', 'desc-file'],
    update: ['project', 'title', 'slug', 'pinned', 'unpinned', 'body', 'desc', 'body-file', 'desc-file', 'append', 'append-desc'],
    delete: ['project', 'yes'],
  },
};

const COMMAND_HELP = {
  status: ['', '--json'],
  projects: ['', '--archived'],
  labels: ['', '--json'],
  tasks: ['', '-p PID --status open'],
  attach: ['(<task-or-project-ref> <path> | <path> -t TASK | <path> -p PROJECT)', 'PID-201 ./screenshot.png'],
  files: ['', '-t PID-201'],
  docs: ['', '-p PID'],
  'pr-sync': [
    '[--url <PR-URL> ... | <PR-URL> ... | --task <task-ref> | <json-file> | --file <path-or-> | --repo <owner/name> --pr <number>]',
    '--task PID-201',
    '--url https://github.com/owner/repo/pull/42',
    '--repo owner/repo --pr 42 --state open',
  ],
  search: ['(<query> | --query <text>)', '"release notes"'],
  activity: ['', '-p PID --limit 20'],
  'config show': ['', '--json'],
  'config set': ['', '--proxy direct'],
  'project view': ['<project-ref>', 'PID'],
  'project create': ['(<name> | --name <text>)', '"Release Planning" --key PID --status planning'],
  'project update': ['<project-ref>', 'PID --status active'],
  'project delete': ['<project-ref> --yes', 'PID --yes'],
  'label create': ['(<name> | --name <text>)', '"Infrastructure" --color indigo'],
  'label update': ['<label-ref>', 'infra --name "Platform"'],
  'label delete': ['<label-ref> --yes', 'infra --yes'],
  'task view': ['<task-ref> [<task-ref> ...]', 'PID-201 PID-202'],
  'task create': ['(<title> | --title <text>)', '"Write release notes" -p PID --priority high', '"Draft a runbook" -p PID --desc - < runbook.md'],
  'task update': ['<task-ref> [<task-ref> ...]', 'PID-201 --status progress --due 2026-12-01'],
  'task claim': ['(<task-ref> | --next)', 'PID-201 --agent worker-a --ttl 4h', '--next -p PID --agent worker-a'],
  'task release': ['<task-ref>', 'PID-201 --status todo'],
  'task start': ['<task-ref>', 'PID-201 -a me'],
  'task done': ['<task-ref> [<task-ref> ...]', 'PID-201 PID-202 --comment "Verified the release."'],
  'task cancel': ['<task-ref> [<task-ref> ...]', 'PID-201 --comment "Superseded by PID-202."'],
  'task reopen': ['<task-ref>', 'PID-201 --status todo'],
  'task delete': ['<task-ref> --yes', 'PID-201 --yes'],
  'subtask list': ['<task-ref>', 'PID-201'],
  'subtask add': ['<task-ref> (<title> | --title <text>)', 'PID-201 "Check the screenshots"'],
  'subtask update': ['<task-ref> <subtask-id>', 'PID-201 s_01_1 --note "Ready for review."'],
  'subtask done': ['<task-ref> (<target> ... | --all)', 'PID-201 1 2 --note "Verified."', 'PID-201 --all'],
  'subtask undone': ['<task-ref> <subtask-id>', 'PID-201 s_01_1'],
  'subtask promote': ['<task-ref> <subtask-id>', 'PID-201 s_01_1'],
  'subtask remove': ['<task-ref> <subtask-id>', 'PID-201 s_01_1'],
  'comment list': ['<task-ref>', 'PID-201'],
  'comment add': ['<task-ref> [<text> | --body <text-or-> | --body-file <path>]', 'PID-201 "Ready for review." --needs-owner'],
  'comment update': ['<task-ref> <comment-id> [<text>]', 'PID-201 c_01_1 --clear-needs-owner'],
  'comment delete': ['<task-ref> <comment-id>', 'PID-201 c_01_1'],
  inbox: ['', '--unread -p PID'],
  'inbox read': ['(<notification-id> | --all)', '--all -p PID'],
  'inbox unread': ['<notification-id>', 'n_01_1'],
  'file download': ['<file-id>', 'f_01_1 -o ./screenshot.png'],
  'file delete': ['<file-id> --yes', 'f_01_1 --yes'],
  'doc view': ['<id-or-slug>', 'release-runbook -p PID'],
  'doc create': ['(<title> | --title <text>)', '"Release Runbook" -p PID --body-file runbook.md'],
  'doc update': ['<id-or-slug>', 'release-runbook -p PID --append "Check the build logs."'],
  'doc delete': ['<id-or-slug> --yes', 'release-runbook -p PID --yes'],
};

const COMMAND_ALIASES = {
  workspace: ['status'],
  'project get': ['project', 'view'],
  'project show': ['project', 'view'],
  'project ls': ['projects'],
  'project list': ['projects'],
  'label add': ['label', 'create'],
  'label remove': ['label', 'delete'],
  'task get': ['task', 'view'],
  'task show': ['task', 'view'],
  'task edit': ['task', 'update'],
  'task set': ['task', 'update'],
  'task close': ['task', 'done'],
  'task complete': ['task', 'done'],
  'task finish': ['task', 'done'],
  'task rm': ['task', 'delete'],
  'task del': ['task', 'delete'],
  'task ls': ['tasks'],
  'task list': ['tasks'],
  'task comment': ['comment', 'add'],
  'subtask check': ['subtask', 'done'],
  'subtask ls': ['subtask', 'list'],
  'subtask delete': ['subtask', 'remove'],
  'comment remove': ['comment', 'delete'],
  'inbox list': ['inbox'],
  'file remove': ['file', 'delete'],
  'doc get': ['doc', 'view'],
  'doc show': ['doc', 'view'],
  'doc ls': ['docs'],
  'doc list': ['docs'],
  'doc remove': ['doc', 'delete'],
};

function resolveCommand(pos) {
  for (const length of [2, 1]) {
    const label = pos.slice(0, length).join(' ');
    if (Object.hasOwn(COMMAND_ALIASES, label)) return { pos: [...COMMAND_ALIASES[label], ...pos.slice(length)], alias: label };
  }
  return { pos };
}

function showCommandHelp([cmd, sub], options, { stdout, stderr }, alias) {
  if (!Object.hasOwn(COMMAND_FLAGS, cmd)) {
    stderr(`Unknown command: ${cmd}. Run "gr8r --help" for usage.`);
    return 1;
  }

  const entry = COMMAND_FLAGS[cmd];
  const hasSubcommands = !Array.isArray(entry);
  const label = hasSubcommands && sub ? `${cmd} ${sub}` : cmd;
  if (hasSubcommands && sub && !Object.hasOwn(entry, sub)) {
    stderr(`Unknown subcommand: ${label}. Run "gr8r ${cmd} --help" for subcommands or "gr8r --help" for all commands.`);
    return 1;
  }

  const formatFlag = flag => {
    const { short, type, multiple } = options[flag];
    const name = `${short ? `-${short}, ` : ''}--${flag}`;
    if (type === 'boolean') return name;
    let value = 'value';
    if (flag === 'status') {
      const statuses = cmd === 'project' ? Object.keys(PSTAT) : STATUSES.map(({ id }) => id);
      if (cmd === 'tasks') statuses.push('open');
      value = (label === 'task claim' ? statuses.filter(id => !isClosedStatus(id)) : statuses).join('|');
    } else if (flag === 'priority') value = PRIOS.map(({ id }) => id).join('|');
    else if (flag === 'state') value = 'open|merged|closed';
    return `${name} <${value}>${multiple && flag !== 'url' ? ' (repeatable)' : ''}`;
  };

  const flags = hasSubcommands ? entry[sub || ''] : entry;
  const commandFlags = flags?.filter(flag => !GLOBAL_FLAGS.has(flag)) ?? [];
  const subcommands = hasSubcommands && !sub ? Object.keys(entry).filter(Boolean) : [];
  const [syntax, ...examples] = flags ? COMMAND_HELP[label === 'config' ? 'config show' : label] : ['<subcommand> [flags]', `${subcommands[0]} --help`];
  const usage = [`Usage: gr8r ${alias ?? label}`, syntax, commandFlags.length ? '[flags]' : ''].filter(Boolean).join(' ');
  const lines = [usage];
  if (subcommands.length) lines.push('', `Subcommands: ${subcommands.join(', ')}`, `Run "gr8r ${cmd} <subcommand> --help" for details.`);
  if (commandFlags.length) lines.push('', 'Command flags:', ...commandFlags.map(flag => `  ${formatFlag(flag)}`));
  lines.push(
    '',
    `Global flags: ${[...GLOBAL_FLAGS].map(formatFlag).join('; ')}`,
    '',
    examples.length === 1 ? 'Example:' : 'Examples:',
    ...examples.map(example => `  gr8r ${alias ?? label} ${example}`),
  );
  if (cmd === 'pr-sync') lines.push('', 'To set the Gr8r server URL, put the global --url before pr-sync.');
  stdout(lines.join('\n'));
  return 0;
}

function validateCommandFlags(cmd, sub, opts) {
  const entry = Object.hasOwn(COMMAND_FLAGS, cmd) ? COMMAND_FLAGS[cmd] : null;
  if (!entry) return;
  let flagList;
  let cmdLabel;
  if (Array.isArray(entry)) {
    flagList = entry;
    cmdLabel = cmd;
  } else {
    const subKey = sub || '';
    if (!Object.hasOwn(entry, subKey)) return;
    flagList = entry[subKey];
    cmdLabel = subKey ? `${cmd} ${subKey}` : cmd;
  }
  const allowed = new Set(flagList);
  for (const flag of Object.keys(opts)) {
    if (opts[flag] === undefined || GLOBAL_FLAGS.has(flag) || allowed.has(flag)) continue;
    throw new Error(`Flag --${flag} is not supported for "${cmdLabel}"`);
  }
}

function unexpectedOperand(label, value, hint = `Run: gr8r ${label} --help`) {
  throw new Error(`Unexpected argument ${JSON.stringify(value)} for "${label}". ${hint}`);
}

function validateOperands([cmd, sub, ...rest], opts) {
  if (!Object.hasOwn(COMMAND_FLAGS, cmd)) return;
  const nested = !Array.isArray(COMMAND_FLAGS[cmd]);
  if (nested && !Object.hasOwn(COMMAND_FLAGS[cmd], sub || '')) {
    if (cmd === 'inbox') unexpectedOperand(cmd, sub);
    return;
  }
  const label = nested && sub ? `${cmd} ${sub}` : cmd;
  const operands = nested ? rest : [sub, ...rest].filter(value => value !== undefined);
  let max = nested ? 1 : 0;
  switch (label) {
    case 'config':
    case 'config show':
    case 'config set':
    case 'inbox':
      max = 0;
      break;
    case 'inbox read':
      max = opts.all ? 0 : 1;
      break;
    case 'task claim':
      max = opts.next ? 0 : 1;
      break;
    case 'project create':
    case 'label create':
      max = opts.name !== undefined ? 0 : 1;
      break;
    case 'task create':
    case 'doc create':
      max = opts.title !== undefined ? 0 : 1;
      break;
    case 'subtask add':
      max = opts.title !== undefined ? 1 : 2;
      break;
    case 'subtask update':
    case 'subtask undone':
    case 'subtask promote':
    case 'subtask remove':
    case 'comment delete':
      max = 2;
      break;
    case 'comment add':
    case 'comment update':
      max = (label === 'comment add' ? 1 : 2) + (opts.body === undefined && opts['body-file'] === undefined ? 1 : 0);
      break;
    case 'attach':
      max = opts.task ? 1 : 2;
      break;
    case 'search':
      max = opts.query !== undefined ? 0 : Infinity;
      break;
    case 'subtask done':
      max = opts.all ? 1 : Infinity;
      break;
    case 'task view':
    case 'task update':
    case 'task done':
    case 'task cancel':
    case 'pr-sync': // The source determines the allowed operands.
      max = Infinity;
      break;
  }
  if (operands.length > max) {
    const hint = label === 'tasks' ? 'To filter by project, use: gr8r tasks -p ' + operands[max] : undefined;
    unexpectedOperand(label, operands[max], hint);
  }
}

function normalizeFlagAliases(cmd, sub, opts) {
  if (cmd === 'task' && ['create', 'update'].includes(sub) && opts.body !== undefined) {
    if (opts.desc !== undefined || opts.description !== undefined) throw new Error('Pass only one of --desc, --description, or --body');
    opts.desc = opts.body;
    delete opts.body;
  }
  if (opts.description !== undefined) {
    if (opts.desc !== undefined) throw new Error('Pass either --desc or --description, not both');
    opts.desc = opts.description;
    delete opts.description;
  }
  if (opts.tag) {
    opts.label = [...(opts.label || []), ...opts.tag];
    delete opts.tag;
  }
  if (opts['depends-on'] || opts['blocked-by']) {
    const flag = cmd === 'task' && sub === 'create' ? 'dep' : 'add-dep';
    opts[flag] = [...(opts[flag] || []), ...(opts['depends-on'] || []), ...(opts['blocked-by'] || [])];
    delete opts['depends-on'];
    delete opts['blocked-by'];
  }
  if (cmd === 'task' || cmd === 'tasks') opts.status = normalizeTaskStatus(opts.status);
}

function parseClaimTtl(raw) {
  if (raw === undefined) return undefined;
  const match = /^(\d+)([mh])?$/i.exec(raw.trim());
  const ms = match ? Number(match[1]) * (match[2]?.toLowerCase() === 'h' ? 3600000 : 60000) : NaN;
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error(`Invalid --ttl "${raw}": use positive minutes (240 or 240m) or hours (4h)`);
  return ms;
}

function downloadName(name) {
  // Check both separator styles, even when the CLI is running on Unix.
  if (typeof name !== 'string' || !name.trim() || name === '.' || name === '..' || name.includes('\0') || path.win32.basename(name) !== name) {
    throw new Error('Unsafe remote filename. Specify a local destination with --output PATH.');
  }
  return name;
}

function parsePullRequestUrl(raw) {
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)(?:\/(?:files|commits|checks)\/?)?\/?(?:[?#].*)?$/i.exec(raw);
  if (!match || !Number.isSafeInteger(Number(match[2]))) throw new Error(`Expected a GitHub pull request URL, got "${raw}"`);
  return { repo: match[1], number: Number(match[2]) };
}

async function fetchPullRequest({ repo, number }, token, task) {
  const res = await fetch(`https://api.github.com/repos/${repo}/pulls/${number}`, {
    headers: { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    redirect: 'error',
  });
  if (!res.ok) {
    const hint = [401, 403, 404].includes(res.status) ? ' Check repository access or set GITHUB_TOKEN for private pull requests.' : '';
    throw new Error(`GitHub could not load ${repo}#${number} (HTTP ${res.status}).${hint}`);
  }
  const j = await res.json();
  const headRef = j.head?.ref;
  const mentionsTask = task ? new RegExp(`(?<![A-Za-z0-9])${RegExp.escape(task.key)}(?![A-Za-z0-9])`, 'i').test([j.title, headRef, j.body].join('\n')) : true;
  return {
    repo,
    number,
    title: j.title,
    url: j.html_url,
    headRef,
    state: j.state,
    merged: j.merged,
    draft: j.draft,
    createdAt: j.created_at,
    updatedAt: j.updated_at,
    mergedAt: j.merged_at || null,
    ...(mentionsTask ? { body: j.body } : {}),
  };
}

export async function runCli(argv, io = {}) {
  const stdout = io.stdout || (s => process.stdout.write(s + '\n'));
  const stderr = io.stderr || (s => process.stderr.write(s + '\n'));
  const env = io.env || process.env;
  let stdin;
  const readStdin = async () => {
    if (stdin !== undefined) return stdin;
    stdin = io.readStdin ? await io.readStdin() : await readStreamText(process.stdin);
    return stdin;
  };

  const parseConfig = {
    args: argv,
    allowPositionals: true,
    strict: true,
    tokens: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      json: { type: 'boolean' },
      url: { type: 'string', multiple: true },
      token: { type: 'string' },
      proxy: { type: 'string' },
      agent: { type: 'string' },
      'clear-token': { type: 'boolean' },
      'clear-proxy': { type: 'boolean' },
      project: { type: 'string', short: 'p' },
      parent: { type: 'string' },
      task: { type: 'string', short: 't' },
      status: { type: 'string', short: 's' },
      priority: { type: 'string' },
      assignee: { type: 'string', short: 'a' },
      label: { type: 'string', short: 'l', multiple: true },
      tag: { type: 'string', multiple: true },
      labels: { type: 'string' },
      'add-label': { type: 'string', multiple: true },
      'remove-label': { type: 'string', multiple: true },
      deps: { type: 'string' },
      dep: { type: 'string', multiple: true },
      'add-dep': { type: 'string', multiple: true },
      'remove-dep': { type: 'string', multiple: true },
      'depends-on': { type: 'string', multiple: true },
      'blocked-by': { type: 'string', multiple: true },
      due: { type: 'string' },
      start: { type: 'string' },
      estimate: { type: 'string' },
      desc: { type: 'string', short: 'd' },
      description: { type: 'string' },
      'desc-file': { type: 'string' },
      'append-desc': { type: 'string' },
      append: { type: 'string' },
      slug: { type: 'string' },
      pinned: { type: 'boolean' },
      unpinned: { type: 'boolean' },
      output: { type: 'string', short: 'o' },
      subtask: { type: 'string', multiple: true },
      note: { type: 'string' },
      body: { type: 'string' },
      'body-file': { type: 'string' },
      file: { type: 'string', short: 'f' },
      repo: { type: 'string' },
      pr: { type: 'string' },
      commit: { type: 'string' },
      verified: { type: 'string' },
      'discovered-from': { type: 'string' },
      state: { type: 'string' },
      head: { type: 'string' },
      'pr-url': { type: 'string' },
      'merged-at': { type: 'string' },
      merged: { type: 'boolean' },
      draft: { type: 'boolean' },
      comment: { type: 'string' },
      id: { type: 'string' },
      title: { type: 'string' },
      name: { type: 'string' },
      key: { type: 'string' },
      color: { type: 'string' },
      icon: { type: 'string' },
      lead: { type: 'string' },
      team: { type: 'string' },
      recur: { type: 'string' },
      query: { type: 'string', short: 'q' },
      sort: { type: 'string' },
      dir: { type: 'string' },
      limit: { type: 'string', short: 'n' },
      'if-rev': { type: 'string' },
      'add-milestone': { type: 'string', multiple: true },
      'remove-milestone': { type: 'string', multiple: true },
      archived: { type: 'boolean' },
      ready: { type: 'boolean' },
      claimed: { type: 'string' },
      next: { type: 'boolean' },
      force: { type: 'boolean' },
      ttl: { type: 'string' },
      'needs-owner': { type: 'boolean' },
      'clear-needs-owner': { type: 'boolean' },
      unread: { type: 'boolean' },
      all: { type: 'boolean' },
      type: { type: 'string' },
      archive: { type: 'boolean' },
      restore: { type: 'boolean' },
      fav: { type: 'boolean' },
      'no-fav': { type: 'boolean' },
      private: { type: 'boolean' },
      done: { type: 'boolean' },
      undone: { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
    },
  };
  const { values: opts, positionals, tokens } = parseArgs(parseConfig);
  const { pos, alias } = resolveCommand(positionals);

  if (!pos.length) {
    stdout(HELP.trimEnd());
    return 0;
  }
  if (opts.help) return showCommandHelp(pos, parseConfig.options, { stdout, stderr }, alias);

  const outJson = data => {
    stdout(JSON.stringify(data, null, 2));
    return 0;
  };

  const cmd = pos[0];
  const sub = pos[1];
  const commandIndex = tokens.find(token => token.kind === 'positional').index;
  const prUrls = [];
  if (cmd === 'pr-sync') {
    const urls = tokens.filter(token => token.kind === 'option' && token.name === 'url');
    opts.url = urls.filter(token => token.index < commandIndex).map(token => token.value);
    prUrls.push(...urls.filter(token => token.index > commandIndex).map(token => token.value));
  }
  opts.url = opts.url?.at(-1);
  normalizeFlagAliases(cmd, sub, opts);
  validateCommandFlags(cmd, sub, opts);
  validateOperands(pos, opts);

  if (cmd === 'config') {
    if (!sub || sub === 'show') {
      using client = new Gr8rClient({ url: opts.url, token: opts.token, proxy: opts.proxy, env });
      let statusInfo;
      try {
        const ws = await client.request('GET', '/workspace');
        statusInfo = { reachable: true, rev: ws.rev, workspace: ws.ws?.name, projects: ws.projects?.length ?? 0 };
      } catch (err) {
        statusInfo = { reachable: false, error: err.message };
      }
      const info = {
        configFile: configFilePath(env),
        apiBase: client.apiBase,
        proxy: client.proxy || null,
        ...statusInfo,
      };
      if (opts.json) return outJson(info);
      stdout(`API:       ${info.apiBase}`);
      stdout(`Config:    ${info.configFile}`);
      stdout(`Proxy:     ${info.proxy || '(direct)'}`);
      stdout(
        info.reachable
          ? `Status:    connected (workspace "${info.workspace}", rev ${info.rev}, ${info.projects} projects)`
          : `Status:    unreachable (${info.error})`,
      );
      return info.reachable ? 0 : 1;
    }
    if (sub === 'set') {
      const cur = readUserConfig(env);
      if (opts.url) cur.url = opts.url.trim().replace(/\/+$/, '');
      if (opts.token) cur.token = opts.token;
      if (opts['clear-token']) delete cur.token;
      if (opts.proxy) cur.proxy = opts.proxy.trim();
      if (opts['clear-proxy']) delete cur.proxy;
      const savedPath = writeUserConfig(cur, env);
      if (opts.json) return outJson({ saved: savedPath, config: { ...cur, ...(cur.token ? { token: '***' } : {}) } });
      stdout(`Saved configuration to ${savedPath}`);
      return 0;
    }
    throw new Error(`Unknown config subcommand: ${sub}`);
  }

  using client = new Gr8rClient({ url: opts.url, token: opts.token, proxy: opts.proxy, agent: opts.agent, env });

  if (cmd === 'status') {
    const ws = await client.request('GET', '/workspace');
    if (opts.json) return outJson(ws);
    stdout(`Workspace: ${ws.ws?.name} (rev ${ws.rev})`);
    stdout(`Statuses:  ${ws.vocab.statuses.map(s => s.id).join(', ')}`);
    stdout(`Labels:    ${ws.vocab.labels.map(l => l.id).join(', ')}`);
    stdout('');
    stdout(
      formatTable(ws.projects, [
        ['KEY', p => p.key],
        ['NAME', p => p.name],
        ['STATUS', p => p.status],
        ['OPEN', p => p.openCount],
        ['DONE', p => p.doneCount],
        ['PROGRESS', p => `${p.progress}%`],
        ['DUE', p => p.due || '-'],
      ]),
    );
    return 0;
  }

  if (cmd === 'projects') {
    const qs = opts.archived ? '?archived=true' : '';
    const res = await client.request('GET', `/projects${qs}`);
    if (opts.json) return outJson(res);
    stdout(
      formatTable(res.projects, [
        ['KEY', p => p.key],
        ['ID', p => p.id],
        ['NAME', p => p.name],
        ['STATUS', p => p.status + projectArchiveNote(p)],
        ['TASKS', p => `${p.doneCount}/${p.taskCount - (p.canceledCount || 0)}`],
        ['DUE', p => p.due || '-'],
      ]),
    );
    return 0;
  }

  if (cmd === 'project') {
    if (sub === 'view') {
      const ref = pos[2];
      if (!ref) throw new Error('Usage: gr8r project view <key-or-id>');
      const res = await client.request('GET', `/projects/${encodeURIComponent(ref)}${opts.archived ? '?archived=true' : ''}`);
      if (opts.json) return outJson(res);
      const p = res.project;
      const activeTotal = p.taskCount - (p.canceledCount || 0);
      const cancelSuffix = p.canceledCount ? `, ${p.canceledCount} canceled` : '';
      stdout(`${p.key}  ${p.name} (${p.status})${projectArchiveNote(p)} — ${p.progress}% (${p.doneCount}/${activeTotal} done${cancelSuffix}) | rev ${res.rev}`);
      if (p.desc) stdout(p.desc);
      if (p.milestones?.length) {
        stdout('\nMilestones:');
        for (const m of p.milestones) stdout(`- ${m.date}  ${m.name}`);
      }
      stdout('\nTasks:');
      stdout(
        formatTable(res.tasks, [
          ['KEY', t => t.key],
          ['STATUS', formatTaskStatus],
          ['PRIO', t => t.priority],
          ['SUBS', t => (t.subtaskCount ? `${t.subtaskDoneCount}/${t.subtaskCount}` : '-')],
          ['DUE', t => t.due || '-'],
          ['TITLE', t => t.title],
        ]),
      );
      return 0;
    }
    if (sub === 'create') {
      const name = opts.name ?? pos[2];
      if (!name) throw new Error('Usage: gr8r project create <name> [--key KEY] ...');
      const body = { name };
      if (opts.key) body.key = opts.key;
      if (opts.desc !== undefined || opts['desc-file'] !== undefined) body.desc = await resolveTextArg(opts.desc, opts['desc-file'], readStdin);
      if (opts.status) body.status = opts.status;
      if (opts.color) body.color = opts.color;
      if (opts.icon) body.icon = opts.icon;
      if (opts.lead) body.lead = opts.lead;
      if (opts.team !== undefined) body.team = opts.team;
      if (opts.start !== undefined) body.start = nullableOpt(opts.start);
      if (opts.due !== undefined) body.due = nullableOpt(opts.due);
      if (opts.fav) body.fav = true;
      if (opts.private) body.private = true;
      if (opts['add-milestone']) {
        body.milestones = opts['add-milestone'].map(raw => {
          const at = raw.lastIndexOf('@');
          if (at <= 0) throw new Error(`Invalid milestone "${raw}". Expected "Name@YYYY-MM-DD"`);
          return { name: raw.slice(0, at).trim(), date: raw.slice(at + 1).trim() };
        });
      }
      const res = await client.request('POST', '/projects', body);
      if (opts.json) return outJson(res);
      stdout(`Created project ${res.project.key} (${res.project.id}): ${res.project.name} [rev ${res.rev}]`);
      return 0;
    }
    if (sub === 'update') {
      const ref = pos[2];
      if (!ref) throw new Error('Usage: gr8r project update <ref> [flags]');
      if (opts.fav && opts['no-fav']) throw new Error('Cannot combine --fav and --no-fav');
      if (opts.archive && opts.restore) throw new Error('Cannot combine --archive and --restore');
      const body = {};
      if (opts.name !== undefined) body.name = opts.name;
      if (opts.desc !== undefined || opts['desc-file'] !== undefined) body.desc = await resolveTextArg(opts.desc, opts['desc-file'], readStdin);
      if (opts.status !== undefined) body.status = opts.status;
      if (opts.color !== undefined) body.color = opts.color;
      if (opts.icon !== undefined) body.icon = opts.icon;
      if (opts.lead !== undefined) body.lead = opts.lead;
      if (opts.team !== undefined) body.team = opts.team;
      if (opts.start !== undefined) body.start = nullableOpt(opts.start);
      if (opts.due !== undefined) body.due = nullableOpt(opts.due);
      if (opts.fav) body.fav = true;
      if (opts['no-fav']) body.fav = false;
      if (opts.archive) body.archived = true;
      if (opts.restore) body.archived = false;
      if (opts['remove-milestone']) {
        body.removeMilestones = opts['remove-milestone']
          .map(raw => {
            const s = raw.trim();
            const at = s.lastIndexOf('@');
            return at > 0 && /^\d{4}-\d{2}-\d{2}$/.test(s.slice(at + 1).trim()) ? s.slice(0, at).trim() : s;
          })
          .filter(Boolean);
      }
      if (opts['add-milestone']) {
        body.addMilestones = opts['add-milestone'].map(raw => {
          const at = raw.lastIndexOf('@');
          if (at <= 0) throw new Error(`Invalid milestone "${raw}". Expected "Name@YYYY-MM-DD"`);
          return { name: raw.slice(0, at).trim(), date: raw.slice(at + 1).trim() };
        });
      }
      if (opts['if-rev'] !== undefined) {
        const rev = Number(opts['if-rev']);
        if (!Number.isInteger(rev) || rev < 0) throw new Error(`Invalid --if-rev "${opts['if-rev']}": expected non-negative integer`);
        body.ifRev = rev;
      }
      const res = await client.request('PATCH', `/projects/${encodeURIComponent(ref)}`, body);
      if (opts.json) return outJson(res);
      stdout(`Updated project ${res.project.key}: ${res.project.name} (${res.project.status})${projectArchiveNote(res.project)} [rev ${res.rev}]`);
      return 0;
    }
    if (sub === 'delete') {
      const ref = pos[2];
      if (!ref) throw new Error('Usage: gr8r project delete <ref> --yes');
      if (!opts.yes) throw new Error('Deleting a project deletes all its tasks. Pass --yes to confirm.');
      const res = await client.request('DELETE', `/projects/${encodeURIComponent(ref)}`);
      if (opts.json) return outJson(res);
      stdout(`Deleted project ${res.key} (${res.deleted}) [rev ${res.rev}]`);
      return 0;
    }
    throw new Error(`Unknown project subcommand: ${sub}`);
  }

  if (cmd === 'labels') {
    const res = await client.request('GET', '/labels');
    if (opts.json) return outJson(res);
    stdout(
      formatTable(res.labels, [
        ['ID', l => l.id],
        ['NAME', l => l.name],
        ['COLOR', l => l.c],
      ]),
    );
    return 0;
  }

  if (cmd === 'label') {
    if (sub === 'create') {
      const name = opts.name ?? pos[2];
      if (!name) throw new Error('Usage: gr8r label create <name> [--id ID] [--color COLOR]');
      const body = { name };
      if (opts.id) body.id = opts.id;
      if (opts.color) body.color = opts.color;
      const res = await client.request('POST', '/labels', body);
      if (opts.json) return outJson(res);
      stdout(`Created label ${res.label.id} (${res.label.name}, ${res.label.c}) [rev ${res.rev}]`);
      return 0;
    }
    if (sub === 'update') {
      const ref = pos[2];
      if (!ref) throw new Error('Usage: gr8r label update <id-or-name> [--name NAME] [--color COLOR]');
      const body = {};
      if (opts.name !== undefined) body.name = opts.name;
      if (opts.color !== undefined) body.color = opts.color;
      const res = await client.request('PATCH', `/labels/${encodeURIComponent(ref)}`, body);
      if (opts.json) return outJson(res);
      stdout(`Updated label ${res.label.id} (${res.label.name}, ${res.label.c}) [rev ${res.rev}]`);
      return 0;
    }
    if (sub === 'delete') {
      const ref = pos[2];
      if (!ref) throw new Error('Usage: gr8r label delete <id-or-name> --yes');
      if (!opts.yes) throw new Error('Pass --yes to delete a workspace label and remove it from tasks.');
      const res = await client.request('DELETE', `/labels/${encodeURIComponent(ref)}`);
      if (opts.json) return outJson(res);
      stdout(`Deleted label ${res.deleted} [rev ${res.rev}]`);
      return 0;
    }
    throw new Error(`Unknown label subcommand: ${sub}`);
  }

  if (cmd === 'tasks') {
    const params = new URLSearchParams();
    if (opts.project) params.set('project', opts.project);
    if (opts.parent !== undefined) params.set('parent', opts.parent);
    if (opts.status) params.set('status', opts.status);
    if (opts.priority) params.set('priority', opts.priority);
    if (opts.assignee) params.set('assignee', opts.assignee);
    const lbls = splitCsvList(opts.label || opts.labels);
    if (lbls?.length) params.set('label', lbls.join(','));
    if (opts.due) params.set('due', opts.due);
    if (opts.query) params.set('q', opts.query);
    if (opts.sort) params.set('sort', opts.sort);
    if (opts.dir) params.set('dir', opts.dir);
    if (opts.limit) params.set('limit', opts.limit);
    if (opts.archived) params.set('archived', 'true');
    if (opts.ready) params.set('ready', 'true');
    if (opts.claimed !== undefined) params.set('claimed', opts.claimed);
    const qs = params.toString();
    const res = await client.request('GET', `/tasks${qs ? '?' + qs : ''}`);
    if (opts.json) return outJson(res);
    stdout(
      formatTable(res.tasks, [
        ['KEY', t => t.key],
        ['STATUS', formatTaskStatus],
        ['PRIO', t => t.priority],
        ['ASSIGNEE', t => (t.claimedBy ? `${t.assigneeName || '-'} [${t.claimedBy}]` : t.assigneeName || '-')],
        ['SUBS', t => (t.subtaskCount ? `${t.subtaskDoneCount}/${t.subtaskCount}` : '-')],
        ['DUE', t => t.due || '-'],
        ['TITLE', t => t.title],
      ]),
    );
    return 0;
  }

  if (cmd === 'task') {
    if (sub === 'view') {
      const refs = pos.slice(2);
      if (!refs.length) throw new Error('Usage: gr8r task view <key-or-id> [<key-or-id> ...]');
      const views = await client.taskViews(refs);
      if (opts.json) {
        if (views.length === 1) return outJson(views[0]);
        return outJson({
          rev: views.at(-1).rev,
          tasks: views.map(({ task, subIssues, comments, activity }) => ({ ...task, subIssues, comments, activity })),
        });
      }
      stdout(views.map(formatTaskDetail).join('\n\n'));
      return 0;
    }
    if (sub === 'create') {
      const title = opts.title ?? pos[2];
      if (!title) throw new Error('Usage: gr8r task create <title> -p <project> [flags]');
      const body = { title };
      if (opts.project) body.project = opts.project;
      if (opts.parent !== undefined) body.parent = nullableOpt(opts.parent);
      if (opts.status) body.status = opts.status;
      if (opts.priority) body.priority = opts.priority;
      if (opts.assignee !== undefined) body.assignee = nullableOpt(opts.assignee);
      if (opts.due !== undefined) body.due = nullableOpt(opts.due);
      if (opts.start !== undefined) body.start = nullableOpt(opts.start);
      if (opts.estimate !== undefined) body.estimate = nullableOpt(opts.estimate);
      const labelValues = [opts.labels, ...(opts.label || []), ...(opts['add-label'] || [])].filter(v => v !== undefined);
      const lbls = labelValues.length ? [...new Set(splitCsvList(labelValues))] : undefined;
      if (lbls?.length) body.labels = lbls;
      const depValues = [opts.deps, ...(opts.dep || []), ...(opts['add-dep'] || [])].filter(v => v !== undefined);
      const deps = depValues.length ? [...new Set(splitCsvList(depValues))] : undefined;
      if (deps?.length) body.deps = deps;
      const desc = await resolveTextArg(opts.desc, opts['desc-file'], readStdin);
      if (desc !== undefined) body.desc = desc;
      if (opts.subtask?.length) body.subtasks = opts.subtask;
      if (opts.recur !== undefined) body.recur = nullableOpt(opts.recur);
      if (opts.fav) body.fav = true;
      if (opts['needs-owner']) body.needsOwner = true;
      if (opts['discovered-from'] !== undefined) body.discoveredFrom = nullableOpt(opts['discovered-from']);
      Object.assign(body, taskReceiptOptions(opts, client.sessionId, body.status));
      const res = await client.request('POST', '/tasks', body);
      if (opts.json) return outJson(res);
      stdout(`Created ${res.task.key}: ${res.task.title}${taskArchiveNote(res.task)} [rev ${res.rev}]`);
      return 0;
    }
    if (sub === 'claim') {
      if (!client.agent) {
        throw new Error('Agent identifier required: pass --agent <name> or set GR8R_AGENT (auto-detected inside Pi sessions).');
      }
      const claim = { agent: client.agent, ttlMs: parseClaimTtl(opts.ttl), sessionId: client.sessionId };
      if (opts.next) {
        const body = { ...claim };
        if (opts.project) body.project = opts.project;
        if (opts.parent !== undefined) body.parent = opts.parent;
        const lbls = splitCsvList(opts.label || opts.labels);
        if (lbls?.length) body.label = lbls.join(',');
        if (opts.priority) body.priority = opts.priority;
        if (opts.assignee) body.assignee = opts.assignee;
        if (opts.status) body.claimStatus = opts.status;
        const res = await client.request('POST', '/tasks/claim-next', body);
        if (opts.json) return outJson(res);
        if (!res.task) {
          stdout(`No ready tasks available [rev ${res.rev}]`);
          return 0;
        }
        stdout(`Claimed ${res.task.key} [${res.task.claimedBy}] -> ${res.task.status}: ${res.task.title} [rev ${res.rev}]`);
        return 0;
      }
      const ref = pos[2];
      if (!ref) throw new Error('Usage: gr8r task claim <key-or-id> [--force] [--agent NAME]  (or --next [-p PROJECT])');
      const body = { ...claim, force: !!opts.force };
      if (opts.status) body.status = opts.status;
      if (opts.assignee !== undefined) body.assignee = nullableOpt(opts.assignee);
      const res = await client.request('POST', `/tasks/${encodeURIComponent(ref)}/claim`, body);
      if (opts.json) return outJson(res);
      stdout(`Claimed ${res.task.key} [${res.task.claimedBy}] -> ${res.task.status}: ${res.task.title} [rev ${res.rev}]`);
      return 0;
    }
    if (sub === 'release') {
      const ref = pos[2];
      if (!ref) throw new Error('Usage: gr8r task release <key-or-id> [--status todo]');
      const body = {};
      if (opts.status) body.status = opts.status;
      const res = await client.request('POST', `/tasks/${encodeURIComponent(ref)}/release`, body);
      if (opts.json) return outJson(res);
      stdout(`Released ${res.task.key} -> ${res.task.status}: ${res.task.title} [rev ${res.rev}]`);
      return 0;
    }
    if (sub === 'update' || sub === 'start' || sub === 'done' || sub === 'cancel' || sub === 'reopen') {
      const refs = pos.slice(2);
      if (!refs.length) throw new Error(`Usage: gr8r task ${sub} <key-or-id> [flags]`);
      if (opts.fav && opts['no-fav']) throw new Error('Cannot combine --fav and --no-fav');
      if (opts.archive && opts.restore) throw new Error('Cannot combine --archive and --restore');
      if ((opts.desc !== undefined || opts['desc-file'] !== undefined) && opts['append-desc'] !== undefined) {
        throw new Error('Cannot combine --desc/--desc-file with --append-desc');
      }
      const commentText = (await resolveTextArg(opts.comment, undefined, readStdin))?.trim();
      if (commentText !== undefined && !commentText) throw new Error('--comment cannot be empty');
      const body = {};
      if (sub === 'start') body.status = 'progress';
      if (sub === 'done') body.status = 'done';
      if (sub === 'cancel') body.status = 'canceled';
      if (sub === 'reopen') body.status = opts.status || 'todo';
      if (opts.title !== undefined) body.title = opts.title;
      if (opts.status !== undefined && sub === 'update') body.status = opts.status;
      if (opts.priority !== undefined) body.priority = opts.priority;
      if (opts.assignee !== undefined) body.assignee = nullableOpt(opts.assignee);
      if (opts.project !== undefined) body.project = opts.project;
      if (opts.parent !== undefined) body.parent = nullableOpt(opts.parent);
      if (opts.due !== undefined) body.due = nullableOpt(opts.due);
      if (opts.start !== undefined) body.start = nullableOpt(opts.start);
      if (opts.estimate !== undefined) body.estimate = nullableOpt(opts.estimate);
      if (opts.labels !== undefined) body.labels = opts.labels === 'none' || opts.labels === '' ? [] : splitCsvList(opts.labels);
      else if (opts.label !== undefined) body.labels = splitCsvList(opts.label);
      if (opts['add-label']) body.addLabels = splitCsvList(opts['add-label']);
      if (opts['remove-label']) body.removeLabels = splitCsvList(opts['remove-label']);
      if (opts.deps !== undefined) body.deps = opts.deps === 'none' || opts.deps === '' ? [] : splitCsvList(opts.deps);
      const addDepValues = [...(opts.dep || []), ...(opts['add-dep'] || [])];
      if (addDepValues.length) body.addDeps = [...new Set(splitCsvList(addDepValues))];
      if (opts['remove-dep']) body.removeDeps = splitCsvList(opts['remove-dep']);
      if (opts.desc !== undefined || opts['desc-file'] !== undefined) body.desc = await resolveTextArg(opts.desc, opts['desc-file'], readStdin);
      if (opts['append-desc'] !== undefined) body.appendDesc = opts['append-desc'] === '-' ? await readStdin() : opts['append-desc'];
      if (opts.recur !== undefined) body.recur = nullableOpt(opts.recur);
      if (opts.fav) body.fav = true;
      if (opts['no-fav']) body.fav = false;
      if (opts.archive) body.archived = true;
      if (opts.restore) body.archived = false;
      if (opts['needs-owner']) body.needsOwner = true;
      if (opts['discovered-from'] !== undefined) body.discoveredFrom = nullableOpt(opts['discovered-from']);
      Object.assign(body, taskReceiptOptions(opts, client.sessionId, body.status));
      if (commentText) {
        body.comment = commentText;
        body.needsOwner = !!opts['needs-owner'];
      }
      if (opts['if-rev'] !== undefined) {
        const rev = Number(opts['if-rev']);
        if (!Number.isInteger(rev) || rev < 0) throw new Error(`Invalid --if-rev "${opts['if-rev']}": expected non-negative integer`);
        body.ifRev = rev;
      }
      const results = [];
      try {
        for await (const res of client.patchTasks(refs, body)) {
          results.push(res);
          if (!opts.json) {
            stdout(`Updated ${res.task.key} -> ${formatTaskStatus(res.task)}: ${res.task.title} [rev ${res.rev}]`);
            if (res.spawned) stdout(`Spawned next occurrence ${res.spawned.key} (due ${res.spawned.due})`);
            for (const t of res.unblocked || []) stdout(`Unblocked: ${t.key} (${t.title})`);
          }
        }
      } finally {
        if (opts.json && results.length) outJson(refs.length === 1 ? results[0] : { rev: results.at(-1).rev, results });
      }
      return 0;
    }
    if (sub === 'delete') {
      const ref = pos[2];
      if (!ref) throw new Error('Usage: gr8r task delete <key-or-id> --yes');
      if (!opts.yes) throw new Error('Pass --yes to permanently delete a task (or use --archive on task update).');
      const res = await client.request('DELETE', `/tasks/${encodeURIComponent(ref)}`);
      if (opts.json) return outJson(res);
      stdout(`Deleted ${res.key} (${res.deleted}) [rev ${res.rev}]`);
      return 0;
    }
    throw new Error(`Unknown task subcommand: ${sub}`);
  }

  if (cmd === 'subtask') {
    const taskRef = pos[2];
    if (!taskRef) throw new Error('Usage: gr8r subtask <list|add|update|done|undone|promote|remove> <task-ref> ...');
    if (sub === 'list') {
      const { task, rev } = await client.request('GET', `/tasks/${encodeURIComponent(taskRef)}`);
      const subtasks = task.subtasks || [];
      if (opts.json) return outJson({ rev, task: task.key, subtasks });
      stdout(`Subtasks for ${task.key} (${task.subtaskDoneCount}/${task.subtaskCount})`);
      for (const [i, s] of subtasks.entries()) stdout(`${i + 1}. [${s.done ? 'x' : ' '}] ${s.id}  ${s.title}`);
      return 0;
    }
    if (sub === 'add') {
      const title = opts.title ?? pos[3];
      if (!title) throw new Error('Usage: gr8r subtask add <task-ref> <title> [--note TEXT]');
      const body = { title };
      if (opts.note !== undefined) body.note = opts.note === '-' ? await readStdin() : opts.note;
      if (opts.due !== undefined) body.due = nullableOpt(opts.due);
      if (opts.assignee !== undefined) body.assignee = nullableOpt(opts.assignee);
      if (opts.done) body.done = true;
      const res = await client.request('POST', `/tasks/${encodeURIComponent(taskRef)}/subtasks`, body);
      if (opts.json) return outJson(res);
      stdout(`Added subtask ${res.subtask.id} on ${res.task.key}: ${res.subtask.title} [rev ${res.rev}]`);
      return 0;
    }
    const subRef = pos[3];
    if (!subRef && !opts.all) throw new Error(`Usage: gr8r subtask ${sub} <task-ref> ${sub === 'done' ? '<targets...> (or --all)' : '<subtask-id>'}`);
    if (sub === 'update' || sub === 'done' || sub === 'undone') {
      if (opts.done && opts.undone) throw new Error('Cannot combine --done and --undone');
      const body = {};
      if (sub === 'done' || opts.done) body.done = true;
      if (sub === 'undone' || opts.undone) body.done = false;
      if (opts.title !== undefined) body.title = opts.title;
      if (opts.note !== undefined) body.note = opts.note === '-' ? await readStdin() : opts.note;
      if (opts.due !== undefined) body.due = nullableOpt(opts.due);
      if (opts.assignee !== undefined) body.assignee = nullableOpt(opts.assignee);
      if (sub === 'done') {
        const marked = [];
        let res;
        try {
          res = await client.markSubtasksDone(taskRef, pos.slice(3), {
            all: opts.all,
            ...body,
            onMarked: ({ subtask }) => marked.push(subtask.id),
          });
        } catch (err) {
          if (marked.length) throw new Error(`${err.message} (${marked.length} subtask(s) already marked done: ${marked.join(', ')})`, { cause: err });
          throw err;
        }
        if (opts.json) return outJson(!opts.all && res.results.length === 1 ? res.results[0] : res);
        for (const { subtask, task, rev } of res.results) {
          stdout(`Subtask ${subtask.id} [${subtask.done ? 'x' : ' '}] on ${task.key} (${task.subtaskDoneCount}/${task.subtaskCount}) [rev ${rev}]`);
        }
        if (!res.results.length) stdout(`No incomplete subtasks on ${res.task.key} [rev ${res.rev}]`);
        return 0;
      }
      const res = await client.request('PATCH', `/tasks/${encodeURIComponent(taskRef)}/subtasks/${encodeURIComponent(subRef)}`, body);
      if (opts.json) return outJson(res);
      stdout(
        `Subtask ${res.subtask.id} [${res.subtask.done ? 'x' : ' '}] on ${res.task.key} (${res.task.subtaskDoneCount}/${res.task.subtaskCount}) [rev ${res.rev}]`,
      );
      return 0;
    }
    if (sub === 'promote') {
      const res = await client.request('POST', `/tasks/${encodeURIComponent(taskRef)}/subtasks/${encodeURIComponent(subRef)}/promote`, {});
      if (opts.json) return outJson(res);
      stdout(`Promoted subtask ${subRef} to ${res.task.key}: ${res.task.title} [rev ${res.rev}]`);
      return 0;
    }
    if (sub === 'remove') {
      const res = await client.request('DELETE', `/tasks/${encodeURIComponent(taskRef)}/subtasks/${encodeURIComponent(subRef)}`);
      if (opts.json) return outJson(res);
      stdout(`Removed subtask ${res.deleted} from ${res.task.key} [rev ${res.rev}]`);
      return 0;
    }
    throw new Error(`Unknown subtask subcommand: ${sub}`);
  }

  if (cmd === 'comment') {
    const taskRef = pos[2];
    if (!taskRef) throw new Error('Usage: gr8r comment <list|add|update|delete> <task-ref> ...');
    if (sub === 'list') {
      const res = await client.request('GET', `/tasks/${encodeURIComponent(taskRef)}/comments`);
      if (opts.json) return outJson(res);
      if (!res.comments.length) {
        stdout('(no comments)');
        return 0;
      }
      for (const c of res.comments) stdout(`[${c.id}] ${c.byName || c.by} (${new Date(c.at).toISOString()}): ${c.text}`);
      return 0;
    }
    if (sub === 'add') {
      const text = await resolveTextArg(opts.body ?? pos[3], opts['body-file'], readStdin);
      if (!text || !text.trim()) throw new Error('Usage: gr8r comment add <task-ref> <text> (or --body -)');
      const res = await client.request('POST', `/tasks/${encodeURIComponent(taskRef)}/comments`, {
        text,
        needsOwner: !!opts['needs-owner'],
      });
      if (opts.json) return outJson(res);
      stdout(`Posted comment ${res.comment.id} on ${res.task.key} [rev ${res.rev}]`);
      return 0;
    }
    if (sub === 'update') {
      const cid = pos[3];
      if (!cid) throw new Error('Usage: gr8r comment update <task-ref> <comment-id> [text] [--needs-owner | --clear-needs-owner]');
      if (opts['needs-owner'] && opts['clear-needs-owner']) throw new Error('Cannot combine --needs-owner and --clear-needs-owner');
      const text = await resolveTextArg(opts.body ?? pos[4], opts['body-file'], readStdin);
      const needsOwner = opts['clear-needs-owner'] ? false : opts['needs-owner'];
      if (text === undefined && needsOwner === undefined) throw new Error('Provide replacement text or --needs-owner/--clear-needs-owner');
      const res = await client.request('PATCH', `/tasks/${encodeURIComponent(taskRef)}/comments/${encodeURIComponent(cid)}`, { text, needsOwner });
      if (opts.json) return outJson(res);
      stdout(`Updated comment ${res.comment.id} on ${res.comment.taskKey} [rev ${res.rev}]`);
      return 0;
    }
    if (sub === 'delete') {
      const cid = pos[3];
      if (!cid) throw new Error('Usage: gr8r comment delete <task-ref> <comment-id>');
      const res = await client.request('DELETE', `/tasks/${encodeURIComponent(taskRef)}/comments/${encodeURIComponent(cid)}`);
      if (opts.json) return outJson(res);
      stdout(`Deleted comment ${res.deleted} [rev ${res.rev}]`);
      return 0;
    }
    throw new Error(`Unknown comment subcommand: ${sub}`);
  }

  if (cmd === 'inbox') {
    if (sub === 'read') {
      if (opts.all) {
        const body = {};
        if (opts.project) body.project = opts.project;
        if (opts.task) body.task = opts.task;
        if (opts.type) body.type = opts.type;
        const res = await client.request('POST', '/inbox/read-all', body);
        if (opts.json) return outJson(res);
        stdout(`Marked ${res.marked} notification(s) read (${res.unreadCount} unread remaining) [rev ${res.rev}]`);
        return 0;
      }
      const nid = pos[2];
      if (!nid) throw new Error('Usage: gr8r inbox read <notif-id | --all>');
      const res = await client.request('PATCH', `/inbox/${encodeURIComponent(nid)}`, { read: true });
      if (opts.json) return outJson(res);
      stdout(`Marked ${res.notification.id} read (${res.unreadCount} unread remaining) [rev ${res.rev}]`);
      return 0;
    }
    if (sub === 'unread') {
      const nid = pos[2];
      if (!nid) throw new Error('Usage: gr8r inbox unread <notif-id>');
      const res = await client.request('PATCH', `/inbox/${encodeURIComponent(nid)}`, { read: false });
      if (opts.json) return outJson(res);
      stdout(`Marked ${res.notification.id} unread (${res.unreadCount} unread remaining) [rev ${res.rev}]`);
      return 0;
    }
    const params = new URLSearchParams();
    if (opts.unread) params.set('unread', 'true');
    if (opts.project) params.set('project', opts.project);
    if (opts.task) params.set('task', opts.task);
    if (opts.type) params.set('type', opts.type);
    if (opts.limit) params.set('limit', opts.limit);
    const readPage = offset => {
      params.set('offset', offset);
      return client.request('GET', `/inbox${params.size ? '?' + params : ''}`);
    };
    const res = opts.limit ? await readPage(0) : await readAllInboxPages(readPage);
    if (opts.json) return outJson(res);
    stdout(`Inbox (${res.unreadCount} unread) [rev ${res.rev}]`);
    if (!res.notifications.length) {
      stdout('(empty)');
      return 0;
    }
    stdout(
      formatTable(res.notifications, [
        ['ID', n => n.id],
        ['STATE', n => (n.read ? 'read' : 'UNREAD')],
        ['TYPE', n => n.type],
        ['TASK', n => n.taskKey || n.projectKey || '-'],
        ['FROM', n => (n.agent ? `${n.byName || n.by || '-'} [${n.agent}]` : n.byName || n.by || '-')],
        [
          'SUMMARY',
          n => {
            const snippet = String(n.snippet ?? '')
              .replace(/\s+/g, ' ')
              .trim();
            const raw = snippet ? `${n.text} — ${snippet}` : String(n.text ?? '');
            return clipText(raw, 110);
          },
        ],
      ]),
    );
    return 0;
  }

  if (cmd === 'attach') {
    let targetRef = null;
    let filePath;
    if (pos.length >= 3) {
      targetRef = pos[1];
      filePath = pos[2];
    } else if (pos.length === 2 && (opts.task || opts.project)) {
      filePath = pos[1];
    } else {
      throw new Error('Usage: gr8r attach <task-or-project-ref> <file-path> [--name NAME]  (or gr8r attach <file-path> -t TASK|-p PROJECT)');
    }
    const buf = fs.readFileSync(filePath);
    const fileName = opts.name || path.basename(filePath);
    let attachBody;
    if (opts.task) {
      const tRes = await client.request('GET', `/tasks/${encodeURIComponent(opts.task)}`);
      if (opts.project) {
        const pRes = await client.request('GET', `/projects/${encodeURIComponent(opts.project)}`);
        if (tRes.task.project !== pRes.project.id) {
          throw new Error(`Task ${tRes.task.key} belongs to a different project than ${pRes.project.key}`);
        }
      }
      attachBody = { task: opts.task, ...(opts.project ? { project: opts.project } : {}) };
    } else if (opts.project && targetRef) {
      const pRes = await client.request('GET', `/projects/${encodeURIComponent(opts.project)}`);
      if (/^[A-Z][A-Z0-9]*-\d+$/i.test(targetRef)) {
        const tRes = await client.request('GET', `/tasks/${encodeURIComponent(targetRef)}`);
        if (tRes.task.project !== pRes.project.id) {
          throw new Error(`Task ${tRes.task.key} belongs to a different project than ${pRes.project.key}`);
        }
      } else {
        let tpRes = null;
        try {
          tpRes = await client.request('GET', `/projects/${encodeURIComponent(targetRef)}`);
        } catch {
          /* fall back to task lookup */
        }
        if (tpRes) {
          if (tpRes.project.id !== pRes.project.id) {
            throw new Error(`Project target "${targetRef}" conflicts with -p ${pRes.project.key}`);
          }
        } else {
          const tRes = await client.request('GET', `/tasks/${encodeURIComponent(targetRef)}`);
          if (tRes.task.project !== pRes.project.id) {
            throw new Error(`Task ${tRes.task.key} belongs to a different project than ${pRes.project.key}`);
          }
        }
      }
      attachBody = { project: opts.project, target: targetRef };
    } else if (opts.project) {
      await client.request('GET', `/projects/${encodeURIComponent(opts.project)}`);
      attachBody = { project: opts.project };
    } else {
      if (/^[A-Z][A-Z0-9]*-\d+$/i.test(targetRef)) {
        await client.request('GET', `/tasks/${encodeURIComponent(targetRef)}`);
      } else {
        try {
          await client.request('GET', `/projects/${encodeURIComponent(targetRef)}`);
        } catch {
          try {
            await client.request('GET', `/tasks/${encodeURIComponent(targetRef)}`);
          } catch (err) {
            throw new Error(`Task or project not found: ${targetRef}`, { cause: err });
          }
        }
      }
      attachBody = { target: targetRef };
    }
    const uploaded = await client.uploadBlob(buf, fileName);
    const res = await client.request('POST', '/files', {
      ...attachBody,
      name: fileName,
      blobId: uploaded.blobId,
      sizeBytes: uploaded.sizeBytes,
      mime: uploaded.mime,
    });
    if (opts.json) return outJson({ ...res, blob: uploaded });
    const where = res.file.taskKey ? `${res.file.taskKey} (${res.file.projectKey})` : res.file.projectKey;
    stdout(`Attached ${res.file.name} (${res.file.size}, blob ${uploaded.blobId.slice(0, 12)}) to ${where} [rev ${res.rev}]`);
    return 0;
  }

  if (cmd === 'files') {
    const params = new URLSearchParams();
    if (opts.project) params.set('project', opts.project);
    if (opts.task) params.set('task', opts.task);
    if (opts.type) params.set('type', opts.type);
    const qs = params.toString();
    const res = await client.request('GET', `/files${qs ? '?' + qs : ''}`);
    if (opts.json) return outJson(res);
    stdout(
      formatTable(res.files, [
        ['ID', f => f.id],
        ['PROJECT', f => f.projectKey || f.project],
        ['TASK', f => f.taskKey || '-'],
        ['SIZE', f => f.size],
        ['BLOB', f => (f.blobId ? f.blobId.slice(0, 12) : '-')],
        ['NAME', f => f.name],
      ]),
    );
    return 0;
  }

  if (cmd === 'file') {
    const fid = pos[2];
    if (!fid) throw new Error('Usage: gr8r file <download|delete> <file-id>');
    if (sub === 'download') {
      const list = await client.request('GET', '/files');
      const rec = list.files.find(f => f.id === fid);
      if (!rec) throw new Error(`File not found: ${fid}`);
      if (!rec.blobId) throw new Error(`File ${fid} (${rec.name}) has no persisted server blob`);
      const outPath = opts.output || downloadName(rec.name);
      const buf = await client.downloadBlob(rec.blobId);
      if (opts.output === '-') {
        process.stdout.write(buf);
        return 0;
      }
      try {
        const existing = opts.output ? fs.lstatSync(outPath, { throwIfNoEntry: false }) : undefined;
        const permissions = existing?.isFile() ? { finalMode: existing.mode & 0o777, preserveGid: existing.gid } : { finalMode: 0o666 & ~process.umask() };
        writeFileAtomic(outPath, buf, { mode: 0o600, ...permissions, replace: !!opts.output });
      } catch (err) {
        if (err.code === 'EEXIST') throw new Error(`File already exists: ${outPath}. Use --output PATH to choose a destination or replace it.`, { cause: err });
        throw err;
      }
      if (opts.json) return outJson({ saved: outPath, sizeBytes: buf.length, file: rec });
      stdout(`Downloaded ${rec.name} (${buf.length} B) -> ${outPath}`);
      return 0;
    }
    if (sub === 'delete') {
      if (!opts.yes) throw new Error('Pass --yes to delete a file.');
      const res = await client.request('DELETE', `/files/${encodeURIComponent(fid)}`);
      if (opts.json) return outJson(res);
      stdout(`Deleted file ${res.deleted} [rev ${res.rev}]`);
      return 0;
    }
    throw new Error(`Unknown file subcommand: ${sub}`);
  }

  if (cmd === 'docs') {
    const qs = opts.project ? `?project=${encodeURIComponent(opts.project)}` : '';
    const res = await client.request('GET', `/docs${qs}`);
    if (opts.json) return outJson(res);
    stdout(
      formatTable(res.docs, [
        ['ID', d => d.id],
        ['PROJECT', d => d.projectKey || d.project],
        ['SLUG', d => d.slug],
        ['PIN', d => (d.pinned ? 'yes' : '-')],
        ['UPDATED', d => new Date(d.updated).toISOString().slice(0, 10)],
        ['TITLE', d => d.title],
      ]),
    );
    return 0;
  }

  if (cmd === 'doc') {
    if (sub === 'view') {
      const ref = pos[2];
      if (!ref) throw new Error('Usage: gr8r doc view <id-or-slug> [-p PROJECT]');
      const qs = opts.project ? `?project=${encodeURIComponent(opts.project)}` : '';
      const res = await client.request('GET', `/docs/${encodeURIComponent(ref)}${qs}`);
      if (opts.json) return outJson(res);
      const d = res.doc;
      stdout(`# ${d.title}`);
      stdout(`Slug: ${d.slug} | Project: ${d.projectKey || d.project} | Updated: ${new Date(d.updated).toISOString()} [rev ${res.rev}]`);
      if (d.bodyMarkdown) stdout(`\n${d.bodyMarkdown}`);
      return 0;
    }
    if (sub === 'create') {
      const title = opts.title ?? pos[2];
      if (!title) throw new Error('Usage: gr8r doc create <title> -p <project> [--body -]');
      const body = { title };
      if (opts.project) body.project = opts.project;
      if (opts.slug) body.slug = opts.slug;
      if (opts.pinned) body.pinned = true;
      const md = await resolveTextArg(opts.body ?? opts.desc, opts['body-file'] ?? opts['desc-file'], readStdin);
      if (md !== undefined) body.bodyMarkdown = md;
      const res = await client.request('POST', '/docs', body);
      if (opts.json) return outJson(res);
      stdout(`Created doc ${res.doc.slug} (${res.doc.id}) in ${res.doc.projectKey}: ${res.doc.title} [rev ${res.rev}]`);
      return 0;
    }
    if (sub === 'update') {
      const ref = pos[2];
      if (!ref) throw new Error('Usage: gr8r doc update <id-or-slug> [-p PROJECT] [flags]');
      const body = {};
      if (opts.project) body.project = opts.project;
      if (opts.title !== undefined) body.title = opts.title;
      if (opts.slug !== undefined) body.slug = opts.slug;
      if (opts.pinned) body.pinned = true;
      if (opts.unpinned) body.pinned = false;
      const md = await resolveTextArg(opts.body ?? opts.desc, opts['body-file'] ?? opts['desc-file'], readStdin);
      if (md !== undefined) body.bodyMarkdown = md;
      const appendMd = opts.append ?? opts['append-desc'];
      if (appendMd !== undefined) body.appendBody = appendMd === '-' ? await readStdin() : appendMd;
      const res = await client.request('PATCH', `/docs/${encodeURIComponent(ref)}`, body);
      if (opts.json) return outJson(res);
      stdout(`Updated doc ${res.doc.slug} (${res.doc.id}): ${res.doc.title} [rev ${res.rev}]`);
      return 0;
    }
    if (sub === 'delete') {
      const ref = pos[2];
      if (!ref) throw new Error('Usage: gr8r doc delete <id-or-slug> [-p PROJECT] --yes');
      if (!opts.yes) throw new Error('Pass --yes to delete a project doc.');
      const qs = opts.project ? `?project=${encodeURIComponent(opts.project)}` : '';
      const res = await client.request('DELETE', `/docs/${encodeURIComponent(ref)}${qs}`);
      if (opts.json) return outJson(res);
      stdout(`Deleted doc ${res.slug} (${res.deleted}) [rev ${res.rev}]`);
      return 0;
    }
    throw new Error(`Unknown doc subcommand: ${sub}`);
  }

  if (cmd === 'pr-sync') {
    const operands = pos.slice(1);
    const metadata = PR_METADATA_FLAGS.some(flag => opts[flag] !== undefined);
    const positionalUrls = operands.some(value => /^https?:\/\//i.test(value));
    const fetchFromGitHub = Boolean(prUrls.length || opts.task !== undefined || positionalUrls);
    if (Number(fetchFromGitHub) + Number(metadata) + Number(opts.file !== undefined) > 1) {
      throw new Error('Use one PR source: GitHub URLs/--task, --repo with --pr, or --file');
    }
    let pullRequests;
    if (fetchFromGitHub) {
      if (opts.task !== undefined && opts.task.trim() === '') throw new Error('--task requires a task key or ID');
      const urls = [...prUrls, ...operands];
      if (opts.task && urls.length) throw new Error('Use either --task or GitHub pull request URLs, not both');
      let task;
      let refs = urls.map(parsePullRequestUrl);
      if (opts.task) {
        ({ task } = await client.request('GET', `/tasks/${encodeURIComponent(opts.task)}`));
        refs = task.prs || [];
      }
      const githubToken = [client.token, env.GR8R_TOKEN].includes(env.GITHUB_TOKEN) ? undefined : env.GITHUB_TOKEN;
      pullRequests = [];
      const seen = new Set();
      for (const ref of refs) {
        const key = `${ref.repo.toLowerCase()}#${ref.number}`;
        if (!seen.has(key)) pullRequests.push(await fetchPullRequest(ref, githubToken, task));
        seen.add(key);
      }
    } else if (metadata) {
      if (operands.length) unexpectedOperand(cmd, operands[0]);
      if (!opts.repo || !opts.pr) throw new Error('Usage: gr8r pr-sync --repo owner/name --pr <number> [--title TEXT] [--state open|merged|closed]');
      const number = Number(opts.pr);
      if (!/^\d+$/.test(opts.pr) || number <= 0 || !Number.isSafeInteger(number)) throw new Error('--pr must be a positive integer');
      const item = {
        repo: opts.repo,
        number,
        state: opts.merged ? 'merged' : opts.state || 'open',
        merged: !!opts.merged || opts.state === 'merged',
        draft: !!opts.draft,
      };
      if (opts.title !== undefined) item.title = opts.title;
      if (opts.head !== undefined) item.headRef = opts.head;
      if (opts['pr-url'] !== undefined) item.url = opts['pr-url'];
      if (opts['merged-at'] !== undefined) item.mergedAt = opts['merged-at'];
      if (opts.body !== undefined || opts['body-file'] !== undefined) item.body = await resolveTextArg(opts.body, opts['body-file'], readStdin);
      pullRequests = [item];
    } else {
      const max = opts.file !== undefined ? 0 : 1;
      if (operands.length > max) unexpectedOperand(cmd, operands[max]);
      const src = opts.file ?? pos[1] ?? '-';
      const raw = src === '-' ? await readStdin() : fs.readFileSync(src, 'utf8');
      if (!raw || !raw.trim()) throw new Error('Usage: gr8r pr-sync <json-file | ->  (or --repo owner/name --pr <n>)');
      const parsed = JSON.parse(raw);
      pullRequests = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.pullRequests) ? parsed.pullRequests : [parsed];
    }
    const res = await client.request('POST', '/github/pull-requests', { pullRequests });
    if (opts.json) return outJson(res);
    if (!res.changed || !res.updated?.length) {
      stdout(`No task changes [rev ${res.rev}]`);
      return 0;
    }
    for (const t of res.updated) {
      stdout(`Synced ${t.key} -> ${t.status}: ${t.title} [rev ${res.rev}]`);
    }
    return 0;
  }

  if (cmd === 'search') {
    const q = opts.query ?? pos.slice(1).join(' ');
    if (!q) throw new Error('Usage: gr8r search <query>');
    const res = await client.request('GET', `/search?q=${encodeURIComponent(q)}`);
    if (opts.json) return outJson(res);
    stdout(`Projects (${res.projects.length}):`);
    for (const p of res.projects) stdout(`  ${p.key}  ${p.name} (${p.status})`);
    stdout(`Tasks (${res.tasks.length}):`);
    for (const t of res.tasks) stdout(`  ${t.key}  [${t.status}] ${t.title}${taskArchiveNote(t)}`);
    if (res.people?.length) {
      stdout(`People (${res.people.length}):`);
      for (const m of res.people) stdout(`  ${m.id}  ${m.name}${m.role ? ` (${m.role})` : ''}`);
    }
    if (res.files?.length) {
      stdout(`Files (${res.files.length}):`);
      for (const f of res.files) {
        const projLabel = f.projectKey || f.project;
        stdout(`  ${f.name}${projLabel ? ` (${projLabel})` : ''}`);
      }
    }
    if (res.docs?.length) {
      stdout(`Docs (${res.docs.length}):`);
      for (const d of res.docs) {
        const projLabel = d.projectKey || d.project;
        stdout(`  [${d.slug}] ${d.title}${projLabel ? ` (${projLabel})` : ''}`);
      }
    }
    if (res.comments.length) {
      stdout(`Comments (${res.comments.length}):`);
      for (const c of res.comments) stdout(`  [${c.taskKey}] ${c.byName || c.by}: ${c.text}`);
    }
    return 0;
  }

  if (cmd === 'activity') {
    const params = new URLSearchParams();
    if (opts.project) params.set('project', opts.project);
    if (opts.task) params.set('task', opts.task);
    if (opts.limit) params.set('limit', opts.limit);
    const qs = params.toString();
    const res = await client.request('GET', `/activity${qs ? '?' + qs : ''}`);
    if (opts.json) return outJson(res);
    if (!res.activity.length) {
      stdout('(no activity)');
      return 0;
    }
    for (const a of res.activity) {
      const who = `${a.byName || a.by || '-'}${a.agent ? ` [${a.agent}]` : ''}`;
      const target = a.taskKey ? `${a.taskKey} (${a.taskTitle})` : a.projectName || '';
      stdout(`${new Date(a.at).toISOString()}  ${who} ${a.verb} ${target}${a.extra ? ' ' + a.extra : ''}`);
    }
    return 0;
  }

  stderr(`Unknown command: ${cmd}. Run "gr8r --help" for usage.`);
  return 1;
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

if (process.argv[1] && safeRealpath(process.argv[1]) === safeRealpath(fileURLToPath(import.meta.url))) {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', err => {
      if (err?.code === 'EPIPE') process.exit(0);
      throw err;
    });
  }
  runCli(process.argv.slice(2)).then(
    code => {
      process.exitCode = code;
    },
    err => {
      process.stderr.write(`gr8r: ${err.message}\n`);
      process.exitCode = 1;
    },
  );
}
