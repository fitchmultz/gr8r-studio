import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { isPlainObject } from '../src/core/domain/base.js';
import {
  FEEDS,
  FEED_SET,
  IdempotencyConflictError,
  LITE_ACTIVITY_LIMIT,
  LITE_NOTIFS_LIMIT,
  REV_LOG_WINDOW,
  StaleRevisionError,
  TABLE_SET,
  WORKSPACE_TABLES,
  addRows,
  asWorkspaceDelta,
  clampNotifSnippets,
  diffRows,
  feedPage,
  hasFeedChange,
  isStoredWorkspaceState,
  isStringArray,
  isWorkspaceRow,
  metadata,
  parseJson,
  readPrefixedMeta,
  readTableRows,
  recordMetaChange,
  unreadCount,
  withoutFeedCounters,
} from './sqlite-deltas.js';
import { ensurePrivateFile, migrateDatabase, safeRollback } from './sqlite-migrations.js';

/**
 * @import { FeedDeltaPayload, WorkspaceDelta, WorkspaceState } from '../types/fork-domain.js';
 * @import {
 *   ChangesResult,
 *   CommitDelta,
 *   CommitOptions,
 *   CommittedSnapshot,
 *   IdempotencyEntry,
 *   IdempotencyRequest,
 *   IdempotentWrite,
 *   Replay,
 *   RowDiff,
 *   StoreSnapshot,
 *   WorkspaceRow,
 *   WorkspaceTable,
 * } from './sqlite-deltas.js';
 */

/** @param {WorkspaceTable} table @returns {string} */
function upsertStatementSql(table) {
  if (table === 'notifs') {
    return 'INSERT OR REPLACE INTO notifs(id, ord, at, read, json) VALUES(?, ?, ?, ?, ?)';
  }
  if (table === 'activity') {
    return 'INSERT OR REPLACE INTO activity(id, ord, at, json) VALUES(?, ?, ?, ?)';
  }
  return `INSERT OR REPLACE INTO ${table}(id, ord, json) VALUES(?, ?, ?)`;
}

/** @param {DatabaseSync} db @param {WorkspaceTable} table @param {readonly WorkspaceRow[]} after @param {RowDiff} changes @returns {void} */
function writeTableChanges(db, table, after, changes) {
  const { old } = changes;
  const first = after.findIndex(row => old.has(row.id));
  const firstRow = after[first];
  const firstOldOrd = firstRow !== undefined ? old.get(firstRow.id) : undefined;
  const shift = firstOldOrd !== undefined ? firstOldOrd - first : 0;
  const minRow = db.prepare(`SELECT min(ord) AS n FROM ${table}`).get();
  const minOrd = typeof minRow?.['n'] === 'number' ? minRow['n'] : 0;
  const start = minOrd + shift;
  const isFeed = FEED_SET.has(table);
  const isNotifs = table === 'notifs';
  const put = db.prepare(upsertStatementSql(table));
  const move = db.prepare(`UPDATE ${table} SET ord = ? WHERE id = ?`);
  const changed = new Set(changes.upserts.map(row => row.id));
  for (const [i, row] of after.entries()) {
    if (changed.has(row.id)) {
      const feedParams = isFeed ? [row.at ?? null] : [];
      const notifParams = isNotifs ? [Number(Boolean(row.read))] : [];
      put.run(row.id, start + i, ...feedParams, ...notifParams, JSON.stringify(row));
    } else if (old.get(row.id) !== i + shift) {
      move.run(start + i, row.id);
    }
  }
  const del = db.prepare(`DELETE FROM ${table} WHERE id = ?`);
  for (const id of changes.deletes) {
    del.run(id);
  }
}

