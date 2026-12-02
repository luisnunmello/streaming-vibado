# Feature plan: stream from OBS (WHIP ingest)

## 1. Goal

Let a room owner stream with **OBS Studio** instead of the browser's built-in screen capture, while viewers keep watching through the exact same path they use today (no changes to the viewer experience).

```
OBS ──WebRTC (WHIP, single port)──▶ mediasoup SFU ──WebRTC──▶ viewer browsers
        │                                │
        └── POST /whip  (SDP offer, Bearer stream key) via HTTPS ──┘
```

## 2. Approach: WHIP (WebRTC-HTTP Ingestion Protocol, RFC 9725)

OBS 30.0+ ships a native **WHIP** output (Settings → Stream → Service: WHIP). It POSTs a WebRTC SDP offer to a URL, authenticates with a `Bearer` token, and receives the SDP answer back. This is the right fit because:

- The SFU is already WebRTC (**mediasoup**), so OBS becomes just another WebRTC producer on the existing worker / `WebRtcServer` / single `RTC_PORT` (UDP+TCP).
- OBS sends exactly **one video + one audio** track — which is precisely the app's producer model (`rt.producers`: one `video` + one `audio`).
- No RTMP/SRT daemon, no FFmpeg, no transcoding, no extra latency or CPU.

**Alternatives considered and rejected**

| Approach | Why rejected |
|---|---|
| RTMP / SRT ingest + FFmpeg→WebRTC bridge | Second daemon (nginx-rtmp / MediaMTX), FFmpeg process, transcoding CPU, extra latency, more ops surface. |
| OBS Virtual Camera → browser screen picker | Zero code, but works today as a manual workaround only: lower quality/fps, awkward audio, still needs the browser. Document as a stopgap, not the feature. |

## 3. Ingest token (the OBS "stream key")

A secret that identifies the room OBS may stream into. Modeled on the existing activation/referral keys.

- **Storage**: new table `ingest_keys (room_id PRIMARY KEY, token_hash, created_at)`, plus a display hint. Store only the SHA-256 hash (like `auth.ts` / `keys.ts` `hashKey`); the plaintext is shown once.
- **Issuance** — `POST /api/rooms/:id/ingest-key` (owner or admin, same `manageable()` check as `api.ts`):
  - Returns the plaintext key **once** (copy-paste into OBS).
  - Re-issuing **revokes the previous key** and, if OBS is live on it, ends that stream.
  - Respects a rate limit (reuse `throttle`).
- **Revoke** — `DELETE /api/rooms/:id/ingest-key`: deletes the key and ends any live OBS stream on it.
- **Format**: `randomToken(32)` (32-byte base64url), like session tokens — long enough to be a bearer secret.

## 4. WHIP HTTP endpoint

New route mounted **outside** `/api` so the JSON body parsers in `index.ts` don't touch it:

```
POST /whip                      Content-Type: application/sdp
Authorization: Bearer <stream key>
```

**Middleware**: `express.raw({ type: 'application/sdp', limit: '64kb' })` on this route only (RFC 9725 requires `application/sdp`). Register it in `index.ts` before the static client handler.

**Behavior (new module `server/src/whip.ts`)**

1. Read `Authorization: Bearer <key>`; look up `ingest_keys` by `hashKey(key)`. Missing/invalid → `401`.
2. Load the room by `room_id`; owner must be active / not restricted / not disabled (`status === 'active'`, `!restricted`) and `userStreamsPaused` must not be set → `403`.
3. **Ownership conflict**:
   - If the room is already streaming via another source → `409 Conflict` (see §6).
   - If the room's browser studio is open (`ownerSocketId` set) → `409 Conflict` with a message telling the user to close the studio first.
