import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import type { types } from 'mediasoup';
import * as sdpTransform from 'sdp-transform';
import { getUser } from './accounts.js';
import { roomForIngestKey } from './ingest.js';
import { ClientError, type LiveService, type RoomRuntime } from './live.js';
import { getRoomById, type Room } from './rooms.js';

/**
 * WHIP ingest (RFC 9725): OBS POSTs an SDP offer with its stream key, we answer with an SDP answer and
 * create mediasoup producers for its tracks. Viewers then watch through the normal SFU path.
 */

/** RTP header extension URIs mediasoup can actually parse on a producer. */
const SUPPORTED_EXTENSIONS = new Set<string>([
  'urn:ietf:params:rtp-hdrext:sdes:mid',
  'urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id',
  'urn:ietf:params:rtp-hdrext:sdes:repaired-rtp-stream-id',
  'http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time',
  'http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01',
  'urn:ietf:params:rtp-hdrext:ssrc-audio-level',
  'https://aomediacodec.github.io/av1-rtp-spec/#dependency-descriptor-rtp-header-extension',
  'urn:3gpp:video-orientation',
  'http://www.webrtc.org/experiments/rtp-hdrext/abs-capture-time',
  'http://www.webrtc.org/experiments/rtp-hdrext/playout-delay',
  'urn:mediasoup:params:rtp-hdrext:packet-id',
]);

const bearer = (req: Request): string | undefined => {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7).trim() : undefined;
};

const sendError = (res: Response, status: number, message: string): void => {
  res.status(status).json({ error: message });
};

/** `a=fmtp` config into codec parameters. Numeric values stay numbers: mediasoup compares them strictly. */
function parseFmtp(config: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const part of config.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) {
      const flag = part.trim();
      if (flag) out[flag] = true;
      continue;
    }
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!key) continue;
    out[key] = /^\d+$/.test(value) ? Number(value) : value;
  }
  return out;
}

function headerExtensionsOf(media: sdpTransform.MediaDescription): types.RtpHeaderExtensionParameters[] {
  const out: types.RtpHeaderExtensionParameters[] = [];
  for (const ext of media.ext ?? []) {
    if (!SUPPORTED_EXTENSIONS.has(ext.uri)) continue;
    out.push({ uri: ext.uri as types.RtpHeaderExtensionUri, id: ext.value });
  }
  return out;
}

const kindOf = (m: sdpTransform.MediaDescription): 'video' | 'audio' | null => (m.type === 'video' ? 'video' : m.type === 'audio' ? 'audio' : null);

/**
 * POST /whip: authenticate the stream key, claim the room and answer the offer.
 * Errors map to the status codes RFC 9725 clients expect.
 */
export async function handleWhip(live: LiveService, req: Request, res: Response): Promise<void> {
  try {
    const key = bearer(req);
    const roomId = key ? roomForIngestKey(key) : null;
    if (!key || !roomId) return sendError(res, 401, 'Missing or invalid stream key');
    const room = getRoomById(roomId);
    if (!room) return sendError(res, 404, 'Room not found');

    const offerText = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : typeof req.body === 'string' ? req.body : '';
    if (!offerText.trim()) return sendError(res, 400, 'An SDP offer is required');

    const sessionId = crypto.randomUUID();
    const { rt, transport } = await live.openWhip(room, sessionId);
    try {
      const answer = await negotiate(live, room, rt, transport, sessionId, offerText);
      res
        .status(201)
        .set({ 'content-type': 'application/sdp', location: whipResourceUrl(req, sessionId) })
        .send(answer);
    } catch (e) {
      // Never leave a half-open session (transport + owner) behind.
      live.endWhip(rt, sessionId);
      throw e;
    }
  } catch (e) {
    if (e instanceof ClientError) return sendError(res, e.status, e.message);
    console.error('[whip]', e);
    sendError(res, 500, 'Internal error');
  }
}

/** DELETE /whip/:sessionId: the client explicitly ended the session. */
export function handleWhipDelete(live: LiveService, req: Request, res: Response): void {
  const sessionId = String(req.params['sessionId'] ?? '');
  if (!sessionId) return sendError(res, 400, 'Missing session');
  live.endWhipSession(sessionId);
  res.status(200).json({ ok: true });
}

/** PATCH /whip/:sessionId: trickle candidates are not needed (the server learns the client's address from STUN). */
export function handleWhipPatch(_live: LiveService, _req: Request, res: Response): void {
  res.status(204).end();
}

