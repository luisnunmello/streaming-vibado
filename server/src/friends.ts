import { all, get, run } from './db.js';
import { HttpError } from './errors.js';

/**
 * Friends: adding someone makes the relationship mutual (both directions are stored). Friends can watch each
 * other's friends-only rooms. Any signed-in user can add another as a friend.
 */

export interface FriendRecord {
  id: number;
  name: string;
}

const MAX_FRIENDS = 500;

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

export function addFriend(userId: number, friendId: number): FriendRecord {
  if (userId === friendId) throw new HttpError(400, 'You cannot add yourself');
  const target = get<{ id: number; name: string; status: string }>('SELECT id, name, status FROM users WHERE id = ?', friendId);
  if (!target || target.status !== 'active') throw new HttpError(404, 'User not found');
  if (!areFriends(userId, friendId)) {
    const count = get<{ n: number }>('SELECT COUNT(*) AS n FROM friendships WHERE user_id = ?', userId)!.n;
    if (count >= MAX_FRIENDS) throw new HttpError(409, 'Your friend list is full');
    const now = Date.now();
    run('INSERT OR IGNORE INTO friendships (user_id, friend_id, created_at) VALUES (?, ?, ?)', userId, friendId, now);
    run('INSERT OR IGNORE INTO friendships (user_id, friend_id, created_at) VALUES (?, ?, ?)', friendId, userId, now);
  }
  return { id: target.id, name: target.name };
}

export function removeFriend(userId: number, friendId: number): void {
  run('DELETE FROM friendships WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)', userId, friendId, friendId, userId);
}