4. Ensure a `RoomRuntime` exists for the room (mirror `joinRoom`'s `this.runtimes.get`/create logic; do not require a socket).
5. Create a send `WebRtcTransport` on the shared `webRtcServer`, apply the same incoming bitrate cap (`setMaxIncomingBitrate`) as `live.ts` `createTransport`.
6. Parse the SDP offer; `transport.connect({ dtlsParameters })`; `transport.produce(...)` for the video/audio m-lines (see §5).
7. Build the SDP answer; respond `201 Created`, `Location: <url>`, body `application/sdp`.

Errors follow RFC 9725 (`400`/`401`/`403`/`404`/`405`/`409`/`500`), plus per-IP rate limiting via `lockedFor`/`recordAttempt` (reuse the pattern from `api.ts`).

## 5. SDP offer/answer mapping (the hard part)

mediasoup's server side needs the offer translated into `rtpParameters`, and an answer SDP built back. Use **`sdp-transform`** (small, battle-tested) to parse/serialize, wrapped in `whip.ts`:

- **Parse the offer**: extract ICE `ufrag`/`pwd`, DTLS `fingerprint` + `setup:actpass`, and per m-line: `mid`, media kind, codecs (`rtpmap` + `fmtp`), RTP header extensions, SSRCs, and RTCP mux.
- **Create transport** with `router.createWebRtcTransport({ webRtcServer, enableUdp, enableTcp, preferUdp, initialAvailableOutgoingBitrate })` — identical to `live.ts`.
- **Connect DTLS**: `transport.connect({ dtlsParameters: { role: 'server', fingerprints: [offer fingerprint] } })`.
- **Produce**: for each acceptable media section, build `rtpParameters` (the client's send params) exactly as `mediasoup-client` would, then `transport.produce({ kind, rtpParameters, appData: { source: 'obs' } })`.
- **Answer SDP**: local ICE credentials + candidates + DTLS fingerprint from the transport, with the accepted codec/RTP mapping and `recvonly`-style media direction (server receives).

**Codec scope (deliberately narrow)** — the router already declares `Opus`, `VP8`, `VP9`, `AV1`, and `H264` (packetization-mode 1; profiles `42e01f`/`4d001f`/`640c1f`). Accept exactly those; reject anything else with a clear `415`/`400` message. **No transcoding** — viewers decode what OBS encodes, so:

- **Recommended in UI/docs**: VP8 (plays everywhere) or H264 **Constrained Baseline** (`42e0..`). OBS x264 exposes a profile setting; NVENC defaults may be Main/High and then Firefox viewers are refused at `canConsume` (the existing error text already covers this).

## 6. Ownership refactor in `LiveService` / `RoomRuntime`

Today "owner" == one socket (`ownerSocketId`), and ownership gates `createTransport` (send), `produce`, `endStream` (emits to `o:` room), and `maybeDestroy`. OBS has no socket.io socket, so generalize ownership:

- Introduce `owner: { kind: 'socket'; socketId: string } | { kind: 'whip'; sessionId: string } | null` on `RoomRuntime`, replacing `ownerSocketId`. Keep a thin compatibility accessor if useful.
- **WHIP session** carries its `WebRtcTransport` (registered in `rt.ownerTransports`, so `budget.ts` already counts its ingress bytes and `refreshLimits` caps it) and its producers (registered in `rt.producers`).
- **Reuse the producer lifecycle**: extract the `gone` / `onStreamStopped` / `broadcastState` logic from `live.ts` `produce` into a shared helper used by both the socket path and the WHIP path, so producers from either source tear down identically.
- **Conflicts**:
  - WHIP while a browser studio owns the room → `409` (safe; OBS has no confirm UI).
  - Browser studio `joinRoom` as owner while WHIP is live → treat as "already open in another window": reject unless `takeover: true`, which ends the WHIP stream and proceeds (mirrors the existing `ownerTaken` flow).
- **Lifecycle**: `endStream` closes the WHIP transport too; `maybeDestroy` keeps the room while a WHIP session is active; video `produce` sets `rt.startedAt` and calls `scheduleTimeLimit` exactly like the socket path.

## 7. Limits, admission and security (must all apply to OBS)

Route the WHIP video produce through the **same gates** as `live.ts` `produce`:

- `checkCanStart(rt, limits, userId)` → `maxStreams`, monthly quota, `budget.admitStream`, `userStreamsPaused`.
- Audio produce → `allowAudio`.
- Incoming bitrate cap on the transport → `limits.maxBitrateMbps` (or `config.rtc.maxIncomingBitrate` for the admin's room).
- `refreshLimits` already iterates `rt.ownerTransports` and closes audio producers when `!allowAudio` → works once the WHIP transport/producers are registered there.
- `restricted` / `status !== 'active'` / `disabled` block WHIP (the `/admin/users/:id/restrict`, `disable`, `pause` paths must also end a live OBS stream via `stopUserStreams` / `endStream`).
- **Per-IP caps**: apply `maxConnectionsPerIp` (and/or a dedicated WHIP cap) and per-IP rate limiting to `/whip`.

## 8. Client UI

- **Studio** (`client/src/app/pages/dashboard/studio.ts` + `StreamerPanel`): add a **"Connect OBS"** button that opens a modal (`Modal`) showing, with copy buttons:
  1. WHIP URL — `https://<host>/whip`
  2. Stream key (shown once; **Regenerate** revokes the old and ends a live OBS stream)
  3. Step-by-step OBS instructions (Service = WHIP; paste URL + Bearer key; recommend VP8 or H264 baseline; Start Streaming).
  4. A note: OBS is an alternative to the browser studio; starting OBS while the studio is open conflicts.
- **Rooms dashboard** (`rooms.ts`): the existing **Stop** button already ends a stream; make it work for OBS (it will, once `endStream` closes WHIP). Optionally show an "OBS" badge when `live` and the producer `appData.source === 'obs'`.
- **Live state**: `/lobbies`, room page, dashboard all derive from `live.info()` → works automatically.
- **i18n**: add all new strings to `client/src/app/core/i18n-pt.ts` (EN keyed, PT translations).

## 9. Config / env

- Optional `WHIP_PATH` (default `/whip`) and `WHIP_ENABLED` (default on). No new required variables; `MEDIASOUP_ANNOUNCED_IP` / `RTC_PORT` already serve ingest + delivery.
- Production: `/whip` must be reachable over HTTPS (same nginx vhost as the app; add the `/whip` location to `deploy/nginx.conf.example`). No WebSocket upgrade needed for WHIP.

## 10. Behavioral differences to document

- **Single quality**: OBS WHIP sends one video track (no simulcast/SVC), so `spatialLayers === 1` and the viewer "Quality" menu / adaptive layers are unavailable for OBS streams. Expected; call it out in the UI.
- **No "change screen" / audio mixer controls**: OBS owns its scene/audio; the browser studio's per-source controls don't apply.
- **H264 profile compatibility** (no transcoding) — see §5.

## 11. Implementation phases (ordered, concrete touchpoints)

1. **DB + keys** — `server/src/db.ts` schema (`ingest_keys`), `server/src/ingest.ts` (issue/revoke/lookup, hashed), tests.
2. **API** — `POST /api/rooms/:id/ingest-key` and `DELETE /api/rooms/:id/ingest-key` in `server/src/api.ts`.
3. **Ownership refactor** — `server/src/live.ts`: `RoomRuntime.owner`, shared producer-lifecycle helper, conflict rules. Keep existing behavior green (run `npm --prefix server test`).
4. **WHIP module** — `server/src/whip.ts` (SDP parse/answer via `sdp-transform`, transport + produce, error mapping); wire into `server/src/index.ts` (`express.raw`, route, `live` + `sfu` wiring).
5. **Security/limits** — per-IP caps + rate limiting + pause/restrict integration for WHIP.
6. **Client UI + i18n** — studio modal, room Stop/OBS badge, `i18n-pt.ts`.
7. **Docs** — README "Streaming (studio)" section + a `docs/obs.md` how-to; `deploy/nginx.conf.example`.
8. **E2E smoke** — real OBS 30+ against the dev server.

## 12. Testing

- `server/test/` (real server + temp DB, like `api.test.mjs`):
  - ingest-key issue / reissue-revokes-old / revoke / rate limit.
  - `/whip` auth failures (missing/expired/revoked key → 401/403), conflict (409), pause/restrict → 403.
  - Happy path with a **canned OBS SDP offer fixture**: assert `201`, valid answer SDP, `rt.producers` populated, viewers can `consume`, `endStream` tears down.
  - Ownership conflict both directions (WHIP↔socket).
- Manual: OBS 30+ → WHIP → verify VP8 and H264(baseline) playback in Chrome + Firefox, Stop from dashboard, reconnect after drop.

## 13. Acceptance criteria

- A room owner can get a stream key, enter URL + key in OBS 30+, and viewers watch with no changes on their side.
- All existing limits (bitrate, streams, audio, monthly quota, time limit, pause, restrict, disable) apply to OBS exactly as to the browser.
- Re-issuing or revoking a key ends a live OBS stream; conflicting owners (OBS vs studio) are handled without a deadlock.
- No regression: `npm --prefix server test` and the existing browser path stay green.

## 14. Open questions / risks

- **SDP fidelity**: OBS offers (bundle, rtcp-mux, header extensions, H264 fmtp) vary by encoder. Mitigate with fixture tests + a real-OBS smoke test before shipping; keep the accepted codec set narrow.
- **OBS reconnect**: OBS re-POSTs after a drop; decide and document whether a second POST replaces (likely) or `409`s until the old session is cleaned up.
- **Multiple rooms at once from one OBS**: out of scope — one key per room; a user with `maxStreams > 1` could run one OBS per room.
