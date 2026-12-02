// End-to-end tests for OBS (WHIP) ingest: stream keys, the SDP answer and session lifecycle.
// Starts the real server against a temporary data directory. Run: npm test
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { io } from 'socket.io-client';

const PORT = 3800 + Math.floor(Math.random() * 400);
const RTC_PORT = 43000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'streaming-whip-test-'));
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

/** A realistic OBS WHIP offer: H.264 with an RTX stream + Opus, bundled on one transport. */
const OFFER = `v=0
o=- 802195423 1 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0 1
a=ice-options:trickle
a=ice-ufrag:offerufrag
a=ice-pwd:offerpassword0123456789
a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF
a=setup:actpass
m=video 9 UDP/TLS/RTP/SAVPF 96 97
c=IN IP4 0.0.0.0
a=mid:0
a=sendonly
a=rtcp-mux
a=rtpmap:96 H264/90000
a=fmtp:96 packetization-mode=1;profile-level-id=42e01f;level-asymmetry-allowed=1
a=rtcp-fb:96 nack
a=rtcp-fb:96 nack pli
a=rtpmap:97 rtx/90000
a=fmtp:97 apt=96
a=ssrc-group:FID 1111 3333
a=ssrc:1111 cname:obs
a=ssrc:3333 cname:obs
m=audio 9 UDP/TLS/RTP/SAVPF 111
c=IN IP4 0.0.0.0
a=mid:1
a=sendonly
a=rtcp-mux
a=rtpmap:111 opus/48000/2
a=fmtp:111 minptime=10;useinbandfec=1
a=extmap:1 urn:ietf:params:rtp-hdrext:sdes:mid
a=ssrc:2222 cname:obs
`;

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