async function negotiate(
  live: LiveService,
  room: Room,
  rt: RoomRuntime,
  transport: types.WebRtcTransport,
  sessionId: string,
  offerText: string,
): Promise<string> {
  const offer = sdpTransform.parse(offerText);
  const fingerprint = offer.fingerprint ?? offer.media.find((m) => m.fingerprint)?.fingerprint;
  if (!fingerprint) throw new ClientError('The SDP offer has no DTLS fingerprint', 400);

  // OBS is the ICE-controlling side, so it becomes the DTLS client and mediasoup the server.
  await transport.connect({
    dtlsParameters: {
      role: 'auto',
      fingerprints: [{ algorithm: fingerprint.type.toLowerCase() as types.FingerprintAlgorithm, value: fingerprint.hash }],
    },
  });

  const user = room.ownerId === null ? null : getUser(room.ownerId);
  const audioAllowed = !user || user.limits.allowAudio;

  const accepted = new Set<number>();
  const seen = new Set<'video' | 'audio'>();

  for (let i = 0; i < offer.media.length; i++) {
    const m = offer.media[i];
    const kind = kindOf(m);
    if (!kind || seen.has(kind)) continue;
    if (kind === 'audio' && !audioAllowed) continue;
    const rtpmap = m.rtp?.[0];
    if (!rtpmap) throw new ClientError(`The ${kind} section of the offer has no codec`, 400);
    if (/rtx/i.test(rtpmap.codec)) continue; // the router has no RTX codecs
    const fmtp = (m.fmtp ?? []).find((f) => f.payload === rtpmap.payload);
    const codec: types.RtpCodecParameters = {
      mimeType: `${kind}/${rtpmap.codec}`,
      payloadType: rtpmap.payload,
      clockRate: rtpmap.rate,
      ...(kind === 'audio' && rtpmap.encoding ? { channels: rtpmap.encoding } : {}),
      parameters: fmtp ? parseFmtp(fmtp.config) : {},
      rtcpFeedback: (m.rtcpFb ?? [])
        .filter((fb) => fb.payload === rtpmap.payload || fb.payload === '*')
        .map((fb) => ({ type: fb.type, ...(fb.subtype ? { parameter: fb.subtype } : {}) })),
    };
    // Each m-line carries one stream; OBS sends a single SSRC per track.
    const ssrc = (m.ssrcs ?? []).map((s) => s.id)[0];
    const rtpParameters: types.RtpParameters = {
      ...(m.mid != null ? { mid: String(m.mid) } : {}),
      codecs: [codec],
      headerExtensions: headerExtensionsOf(m),
      encodings: ssrc ? [{ ssrc }] : [],
    };
    try {
      await live.createWhipProducer(rt, transport, sessionId, kind, rtpParameters);
    } catch (e) {
      if (kind === 'audio') {
        // Keep the video going when audio cannot be produced (e.g. a codec the router refuses).
        console.warn('[whip] audio track not accepted:', (e as Error).message);
        continue;
      }
      if (e instanceof ClientError) throw e;
      throw new ClientError(`The stream could not be accepted (${(e as Error).message}). Use VP8 or H.264 Constrained Baseline.`, 415);
    }
    accepted.add(i);
    seen.add(kind);
  }

  if (![...accepted].some((i) => offer.media[i].type === 'video')) {
    throw new ClientError('The SDP offer has no video track the server can accept', 415);
  }
  return buildAnswer(transport, offer, accepted);
}

function buildAnswer(transport: types.WebRtcTransport, offer: sdpTransform.SessionDescription, accepted: Set<number>): string {
  // Prefer SHA-256 (RFC 8122); mediasoup offers SHA-1 first but also publishes SHA-256.
  const fingerprints = transport.dtlsParameters.fingerprints;
  const fp = fingerprints.find((f) => f.algorithm === 'sha-256') ?? fingerprints[0];
  const answer: sdpTransform.SessionDescription = {
    version: offer.version ?? 0,
    origin: { username: '-', sessionId: crypto.randomInt(1, 1e9), sessionVersion: 0, netType: 'IN', ipVer: 4, address: '0.0.0.0' },
    name: offer.name ?? '-',
    timing: offer.timing ?? { start: 0, stop: 0 },
    groups: offer.groups,
    msidSemantic: offer.msidSemantic,
    iceUfrag: transport.iceParameters.usernameFragment,
    icePwd: transport.iceParameters.password,
    // mediasoup becomes the DTLS client when the remote role is 'auto' (WebRtcTransport::Connect),
    // so the answer says 'active' and OBS takes the passive (server) role.
    setup: transport.dtlsParameters.role === 'server' ? 'passive' : 'active',
    fingerprint: { type: fp.algorithm, hash: fp.value },
    connection: { version: 4, ip: '0.0.0.0' },
    candidates: transport.iceCandidates.map((c) => ({
      foundation: c.foundation,
      component: 1,
      transport: c.protocol.toUpperCase(),
      priority: c.priority,
      ip: c.ip,
      port: c.port,
      type: c.type,
      ...(c.tcpType ? { tcptype: c.tcpType } : {}),
      generation: 0,
    })),
    media: offer.media.map((m, i) => {
      const next: sdpTransform.MediaDescription = { ...m };
      delete next.ssrcs;
      delete next.ssrcGroups;
      delete next.msid;
      delete next.fingerprint;
      delete next.iceUfrag;
      delete next.icePwd;
      delete next.setup;
      if (accepted.has(i)) {
        const pt = m.rtp?.[0]?.payload;
        next.payloads = pt != null ? String(pt) : '0';
        next.direction = 'recvonly';
        next.rtp = (m.rtp ?? []).filter((r) => r.payload === pt);
        next.fmtp = (m.fmtp ?? []).filter((f) => f.payload === pt);
        next.rtcpFb = (m.rtcpFb ?? []).filter((f) => f.payload === pt || f.payload === '*');
      } else {
        next.direction = 'inactive';
      }
      return next;
    }),
  };
  return sdpTransform.write(answer);
}

function whipResourceUrl(req: Request, sessionId: string): string {
  return `${req.protocol}://${req.get('host') ?? 'localhost'}/whip/${sessionId}`;
}
