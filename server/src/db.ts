import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { config } from './config.js';
import { FALLBACK_LIMITS } from './limits.js';

fs.mkdirSync(config.dataDir, { recursive: true });
export const db = new DatabaseSync(path.join(config.dataDir, 'streaming.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');

const SCHEMA_V1 = `
CREATE TABLE guests (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  name           TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password       TEXT,
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','disabled')),
  limits         TEXT NOT NULL,
  referral_quota INTEGER NOT NULL DEFAULT 0,
  invited_by     INTEGER REFERENCES guests(id) ON DELETE SET NULL,
  created_at     INTEGER NOT NULL,
  activated_at   INTEGER,
  last_seen      INTEGER
);
CREATE TABLE keys (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  hash       TEXT NOT NULL UNIQUE,
  kind       TEXT NOT NULL CHECK (kind IN ('activation','referral')),
  guest_id   INTEGER NOT NULL REFERENCES guests(id) ON DELETE CASCADE,
  hint       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER,
  used_by    INTEGER REFERENCES guests(id) ON DELETE SET NULL,
  revoked    INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE rooms (
  id         TEXT PRIMARY KEY,
  slug       TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL,
  owner_id   INTEGER REFERENCES guests(id) ON DELETE CASCADE,
  visibility TEXT NOT NULL CHECK (visibility IN ('public','private')),
  secret     TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE usage (
  guest_id INTEGER NOT NULL REFERENCES guests(id) ON DELETE CASCADE,
  month    TEXT NOT NULL,
  bytes    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (guest_id, month)
);
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
if (version < 1) {
  db.exec('BEGIN');
  try {
    db.exec(SCHEMA_V1);
    db.exec('PRAGMA user_version = 1');
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/**
 * v2: "guests" become "users", and limit presets are introduced.
 * The old server-wide "default limits" setting becomes the first (default) preset.
 */
if (version < 2) {
  db.exec('BEGIN');
  try {
    db.exec(`
      ALTER TABLE guests RENAME TO users;
      ALTER TABLE keys RENAME COLUMN guest_id TO user_id;
      ALTER TABLE usage RENAME COLUMN guest_id TO user_id;
      CREATE TABLE presets (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
        limits     TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      ALTER TABLE users ADD COLUMN preset_id INTEGER REFERENCES presets(id) ON DELETE SET NULL;
    `);
    const row = db.prepare("SELECT value FROM settings WHERE key = 'global'").get() as { value: string } | undefined;
    let stored: Record<string, unknown> = {};
    try {
      stored = row ? JSON.parse(row.value) : {};
    } catch {
      /* ignore a corrupt value */
    }
    const defaultLimits = { ...FALLBACK_LIMITS, ...((stored['defaultLimits'] as object | undefined) ?? {}) };
    db.prepare("INSERT INTO presets (name, limits, is_default, created_at) VALUES ('Default', ?, 1, ?)").run(JSON.stringify(defaultLimits), Date.now());
    if ('guestStreamsPaused' in stored) stored['userStreamsPaused'] = stored['guestStreamsPaused'];
    delete stored['guestStreamsPaused'];
    delete stored['defaultLimits'];
    if (row) db.prepare("UPDATE settings SET value = ? WHERE key = 'global'").run(JSON.stringify(stored));
    db.exec('PRAGMA user_version = 2');
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

if (version < 3) {
  // "Remember me" sessions survive restarts; only a hash of the token is stored.
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      role TEXT NOT NULL,
      user_id INTEGER,
      expires_at INTEGER NOT NULL
    );
    PRAGMA user_version = 3;
  `);
}

if (version < 4) {
  // A restricted user can sign in but sees a warning and cannot use the service.
  db.exec(`
    ALTER TABLE users ADD COLUMN restricted INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN restricted_reason TEXT NOT NULL DEFAULT '';
    PRAGMA user_version = 4;
  `);
}

if (version < 5) {
  // A restricted user can appeal; the admin answers by lifting the restriction or denying (with a reply).
  db.exec(`
    ALTER TABLE users ADD COLUMN appeal_text TEXT NOT NULL DEFAULT '';
    ALTER TABLE users ADD COLUMN appeal_at INTEGER;
    ALTER TABLE users ADD COLUMN appeal_status TEXT NOT NULL DEFAULT '';
    ALTER TABLE users ADD COLUMN appeal_reply TEXT NOT NULL DEFAULT '';
    PRAGMA user_version = 5;
  `);
}

if (version < 6) {
  // Who caused a restriction (set when it was applied as part of restricting someone else).
  db.exec(`
    ALTER TABLE users ADD COLUMN restricted_by INTEGER;
    PRAGMA user_version = 6;
  `);
}

