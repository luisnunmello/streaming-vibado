// End-to-end tests for open registration, streaming access codes, friends and friends-only rooms.
// Starts the real server against a temporary data directory. Run: npm test
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { io } from 'socket.io-client';

const PORT = 4800 + Math.floor(Math.random() * 300);
const RTC_PORT = 46000 + Math.floor(Math.random() * 900);
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'streaming-friends-test-'));
let server;

async function api(method, url, { token, body } = {}) {
  const res = await fetch(BASE + url, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, ...json };
}

const login = async (name, password) => (await api('POST', '/api/login', { body: { name, password } })).token;

/** Connects a socket and joins a room; resolves with the join reply. */
async function join(slug, { token, key, payloadToken } = {}) {
  const socket = io(BASE, { auth: token ? { token } : {}, transports: ['websocket'], forceNew: true });
  await new Promise((resolve, reject) => {
    socket.on('connect', resolve);
    socket.on('connect_error', reject);
  });
  const reply = await socket.timeout(5000).emitWithAck('joinRoom', { slug, key, token: payloadToken });
  return { socket, reply };
}

before(async () => {
  server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      PORT: String(PORT),
      RTC_PORT: String(RTC_PORT),
      ADMIN_PASSWORD: 'master-pass-1',
      MEDIASOUP_ANNOUNCED_IP: '127.0.0.1',
      OWNER_GRACE_MS: '60000',
    },
    stdio: 'ignore',
  });
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('server did not start');
});

after(() => {
  server?.kill();
  setTimeout(() => fs.rmSync(dataDir, { recursive: true, force: true }), 500);
});