/** @param {DatabaseSync} db @param {CommitDelta} delta @param {WorkspaceState | null} previousState @param {WorkspaceState} nextState @returns {void} */
function writeMetaChanges(db, delta, previousState, nextState) {
  const oldMeta = metadata(previousState);
  const nextMeta = metadata(nextState);
  const put = db.prepare('INSERT OR REPLACE INTO kv_meta(key, json) VALUES(?, ?)');
  for (const [key, val] of nextMeta) {
    const prev = oldMeta.get(key);
    if (val !== prev && JSON.stringify(val) !== JSON.stringify(prev)) {
      put.run(key, JSON.stringify(val));
      recordMetaChange(delta, key, prev, val);
    }
  }
  const del = db.prepare('DELETE FROM kv_meta WHERE key = ?');
  for (const key of oldMeta.keys()) {
    if (!nextMeta.has(key)) {
      del.run(key);
      delta.metaDeleted ??= [];
      delta.metaDeleted.push(key);
    }
  }
}

/** @param {DatabaseSync} db @param {CommitDelta} delta @param {WorkspaceState | null} previousState @param {WorkspaceState} nextState @returns {void} */
function writeAllTableChanges(db, delta, previousState, nextState) {
  for (const table of WORKSPACE_TABLES) {
    if (previousState?.data[table] === nextState.data[table]) {
      continue;
    }
    const before = readTableRows(previousState, table);
    const after = readTableRows(nextState, table);
    const changes = diffRows(before, after);
    addRows(delta, table, changes);
    if (changes.upserts.length === 0 && changes.deletes.length === 0 && changes.positions.length === 0) {
      continue;
    }
    writeTableChanges(db, table, after, changes);
  }
}

/** @param {DatabaseSync} db @param {WorkspaceTable} table @returns {WorkspaceRow[]} */
function loadTableRows(db, table) {
  const isFeed = FEED_SET.has(table);
  /** @type {WorkspaceRow[]} */
  const out = [];
  for (const row of db.prepare(`SELECT json FROM ${table} ORDER BY ord`).all()) {
    const rawJson = row['json'];
    if (typeof rawJson !== 'string') {
      throw new Error(`Invalid stored row in ${table}`);
    }
    const parsed = parseJson(rawJson);
    if (!isWorkspaceRow(parsed)) {
      throw new Error(`Invalid stored row in ${table}`);
    }
    const at = parsed['at'];
    if (isFeed && at !== undefined && at !== null && (typeof at !== 'number' || !Number.isFinite(at))) {
      throw new Error(`Invalid stored row in ${table}`);
    }
    out.push(parsed);
  }
  return out;
}

