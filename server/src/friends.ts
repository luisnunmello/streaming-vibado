import { all, get, run } from './db.js';
import { HttpError } from './errors.js';

/**
 * Friends: a friendship only starts after both people accept (one sends a request, the other accepts).
 * Friendships are stored in both directions once accepted. Friends can watch each other's friends-only rooms.
 */

export interface FriendRecord {
  id: number;
  name: string;
}

const MAX_FRIENDS = 500;
const MAX_REQUESTS = 500;

export function areFriends(a: number, b: number): boolean {
  return !!get('SELECT 1 FROM friendships WHERE user_id = ? AND friend_id = ?', a, b);
}

export function listFriends(userId: number): FriendRecord[] {
  return all<FriendRecord>(
    `SELECT u.id AS id, u.name AS name
     FROM friendships f JOIN users u ON u.id = f.friend_id
     WHERE f.user_id = ? AND u.status = 'active'
     ORDER BY u.name COLLATE NOCASE`,
    userId,
  );
}

function activeUser(id: number): FriendRecord | undefined {
  return get<FriendRecord>("SELECT id AS id, name AS name FROM users WHERE id = ? AND status = 'active'", id);
}

function requestExists(fromId: number, toId: number): boolean {
  return !!get('SELECT 1 FROM friend_requests WHERE from_user_id = ? AND to_user_id = ?', fromId, toId);
}

function friendCount(userId: number): number {
  return get<{ n: number }>('SELECT COUNT(*) AS n FROM friendships WHERE user_id = ?', userId)!.n;
}

/**
 * Sends a friend request. If the target had already sent a request to the sender, both people have now
 * expressed interest, so the friendship is created right away.
 */
export function sendFriendRequest(fromId: number, toId: number): { state: 'pending' | 'friends'; friend?: FriendRecord } {
  if (fromId === toId) throw new HttpError(400, 'You cannot add yourself');
  const target = activeUser(toId);
  if (!target) throw new HttpError(404, 'User not found');
  if (areFriends(fromId, toId)) return { state: 'friends', friend: target };
  if (requestExists(toId, fromId)) {
    acceptFriendRequest(fromId, toId);
    return { state: 'friends', friend: target };
  }
  if (requestExists(fromId, toId)) return { state: 'pending' };
  if (friendCount(fromId) >= MAX_FRIENDS) throw new HttpError(409, 'Your friend list is full');
  const outgoing = get<{ n: number }>('SELECT COUNT(*) AS n FROM friend_requests WHERE from_user_id = ?', fromId)!.n;
  if (outgoing >= MAX_REQUESTS) throw new HttpError(409, 'You have too many pending friend requests');
  run('INSERT OR IGNORE INTO friend_requests (from_user_id, to_user_id, created_at) VALUES (?, ?, ?)', fromId, toId, Date.now());
  return { state: 'pending' };
}

/** The accepting user (`userId`) accepts the request that `fromId` sent them. */
export function acceptFriendRequest(userId: number, fromId: number): FriendRecord {
  if (!requestExists(fromId, userId)) throw new HttpError(404, 'Friend request not found');
  const requester = activeUser(fromId);
  if (!requester) throw new HttpError(404, 'User not found');
  if (friendCount(userId) >= MAX_FRIENDS) throw new HttpError(409, 'Your friend list is full');
  const now = Date.now();
  run('INSERT OR IGNORE INTO friendships (user_id, friend_id, created_at) VALUES (?, ?, ?)', userId, fromId, now);
  run('INSERT OR IGNORE INTO friendships (user_id, friend_id, created_at) VALUES (?, ?, ?)', fromId, userId, now);
  run('DELETE FROM friend_requests WHERE (from_user_id = ? AND to_user_id = ?) OR (from_user_id = ? AND to_user_id = ?)', fromId, userId, userId, fromId);
  return requester;
}

export function declineFriendRequest(userId: number, fromId: number): void {
  const r = run('DELETE FROM friend_requests WHERE from_user_id = ? AND to_user_id = ?', fromId, userId);
  if (!r.changes) throw new HttpError(404, 'Friend request not found');
}

/** Cancels a request the user sent. Idempotent. */
export function cancelFriendRequest(userId: number, toId: number): void {
  run('DELETE FROM friend_requests WHERE from_user_id = ? AND to_user_id = ?', userId, toId);
}

export function listFriendRequests(userId: number): { incoming: FriendRecord[]; outgoing: FriendRecord[] } {
  const incoming = all<FriendRecord>(
    `SELECT u.id AS id, u.name AS name FROM friend_requests r JOIN users u ON u.id = r.from_user_id
     WHERE r.to_user_id = ? AND u.status = 'active' ORDER BY u.name COLLATE NOCASE`,
    userId,
  );
  const outgoing = all<FriendRecord>(
    `SELECT u.id AS id, u.name AS name FROM friend_requests r JOIN users u ON u.id = r.to_user_id
     WHERE r.from_user_id = ? AND u.status = 'active' ORDER BY u.name COLLATE NOCASE`,
    userId,
  );
  return { incoming, outgoing };
}

export function removeFriend(userId: number, friendId: number): void {
  run('DELETE FROM friendships WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)', userId, friendId, friendId, userId);
}