async function postWhip(key, offer = OFFER) {
  return fetch(`${BASE}/whip`, {
    method: 'POST',
    headers: { 'content-type': 'application/sdp', ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: offer,
  });
}

/** Connects a socket and joins a room as its owner (the browser studio). */
async function joinStudio(slug, token) {
  const socket = io(BASE, { auth: { token }, transports: ['websocket'], forceNew: true });
  await new Promise((resolve, reject) => {
    socket.on('connect', resolve);
    socket.on('connect_error', reject);
  });
  const reply = await socket.timeout(5000).emitWithAck('joinRoom', { slug });
  assert.equal(reply.role, 'owner');
  return socket;
}

describe('OBS WHIP ingest', () => {
  let admin;
  let room;
  let key;
  let sessionUrl;

  it('issues an ingest key for a room (hashed, shown once, with a hint)', async () => {
    admin = await login('admin', 'master-pass-1');
    const made = await api('POST', '/api/rooms', { token: admin, body: { name: 'OBS Room', visibility: 'public' } });
    assert.equal(made.status, 201);
    room = made.room;

    assert.equal((await api('GET', `/api/rooms/${room.id}/ingest`, { token: admin })).hasKey, false);
    const issued = await api('POST', `/api/rooms/${room.id}/ingest`, { token: admin });
    assert.equal(issued.status, 201);
    assert.ok(typeof issued.key === 'string' && issued.key.length >= 40);
    assert.equal(issued.hint, issued.key.slice(-6));

    const info = await api('GET', `/api/rooms/${room.id}/ingest`, { token: admin });
    assert.equal(info.hasKey, true);
    assert.equal(info.hint, issued.hint);
    key = issued.key;
    // OBS is not signed in: the key is the only credential.
    assert.equal((await api('POST', `/api/rooms/${room.id}/ingest`, { body: {} })).status, 401);
  });

  it('answers an OBS offer and streams: right DTLS/ICE, one recvonly video and audio track', async () => {
    const res = await postWhip(key);
    assert.equal(res.status, 201);
    assert.match(res.headers.get('content-type') ?? '', /application\/sdp/);
    const sdp = await res.text();
    sessionUrl = res.headers.get('location');
    assert.ok(sessionUrl && /\/whip\/.+/.test(sessionUrl), 'a Location for the session');

    // Local DTLS/ICE (not the offer's), our candidates, mediasoup as the DTLS client (active).
    assert.match(sdp, /a=setup:active/);
    assert.match(sdp, /a=fingerprint:SHA-256/i);
    assert.doesNotMatch(sdp, /AA:BB:CC:DD:EE:FF/);
    assert.match(sdp, /a=ice-ufrag:/);
    assert.doesNotMatch(sdp, /a=ice-ufrag:offerufrag/);
    assert.match(sdp, /a=candidate:\S+ 1 (UDP|TCP) \d+ \S+ \d+ typ host/);

    // One accepted video track (the RTX payload is dropped) and the audio track, both receive-only.
    assert.match(sdp, /m=video 9 UDP\/TLS\/RTP\/SAVPF 96\r/);
    assert.doesNotMatch(sdp, /a=rtpmap:97 /);
    assert.match(sdp, /a=rtpmap:96 H264\/90000/);
    assert.match(sdp, /m=audio 9 UDP\/TLS\/RTP\/SAVPF 111\r/);
    assert.match(sdp, /a=rtpmap:111 opus\/48000\/2/);
    assert.equal((sdp.match(/a=recvonly/g) ?? []).length, 2);
    assert.doesNotMatch(sdp, /a=ssrc:/);
  });

  it('shows the room as live while the OBS stream runs', async () => {
    const { rooms } = await api('GET', '/api/rooms', { token: admin });
    const mine = rooms.find((r) => r.id === room.id);
    assert.equal(mine.live, true);
  });

  it('refuses a second OBS stream on the same room (409)', async () => {
    const res = await postWhip(key);
    assert.equal(res.status, 409);
  });

  it('ends the stream on DELETE and frees the room for a new session', async () => {
    const del = await fetch(sessionUrl, { method: 'DELETE' });
    assert.equal(del.status, 200);
    const { rooms } = await api('GET', '/api/rooms', { token: admin });
    assert.equal(rooms.find((r) => r.id === room.id).live, false);

    const again = await postWhip(key);
    assert.equal(again.status, 201);
    sessionUrl = again.headers.get('location');
    await fetch(sessionUrl, { method: 'DELETE' });
  });

  it('accepts trickle PATCH requests and OPTIONS preflight', async () => {
    assert.equal((await fetch(`${BASE}/whip`, { method: 'OPTIONS' })).status, 204);
    assert.equal((await fetch(sessionUrl, { method: 'PATCH', body: 'a=end-of-candidates\r\n', headers: { 'content-type': 'application/sdp' } })).status, 204);
  });

  it('rejects a missing or wrong key (401)', async () => {
    assert.equal((await postWhip(undefined)).status, 401);
    assert.equal((await postWhip('not-a-real-key')).status, 401);
  });

  it('takes over the room from an idle browser studio', async () => {
    const made = await api('POST', '/api/rooms', { token: admin, body: { name: 'Takeover room', visibility: 'public' } });
    const own = await api('POST', `/api/rooms/${made.room.id}/ingest`, { token: admin });
    const studio = await joinStudio(made.room.slug, admin);
    let reason;
    studio.on('ownerTaken', (d) => (reason = d?.reason));
    const res = await postWhip(own.key);
    assert.equal(res.status, 201);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(reason, 'obs', 'the idle studio is told the room went to OBS');
    studio.close();
    await fetch(res.headers.get('location'), { method: 'DELETE' });
  });

  it('revoking the key ends a live stream and makes the key unusable', async () => {
    const started = await postWhip(key);
    assert.equal(started.status, 201);
    assert.equal((await api('DELETE', `/api/rooms/${room.id}/ingest`, { token: admin })).status, 200);
    const { rooms } = await api('GET', '/api/rooms', { token: admin });
    assert.equal(rooms.find((r) => r.id === room.id).live, false);
    assert.equal((await postWhip(key)).status, 401);
  });

  it('a user without audio permission still gets their video track (audio is inactive)', async () => {
    const made = await api('POST', '/api/admin/users', { token: admin, body: { name: 'obsuser', limits: { allowAudio: false, maxBitrateMbps: 2 } } });
    const act = await api('POST', '/api/activate', { body: { key: made.key, password: 'obsuser-password-1' } });
    const userRoom = await api('POST', '/api/rooms', { token: act.token, body: { name: 'No audio', visibility: 'private' } });
    const userKey = await api('POST', `/api/rooms/${userRoom.room.id}/ingest`, { token: act.token });
    assert.equal(userKey.status, 201);
    const res = await postWhip(userKey.key);
    assert.equal(res.status, 201);
    const sdp = await res.text();
    assert.match(sdp, /m=video 9 UDP\/TLS\/RTP\/SAVPF 96\r/);
    assert.match(sdp, /m=audio 9 UDP\/TLS\/RTP\/SAVPF 111\r/);
    assert.match(sdp, /a=inactive/);
    await fetch(res.headers.get('location'), { method: 'DELETE' });
  });
});