/** @param {unknown} value @param {string} label @returns {number} */
function parseStoredRevision(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid stored ${label}`);
  }
  return value;
}

export class SqliteWorkspaceStore {
  inboxRev = 0;
  /** @type {DatabaseSync} */
  db;
  /** @readonly @type {WeakMap<readonly WorkspaceRow[], WorkspaceRow[]>} */
  #pagesCache = new WeakMap();
  /** @readonly @type {WeakMap<readonly WorkspaceRow[], number>} */
  #unreadCache = new WeakMap();

  /** @param {CommitDelta} delta @param {WorkspaceState} previous @param {WorkspaceState} next @returns {void} */
  #feedDelta(delta, previous, next) {
    const counts = {
      activityTotal: Array.isArray(next.data.activity) ? next.data.activity.length : 0,
      notifTotal: Array.isArray(next.data.notifs) ? next.data.notifs.length : 0,
      unreadInboxCount: 0,
    };
    /** @type {FeedDeltaPayload} */
    const liteFeeds = { counts };
    for (const table of FEEDS) {
      if (previous.data[table] === next.data[table]) {
        continue;
      }
      const before = readTableRows(previous, table);
      const after = readTableRows(next, table);
      const limit = table === 'activity' ? LITE_ACTIVITY_LIMIT : LITE_NOTIFS_LIMIT;
      const old = this.#pagesCache.get(Array.isArray(previous.data[table]) ? previous.data[table] : before) ?? feedPage(before, limit);
      // A stable sort keeps new events ahead of existing ties. No older
      // row outside the previous prefix can enter it on a pure prepend.
      const added = after.length - before.length;
      const prepend = added > 0 && before.every((row, i) => row === after[i + added]);
      const page = feedPage(prepend ? after.slice(0, added).concat(old) : after, limit);
      addRows(liteFeeds, table, diffRows(old, page));
      const nextKey = Array.isArray(next.data[table]) ? next.data[table] : after;
      this.#pagesCache.set(nextKey, page);
    }
    const notifsKey = Array.isArray(next.data.notifs) ? next.data.notifs : [];
    counts.unreadInboxCount = this.#unreadCache.get(notifsKey) ?? unreadCount(notifsKey);
    this.#unreadCache.set(notifsKey, counts.unreadInboxCount);
    delta.liteFeeds = liteFeeds;
  }

  /** @param {string} file */
  constructor(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    ensurePrivateFile(file);
    this.db = new DatabaseSync(file);
    try {
      migrateDatabase(this.db);
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  /** @returns {StoreSnapshot} */
  read() {
    // A peer can commit between the metadata and table reads. Pin one WAL snapshot.
    this.db.exec('BEGIN');
    try {
      return this.#readSnapshot();
    } finally {
      safeRollback(this.db);
    }
  }

  /** @returns {StoreSnapshot} */
  #readSnapshot() {
    /** @type {Map<string, unknown>} */
    const meta = new Map();
    for (const row of this.db.prepare('SELECT key, json FROM kv_meta').all()) {
      const key = row['key'];
      const rawJson = row['json'];
      if (typeof key !== 'string' || typeof rawJson !== 'string') {
        throw new Error('Stored workspace metadata row is malformed');
      }
      meta.set(key, parseJson(rawJson));
    }
    const rawRev = meta.get('rev');
    const rev = rawRev === undefined ? 0 : parseStoredRevision(rawRev, 'workspace revision');
    const rawInboxRev = meta.get('inboxRev');
    this.inboxRev = rawInboxRev === undefined ? rev : parseStoredRevision(rawInboxRev, 'inbox revision');
    const rawCollections = meta.get('collections');
    if (rawCollections === undefined) {
      return { rev, state: null };
    }
    if (!isStringArray(rawCollections) || rawCollections.some(table => !TABLE_SET.has(table))) {
      throw new Error('Stored workspace collections are malformed');
    }
    const data = readPrefixedMeta(meta, 'data.');
    for (const table of WORKSPACE_TABLES) {
      if (rawCollections.includes(table)) {
        data[table] = loadTableRows(this.db, table);
      }
    }
    const state = { ...readPrefixedMeta(meta, 'state.'), data };
    if (!isStoredWorkspaceState(state)) {
      throw new Error('Stored workspace state is malformed');
    }
    return { rev, state: withoutFeedCounters(state) };
  }

  /** @returns {number} */
  currentRev() {
    const row = this.db.prepare("SELECT json FROM kv_meta WHERE key = 'rev'").get();
    if (!row) {
      return 0;
    }
    const rawJson = row['json'];
    if (typeof rawJson !== 'string') {
      throw new Error('Invalid stored workspace revision');
    }
    return parseStoredRevision(parseJson(rawJson), 'workspace revision');
  }

  /** @param {string} key @returns {IdempotencyEntry | undefined} */
  getIdempotency(key) {
    const row = this.db.prepare('SELECT method, path, body_hash, status, response_json, created_at FROM idempotency_keys WHERE key = ?').get(key);
    if (!row) {
      return;
    }
    const method = row['method'];
    const pathname = row['path'];
    const bodyHash = row['body_hash'];
    const status = row['status'];
    const responseJson = row['response_json'];
    const createdAt = row['created_at'];
    if (
      typeof method !== 'string' ||
      typeof pathname !== 'string' ||
      typeof bodyHash !== 'string' ||
      typeof status !== 'number' ||
      !Number.isSafeInteger(status) ||
      status < 100 ||
      status > 599 ||
      typeof responseJson !== 'string' ||
      typeof createdAt !== 'number' ||
      !Number.isFinite(createdAt)
    ) {
      throw new Error('Invalid stored idempotency receipt');
    }
    return { key, method, path: pathname, bodyHash, status, responseJson, createdAt };
  }

  /** @param {IdempotencyRequest} request @returns {Replay | { conflict: true } | undefined} */
  #lookupIdempotency(request) {
    const previous = this.getIdempotency(request.key);
    if (!previous) {
      return;
    }
    return previous.method === request.method && previous.path === request.path && previous.bodyHash === request.bodyHash
      ? { replay: previous }
      : { conflict: true };
  }

  /** @param {IdempotencyRequest} request @returns {Replay | { conflict: true } | { write: IdempotentWrite }} */
  resolveIdempotency(request) {
    const existing = this.#lookupIdempotency(request);
    if (existing) {
      return existing;
    }
    /** @param {number} status @param {unknown} body */
    const receipt = (status, body) => ({ ...request, status, responseJson: JSON.stringify(body), createdAt: Date.now() });
    return {
      write: {
        save: (status, body, expectedRev, refresh) => {
          const entry = receipt(status, body);
          let replay;
          try {
            replay = this.saveIdempotency(entry, expectedRev);
          } catch (err) {
            if (err instanceof StaleRevisionError) {
              refresh?.();
            }
            throw err;
          }
          if (replay) {
            refresh?.();
          }
          return replay ?? entry.responseJson;
        },
        commit: (commitState, state, status, format) => {
          // Lite workspace responses need the just-written revision log, before COMMIT.
          let responseJson = '';
          const result = commitState(state, {
            idempotency: {
              ...request,
              receipt: snapshot => {
                const entry = receipt(status, format(snapshot));
                responseJson = entry.responseJson;
                return entry;
              },
            },
          });
          return 'replay' in result ? result : responseJson;
        },
      },
    };
  }

  /** @param {IdempotencyEntry} entry @returns {void} */
  #insertIdempotency({ key, method, path: pathname, bodyHash, status, responseJson, createdAt }) {
    this.db
      .prepare('INSERT INTO idempotency_keys(key, method, path, body_hash, status, response_json, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)')
      .run(key, method, pathname, bodyHash, status, responseJson, createdAt);
    this.db
      .prepare(`DELETE FROM idempotency_keys WHERE rowid IN (
        SELECT rowid FROM idempotency_keys ORDER BY rowid ASC
        LIMIT max(0, (SELECT count(*) FROM idempotency_keys) - ?)
      )`)
      .run(REV_LOG_WINDOW);
  }

  /** @template T @param {IdempotencyRequest | undefined} request @param {number | undefined} expectedRev @param {() => T} write @returns {T | Replay} */
  #transaction(request, expectedRev, write) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = request && this.#lookupIdempotency(request);
      if (existing && 'conflict' in existing) {
        throw new IdempotencyConflictError();
      }
      if (!existing && expectedRev !== undefined) {
        const persistedRev = this.currentRev();
        if (persistedRev !== expectedRev) {
          throw new StaleRevisionError(expectedRev, persistedRev);
        }
      }
      const result = existing ?? write();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      safeRollback(this.db);
      throw err;
    }
  }

  /** @param {IdempotencyEntry} entry @param {number} [expectedRev] @returns {Replay | undefined} */
  saveIdempotency(entry, expectedRev) {
    const replay = this.#transaction(entry, expectedRev, () => {
      this.#insertIdempotency(entry);
      return null;
    });
    return replay === null ? undefined : replay;
  }

  /**
   * @overload
   * @param {WorkspaceState} state
   * @param {StoreSnapshot} previous
   * @param {{ rev?: number; isFullSync?: boolean; idempotency?: undefined }} [opts]
   * @returns {CommittedSnapshot}
   *
   * @overload
   * @param {WorkspaceState} state
   * @param {StoreSnapshot} previous
   * @param {CommitOptions & { rev?: number }} opts
   * @returns {CommittedSnapshot | Replay}
   *
   * @param {WorkspaceState} state
   * @param {StoreSnapshot} previous
   * @param {CommitOptions & { rev?: number }} [opts]
   * @returns {CommittedSnapshot | Replay}
   */
  commit(state, previous, { rev = previous.rev + 1, isFullSync = false, idempotency } = {}) {
    if (!Number.isSafeInteger(rev) || rev < 1) {
      throw new RangeError(`Invalid commit revision: ${String(rev)}`);
    }
    const nextState = withoutFeedCounters(clampNotifSnippets(state, previous.state));
    const snapshot = { rev, state: nextState };
    /** @type {CommitDelta} */
    const delta = { upserts: {}, deletes: {} };
    const db = this.db;
    const inboxChanged = this.#transaction(idempotency, previous.rev, () => {
      writeAllTableChanges(db, delta, previous.state, nextState);
      writeMetaChanges(db, delta, previous.state, nextState);
      const putMeta = db.prepare('INSERT OR REPLACE INTO kv_meta(key, json) VALUES(?, ?)');
      putMeta.run('rev', JSON.stringify(rev));
      const changed = Boolean(delta.upserts['notifs'] || delta.deletes['notifs'] || delta.positions?.['notifs']);
      if (changed) {
        putMeta.run('inboxRev', JSON.stringify(rev));
      }
      if (previous.state && hasFeedChange(delta)) {
        this.#feedDelta(delta, previous.state, nextState);
      }
      db.prepare('INSERT OR REPLACE INTO rev_log(rev, at, delta_json) VALUES(?, ?, ?)').run(
        rev,
        Date.now(),
        JSON.stringify(isFullSync || !previous.state ? { fullReset: true } : delta),
      );
      db.prepare('DELETE FROM rev_log WHERE rev <= ?').run(rev - REV_LOG_WINDOW);
      if (idempotency) {
        this.#insertIdempotency('receipt' in idempotency ? idempotency.receipt(snapshot) : idempotency);
      }
      return changed;
    });
    if (typeof inboxChanged !== 'boolean') {
      return inboxChanged;
    }
    if (inboxChanged) {
      this.inboxRev = rev;
    }
    return snapshot;
  }

  /** @param {number} since @param {number} rev @returns {ChangesResult} */
  changes(since, rev) {
    if (!Number.isSafeInteger(since) || since < 0 || !Number.isSafeInteger(rev) || rev < since) {
      return { rev, reset: true };
    }
    const rows = this.db.prepare('SELECT rev, delta_json FROM rev_log WHERE rev > ? AND rev <= ? ORDER BY rev').all(since, rev);
    if (rows.length !== rev - since || rows.some((r, i) => r['rev'] !== since + i + 1)) {
      return { rev, reset: true };
    }
    /** @type {WorkspaceDelta[]} */
    const deltas = [];
    for (const row of rows) {
      const rawDelta = row['delta_json'];
      if (typeof rawDelta !== 'string') {
        return { rev, reset: true };
      }
      /** @type {unknown} */
      let parsed;
      try {
        parsed = parseJson(rawDelta);
      } catch (err) {
        if (err instanceof SyntaxError) {
          return { rev, reset: true };
        }
        throw err;
      }
      if (isPlainObject(parsed) && parsed['fullReset'] === true) {
        return { rev, reset: true };
      }
      const validated = asWorkspaceDelta(parsed);
      if (validated === null) {
        return { rev, reset: true };
      }
      deltas.push(validated);
    }
    return { rev, since, deltas };
  }

  /** @param {string} file @returns {Promise<number>} */
  async backupTo(file) {
    ensurePrivateFile(file);
    await backup(this.db, file);
    // Writes can continue during backup. Read the revision from the snapshot itself.
    const snapshot = new DatabaseSync(file, { readOnly: true });
    try {
      const row = snapshot.prepare("SELECT json FROM kv_meta WHERE key = 'rev'").get();
      if (!row) {
        return 0;
      }
      const rawJson = row['json'];
      if (typeof rawJson !== 'string') {
        throw new Error('Invalid stored backup revision');
      }
      return parseStoredRevision(parseJson(rawJson), 'backup revision');
    } finally {
      snapshot.close();
    }
  }

  /** @returns {void} */
  close() {
    this.db.close();
  }
}
