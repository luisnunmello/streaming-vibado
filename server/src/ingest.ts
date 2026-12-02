import crypto from 'node:crypto';
import { get, run } from './db.js';
import { randomToken } from './keys.js';

/**
 * WHIP ingest keys: the "stream key" OBS sends as a Bearer token to stream into a room.
 * One key per room; issuing a new one revokes the old. Only a hash is stored, like sessions.
 */

const hashToken = (token: string): string => crypto.createHash('sha256').update(token).digest('hex');

const tokenHint = (token: string): string => token.slice(-6);

/** Creates a new key for the room (replacing any existing one) and returns it once, plus a hint. */
export function issueIngestKey(roomId: string): { key: string; hint: string } {
  const key = randomToken(32);
  const now = Date.now();
  run(
    'INSERT INTO ingest_keys (room_id, token_hash, hint, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(room_id) DO UPDATE SET token_hash = excluded.token_hash, hint = excluded.hint, created_at = excluded.created_at',
    roomId,
    hashToken(key),
    tokenHint(key),
    now,
  );
  return { key, hint: tokenHint(key) };
}

/** Removes the room's key (if any). Does not throw when there is none. */
export function revokeIngestKey(roomId: string): void {
  run('DELETE FROM ingest_keys WHERE room_id = ?', roomId);
}

/** The room id a key belongs to, or null when unknown. */
export function roomForIngestKey(key: unknown): string | null {
  if (typeof key !== 'string' || !key) return null;
  const row = get<{ room_id: string }>('SELECT room_id FROM ingest_keys WHERE token_hash = ?', hashToken(key));
  return row?.room_id ?? null;
}

/** What the UI shows about a room's key without revealing it. */
export function ingestKeyInfo(roomId: string): { hint: string; createdAt: number } | null {
  const row = get<{ hint: string; created_at: number }>('SELECT hint, created_at FROM ingest_keys WHERE room_id = ?', roomId);
  return row ? { hint: row.hint, createdAt: row.created_at } : null;
}