if (version < 7) {
  // Temporary invites: a link that lends one of your rooms (and your limits) to someone without an account.
  db.exec(`
    CREATE TABLE IF NOT EXISTS invites (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      token_hash      TEXT NOT NULL UNIQUE,
      creator_id      INTEGER REFERENCES users(id) ON DELETE CASCADE,
      room_id         TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      minutes         INTEGER NOT NULL,
      created_at      INTEGER NOT NULL,
      link_expires_at INTEGER NOT NULL,
      redeemed_at     INTEGER,
      ends_at         INTEGER,
      revoked_at      INTEGER,
      revoked_by      TEXT NOT NULL DEFAULT ''
    );
    PRAGMA user_version = 7;
  `);
}

if (version < 8) {
  // Bug reports from visitors; the screenshot (shrunk and size-capped) lives apart so listing stays light.
  db.exec(`
    CREATE TABLE IF NOT EXISTS bug_reports (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      title       TEXT NOT NULL,
      description TEXT NOT NULL,
      reporter    TEXT NOT NULL DEFAULT '',
      page        TEXT NOT NULL DEFAULT '',
      user_agent  TEXT NOT NULL DEFAULT '',
      status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','solved')),
      admin_note  TEXT NOT NULL DEFAULT '',
      has_shot    INTEGER NOT NULL DEFAULT 0,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      solved_at   INTEGER
    );
    CREATE TABLE IF NOT EXISTS bug_shots (
      bug_id INTEGER PRIMARY KEY REFERENCES bug_reports(id) ON DELETE CASCADE,
      mime   TEXT NOT NULL,
      data   BLOB NOT NULL
    );
    PRAGMA user_version = 8;
  `);
}

if (version < 9) {
  // Which app version a bug was seen in, and the version that fixed it.
  db.exec(`
    ALTER TABLE bug_reports ADD COLUMN version TEXT NOT NULL DEFAULT '';
    ALTER TABLE bug_reports ADD COLUMN fixed_in TEXT NOT NULL DEFAULT '';
    PRAGMA user_version = 9;
  `);
}

if (version < 10) {
  // Technical details sent with a report (browser, player state, recent player events), as JSON text.
  db.exec(`
    ALTER TABLE bug_reports ADD COLUMN diagnostics TEXT NOT NULL DEFAULT '';
    PRAGMA user_version = 10;
  `);
}

if (version < 11) {
  // One WHIP ingest key per room: lets OBS stream into the room. Only a hash of the key is stored.
  db.exec(`
    CREATE TABLE IF NOT EXISTS ingest_keys (
      room_id    TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      hint       TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    PRAGMA user_version = 11;
  `);
}

if (version < 12) {
  // Accounts can be created without an access code, but streaming needs a redeemed code (can_stream).
  // Friendships are mutual; every pair is stored in both directions.
  // The rooms table is rebuilt to allow visibility 'friends': SQLite cannot relax a CHECK constraint in place.
  db.exec(`
    PRAGMA foreign_keys = OFF;
    BEGIN;
    ALTER TABLE users ADD COLUMN can_stream INTEGER NOT NULL DEFAULT 1;
    CREATE TABLE IF NOT EXISTS friendships (
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      friend_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, friend_id)
    );
    CREATE TABLE rooms_new (
      id         TEXT PRIMARY KEY,
      slug       TEXT NOT NULL UNIQUE,
      name       TEXT NOT NULL,
      owner_id   INTEGER REFERENCES users(id) ON DELETE CASCADE,
      visibility TEXT NOT NULL CHECK (visibility IN ('public','private','friends')),
      secret     TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    INSERT INTO rooms_new (id, slug, name, owner_id, visibility, secret, created_at)
      SELECT id, slug, name, owner_id, visibility, secret, created_at FROM rooms;
    DROP TABLE rooms;
    ALTER TABLE rooms_new RENAME TO rooms;
    PRAGMA user_version = 12;
    COMMIT;
    PRAGMA foreign_keys = ON;
  `);
}

if (version < 13) {
  // A friendship only starts after the other person accepts; pending requests are directed.
  db.exec(`
    CREATE TABLE IF NOT EXISTS friend_requests (
      from_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      to_user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at   INTEGER NOT NULL,
      PRIMARY KEY (from_user_id, to_user_id)
    );
    PRAGMA user_version = 13;
  `);
}

export function all<T>(sql: string, ...params: SQLInputValue[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}

export function get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined;
}

export function run(sql: string, ...params: SQLInputValue[]): { changes: number; id: number } {
  const r = db.prepare(sql).run(...params);
  return { changes: Number(r.changes), id: Number(r.lastInsertRowid) };
}

export function tx<T>(fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export const currentMonth = (): string => new Date().toISOString().slice(0, 7);
