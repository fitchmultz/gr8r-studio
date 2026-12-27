import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { MAX_SUMMARY_CHARS } from '../src/core/domain.js';

export const WORKSPACE_TABLES = ['projects', 'tasks', 'comments', 'docs', 'files', 'activity', 'notifs'];
const tables = WORKSPACE_TABLES;
const feeds = ['activity', 'notifs'];
// Initial screens show 8 items on Project Overview, 50 in Task Drawer, and one 200-item page on #/activity (vs 7,552 historical rows on m1-mbp).
const LITE_ACTIVITY_LIMIT = 200;
// Measured on m1-mbp: 2,919 notifications over 21 days (~139/day); 400 covers ~3 days of inbox history (~14 KiB gzipped) as an unbroken `at DESC` prefix.
const LITE_NOTIFS_LIMIT = 400;
// Matches LITE_ACTIVITY_LIMIT (200 rows per "Load older" step, ~11 inbox viewports) and `/api/activity`'s 500-row HTTP page cap.
export const FEED_PAGE_SIZE = 200;
export const MAX_FEED_PAGE_SIZE = 500;
// Measured on m1-mbp: 7,928 revisions across 21 days (15.7/hr avg, 266/hr peak burst); 4,000 covers ~10 days of normal sync or 15h of continuous peak agent bursts.
const REV_LOG_WINDOW = 4000;

export const compareFeedRows = (a, b) => (b.at || 0) - (a.at || 0);

const feedPage = (rows, limit) => rows.toSorted(compareFeedRows).slice(0, limit);
const unreadCount = rows => rows.reduce((count, row) => count + Number(!row.read), 0);

// SQLite inherits permissions for the WAL from the database. Set the mode
// at creation without changing access on an existing shared installation.
function ensurePrivateFile(file) {
  if (file !== ':memory:' && !fs.existsSync(file)) fs.closeSync(fs.openSync(file, 'a', 0o600));
}

