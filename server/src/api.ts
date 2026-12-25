import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  activate,
  authenticate,
  changeOwnPassword,
  renameUser,
  submitAppeal,
  denyAppeal,
  countPendingAppeals,
  setRestriction,
  createUser,
  createReferral,
  deleteUser,
  getUser,
  getUserByName,
  inspectKey,
  invitedBy,
  listUsers,
  listReferrals,
  monthlyBytes,
  redeemStreamingKey,
  registerAccount,
  reissueActivationKey,
  referralsUsed,
  revokeReferral,
  updateUser,
  withInvitees,
  type User,
} from './accounts.js';
import {
  createSession,
  destroySession,
  getSession,
  lockedFor,
  recordAttempt,
  revokeAdminSessions,
  revokeGuestSessions,
  revokeUserSessions,
  type Principal,
} from './auth.js';
import type { BudgetManager } from './budget.js';
import { HttpError } from './errors.js';
import { getGlobals, updateGlobals } from './globals.js';
import { createPreset, deletePreset, listPresets, updatePreset } from './presets.js';
import type { LiveService } from './live.js';
import { ADMIN_MAX_INVITE_MINUTES, activeInvite, createInvite, getInvite, listInvites, peekInvite, redeemInvite, revokeInvite, statusOf as inviteStatus, type Invite } from './invites.js';
import { countOpenBugs, createBug, deleteBug, getShot, listBugs, removeShot, updateBug } from './bugs.js';
import { notifyAdmin } from './notify.js';
import { APP_VERSION } from './version.js';
import { checkNewPassword } from './password.js';
import { autoRoomName, countRooms, createRoom, deleteRoom, getRoomById, getRoomBySlug, listFriendsRooms, listPublicRooms, listRooms, updateRoom, type Room } from './rooms.js';
import { ingestKeyInfo, issueIngestKey, revokeIngestKey } from './ingest.js';
import { acceptFriendRequest, areFriends, cancelFriendRequest, declineFriendRequest, listFriendRequests, listFriends, removeFriend, sendFriendRequest } from './friends.js';
import { setPassword as setMasterPassword, verifyPassword as verifyMasterPassword } from './settings.js';

type Handler = (req: Request, res: Response) => unknown | Promise<unknown>;

const wrap =
  (fn: Handler) =>
  async (req: Request, res: Response): Promise<void> => {
    try {
      await fn(req, res);
    } catch (e) {
      if (e instanceof HttpError) res.status(e.status).json({ error: e.message });
      else {
        console.error('[api]', e);
        res.status(500).json({ error: 'Internal error' });
      }
    }
  };

const bearer = (req: Request): string | undefined => {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7) : undefined;
};

const principalOf = (res: Response): Principal => res.locals['principal'];
const tokenOf = (res: Response): string => res.locals['token'];

/** What a restricted user may still do: see who they are (and why), change their login, sign out. */
const RESTRICTED_OK = new Set(['/me', '/me/name', '/me/password', '/me/appeal', '/logout']);
/** What someone using a temporary invite may call: see themselves and their room, and leave. */
const GUEST_OK = new Set(['/me', '/logout', '/rooms', '/me/invite/leave']);

function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const token = bearer(req);
  const principal = getSession(token);
  if (!principal) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  if (principal.role === 'guest') {
    if (!activeInvite(principal.inviteId)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    if (!GUEST_OK.has(req.path) || (req.path === '/rooms' && req.method !== 'GET')) {
      res.status(403).json({ error: 'Not allowed' });
      return;
    }
  }
  if (principal.role === 'user' && !RESTRICTED_OK.has(req.path)) {
    const u = getUser(principal.userId!);
    if (u?.restricted) {
      res.status(403).json({ error: u.restrictedReason || 'Your account is restricted', restricted: true });
      return;
    }
  }
  res.locals['principal'] = principal;
  res.locals['token'] = token;
  next();
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  requireAuth(req, res, () => {
    if (principalOf(res).role !== 'admin') {
      res.status(403).json({ error: 'Admin only' });
      return;
    }
    next();
  });
}

const throttle = (req: Request, scope: string) => {
  const key = `${scope}:${req.ip ?? 'unknown'}`;
  const wait = lockedFor(key);
  if (wait > 0) throw new HttpError(429, `Too many attempts. Try again in ${Math.ceil(wait / 1000)}s.`);
  return (ok: boolean) => recordAttempt(key, ok);
};

const idParam = (req: Request): number => {
  const id = Number(req.params['id']);
  if (!Number.isInteger(id)) throw new HttpError(400, 'Invalid id');
  return id;
};

