#!/usr/bin/env node
/* Zero-dependency CLI for Gr8r Studio's domain API. */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isClosedStatus, PRIOS, PSTAT, STATUSES } from '../src/core/constants.js';

const DEFAULT_URL = 'https://m1-mbp.tail854973.ts.net:8443';
const TAILSCALE_PROXY = 'http://127.0.0.1:1055';
const PROXY_RETRY_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH']);

export function configFilePath(env = process.env) {
  if (env.GR8R_CONFIG) return env.GR8R_CONFIG;
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'gr8r', 'config.json');
}

export function readUserConfig(env = process.env) {
  const file = configFilePath(env);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {
    return {};
  }
}

export function writeUserConfig(next, env = process.env) {
  const file = configFilePath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

export function normalizeApiBase(rawUrl) {
  const trimmed = String(rawUrl || DEFAULT_URL)
    .trim()
    .replace(/\/+$/, '');
  return trimmed.endsWith('/api') ? trimmed : `${trimmed}/api`;
}

function probeTcpPort(host, port, timeoutMs = 250) {
  return new Promise(resolve => {
    const sock = net.connect({ host, port });
    const done = ok => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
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

function rawHttpRequest(targetUrl, { method = 'GET', headers = {}, body, proxyUrl, noProxy = '', timeoutMs = 20000 } = {}) {
  const u = new URL(targetUrl);
  const isHttps = u.protocol === 'https:';
  const payload = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(body);
  const reqHeaders = {
    accept: 'application/json',
    connection: 'close',
    ...(payload ? { 'content-length': payload.length } : {}),
    ...headers,
  };
  const mod = isHttps ? https : http;
  const agent = proxyUrl
    ? new mod.Agent({
        keepAlive: false,
        proxyEnv: { HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, NO_PROXY: noProxy },
      })
    : false;

  return new Promise((resolve, reject) => {
    let connected = false;
    const req = mod.request(
      u,
      {
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
        agent,
      },
      res => {
        const chunks = [];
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
    req.once('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function resolveDefaultAgent(explicitAgent, env = process.env) {
  if (explicitAgent !== undefined) return nullableOpt(explicitAgent);
  if (env.GR8R_AGENT !== undefined) return nullableOpt(env.GR8R_AGENT);
  const sessionName = String(env.PI_SESSION_NAME || '').trim();
  if (sessionName) return `pi:${sessionName}`;
  const sessionFile = String(env.PI_SESSION_FILE || '').trim();
  if (sessionFile) {
    try {
      const lines = fs.readFileSync(sessionFile, 'utf8').split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        if (entry?.type === 'session_info' && typeof entry.name === 'string') {
          const name = entry.name.trim();
          if (name) return `pi:${name}`;
        }
      }
    } catch {
      /* ignore unreadable PI_SESSION_FILE */
    }
  }
  const sessionId = String(env.PI_SESSION_ID || '').trim();
  if (sessionId) {
    const shortId = /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(sessionId) ? sessionId.slice(0, 8) : sessionId;
    return `pi:${shortId}`;
  }
  return null;
}

export class Gr8rClient {
  constructor({ url, token, proxy, agent, env = process.env } = {}) {
    const cfg = readUserConfig(env);
    this.apiBase = normalizeApiBase(url || env.GR8R_URL || cfg.url || DEFAULT_URL);
    this.token = token || env.GR8R_TOKEN || cfg.token || '';
    this.agent = resolveDefaultAgent(agent, env);
    const explicitProxy = proxy ?? env.GR8R_PROXY ?? cfg.proxy;
    const ambientProxy = env.HTTPS_PROXY ?? env.HTTP_PROXY ?? env.ALL_PROXY ?? '';
    const rawProxy = explicitProxy !== undefined ? explicitProxy : ambientProxy;
    this.proxy = normalizeProxyUrl(rawProxy);
    this.noProxy = explicitProxy !== undefined ? (env.NO_PROXY ?? env.no_proxy ?? '') : (env.NO_PROXY ?? env.no_proxy ?? 'localhost,127.0.0.1,::1');
    this.autoProxyChecked = false;
  }

  async sendRaw(apiPath, opts = {}) {
    const fullUrl = this.apiBase + apiPath;
    try {
      return await rawHttpRequest(fullUrl, { ...opts, proxyUrl: this.proxy || undefined, noProxy: this.noProxy });
    } catch (err) {
      const host = new URL(fullUrl).hostname;
      if (!this.proxy && !this.autoProxyChecked && PROXY_RETRY_CODES.has(err?.code) && host.endsWith('.ts.net')) {
        this.autoProxyChecked = true;
        const p = new URL(TAILSCALE_PROXY);
        if (await probeTcpPort(p.hostname, +p.port)) {
          this.proxy = TAILSCALE_PROXY;
          this.noProxy = '';
          return rawHttpRequest(fullUrl, { ...opts, proxyUrl: this.proxy, noProxy: this.noProxy });
        }
      }
      throw err;
    }
  }

  async ensureToken(force = false) {
    if (this.token && !force) return this.token;
    const res = await this.sendRaw('/config', { method: 'GET' });
    if (res.status === 200 && res.json?.authRequired && !res.json?.token) {
      throw new Error(
        `Server at ${this.apiBase} requires an explicit token on non-Tailscale routes. Set GR8R_TOKEN, pass --token, or run "gr8r config set --token <token>".`,
      );
    }
    if (res.status !== 200 || !res.json?.token) {
      throw new Error(`Failed to obtain token from ${this.apiBase}/config (HTTP ${res.status})`);
    }
    this.token = res.json.token;
    return this.token;
  }

  async request(method, apiPath, body) {
    await this.ensureToken(false);
    const makeOpts = () => ({
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(this.agent ? { 'x-gr8r-agent': encodeURIComponent(this.agent) } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let res = await this.sendRaw(apiPath, makeOpts());
    if (res.status === 401) {
      await this.ensureToken(true);
      res = await this.sendRaw(apiPath, makeOpts());
    }
    if (res.status < 200 || res.status >= 300) {
      const detail = res.json?.error || res.text?.trim() || `HTTP ${res.status}`;
      const err = new Error(detail);
      err.status = res.status;
      err.payload = res.json;
      throw err;
    }
    return res.json;
  }

  async uploadBlob(buf, fileName) {
    await this.ensureToken(false);
    const makeOpts = () => ({
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.token}`,
        'content-type': 'application/octet-stream',
        'x-file-name': encodeURIComponent(fileName),
        ...(this.agent ? { 'x-gr8r-agent': encodeURIComponent(this.agent) } : {}),
      },
      body: buf,
      timeoutMs: 60000,
    });
    let res = await this.sendRaw('/blobs', makeOpts());
    if (res.status === 401) {
      await this.ensureToken(true);
      res = await this.sendRaw('/blobs', makeOpts());
    }
    if (res.status < 200 || res.status >= 300) {
      const detail = res.json?.error || res.text?.trim() || `HTTP ${res.status}`;
      throw new Error(detail);
    }
    return res.json;
  }

  async downloadBlob(blobId) {
    await this.ensureToken(false);
    const makeOpts = () => ({
      method: 'GET',
      headers: { authorization: `Bearer ${this.token}` },
      timeoutMs: 60000,
    });
    let res = await this.sendRaw(`/blobs/${encodeURIComponent(blobId)}?download=1`, makeOpts());
    if (res.status === 401) {
      await this.ensureToken(true);
      res = await this.sendRaw(`/blobs/${encodeURIComponent(blobId)}?download=1`, makeOpts());
    }
    if (res.status < 200 || res.status >= 300) {
      const detail = res.json?.error || res.text?.trim() || `HTTP ${res.status}`;
      throw new Error(detail);
    }
    return res.buffer;
  }
}

/* ---------- input & formatting helpers ---------- */
function readStdinText() {
  return fs.readFileSync(0, 'utf8');
}

function resolveTextArg(inlineVal, fileVal, readStdin = readStdinText) {
  if (inlineVal !== undefined && fileVal !== undefined) {
    throw new Error('Pass either inline text or file flag, not both');
  }
  if (fileVal !== undefined) return fs.readFileSync(fileVal, 'utf8');
  if (inlineVal === '-') return readStdin();
  return inlineVal;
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

function formatTaskDetail(payload) {
  const { rev, task: t, subIssues = [], comments = [] } = payload;
  const lines = [
    `${t.key}  ${t.title}`,
    `Status: ${t.status} | Priority: ${t.priority} | Project: ${t.projectKey || t.project} (${t.projectName || ''}) | Rev: ${rev}`,
    `Assignee: ${t.assigneeName || 'Unassigned'}${t.due ? ` | Due: ${t.due}` : ''}${t.start ? ` | Start: ${t.start}` : ''}${t.estimate ? ` | Est: ${t.estimate}` : ''}`,
  ];
  if (t.claimedBy) lines.push(`Claimed by: ${t.claimedBy}${t.claimedAt ? ` (${new Date(t.claimedAt).toISOString()})` : ''}`);
  if (t.parentKey) lines.push(`Parent: ${t.parentKey}${t.parentTitle ? ` (${t.parentTitle})` : ''}`);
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
  task view <key-or-id>                     Inspect a task, Markdown description, subtasks, comments
  task create <title> -p PROJECT ...        Create a task (--dep, --desc - reads Markdown from stdin)
  task update <ref> [flags]                 Atomically update task fields
  task claim <ref> [--force] [--agent NAME] Atomically claim a task for an agent session
  task claim --next [-p PROJECT] [-l LABEL] Atomically claim highest-priority ready task
  task release <ref> [--status todo]        Release an active agent claim
  task start <ref> [-a me]                  Move task to 'progress'
  task done <ref> [--comment TEXT]          Complete task (and optionally post a comment)
  task cancel <ref> [--comment TEXT]        Cancel task (and optionally post rationale)
  task reopen <ref> [--status todo]         Reopen a completed task
  task delete <ref> --yes                   Permanently delete a task

  subtask add <task> <title> [--note TEXT]  Add a subtask
  subtask update <task> <sub-id> [flags]    Update a subtask (--done / --undone / --note / --due)
  subtask done <task> <sub-id> [--note ...] Mark a subtask complete
  subtask undone <task> <sub-id>            Mark a subtask incomplete
  subtask promote <task> <sub-id>           Promote a subtask into a standalone task
  subtask remove <task> <sub-id>            Delete a subtask

  comment list <task>                       List task comments
  comment add <task> [text] [--needs-owner] Post a comment (--needs-owner flags owner Inbox)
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

  pr-sync [--file -] | [--repo R --pr N ..] Link GitHub PRs to KEY-123 tasks & sync status
  search <query>                            Search tasks, projects, people, files, and comments
  activity [-p PROJECT] [-t TASK] [--limit] Show recent workspace activity
`;

const GLOBAL_FLAGS = new Set(['help', 'json', 'url', 'token', 'proxy', 'agent']);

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
];

const COMMAND_FLAGS = {
  status: [],
  workspace: [],
  projects: ['archived'],
  labels: [],
  tasks: ['project', 'parent', 'status', 'priority', 'assignee', 'label', 'labels', 'due', 'query', 'sort', 'dir', 'limit', 'archived', 'ready', 'claimed'],
  attach: ['name', 'task', 'project'],
  files: ['project', 'task', 'type'],
  docs: ['project'],
  'pr-sync': ['repo', 'pr', 'merged', 'state', 'draft', 'title', 'head', 'pr-url', 'merged-at', 'body', 'body-file', 'file'],
  search: ['query'],
  activity: ['project', 'task', 'limit'],
  config: {
    '': [],
    show: [],
    set: ['clear-token', 'clear-proxy', 'url', 'token', 'proxy'],
  },
  project: {
    view: ['archived'],
    get: ['archived'],
    show: ['archived'],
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
    add: ['name', 'id', 'color'],
    update: ['name', 'color'],
    delete: ['yes'],
    remove: ['yes'],
  },
  task: {
    view: [],
    get: [],
    show: [],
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
      'deps',
      'dep',
      'add-dep',
      'desc',
      'desc-file',
      'subtask',
      'recur',
      'fav',
      'needs-owner',
    ],
    claim: ['next', 'force', 'project', 'parent', 'label', 'labels', 'priority', 'assignee', 'status'],
    release: ['status'],
    update: ['status', ...TASK_UPDATE_FLAGS],
    reopen: ['status', ...TASK_UPDATE_FLAGS],
    start: TASK_UPDATE_FLAGS,
    done: TASK_UPDATE_FLAGS,
    cancel: TASK_UPDATE_FLAGS,
    delete: ['yes'],
  },
  subtask: {
    add: ['title', 'note', 'due', 'assignee', 'done'],
    update: ['done', 'undone', 'title', 'note', 'due', 'assignee'],
    done: ['done', 'undone', 'title', 'note', 'due', 'assignee'],
    undone: ['done', 'undone', 'title', 'note', 'due', 'assignee'],
    promote: [],
    remove: [],
    delete: [],
  },
  comment: {
    list: [],
    add: ['body', 'body-file', 'needs-owner'],
    delete: [],
    remove: [],
  },
  inbox: {
    '': ['unread', 'project', 'task', 'type', 'limit'],
    list: ['unread', 'project', 'task', 'type', 'limit'],
    read: ['all', 'project', 'task', 'type'],
    unread: [],
  },
  file: {
    download: ['output'],
    delete: ['yes'],
    remove: ['yes'],
  },
  doc: {
    view: ['project'],
    get: ['project'],
    show: ['project'],
    create: ['title', 'project', 'slug', 'pinned', 'body', 'desc', 'body-file', 'desc-file'],
    update: ['project', 'title', 'slug', 'pinned', 'unpinned', 'body', 'desc', 'body-file', 'desc-file', 'append', 'append-desc'],
    delete: ['project', 'yes'],
    remove: ['project', 'yes'],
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
  'pr-sync': ['[<json-file> | --file <path-or-> | --repo <owner/name> --pr <number>]', '--repo owner/repo --pr 42 --state open'],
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
  'task view': ['<task-ref>', 'PID-201'],
  'task create': ['(<title> | --title <text>)', '"Write release notes" -p PID --priority high', '"Draft a runbook" -p PID --desc - < runbook.md'],
  'task update': ['<task-ref>', 'PID-201 --status progress --due 2026-12-01'],
  'task claim': ['(<task-ref> | --next)', 'PID-201 --agent worker-a', '--next -p PID --agent worker-a'],
  'task release': ['<task-ref>', 'PID-201 --status todo'],
  'task start': ['<task-ref>', 'PID-201 -a me'],
  'task done': ['<task-ref>', 'PID-201 --comment "Verified the release."'],
  'task cancel': ['<task-ref>', 'PID-201 --comment "Superseded by PID-202."'],
  'task reopen': ['<task-ref>', 'PID-201 --status todo'],
  'task delete': ['<task-ref> --yes', 'PID-201 --yes'],
  'subtask add': ['<task-ref> (<title> | --title <text>)', 'PID-201 "Check the screenshots"'],
  'subtask update': ['<task-ref> <subtask-id>', 'PID-201 s_01_1 --note "Ready for review."'],
  'subtask done': ['<task-ref> <subtask-id>', 'PID-201 s_01_1 --note "Verified."'],
  'subtask undone': ['<task-ref> <subtask-id>', 'PID-201 s_01_1'],
  'subtask promote': ['<task-ref> <subtask-id>', 'PID-201 s_01_1'],
  'subtask remove': ['<task-ref> <subtask-id>', 'PID-201 s_01_1'],
  'comment list': ['<task-ref>', 'PID-201'],
  'comment add': ['<task-ref> (<text> | --body <text-or-> | --body-file <path>)', 'PID-201 "Ready for review." --needs-owner'],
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

const HELP_ALIASES = {
  workspace: 'status',
  config: 'config show',
  'project get': 'project view',
  'project show': 'project view',
  'label add': 'label create',
  'label remove': 'label delete',
  'task get': 'task view',
  'task show': 'task view',
  'subtask delete': 'subtask remove',
  'comment remove': 'comment delete',
  'inbox list': 'inbox',
  'file remove': 'file delete',
  'doc get': 'doc view',
  'doc show': 'doc view',
  'doc remove': 'doc delete',
};

function showCommandHelp([cmd, sub], options, { stdout, stderr }) {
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
    return `${name} <${value}>${multiple ? ' (repeatable)' : ''}`;
  };

  const flags = hasSubcommands ? entry[sub || ''] : entry;
  const commandFlags = flags?.filter(flag => !GLOBAL_FLAGS.has(flag)) ?? [];
  const subcommands = hasSubcommands && !sub ? Object.keys(entry).filter(Boolean) : [];
  const [syntax, ...examples] = flags ? COMMAND_HELP[HELP_ALIASES[label] ?? label] : ['<subcommand> [flags]', `${subcommands[0]} --help`];
  const usage = [`Usage: gr8r ${label}`, syntax, commandFlags.length ? '[flags]' : ''].filter(Boolean).join(' ');
  const lines = [usage];
  if (subcommands.length) lines.push('', `Subcommands: ${subcommands.join(', ')}`, `Run "gr8r ${cmd} <subcommand> --help" for details.`);
  if (commandFlags.length) lines.push('', 'Command flags:', ...commandFlags.map(flag => `  ${formatFlag(flag)}`));
  lines.push(
    '',
    `Global flags: ${[...GLOBAL_FLAGS].map(formatFlag).join('; ')}`,
    '',
    examples.length === 1 ? 'Example:' : 'Examples:',
    ...examples.map(example => `  gr8r ${label} ${example}`),
  );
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

export async function runCli(argv, io = {}) {
  const stdout = io.stdout || (s => process.stdout.write(s + '\n'));
  const stderr = io.stderr || (s => process.stderr.write(s + '\n'));
  const env = io.env || process.env;
  const readStdin = io.readStdin || readStdinText;

  const parseConfig = {
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      json: { type: 'boolean' },
      url: { type: 'string' },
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
      labels: { type: 'string' },
      'add-label': { type: 'string', multiple: true },
      'remove-label': { type: 'string', multiple: true },
      deps: { type: 'string' },
      dep: { type: 'string', multiple: true },
      'add-dep': { type: 'string', multiple: true },
      'remove-dep': { type: 'string', multiple: true },
      due: { type: 'string' },
      start: { type: 'string' },
      estimate: { type: 'string' },
      desc: { type: 'string', short: 'd' },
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
      limit: { type: 'string' },
      'if-rev': { type: 'string' },
      'add-milestone': { type: 'string', multiple: true },
      'remove-milestone': { type: 'string', multiple: true },
      archived: { type: 'boolean' },
      ready: { type: 'boolean' },
      claimed: { type: 'string' },
      next: { type: 'boolean' },
      force: { type: 'boolean' },
      'needs-owner': { type: 'boolean' },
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
  const { values: opts, positionals: pos } = parseArgs(parseConfig);

  if (!pos.length) {
    stdout(HELP.trimEnd());
    return 0;
  }
  if (opts.help) return showCommandHelp(pos, parseConfig.options, { stdout, stderr });

  const outJson = data => {
    stdout(JSON.stringify(data, null, 2));
    return 0;
  };

  const cmd = pos[0];
  const sub = pos[1];
  validateCommandFlags(cmd, sub, opts);

  if (cmd === 'config') {
    if (!sub || sub === 'show') {
      const client = new Gr8rClient({ url: opts.url, token: opts.token, proxy: opts.proxy, env });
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

  const client = new Gr8rClient({ url: opts.url, token: opts.token, proxy: opts.proxy, agent: opts.agent, env });

  if (cmd === 'status' || cmd === 'workspace') {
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
        ['STATUS', p => (p.archived ? `${p.status} (archived)` : p.status)],
        ['TASKS', p => `${p.doneCount}/${p.taskCount - (p.canceledCount || 0)}`],
        ['DUE', p => p.due || '-'],
      ]),
    );
    return 0;
  }

  if (cmd === 'project') {
    if (sub === 'view' || sub === 'get' || sub === 'show') {
      const ref = pos[2];
      if (!ref) throw new Error('Usage: gr8r project view <key-or-id>');
      const res = await client.request('GET', `/projects/${encodeURIComponent(ref)}${opts.archived ? '?archived=true' : ''}`);
      if (opts.json) return outJson(res);
      const p = res.project;
      const activeTotal = p.taskCount - (p.canceledCount || 0);
      const cancelSuffix = p.canceledCount ? `, ${p.canceledCount} canceled` : '';
      stdout(`${p.key}  ${p.name} (${p.status}) — ${p.progress}% (${p.doneCount}/${activeTotal} done${cancelSuffix}) | rev ${res.rev}`);
      if (p.desc) stdout(p.desc);
      if (p.milestones?.length) {
        stdout('\nMilestones:');
        for (const m of p.milestones) stdout(`- ${m.date}  ${m.name}`);
      }
      stdout('\nTasks:');
      stdout(
        formatTable(res.tasks, [
          ['KEY', t => t.key],
          ['STATUS', t => t.status],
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
      if (opts.desc !== undefined || opts['desc-file'] !== undefined) body.desc = resolveTextArg(opts.desc, opts['desc-file'], readStdin);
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
      if (opts.desc !== undefined || opts['desc-file'] !== undefined) body.desc = resolveTextArg(opts.desc, opts['desc-file'], readStdin);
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
      stdout(`Updated project ${res.project.key}: ${res.project.name} (${res.project.status}) [rev ${res.rev}]`);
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
    if (sub === 'create' || sub === 'add') {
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
    if (sub === 'delete' || sub === 'remove') {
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
        ['STATUS', t => t.status],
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
    if (sub === 'view' || sub === 'get' || sub === 'show') {
      const ref = pos[2];
      if (!ref) throw new Error('Usage: gr8r task view <key-or-id>');
      const res = await client.request('GET', `/tasks/${encodeURIComponent(ref)}`);
      if (opts.json) return outJson(res);
      stdout(formatTaskDetail(res));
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
      const labelValues = [opts.labels, ...(opts.label || [])].filter(v => v !== undefined);
      const lbls = labelValues.length ? [...new Set(splitCsvList(labelValues))] : undefined;
      if (lbls?.length) body.labels = lbls;
      const depValues = [opts.deps, ...(opts.dep || []), ...(opts['add-dep'] || [])].filter(v => v !== undefined);
      const deps = depValues.length ? [...new Set(splitCsvList(depValues))] : undefined;
      if (deps?.length) body.deps = deps;
      if (opts.desc !== undefined || opts['desc-file'] !== undefined) body.desc = resolveTextArg(opts.desc, opts['desc-file'], readStdin);
      if (opts.subtask?.length) body.subtasks = opts.subtask;
      if (opts.recur !== undefined) body.recur = nullableOpt(opts.recur);
      if (opts.fav) body.fav = true;
      if (opts['needs-owner']) body.needsOwner = true;
      const res = await client.request('POST', '/tasks', body);
      if (opts.json) return outJson(res);
      stdout(`Created ${res.task.key}: ${res.task.title} [rev ${res.rev}]`);
      return 0;
    }
    if (sub === 'claim') {
      if (!client.agent) {
        throw new Error('Agent identifier required: pass --agent <name> or set GR8R_AGENT (auto-detected inside Pi sessions).');
      }
      if (opts.next) {
        const body = { agent: client.agent };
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
      const body = { agent: client.agent, force: !!opts.force };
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
      const ref = pos[2];
      if (!ref) throw new Error(`Usage: gr8r task ${sub} <key-or-id> [flags]`);
      if (opts.fav && opts['no-fav']) throw new Error('Cannot combine --fav and --no-fav');
      if (opts.archive && opts.restore) throw new Error('Cannot combine --archive and --restore');
      if ((opts.desc !== undefined || opts['desc-file'] !== undefined) && opts['append-desc'] !== undefined) {
        throw new Error('Cannot combine --desc/--desc-file with --append-desc');
      }
      const commentText = opts.comment !== undefined ? opts.comment.trim() : undefined;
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
      if (opts.desc !== undefined || opts['desc-file'] !== undefined) body.desc = resolveTextArg(opts.desc, opts['desc-file'], readStdin);
      if (opts['append-desc'] !== undefined) body.appendDesc = opts['append-desc'] === '-' ? readStdin() : opts['append-desc'];
      if (opts.recur !== undefined) body.recur = nullableOpt(opts.recur);
      if (opts.fav) body.fav = true;
      if (opts['no-fav']) body.fav = false;
      if (opts.archive) body.archived = true;
      if (opts.restore) body.archived = false;
      if (opts['needs-owner']) body.needsOwner = true;
      if (commentText) {
        body.comment = commentText;
        body.needsOwner = !!opts['needs-owner'];
      }
      if (opts['if-rev'] !== undefined) {
        const rev = Number(opts['if-rev']);
        if (!Number.isInteger(rev) || rev < 0) throw new Error(`Invalid --if-rev "${opts['if-rev']}": expected non-negative integer`);
        body.ifRev = rev;
      }
      const res = await client.request('PATCH', `/tasks/${encodeURIComponent(ref)}`, body);
      if (opts.json) return outJson(res);
      stdout(`Updated ${res.task.key} -> ${res.task.status}: ${res.task.title} [rev ${res.rev}]`);
      if (res.spawned) stdout(`Spawned next occurrence ${res.spawned.key} (due ${res.spawned.due})`);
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
    if (!taskRef) throw new Error('Usage: gr8r subtask <add|update|done|undone|promote|remove> <task-ref> ...');
    if (sub === 'add') {
      const title = opts.title ?? pos[3];
      if (!title) throw new Error('Usage: gr8r subtask add <task-ref> <title> [--note TEXT]');
      const body = { title };
      if (opts.note !== undefined) body.note = opts.note === '-' ? readStdin() : opts.note;
      if (opts.due !== undefined) body.due = nullableOpt(opts.due);
      if (opts.assignee !== undefined) body.assignee = nullableOpt(opts.assignee);
      if (opts.done) body.done = true;
      const res = await client.request('POST', `/tasks/${encodeURIComponent(taskRef)}/subtasks`, body);
      if (opts.json) return outJson(res);
      stdout(`Added subtask ${res.subtask.id} on ${res.task.key}: ${res.subtask.title} [rev ${res.rev}]`);
      return 0;
    }
    const subRef = pos[3];
    if (!subRef) throw new Error(`Usage: gr8r subtask ${sub} <task-ref> <subtask-id>`);
    if (sub === 'update' || sub === 'done' || sub === 'undone') {
      if (opts.done && opts.undone) throw new Error('Cannot combine --done and --undone');
      const body = {};
      if (sub === 'done' || opts.done) body.done = true;
      if (sub === 'undone' || opts.undone) body.done = false;
      if (opts.title !== undefined) body.title = opts.title;
      if (opts.note !== undefined) body.note = opts.note === '-' ? readStdin() : opts.note;
      if (opts.due !== undefined) body.due = nullableOpt(opts.due);
      if (opts.assignee !== undefined) body.assignee = nullableOpt(opts.assignee);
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
    if (sub === 'remove' || sub === 'delete') {
      const res = await client.request('DELETE', `/tasks/${encodeURIComponent(taskRef)}/subtasks/${encodeURIComponent(subRef)}`);
      if (opts.json) return outJson(res);
      stdout(`Removed subtask ${res.deleted} from ${res.task.key} [rev ${res.rev}]`);
      return 0;
    }
    throw new Error(`Unknown subtask subcommand: ${sub}`);
  }

  if (cmd === 'comment') {
    const taskRef = pos[2];
    if (!taskRef) throw new Error('Usage: gr8r comment <list|add|delete> <task-ref> ...');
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
      const text = resolveTextArg(opts.body ?? pos[3], opts['body-file'], readStdin);
      if (!text || !text.trim()) throw new Error('Usage: gr8r comment add <task-ref> <text> (or --body -)');
      const res = await client.request('POST', `/tasks/${encodeURIComponent(taskRef)}/comments`, {
        text,
        needsOwner: !!opts['needs-owner'],
      });
      if (opts.json) return outJson(res);
      stdout(`Posted comment ${res.comment.id} on ${res.task.key} [rev ${res.rev}]`);
      return 0;
    }
    if (sub === 'delete' || sub === 'remove') {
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
    if (sub && sub !== 'list') {
      throw new Error(`Unknown inbox subcommand: ${sub}`);
    }
    const params = new URLSearchParams();
    if (opts.unread) params.set('unread', 'true');
    if (opts.project) params.set('project', opts.project);
    if (opts.task) params.set('task', opts.task);
    if (opts.type) params.set('type', opts.type);
    if (opts.limit) params.set('limit', opts.limit);
    const qs = params.toString();
    const res = await client.request('GET', `/inbox${qs ? '?' + qs : ''}`);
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
      const buf = await client.downloadBlob(rec.blobId);
      const outPath = opts.output || rec.name;
      if (outPath === '-') {
        process.stdout.write(buf);
        return 0;
      }
      fs.writeFileSync(outPath, buf);
      if (opts.json) return outJson({ saved: outPath, sizeBytes: buf.length, file: rec });
      stdout(`Downloaded ${rec.name} (${buf.length} B) -> ${outPath}`);
      return 0;
    }
    if (sub === 'delete' || sub === 'remove') {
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
    if (sub === 'view' || sub === 'get' || sub === 'show') {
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
      const md = resolveTextArg(opts.body ?? opts.desc, opts['body-file'] ?? opts['desc-file'], readStdin);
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
      const md = resolveTextArg(opts.body ?? opts.desc, opts['body-file'] ?? opts['desc-file'], readStdin);
      if (md !== undefined) body.bodyMarkdown = md;
      const appendMd = opts.append ?? opts['append-desc'];
      if (appendMd !== undefined) body.appendBody = appendMd === '-' ? readStdin() : appendMd;
      const res = await client.request('PATCH', `/docs/${encodeURIComponent(ref)}`, body);
      if (opts.json) return outJson(res);
      stdout(`Updated doc ${res.doc.slug} (${res.doc.id}): ${res.doc.title} [rev ${res.rev}]`);
      return 0;
    }
    if (sub === 'delete' || sub === 'remove') {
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
    let pullRequests;
    if (opts.repo || opts.pr) {
      if (!opts.repo || !opts.pr) throw new Error('Usage: gr8r pr-sync --repo owner/name --pr <number> [--title TEXT] [--state open|merged|closed]');
      const item = {
        repo: opts.repo,
        number: Number(opts.pr),
        state: opts.merged ? 'merged' : opts.state || 'open',
        merged: !!opts.merged || opts.state === 'merged',
        draft: !!opts.draft,
      };
      if (opts.title !== undefined) item.title = opts.title;
      if (opts.head !== undefined) item.headRef = opts.head;
      if (opts['pr-url'] !== undefined) item.url = opts['pr-url'];
      if (opts['merged-at'] !== undefined) item.mergedAt = opts['merged-at'];
      if (opts.body !== undefined || opts['body-file'] !== undefined) item.body = resolveTextArg(opts.body, opts['body-file'], readStdin);
      pullRequests = [item];
    } else {
      const src = opts.file ?? pos[1] ?? '-';
      const raw = src === '-' ? readStdin() : fs.readFileSync(src, 'utf8');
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
    for (const t of res.tasks) stdout(`  ${t.key}  [${t.status}] ${t.title}`);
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