describe('open registration and streaming access', () => {
  let admin;
  let host;
  let newbie;
  let newbieId;
  let hostId;
  let hostFriendsRoom;

  it('people can create an account without a code, but cannot stream until a code is redeemed', async () => {
    admin = await login('admin', 'master-pass-1');
    const reg = await api('POST', '/api/register', { body: { name: 'newbie', password: 'newbie-password-1' } });
    assert.equal(reg.status, 201);
    assert.ok(reg.token);
    newbie = reg.token;
    const me = await api('GET', '/api/me', { token: newbie });
    assert.equal(me.role, 'user');
    assert.equal(me.canStream, false);
    newbieId = me.userId;
    // Creating rooms waits for streaming access.
    assert.equal((await api('POST', '/api/rooms', { token: newbie, body: { name: 'Too soon', visibility: 'friends' } })).status, 403);
    // Names stay unique.
    assert.equal((await api('POST', '/api/register', { body: { name: 'newbie', password: 'other-password-1' } })).status, 409);
  });

  it('a referral code unlocks streaming and connects the account to the inviter', async () => {
    const made = await api('POST', '/api/admin/users', { token: admin, body: { name: 'host', referralQuota: 2 } });
    assert.equal(made.status, 201);
    const act = await api('POST', '/api/activate', { body: { key: made.key, password: 'host-password-1' } });
    host = act.token;
    hostId = (await api('GET', '/api/me', { token: host })).userId;
    const ref = await api('POST', '/api/me/referrals', { token: host });
    assert.equal(ref.status, 200);

    const redeemed = await api('POST', '/api/me/redeem', { token: newbie, body: { key: ref.key } });
    assert.equal(redeemed.status, 200);
    assert.equal(redeemed.canStream, true);
    assert.equal(redeemed.invitedByName, 'host');
    assert.equal((await api('GET', '/api/me', { token: newbie })).canStream, true);

    // New rooms default to friends-only.
    const room = await api('POST', '/api/rooms', { token: host, body: { name: 'Friends room' } });
    assert.equal(room.status, 201);
    assert.equal(room.room.visibility, 'friends');
    hostFriendsRoom = room.room;

    // A second redemption is refused.
    assert.equal((await api('POST', '/api/me/redeem', { token: newbie, body: { key: ref.key } })).status, 409);
  });

  it('an activation key from the administrator unlocks streaming too', async () => {
    const reg = await api('POST', '/api/register', { body: { name: 'latecomer', password: 'latecomer-password-1' } });
    assert.equal(reg.status, 201);
    const id = (await api('GET', '/api/me', { token: reg.token })).userId;
    const key = await api('POST', `/api/admin/users/${id}/key`, { token: admin });
    assert.equal(key.status, 200);
    const redeemed = await api('POST', '/api/me/redeem', { token: reg.token, body: { key: key.key } });
    assert.equal(redeemed.status, 200);
    assert.equal(redeemed.canStream, true);
  });

  it('the administrator can turn streaming access on and off', async () => {
    const reg = await api('POST', '/api/register', { body: { name: 'toggled', password: 'toggled-password-1' } });
    const id = (await api('GET', '/api/me', { token: reg.token })).userId;
    assert.equal((await api('PATCH', `/api/admin/users/${id}`, { token: admin, body: { canStream: true } })).status, 200);
    assert.equal((await api('POST', '/api/rooms', { token: reg.token, body: { name: 'Allowed', visibility: 'friends' } })).status, 201);
    assert.equal((await api('PATCH', `/api/admin/users/${id}`, { token: admin, body: { canStream: false } })).status, 200);
    assert.equal((await api('POST', '/api/rooms', { token: reg.token, body: { name: 'Blocked', visibility: 'friends' } })).status, 403);
  });

  describe('friends and friends-only rooms', () => {
    let stranger;
    let strangerId;

    it('a friendless viewer cannot see or join a friends-only room', async () => {
      const reg = await api('POST', '/api/register', { body: { name: 'stranger', password: 'stranger-password-1' } });
      stranger = reg.token;
      strangerId = (await api('GET', '/api/me', { token: stranger })).userId;
      assert.equal((await api('GET', `/api/rooms/${hostFriendsRoom.slug}/info`, { token: stranger })).status, 404);
      const { socket, reply } = await join(hostFriendsRoom.slug, { payloadToken: stranger });
      assert.equal(reply.ok, false);
      socket.close();
      // Not in the public lobby.
      const lobby = await api('GET', '/api/lobbies');
      assert.equal(lobby.rooms.some((r) => r.slug === hostFriendsRoom.slug), false);
    });

    it('adding someone makes you friends both ways; friends can watch the friends-only room', async () => {
      const added = await api('POST', '/api/me/friends', { token: host, body: { name: 'newbie' } });
      assert.equal(added.status, 201);
      assert.equal(added.friend.id, newbieId);

      const hostFriends = await api('GET', '/api/me/friends', { token: host });
      assert.ok(hostFriends.friends.some((f) => f.id === newbieId && f.name === 'newbie'));
      const newbieFriends = await api('GET', '/api/me/friends', { token: newbie });
      assert.ok(newbieFriends.friends.some((f) => f.id === hostId && f.name === 'host'));

      assert.equal((await api('GET', `/api/rooms/${hostFriendsRoom.slug}/info`, { token: newbie })).status, 200);
      const { socket, reply } = await join(hostFriendsRoom.slug, { payloadToken: newbie });
      assert.equal(reply.ok, true);
      assert.equal(reply.role, 'viewer');
      socket.close();

      // Friends' rooms list and live friend status endpoints see it while it is live (not yet, so offline).
      const friendsRooms = await api('GET', '/api/rooms/friends', { token: newbie });
      assert.ok(friendsRooms.rooms.some((r) => r.slug === hostFriendsRoom.slug && r.visibility === 'friends'));
    });

    it('friends can be added by user id, and removed; you cannot add yourself', async () => {
      const added = await api('POST', '/api/me/friends', { token: host, body: { userId: strangerId } });
      assert.equal(added.status, 201);
      // Mutual on both sides.
      const strangerFriends = await api('GET', '/api/me/friends', { token: stranger });
      assert.ok(strangerFriends.friends.some((f) => f.name === 'host'));

      assert.equal((await api('POST', '/api/me/friends', { token: host, body: { name: 'host' } })).status, 400);
      assert.equal((await api('POST', '/api/me/friends', { token: host, body: { name: 'nobody-here' } })).status, 404);

      assert.equal((await api('DELETE', `/api/me/friends/${added.friend.id}`, { token: host })).status, 200);
      const after = await api('GET', '/api/me/friends', { token: host });
      assert.equal(after.friends.some((f) => f.name === 'stranger'), false);
      const other = await api('GET', '/api/me/friends', { token: stranger });
      assert.equal(other.friends.some((f) => f.name === 'host'), false);
    });

    it('the viewer list tells signed-in viewers apart from anonymous ones', async () => {
      const pub = await api('POST', '/api/rooms', { token: host, body: { name: 'Public room', visibility: 'public' } });
      assert.equal(pub.status, 201);
      const studio = await join(pub.room.slug, { token: host });
      assert.equal(studio.reply.role, 'owner');
      const seen = [];
      studio.socket.on('viewers', (v) => seen.push(v));

      const signedIn = await join(pub.room.slug, { payloadToken: newbie });
      assert.equal(signedIn.reply.role, 'viewer');
      const anonymous = await join(pub.room.slug);
      assert.equal(anonymous.reply.role, 'viewer');
      await new Promise((r) => setTimeout(r, 900));

      const latest = seen[seen.length - 1];
      assert.ok(latest, 'the owner receives the viewer list');
      assert.ok(latest.people.some((p) => p.id === newbieId && p.name === 'newbie'), 'signed-in viewer has their account id');
      assert.ok(latest.people.some((p) => p.id === null), 'anonymous viewer has no account id');

      signedIn.socket.close();
      anonymous.socket.close();
      studio.socket.close();
    });

    it('a friends-only room can become public or private; private links can be rotated', async () => {
      const roomId = hostFriendsRoom.id;
      const info = async (slug, key) => (await api('GET', `/api/rooms/${slug}/info${key ? `?key=${key}` : ''}`)).status;

      assert.equal((await api('PATCH', `/api/rooms/${roomId}`, { token: host, body: { visibility: 'public' } })).status, 200);
      assert.equal(await info(hostFriendsRoom.slug), 200);

      assert.equal((await api('PATCH', `/api/rooms/${roomId}`, { token: host, body: { visibility: 'private' } })).status, 200);
      assert.equal(await info(hostFriendsRoom.slug), 404);
      const listed = (await api('GET', '/api/rooms', { token: host })).rooms.find((r) => r.id === roomId);
      const oldKey = new URL('http://x' + listed.link).searchParams.get('key');
      assert.ok(oldKey);
      assert.equal(await info(hostFriendsRoom.slug, oldKey), 200);

      assert.equal((await api('PATCH', `/api/rooms/${roomId}`, { token: host, body: { regenerateSecret: true } })).status, 200);
      assert.equal(await info(hostFriendsRoom.slug, oldKey), 404);
      const listed2 = (await api('GET', '/api/rooms', { token: host })).rooms.find((r) => r.id === roomId);
      const newKey = new URL('http://x' + listed2.link).searchParams.get('key');
      assert.ok(newKey && newKey !== oldKey);
      assert.equal(await info(hostFriendsRoom.slug, newKey), 200);
    });
  });
});