export function buildApi(live: LiveService, budget: BudgetManager): Router {
  const api = Router();

  const userName = (id: number | null): string => (id === null ? 'Admin' : (getUser(id)?.name ?? '?'));

  const roomView = (r: Room) => {
    const info = live.info(r.id);
    return {
      id: r.id,
      slug: r.slug,
      name: r.name,
      visibility: r.visibility,
      ownerId: r.ownerId,
      ownerName: userName(r.ownerId),
      autoName: r.ownerId !== null && r.name === autoRoomName(userName(r.ownerId)),
      createdAt: r.createdAt,
      live: info.live,
      viewers: info.viewers,
      // The path viewers need: private and friends rooms carry their random secret in the link.
      link: r.visibility === 'private' || r.visibility === 'friends' ? `/r/${r.slug}?key=${r.secret}` : `/r/${r.slug}`,
    };
  };

  const userView = (g: User) => ({
    id: g.id,
    name: g.name,
    status: g.status,
    canStream: g.canStream,
    restricted: g.restricted,
    restrictedReason: g.restrictedReason,
    restrictedById: g.restrictedBy,
    appealStatus: g.appealStatus,
    appealText: g.appealText,
    appealAt: g.appealAt,
    limits: g.limits,
    presetId: g.presetId,
    presetName: g.presetName,
    referralQuota: g.referralQuota,
    referralsUsed: referralsUsed(g.id),
    invitedById: g.invitedBy,
    invitedByName: g.invitedBy ? userName(g.invitedBy) : null,
    createdAt: g.createdAt,
    activatedAt: g.activatedAt,
    lastSeen: g.lastSeen,
    rooms: countRooms(g.id),
    liveRooms: listRooms(g.id).filter((r) => live.info(r.id).live).length,
    monthBytes: monthlyBytes(g.id),
  });

  /** The room, if the caller may manage it (owner, or the admin for any room). */
  const manageable = (res: Response, id: string): Room => {
    const room = getRoomById(id);
    const p = principalOf(res);
    if (!room || (p.role !== 'admin' && room.ownerId !== p.userId)) throw new HttpError(404, 'Room not found');
    return room;
  };

  // ---------------------------------------------------------------- public

  api.get('/health', (_req, res) => {
    res.json({ ok: true, version: APP_VERSION });
  });

  api.get(
    '/lobbies',
    wrap((_req, res) => {
      const rooms = listPublicRooms().map((r) => ({
        slug: r.slug,
        name: r.name,
        ownerName: r.ownerName,
        autoName: r.name === autoRoomName(r.ownerName),
        ...live.info(r.id),
      }));
      rooms.sort((a, b) => Number(b.live) - Number(a.live) || b.viewers - a.viewers || a.name.localeCompare(b.name));
      res.json({ rooms });
    }),
  );

  api.get(
    '/rooms/:slug/info',
    wrap((req, res) => {
      const room = getRoomBySlug(String(req.params['slug']));
      const owner = room?.ownerId != null ? getUser(room.ownerId) : undefined;
      const key = typeof req.query['key'] === 'string' ? req.query['key'] : '';
      const caller = getSession(bearer(req));
      const callerId = caller?.role === 'user' ? caller.userId! : null;
      // `mine`: the caller is signed in and owns this room (the admin owns the main room), so the viewer page can offer streamer controls.
      const mine = !!caller && ((caller.role === 'admin' && room?.ownerId === null) || (caller.role === 'user' && caller.userId === room?.ownerId));
      let visible = !!room && (room.ownerId === null || (owner?.status === 'active' && !owner.restricted));
      if (room && visible && room.ownerId !== null) {
        if (room.visibility === 'private') {
          visible = mine || caller?.role === 'admin' || key === room.secret;
        } else if (room.visibility === 'friends') {
          visible = mine || caller?.role === 'admin' || key === room.secret || (callerId !== null && areFriends(room.ownerId, callerId));
        }
      }
      if (!room || !visible) throw new HttpError(404, 'Room not found');
      res.json({ name: room.name, slug: room.slug, ownerName: owner?.name ?? 'Admin', autoName: !!owner && room.name === autoRoomName(owner.name), visibility: room.visibility, mine, ...live.info(room.id) });
    }),
  );

  // ---------------------------------------------------------------- sign in / activation

  api.post(
    '/login',
    wrap((req, res) => {
      const done = throttle(req, 'login');
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      if (!name || !password || password.length > 256) {
        done(false);
        throw new HttpError(401, 'Wrong name or password');
      }
      let principal: Principal | null = null;
      if (name.toLowerCase() === 'admin') {
        if (verifyMasterPassword(password)) principal = { role: 'admin' };
      } else {
        const user = authenticate(name, password);
        if (user) principal = { role: 'user', userId: user.id };
      }
      done(!!principal);
      if (!principal) throw new HttpError(401, 'Wrong name or password');
      res.json({ token: createSession(principal, req.body?.remember === true), role: principal.role });
    }),
  );

  api.post(
    '/register',
    wrap((req, res) => {
      const done = throttle(req, 'register');
      let user: User;
      try {
        user = registerAccount(req.body?.name, req.body?.password);
      } catch (e) {
        done(false);
        throw e;
      }
      done(true);
      res.status(201).json({ token: createSession({ role: 'user', userId: user.id }, req.body?.remember === true), role: 'user' });
    }),
  );

  api.get(
    '/activate/check',
    wrap((req, res) => {
      const done = throttle(req, 'activate');
      try {
        const info = inspectKey(req.query['key']);
        done(true);
        res.json(info);
      } catch (e) {
        done(false);
        throw e;
      }
    }),
  );

  api.post(
    '/activate',
    wrap((req, res) => {
      const done = throttle(req, 'activate');
      let user: User;
      try {
        user = activate(req.body?.key, req.body?.password, req.body?.name);
      } catch (e) {
        if (e instanceof HttpError && e.status === 404) done(false);
        throw e;
      }
      done(true);
      res.json({ token: createSession({ role: 'user', userId: user.id }), role: 'user' });
    }),
  );

  // ---------------------------------------------------------------- me

  api.post(
    '/logout',
    requireAuth,
    wrap((_req, res) => {
      destroySession(tokenOf(res));
      res.json({ ok: true });
    }),
  );

  api.get(
    '/me',
    requireAuth,
    wrap((_req, res) => {
      const p = principalOf(res);
      if (p.role === 'admin') {
        res.json({ role: 'admin', name: 'admin', limits: null, canStream: true, pendingAppeals: countPendingAppeals(), openBugs: countOpenBugs() });
        return;
      }
      if (p.role === 'guest') {
        const inv = activeInvite(p.inviteId);
        const room = inv && getRoomById(inv.roomId);
        if (!inv || !room) throw new HttpError(401, 'Unauthorized');
        const creator = inv.creatorId === null ? undefined : getUser(inv.creatorId);
        res.json({
          role: 'guest',
          name: userName(inv.creatorId),
          limits: creator?.limits ?? null,
          canStream: true,
          guest: { inviteId: inv.id, endsAt: inv.endsAt, creatorName: userName(inv.creatorId), room: roomView(room) },
        });
        return;
      }
      const g = getUser(p.userId!);
      if (!g || g.status !== 'active') throw new HttpError(401, 'Unauthorized');
      res.json({
        role: 'user',
        userId: g.id,
        name: g.name,
        canStream: g.canStream,
        restricted: g.restricted,
        restrictedReason: g.restrictedReason,
        appealStatus: g.appealStatus,
        appealText: g.appealText,
        appealReply: g.appealReply,
        limits: g.limits,
        referrals: { quota: g.referralQuota, used: referralsUsed(g.id) },
        monthBytes: monthlyBytes(g.id),
        invitedByName: g.invitedBy ? userName(g.invitedBy) : null,
      });
    }),
  );

  api.post(
    '/me/appeal',
    requireAuth,
    wrap((req, res) => {
      const p = principalOf(res);
      if (p.role !== 'user') throw new HttpError(403, 'Only users can appeal');
      submitAppeal(p.userId!, req.body?.text);
      const who = getUser(p.userId!);
      void notifyAdmin(`New appeal from ${who?.name ?? 'a user'} (restricted: ${who?.restrictedReason ?? ''}):
${String(req.body?.text ?? '').trim().slice(0, 600)}`);
      res.json({ ok: true });
    }),
  );

  api.put(
    '/me/name',
    requireAuth,
    wrap((req, res) => {
      const p = principalOf(res);
      if (p.role !== 'user') throw new HttpError(403, 'The administrator name cannot be changed');
      const user = renameUser(p.userId!, req.body?.name);
      for (const r of listRooms(user.id)) live.updateRoomSnapshot(r);
      res.json({ name: user.name });
    }),
  );

  api.put(
    '/me/password',
    requireAuth,
    wrap((req, res) => {
      const p = principalOf(res);
      const { currentPassword, newPassword } = req.body ?? {};
      if (p.role === 'admin') {
        if (typeof currentPassword !== 'string' || !verifyMasterPassword(currentPassword)) throw new HttpError(403, 'Current password is wrong');
        setMasterPassword(checkNewPassword(newPassword));
        revokeAdminSessions(tokenOf(res));
      } else {
        changeOwnPassword(p.userId!, currentPassword, newPassword);
        revokeUserSessions(p.userId!, tokenOf(res));
      }
      res.json({ ok: true });
    }),
  );

  api.post(
    '/me/redeem',
    requireAuth,
    wrap((req, res) => {
      const p = principalOf(res);
      if (p.role !== 'user') throw new HttpError(403, 'Only users can redeem access codes');
      const done = throttle(req, 'redeem');
      let user: User;
      try {
        user = redeemStreamingKey(p.userId!, req.body?.key);
      } catch (e) {
        done(false);
        throw e;
      }
      done(true);
      res.json({ canStream: user.canStream, limits: user.limits, invitedByName: user.invitedBy ? userName(user.invitedBy) : null });
    }),
  );

  // ---------------------------------------------------------------- friends

  const friendsOnly = (res: Response): number => {
    const p = principalOf(res);
    if (p.role !== 'user') throw new HttpError(403, 'Only users have friends');
    return p.userId!;
  };

  api.get(
    '/me/friends',
    requireAuth,
    wrap((_req, res) => {
      const id = friendsOnly(res);
      const friends = listFriends(id).map((f) => {
        // A friend's live room the caller can watch: public or friends-only (private links are not shared).
        const room = listRooms(f.id).find((r) => r.visibility !== 'private' && live.info(r.id).live);
        return { id: f.id, name: f.name, live: room ? { slug: room.slug, name: room.name, autoName: room.name === autoRoomName(f.name), visibility: room.visibility } : null };
      });
      const { incoming, outgoing } = listFriendRequests(id);
      res.json({ friends, incoming, outgoing });
    }),
  );

  api.post(
    '/me/friends',
    requireAuth,
    wrap((req, res) => {
      const id = friendsOnly(res);
      let targetId: number;
      if (req.body?.userId !== undefined) {
        targetId = Number(req.body.userId);
        if (!Number.isInteger(targetId)) throw new HttpError(400, 'Invalid user');
      } else if (typeof req.body?.name === 'string') {
        const target = getUserByName(req.body.name);
        if (!target) throw new HttpError(404, 'User not found');
        targetId = target.id;
      } else {
        throw new HttpError(400, 'A user is required');
      }
      res.json(sendFriendRequest(id, targetId));
    }),
  );

  api.post(
    '/me/friend-requests/:id/accept',
    requireAuth,
    wrap((req, res) => {
      const id = friendsOnly(res);
      res.json({ friend: acceptFriendRequest(id, idParam(req)) });
    }),
  );

  api.post(
    '/me/friend-requests/:id/decline',
    requireAuth,
    wrap((req, res) => {
      const id = friendsOnly(res);
      declineFriendRequest(id, idParam(req));
      res.json({ ok: true });
    }),
  );

  api.delete(
    '/me/friend-requests/:id',
    requireAuth,
    wrap((req, res) => {
      const id = friendsOnly(res);
      cancelFriendRequest(id, idParam(req));
      res.json({ ok: true });
    }),
  );

  api.delete(
    '/me/friends/:id',
    requireAuth,
    wrap((req, res) => {
      const id = friendsOnly(res);
      removeFriend(id, idParam(req));
      res.json({ ok: true });
    }),
  );

  // ---------------------------------------------------------------- referrals (users)

  const userOnly = (res: Response): number => {
    const p = principalOf(res);
    if (p.role !== 'user') throw new HttpError(403, 'Only users have referrals');
    return p.userId!;
  };

  api.get(
    '/me/referrals',
    requireAuth,
    wrap((_req, res) => {
      const id = userOnly(res);
      res.json({ quota: getUser(id)!.referralQuota, used: referralsUsed(id), keys: listReferrals(id) });
    }),
  );

  api.post(
    '/me/referrals',
    requireAuth,
    wrap((_req, res) => {
      const { key, expiresAt } = createReferral(userOnly(res));
      res.json({ key, expiresAt, link: `/activate?key=${key}` });
    }),
  );

  api.delete(
    '/me/referrals/:id',
    requireAuth,
    wrap((req, res) => {
      revokeReferral(userOnly(res), idParam(req));
      res.json({ ok: true });
    }),
  );

  // ---------------------------------------------------------------- rooms (owner or admin)

  /** Friends-only rooms of the signed-in user's friends (shown on the rooms page). */
  api.get(
    '/rooms/friends',
    requireAuth,
    wrap((_req, res) => {
      const p = principalOf(res);
      if (p.role !== 'user') {
        res.json({ rooms: [] });
        return;
      }
      const rooms = listFriendsRooms(p.userId!).map((r) => ({
        slug: r.slug,
        name: r.name,
        ownerName: r.ownerName,
        autoName: r.name === autoRoomName(r.ownerName),
        visibility: r.visibility,
        ...live.info(r.id),
      }));
      rooms.sort((a, b) => Number(b.live) - Number(a.live) || b.viewers - a.viewers || a.name.localeCompare(b.name));
      res.json({ rooms });
    }),
  );

  api.get(
    '/rooms',
    requireAuth,
    wrap((_req, res) => {
      const p = principalOf(res);
      if (p.role === 'guest') {
        const room = getRoomById(activeInvite(p.inviteId)?.roomId ?? '');
        res.json({ rooms: room ? [roomView(room)] : [] });
        return;
      }
      // The admin's list hides rooms of users who are offline (not connected and not live).
      const visible =
        p.role === 'admin'
          ? listRooms().filter((r) => r.ownerId === null || live.isUserOnline(r.ownerId) || live.info(r.id).live)
          : listRooms(p.userId!);
      res.json({ rooms: visible.map(roomView) });
    }),
  );

  api.post(
    '/rooms',
    requireAuth,
    wrap((req, res) => {
      const p = principalOf(res);
      const ownerId = p.role === 'admin' ? null : p.userId!;
      let roomName: unknown = req.body?.name;
      // New rooms default to friends-only for users; the admin has no friends, so their new rooms default to public.
      const visibility = req.body?.visibility ?? (ownerId === null ? 'public' : 'friends');
      if (ownerId !== null) {
        const owner = getUser(ownerId)!;
        const limits = owner.limits;
        if (!owner.canStream) throw new HttpError(403, 'Redeem an access code to be able to stream');
        if (limits.maxRooms === 1) roomName = autoRoomName(owner.name); // a single room is named after its owner
        if (countRooms(ownerId) >= limits.maxRooms) throw new HttpError(403, `You can have at most ${limits.maxRooms} room(s)`);
        if (visibility === 'public' && !limits.allowPublicRooms) throw new HttpError(403, 'Public rooms are not allowed for your account');
      }
      res.status(201).json({ room: roomView(createRoom(ownerId, roomName, visibility)) });
    }),
  );

  api.patch(
    '/rooms/:id',
    requireAuth,
    wrap((req, res) => {
      const room = manageable(res, String(req.params['id']));
      const p = principalOf(res);
      const body = req.body ?? {};
      if (p.role === 'user' && body.name !== undefined && getUser(p.userId!)!.limits.maxRooms === 1) {
        throw new HttpError(400, 'Your room is named after you, so its name cannot be changed');
      }
      if (room.slug === 'main' && body.visibility !== undefined && body.visibility !== 'public') throw new HttpError(400, 'The main room is always public');
      if (p.role === 'user' && body.visibility === 'public' && !getUser(p.userId!)!.limits.allowPublicRooms) {
        throw new HttpError(403, 'Public rooms are not allowed for your account');
      }
      const updated = updateRoom(room.id, { name: body.name, visibility: body.visibility, regenerateSecret: body.regenerateSecret });
      live.updateRoomSnapshot(updated);
      // A new link, or a switch away from public, removes whoever is watching with the old access.
      if (body.regenerateSecret === true || (updated.visibility !== room.visibility && updated.visibility !== 'public')) {
        live.kickViewers(room.id, 'The room link was changed by its owner');
      }
      res.json({ room: roomView(updated) });
    }),
  );

  api.delete(
    '/rooms/:id',
    requireAuth,
    wrap((req, res) => {
      const room = manageable(res, String(req.params['id']));
      if (room.slug === 'main') throw new HttpError(400, 'The main room cannot be deleted');
      live.closeRoom(room.id, 'This room was deleted');
      deleteRoom(room.id);
      res.json({ ok: true });
    }),
  );

  api.post(
    '/rooms/:id/stop',
    requireAuth,
    wrap((req, res) => {
      const room = manageable(res, String(req.params['id']));
      const rt = live.runtimes.get(room.id);
      if (rt && live.isLive(rt)) live.endStream(rt, principalOf(res).role === 'admin' && room.ownerId !== null ? 'The admin stopped this stream' : 'Stream stopped');
      res.json({ ok: true });
    }),
  );

  // ---------------------------------------------------------------- OBS (WHIP) ingest key

  api.get(
    '/rooms/:id/ingest',
    requireAuth,
    wrap((req, res) => {
      const room = manageable(res, String(req.params['id']));
      const info = ingestKeyInfo(room.id);
      res.json(info ? { hasKey: true, hint: info.hint, createdAt: info.createdAt } : { hasKey: false });
    }),
  );

  api.post(
    '/rooms/:id/ingest',
    requireAuth,
    wrap((req, res) => {
      const room = manageable(res, String(req.params['id']));
      const { key, hint } = issueIngestKey(room.id);
      // The old key is dead: end any OBS stream it was feeding.
      live.stopWhipStream(room.id, 'The OBS stream key was changed');
      res.status(201).json({ key, hint });
    }),
  );

  api.delete(
    '/rooms/:id/ingest',
    requireAuth,
    wrap((req, res) => {
      const room = manageable(res, String(req.params['id']));
      revokeIngestKey(room.id);
      live.stopWhipStream(room.id, 'The OBS stream key was revoked');
      res.json({ ok: true });
    }),
  );

  // ---------------------------------------------------------------- temporary invites

  const inviteView = (i: Invite) => {
    const room = getRoomById(i.roomId);
    return {
      id: i.id,
      roomId: i.roomId,
      roomSlug: room?.slug ?? '',
      roomName: room ? room.name : '',
      autoName: !!room && room.ownerId !== null && room.name === autoRoomName(userName(room.ownerId)),
      ownerName: room ? userName(room.ownerId) : '',
      minutes: i.minutes,
      status: inviteStatus(i),
      createdAt: i.createdAt,
      linkExpiresAt: i.linkExpiresAt,
      redeemedAt: i.redeemedAt,
      endsAt: i.endsAt,
      revokedBy: i.revokedBy,
    };
  };

  /** The longest temporary invite the caller may create (0 = none). */
  const inviteCap = (p: Principal): number => {
    if (p.role === 'admin') return ADMIN_MAX_INVITE_MINUTES;
    if (p.role === 'user') return getUser(p.userId!)?.limits.maxTempInviteMinutes ?? 0;
    return 0;
  };

  api.get(
    '/invites/check',
    wrap((req, res) => {
      const inv = peekInvite(req.query['key']);
      const room = inv && getRoomById(inv.roomId);
      if (!inv || !room) throw new HttpError(404, 'This invite is invalid, expired or already used');
      const creator = userName(inv.creatorId);
      res.json({ creatorName: creator, roomName: room.name, autoName: room.name === autoRoomName(creator), minutes: inv.minutes });
    }),
  );

  api.post(
    '/invites/redeem',
    wrap((req, res) => {
      const done = throttle(req, 'invite');
      try {
        const inv = redeemInvite(req.body?.key);
        done(true);
        res.json({ token: createSession({ role: 'guest', inviteId: inv.id }, true, inv.minutes * 60_000), role: 'guest' });
      } catch (e) {
        done(false);
        throw e;
      }
    }),
  );

  api.get(
    '/me/invites',
    requireAuth,
    wrap((_req, res) => {
      const p = principalOf(res);
      if (p.role === 'guest') throw new HttpError(403, 'Not allowed');
      res.json({ cap: inviteCap(p), invites: listInvites(p.role === 'admin' ? null : p.userId!).map(inviteView) });
    }),
  );

  api.post(
    '/me/invites',
    requireAuth,
    wrap((req, res) => {
      const p = principalOf(res);
      const cap = inviteCap(p);
      if (cap <= 0) throw new HttpError(403, 'Temporary invites are not allowed for your account');
      const minutes = Math.floor(Number(req.body?.minutes));
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > cap) throw new HttpError(400, `The invite must last between 1 and ${cap} minutes`);
      const room = getRoomById(String(req.body?.roomId ?? ''));
      const mine = !!room && (p.role === 'admin' ? room.ownerId === null : room.ownerId === p.userId);
      if (!room || !mine) throw new HttpError(404, 'Room not found');
      const { invite, token } = createInvite(p.role === 'admin' ? null : p.userId!, room.id, minutes);
      res.status(201).json({ invite: inviteView(invite), link: `/invite?key=${token}` });
    }),
  );

  api.delete(
    '/me/invites/:id',
    requireAuth,
    wrap((req, res) => {
      const p = principalOf(res);
      if (p.role === 'guest') throw new HttpError(403, 'Not allowed');
      const inv = getInvite(idParam(req));
      if (!inv || (p.role !== 'admin' && inv.creatorId !== p.userId)) throw new HttpError(404, 'Invite not found');
      revokeInvite(inv.id, p.role === 'admin' && inv.creatorId !== null ? 'admin' : 'creator');
      revokeGuestSessions(inv.id); // the guest is disconnected and their stream stops
      res.json({ invite: inviteView(getInvite(inv.id)!) });
    }),
  );

  /** The guest gives the invite back. */
  api.post(
    '/me/invite/leave',
    requireAuth,
    wrap((_req, res) => {
      const p = principalOf(res);
      if (p.role !== 'guest' || p.inviteId === undefined) throw new HttpError(403, 'Not allowed');
      revokeInvite(p.inviteId, 'guest');
      revokeGuestSessions(p.inviteId);
      res.json({ ok: true });
    }),
  );

  // ---------------------------------------------------------------- admin: users

  api.get(
    '/admin/users',
    requireAdmin,
    wrap((_req, res) => {
      res.json({ users: listUsers().map(userView) });
    }),
  );

  api.post(
    '/admin/users',
    requireAdmin,
    wrap((req, res) => {
      const { user, key, expiresAt } = createUser(req.body?.name, req.body?.referralQuota, { presetId: req.body?.presetId, limits: req.body?.limits });
      res.status(201).json({ user: userView(user), key, expiresAt, link: `/activate?key=${key}` });
    }),
  );

  /** `id` plus everyone invited by them, directly or not. */
  const subtree = (id: number): number[] => [id, ...invitedBy(id).flatMap(subtree)];

  api.patch(
    '/admin/users/:id',
    requireAdmin,
    wrap((req, res) => {
      const id = idParam(req);
      const user = updateUser(id, req.body ?? {});
      // New limits reach the user's open pages and their running streams at once (and those of anyone they invited).
      if (req.body?.limits !== undefined || req.body?.presetId !== undefined) {
        for (const uid of withInvitees([id])) live.refreshLimits(uid);
      }
      if (req.body?.status === 'disabled') {
        const ids = req.body.cascade === true ? subtree(id) : [id];
        for (const gid of ids) {
          if (gid !== id) updateUser(gid, { status: 'disabled' });
          revokeUserSessions(gid);
          live.stopUserStreams('This account was disabled', gid);
        }
      }
      if (req.body?.canStream === false) live.stopUserStreams('Streaming was disabled for this account', id);
      res.json({ user: userView(getUser(user.id)!) });
    }),
  );

  // "Use temporarily": a short session as that user, for debugging. The admin keeps their own token on the client.
  api.post(
    '/admin/users/:id/impersonate',
    requireAdmin,
    wrap((req, res) => {
      const user = getUser(idParam(req));
      if (!user) throw new HttpError(404, 'User not found');
      if (user.status !== 'active') throw new HttpError(400, 'Only active users can be used (pending and disabled accounts cannot sign in)');
      console.log(`[admin] using the account of "${user.name}" (${req.ip})`);
      res.json({ token: createSession({ role: 'user', userId: user.id }, false, 2 * 60 * 60 * 1000), name: user.name });
    }),
  );

  /** The user who invited `id` (only the direct referrer, not the people above them). */
  const referrerOf = (id: number): number[] => {
    const by = getUser(id)?.invitedBy;
    return by ? [by] : [];
  };

  api.post(
    '/admin/users/:id/appeal/deny',
    requireAdmin,
    wrap((req, res) => {
      denyAppeal(idParam(req), req.body?.reply);
      res.json({ users: listUsers().map(userView) });
    }),
  );

  api.post(
    '/admin/users/:id/restrict',
    requireAdmin,
    wrap((req, res) => {
      const id = idParam(req);
      const user = getUser(id);
      if (!user) throw new HttpError(404, 'User not found');
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : '';
      const withChildren = req.body?.children !== false; // on unless explicitly turned off
      const withParents = req.body?.parents === true;
      const targets = new Map<number, string>([[id, reason || 'The administrator restricted your account.']]);
      if (withChildren) {
        for (const c of subtree(id).slice(1)) {
          targets.set(c, `Your referrer ${user.name} was restricted${reason ? ': ' + reason : '.'}`);
        }
      }
      if (withParents) {
        for (const p of referrerOf(id)) {
          targets.set(p, `${user.name}, someone you referred, was restricted${reason ? ': ' + reason : '.'}`);
        }
      }
      for (const [uid, why] of targets) {
        // someone already restricted for their own reasons keeps that restriction (and its explanation)
        if (uid !== id && getUser(uid)?.restricted) continue;
        setRestriction(uid, true, why, uid === id ? null : id);
        for (const r of listRooms(uid)) live.closeRoom(r.id, 'This account is restricted');
        live.refreshLimits(uid);
      }
      res.json({ restricted: [...targets.keys()], users: listUsers().map(userView) });
    }),
  );

  api.post(
    '/admin/users/:id/unrestrict',
    requireAdmin,
    wrap((req, res) => {
      const id = idParam(req);
      if (!getUser(id)) throw new HttpError(404, 'User not found');
      const ids = new Set<number>([id]);
      // only those whose restriction was caused by this user
      const causedHere = (uid: number): boolean => getUser(uid)?.restrictedBy === id;
      if (req.body?.children !== false) for (const c of subtree(id).slice(1)) if (causedHere(c)) ids.add(c);
      if (req.body?.parents === true) for (const p of referrerOf(id)) if (causedHere(p)) ids.add(p);
      for (const uid of ids) setRestriction(uid, false);
      res.json({ lifted: [...ids], users: listUsers().map(userView) });
    }),
  );

  api.post(
    '/admin/users/:id/key',
    requireAdmin,
    wrap((req, res) => {
      const { key, expiresAt } = reissueActivationKey(idParam(req));
      res.json({ key, expiresAt, link: `/activate?key=${key}` });
    }),
  );

  api.delete(
    '/admin/users/:id',
    requireAdmin,
    wrap((req, res) => {
      const id = idParam(req);
      if (!getUser(id)) throw new HttpError(404, 'User not found');
      for (const r of listRooms(id)) live.closeRoom(r.id, 'This account was removed');
      revokeUserSessions(id);
      deleteUser(id);
      res.json({ ok: true });
    }),
  );

  // ---------------------------------------------------------------- admin: limit presets

  api.get(
    '/admin/presets',
    requireAdmin,
    wrap((_req, res) => {
      res.json({ presets: listPresets() });
    }),
  );

  api.post(
    '/admin/presets',
    requireAdmin,
    wrap((req, res) => {
      res.status(201).json({ preset: createPreset(req.body?.name, req.body?.limits, req.body?.isDefault) });
    }),
  );

  api.patch(
    '/admin/presets/:id',
    requireAdmin,
    wrap((req, res) => {
      const { preset, userIds } = updatePreset(idParam(req), req.body ?? {});
      // Everyone following the preset (and the people they invited) gets the new limits immediately.
      if (req.body?.limits !== undefined) for (const uid of withInvitees(userIds)) live.refreshLimits(uid);
      res.json({ preset });
    }),
  );

  api.delete(
    '/admin/presets/:id',
    requireAdmin,
    wrap((req, res) => {
      deletePreset(idParam(req));
      res.json({ ok: true });
    }),
  );

  // ---------------------------------------------------------------- admin: settings and bandwidth

  api.get(
    '/admin/settings',
    requireAdmin,
    wrap((_req, res) => {
      res.json({ settings: getGlobals() });
    }),
  );

  api.put(
    '/admin/settings',
    requireAdmin,
    wrap((req, res) => {
      const settings = updateGlobals(req.body ?? {});
      if (settings.userStreamsPaused) live.stopUserStreams('User streaming was paused by the admin');
      res.json({ settings });
    }),
  );

  api.get(
    '/admin/bandwidth',
    requireAdmin,
    wrap((_req, res) => {
      res.json(budget.view());
    }),
  );

  // ---------------------------------------------------------------- bug reports

  // Anyone may report a bug, signed in or not (a restricted user too). Per-IP throttling keeps spam cheap.
  api.post(
    '/bugs',
    wrap((req, res) => {
      const done = throttle(req, 'bug');
      done(false); // every report counts as an attempt: five in a row lock the sender out for a minute
      const p = getSession(bearer(req));
      const reporter = p?.role === 'user' ? (getUser(p.userId!)?.name ?? 'User') : p?.role === 'admin' ? 'Admin' : p?.role === 'guest' ? 'Guest' : 'Anonymous';
      const bug = createBug({ ...req.body, reporter, page: req.body?.page, userAgent: req.headers['user-agent'] });
      void notifyAdmin(`New bug report #${bug.id} from ${reporter}: ${bug.title}`);
      res.status(201).json({ ok: true, id: bug.id });
    }),
  );

  api.get(
    '/admin/bugs',
    requireAdmin,
    wrap((_req, res) => {
      res.json({ bugs: listBugs() });
    }),
  );

  api.get(
    '/admin/bugs/:id/screenshot',
    requireAdmin,
    wrap((req, res) => {
      const shot = getShot(idParam(req));
      if (!shot) throw new HttpError(404, 'No screenshot');
      res.set({ 'content-type': shot.mime, 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff' });
      res.send(Buffer.from(shot.data));
    }),
  );

  api.patch(
    '/admin/bugs/:id',
    requireAdmin,
    wrap((req, res) => {
      res.json({ bug: updateBug(idParam(req), req.body ?? {}) });
    }),
  );

  api.delete(
    '/admin/bugs/:id/screenshot',
    requireAdmin,
    wrap((req, res) => {
      res.json({ bug: removeShot(idParam(req)) });
    }),
  );

  api.delete(
    '/admin/bugs/:id',
    requireAdmin,
    wrap((req, res) => {
      deleteBug(idParam(req));
      res.json({ ok: true });
    }),
  );

  api.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  return api;
}