export function liteState(state) {
  if (!state) return null;
  const { activity = [], notifs = [] } = state.data;
  return {
    ...state,
    data: {
      ...state.data,
      activity: feedPage(activity, LITE_ACTIVITY_LIMIT),
      activityTotal: activity.length,
      notifs: feedPage(notifs, LITE_NOTIFS_LIMIT),
      notifTotal: notifs.length,
      unreadInboxCount: unreadCount(notifs),
    },
  };
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

// Diff plain-object metadata keys (e.g. data.prWatermarks) so updating one entry
// does not copy the entire map into rev_log on every commit.
function diffMetaObject(before, after) {
  const set = Object.create(null);
  const unset = [];
  for (const [k, v] of Object.entries(after)) {
    if (v === undefined) continue;
    if (!Object.hasOwn(before, k) || (!Object.is(before[k], v) && JSON.stringify(before[k]) !== JSON.stringify(v))) set[k] = v;
  }
  for (const k of Object.keys(before)) {
    if (!Object.hasOwn(after, k) || after[k] === undefined) unset.push(k);
  }
  return { ...(Object.keys(set).length ? { set } : {}), ...(unset.length ? { unset } : {}) };
}

function metadata(state) {
  const meta = new Map();
  if (!state) return meta;
  meta.set(
    'collections',
    tables.filter(k => Object.hasOwn(state.data, k)),
  );
  for (const [k, v] of Object.entries(state)) if (k !== 'data') meta.set('state.' + k, v);
  for (const [k, v] of Object.entries(state.data)) if (!tables.includes(k)) meta.set('data.' + k, v);
  return meta;
}

// Positions are sent only for insertions and actual reorderings. Prepending one
// activity event must not update or transmit every older event.
function diffRows(before, after) {
  const old = new Map();
  before.forEach((row, i) => old.set(row.id, i));
  const ids = new Set();
  const upserts = [],
    positions = [];
  let last = -1,
    reordered = false;
  after.forEach((row, i) => {
    if (typeof row.id !== 'string' || !row.id || ids.has(row.id)) throw new Error('Missing or duplicate workspace row id');
    ids.add(row.id);
    const index = old.get(row.id);
    if (index === undefined) positions.push([row.id, i]);
    else {
      if (index < last) reordered = true;
      last = index;
    }
    if (index === undefined || (before[index] !== row && JSON.stringify(before[index]) !== JSON.stringify(row))) upserts.push(row);
  });
  return {
    old,
    upserts,
    deletes: before.filter(row => !ids.has(row.id)).map(row => row.id),
    positions: reordered ? after.map((row, i) => [row.id, i]) : positions,
  };
}

function addRows(delta, table, changes) {
  for (const kind of ['upserts', 'deletes', 'positions']) if (changes[kind].length) (delta[kind] ??= {})[table] = changes[kind];
}

export class SqliteWorkspaceStore {
  inboxRev = 0;
  #pages = new WeakMap();
  #unread = new WeakMap();

  #feedDelta(delta, previous, next) {
    const counts = { activityTotal: next.activity?.length ?? 0, notifTotal: next.notifs?.length ?? 0 };
    delta.liteFeeds = { counts };
    for (const table of feeds) {
      const before = previous[table] ?? [],
        after = next[table] ?? [];
      if (before === after) continue;
      const limit = table === 'activity' ? LITE_ACTIVITY_LIMIT : LITE_NOTIFS_LIMIT;
      const old = this.#pages.get(before) ?? feedPage(before, limit);
      // A stable sort keeps new events ahead of existing ties. No older
      // row outside the previous prefix can enter it on a pure prepend.
      const added = after.length - before.length;
      const prepend = added > 0 && before.every((row, i) => row === after[i + added]);
      const page = feedPage(prepend ? after.slice(0, added).concat(old) : after, limit);
      addRows(delta.liteFeeds, table, diffRows(old, page));
      this.#pages.set(after, page);
    }
    const notifs = next.notifs ?? [];
    counts.unreadInboxCount = this.#unread.get(notifs) ?? unreadCount(notifs);
    this.#unread.set(notifs, counts.unreadInboxCount);
  }

  constructor(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    ensurePrivateFile(file);
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS kv_meta(key TEXT PRIMARY KEY, json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS rev_log(rev INTEGER PRIMARY KEY, at INTEGER NOT NULL, delta_json TEXT NOT NULL);`);
      for (const table of tables)
        this.db.exec(`CREATE TABLE IF NOT EXISTS ${table}(id TEXT PRIMARY KEY, ord INTEGER NOT NULL,
        ${feeds.includes(table) ? 'at INTEGER,' : ''} ${table === 'notifs' ? 'read INTEGER,' : ''} json TEXT NOT NULL)`);
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  read() {
    const meta = new Map(
      this.db
        .prepare('SELECT key,json FROM kv_meta')
        .all()
        .map(r => [r.key, JSON.parse(r.json)]),
    );
    const rev = meta.get('rev') ?? 0;
    this.inboxRev = meta.get('inboxRev') ?? rev;
    if (!meta.has('collections')) return { rev, state: null };
    const fields = prefix => Object.fromEntries([...meta].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v]));
    const data = fields('data.');
    for (const table of tables)
      if (meta.get('collections').includes(table))
        data[table] = this.db
          .prepare(`SELECT json FROM ${table} ORDER BY ord`)
          .all()
          .map(r => JSON.parse(r.json));
    return { rev, state: { ...fields('state.'), data } };
  }

  commit(state, previous, { rev = previous.rev + 1, isFullSync = false } = {}) {
    const notifs = state?.data.notifs;
    if (notifs && notifs !== previous.state?.data.notifs) {
      for (const [i, n] of notifs.entries()) {
        if (typeof n.snippet !== 'string' || n.snippet.length <= MAX_SUMMARY_CHARS) continue;
        if (state.data.notifs === notifs) state = { ...state, data: { ...state.data, notifs: notifs.slice() } };
        state.data.notifs[i] = { ...n, snippet: n.snippet.slice(0, MAX_SUMMARY_CHARS) };
      }
    }
    const delta = { upserts: {}, deletes: {} };
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const table of tables) {
        const before = previous.state?.data[table] ?? [],
          after = state?.data[table] ?? [];
        if (before === after) continue;
        const changes = diffRows(before, after);
        addRows(delta, table, changes);
        if (!changes.upserts.length && !changes.deletes.length && !changes.positions.length) continue;
        const { old } = changes;
        const first = after.findIndex(row => old.has(row.id));
        const shift = first < 0 ? 0 : old.get(after[first].id) - first;
        const start = (db.prepare(`SELECT min(ord) AS n FROM ${table}`).get().n ?? 0) + shift;
        const put = db.prepare(`INSERT OR REPLACE INTO ${table} VALUES(?,?,${feeds.includes(table) ? '?,' : ''}${table === 'notifs' ? '?,' : ''}?)`);
        const move = db.prepare(`UPDATE ${table} SET ord=? WHERE id=?`);
        const changed = new Set(changes.upserts.map(row => row.id));
        after.forEach((row, i) => {
          if (changed.has(row.id))
            put.run(
              row.id,
              start + i,
              ...(feeds.includes(table) ? [row.at ?? null] : []),
              ...(table === 'notifs' ? [Number(!!row.read)] : []),
              JSON.stringify(row),
            );
          else if (old.get(row.id) !== i + shift) move.run(start + i, row.id);
        });
        const del = db.prepare(`DELETE FROM ${table} WHERE id=?`);
        for (const id of changes.deletes) del.run(id);
      }
      const oldMeta = metadata(previous.state),
        nextMeta = metadata(state);
      const put = db.prepare('INSERT OR REPLACE INTO kv_meta VALUES(?,?)');
      for (const [key, val] of nextMeta) {
        const prev = oldMeta.get(key);
        if (val !== prev && JSON.stringify(val) !== JSON.stringify(prev)) {
          put.run(key, JSON.stringify(val));
          if (key === 'collections') {
            for (const table of val) if (!prev?.includes(table)) delta.upserts[table] ??= [];
            for (const table of prev ?? []) if (!val.includes(table)) (delta.metaDeleted ??= []).push('data.' + table);
          } else if (isPlainObject(prev) && isPlainObject(val)) {
            const patch = diffMetaObject(prev, val);
            if (patch.set || patch.unset) (delta.metaPatched ??= {})[key] = patch;
          } else (delta.metaChanged ??= {})[key] = val;
        }
      }
      for (const key of oldMeta.keys())
        if (!nextMeta.has(key)) {
          db.prepare('DELETE FROM kv_meta WHERE key=?').run(key);
          (delta.metaDeleted ??= []).push(key);
        }
      put.run('rev', JSON.stringify(rev));
      const inboxChanged = delta.upserts.notifs || delta.deletes.notifs || delta.positions?.notifs;
      if (inboxChanged) put.run('inboxRev', JSON.stringify(rev));
      if (state && previous.state && feeds.some(k => delta.upserts[k] || delta.deletes[k] || delta.positions?.[k])) {
        this.#feedDelta(delta, previous.state.data, state.data);
      }
      db.prepare('INSERT OR REPLACE INTO rev_log VALUES(?,?,?)').run(
        rev,
        Date.now(),
        JSON.stringify(isFullSync || !previous.state ? { fullReset: true } : delta),
      );
      db.prepare('DELETE FROM rev_log WHERE rev < ?').run(rev - REV_LOG_WINDOW);
      db.exec('COMMIT');
      if (inboxChanged) this.inboxRev = rev;
      return { rev, state };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  changes(since, rev) {
    const rows = this.db.prepare('SELECT rev,delta_json FROM rev_log WHERE rev>? AND rev<=? ORDER BY rev').all(since, rev);
    if (rows.length !== rev - since || rows.some((r, i) => r.rev !== since + i + 1)) return { rev, reset: true };
    const deltas = rows.map(r => JSON.parse(r.delta_json));
    return deltas.some(d => d.fullReset) ? { rev, reset: true } : { rev, since, deltas };
  }

  async backupTo(file) {
    ensurePrivateFile(file);
    await backup(this.db, file);
    // Writes can continue during backup. Read the revision from the snapshot itself.
    const snapshot = new DatabaseSync(file, { readOnly: true });
    try {
      return Number(snapshot.prepare("SELECT json FROM kv_meta WHERE key='rev'").get()?.json ?? 0);
    } finally {
      snapshot.close();
    }
  }
  close() {
    this.db.close();
  }
}
