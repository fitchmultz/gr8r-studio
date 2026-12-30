import fs from 'node:fs';
import { FEED_SET, WORKSPACE_TABLES } from './sqlite-deltas.js';

/**
 * @import { DatabaseSync } from 'node:sqlite';
 */

export const SCHEMA_VERSION = 1;

/**
 * SQLite inherits permissions for the WAL from the database. Set the mode
 * at creation without changing access on an existing shared installation.
 * @param {string} file
 * @returns {void}
 */
export function ensurePrivateFile(file) {
  if (file !== ':memory:' && !fs.existsSync(file)) {
    fs.closeSync(fs.openSync(file, 'a', 0o600));
  }
}

/**
 * @param {DatabaseSync} db
 * @returns {void}
 */
export function safeRollback(db) {
  if (!db.isTransaction) {
    return;
  }
  try {
    db.exec('ROLLBACK');
  } catch {
    // Preserve the root SQLite error if rollback also fails.
  }
}

/**
 * @param {DatabaseSync} db
 * @returns {number}
 */
function readUserVersion(db) {
  const row = db.prepare('PRAGMA user_version').get();
  const raw = row?.['user_version'];
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : 0;
}

/**
 * @param {DatabaseSync} db
 * @returns {void}
 */
function applyV1Schema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS kv_meta(key TEXT PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS rev_log(rev INTEGER PRIMARY KEY, at INTEGER NOT NULL, delta_json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_rev_log_at ON rev_log(at);
    CREATE TABLE IF NOT EXISTS idempotency_keys (
      key TEXT PRIMARY KEY,
      method TEXT NOT NULL,
      path TEXT NOT NULL,
      body_hash TEXT NOT NULL,
      status INTEGER NOT NULL,
      response_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_idempotency_keys_created_at ON idempotency_keys(created_at);
  `);
  for (const table of WORKSPACE_TABLES) {
    const atCol = FEED_SET.has(table) ? 'at INTEGER,' : '';
    const readCol = table === 'notifs' ? 'read INTEGER,' : '';
    db.exec(`CREATE TABLE IF NOT EXISTS ${table}(id TEXT PRIMARY KEY, ord INTEGER NOT NULL, ${atCol} ${readCol} json TEXT NOT NULL)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_ord ON ${table}(ord)`);
    if (FEED_SET.has(table)) {
      db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_at ON ${table}(at)`);
    }
  }
  db.exec('PRAGMA user_version = 1');
}

/**
 * Configure SQLite pragmas and apply additive schema migrations using `PRAGMA user_version`.
 * @param {DatabaseSync} db
 * @returns {void}
 */
export function migrateDatabase(db) {
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  const current = readUserVersion(db);
  if (current > SCHEMA_VERSION) {
    throw new Error(`Unsupported SQLite schema version ${current}; max supported is ${SCHEMA_VERSION}`);
  }
  if (current === SCHEMA_VERSION) {
    return;
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const locked = readUserVersion(db);
    if (locked > SCHEMA_VERSION) {
      throw new Error(`Unsupported SQLite schema version ${locked}; max supported is ${SCHEMA_VERSION}`);
    }
    if (locked < 1) {
      applyV1Schema(db);
    }
    db.exec('COMMIT');
  } catch (err) {
    safeRollback(db);
    throw err;
  }
}
