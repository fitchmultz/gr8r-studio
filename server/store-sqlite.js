import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { queryInbox } from '../src/core/domain.js';

const tables = ['projects', 'tasks', 'comments', 'docs', 'files', 'activity', 'notifs'];
const feeds = ['activity', 'notifs'];
// Initial screens show 8 items on Project Overview, 50 in Task Drawer, and one 200-item page on #/activity (vs 7,552 historical rows on m1-mbp).
const LITE_ACTIVITY_LIMIT = 200;
// Measured on m1-mbp: 2,919 notifications over 21 days (~139/day); 400 covers ~3 days of inbox history (~14 KiB gzipped) as an unbroken `at DESC` prefix.
const LITE_NOTIFS_LIMIT = 400;
// Matches LITE_ACTIVITY_LIMIT (200 rows per "Load older" step, ~11 inbox viewports) and `/api/activity`'s 500-row HTTP page cap.
export const FEED_PAGE_SIZE = 200;
export const MAX_FEED_PAGE_SIZE = 500;
// CLI `gr8r inbox` clips table rows at 120 chars and Web Inbox renders a 1-line `.trunc` preview; 240 (2x CLI width) avoids duplicating 4.5 KB comment bodies across 2,919 rows.
const MAX_NOTIF_SNIPPET = 240;
// Measured on m1-mbp: 7,928 revisions across 21 days (15.7/hr avg, 266/hr peak burst); 4,000 covers ~10 days of normal sync or 15h of continuous peak agent bursts.
const REV_LOG_WINDOW = 4000;

export const compareFeedRows = (a, b) => (b.at || 0) - (a.at || 0);

export function liteState(state) {
  if (!state) return null;
  const { activity = [], notifs = [] } = state.data;
  const sortedNotifs = [...queryInbox(state.data)].sort(compareFeedRows);
  return {
    ...state,
    data: {
      ...state.data,
      activity: [...activity].sort(compareFeedRows).slice(0, LITE_ACTIVITY_LIMIT),
      activityTotal: activity.length,
      notifs: sortedNotifs.slice(0, LITE_NOTIFS_LIMIT),
      notifTotal: notifs.length,
      unreadInboxCount: sortedNotifs.filter(n => !n.read).length,
    },
  };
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
  const old = new Map(before.map((row, i) => [row.id, i]));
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
    if (index === undefined || JSON.stringify(before[index]) !== JSON.stringify(row)) upserts.push(row);
  });
  return { upserts, deletes: before.filter(row => !ids.has(row.id)).map(row => row.id), positions: reordered ? after.map((row, i) => [row.id, i]) : positions };
}

function addRows(delta, table, changes) {
  for (const [kind, values] of Object.entries(changes)) if (values.length) (delta[kind] ??= {})[table] = values;
}

export class SqliteWorkspaceStore {
  constructor(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS kv_meta(key TEXT PRIMARY KEY, json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS rev_log(rev INTEGER PRIMARY KEY, at INTEGER NOT NULL, delta_json TEXT NOT NULL);`);
      for (const table of tables)
        this.db.exec(`CREATE TABLE IF NOT EXISTS ${table}(id TEXT PRIMARY KEY, ord INTEGER NOT NULL,
        ${feeds.includes(table) ? 'at INTEGER,' : ''} ${table === 'notifs' ? 'read INTEGER,' : ''} json TEXT NOT NULL)`);
      const initialized = this.db.prepare("SELECT 1 FROM kv_meta WHERE key='collections' OR (key='rev' AND json!='0')").get();
      if (!initialized) this.migrate(path.join(path.dirname(file), 'state.json'), { rev: 0, state: null });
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

  migrate(file, previous) {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    const legacy = JSON.parse(raw);
    if (!Number.isSafeInteger(legacy?.rev) || legacy.rev < 0 || !(Array.isArray(legacy.state?.data?.tasks) || (legacy.rev === 0 && legacy.state === null)))
      throw new Error(`Invalid workspace file: ${file}`);
    this.commit(legacy.state, previous, { rev: legacy.rev, isFullSync: true, verify: true });
    const bak = file + '.pre-sqlite.bak';
    if (!fs.existsSync(bak)) fs.renameSync(file, bak);
    else if (fs.readFileSync(bak, 'utf8') === raw) fs.unlinkSync(file);
    else fs.renameSync(file, `${bak}.${crypto.randomUUID()}`);
  }

  commit(state, previous, { rev = previous.rev + 1, isFullSync = false, verify = false } = {}) {
    for (const n of state?.data.notifs || [])
      if (typeof n.snippet === 'string' && n.snippet.length > MAX_NOTIF_SNIPPET) n.snippet = n.snippet.slice(0, MAX_NOTIF_SNIPPET);
    const delta = { upserts: {}, deletes: {} };
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const table of tables) {
        const before = previous.state?.data[table] ?? [],
          after = state?.data[table] ?? [];
        const changes = diffRows(before, after);
        addRows(delta, table, changes);
        if (!changes.upserts.length && !changes.deletes.length && !changes.positions.length) continue;
        const old = new Map(before.map((row, i) => [row.id, i]));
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
      for (const [key, val] of nextMeta)
        if (JSON.stringify(val) !== JSON.stringify(oldMeta.get(key))) {
          put.run(key, JSON.stringify(val));
          if (key === 'collections') {
            for (const table of val) if (!oldMeta.get(key)?.includes(table)) delta.upserts[table] ??= [];
            for (const table of oldMeta.get(key) ?? []) if (!val.includes(table)) (delta.metaDeleted ??= []).push('data.' + table);
          } else (delta.metaChanged ??= {})[key] = val;
        }
      for (const key of oldMeta.keys())
        if (!nextMeta.has(key)) {
          db.prepare('DELETE FROM kv_meta WHERE key=?').run(key);
          (delta.metaDeleted ??= []).push(key);
        }
      put.run('rev', JSON.stringify(rev));
      if (state && previous.state && feeds.some(k => delta.upserts[k] || delta.deletes[k] || delta.positions?.[k])) {
        const oldLite = liteState(previous.state).data,
          lite = liteState(state).data;
        delta.liteFeeds = { counts: { activityTotal: lite.activityTotal, notifTotal: lite.notifTotal, unreadInboxCount: lite.unreadInboxCount } };
        for (const table of feeds) addRows(delta.liteFeeds, table, diffRows(oldLite[table], lite[table]));
      }
      db.prepare('INSERT OR REPLACE INTO rev_log VALUES(?,?,?)').run(
        rev,
        Date.now(),
        JSON.stringify(isFullSync || !previous.state ? { fullReset: true } : delta),
      );
      db.prepare('DELETE FROM rev_log WHERE rev < ?').run(rev - REV_LOG_WINDOW);
      if (verify && !isDeepStrictEqual(this.read(), { rev, state })) throw new Error('SQLite migration failed reconstruction check');
      db.exec('COMMIT');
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
