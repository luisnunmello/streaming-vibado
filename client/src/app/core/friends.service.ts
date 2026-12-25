import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { ApiService } from './api.service';
import { AuthService } from './auth.service';
import type { FriendRequestView, FriendView } from './models';

export type FriendRequestState = 'pending' | 'friends';

/**
 * The signed-in user's friends and pending friend requests, shared by the friends page and the viewer lists.
 * A friendship exists only after the other person accepts the request.
 */
@Injectable({ providedIn: 'root' })
export class FriendsService {
  private readonly api = inject(ApiService);
  private readonly auth = inject(AuthService);

  readonly friends = signal<FriendView[]>([]);
  readonly incoming = signal<FriendRequestView[]>([]);
  readonly outgoing = signal<FriendRequestView[]>([]);
  readonly loaded = signal(false);
  readonly ids = computed(() => new Set(this.friends().map((f) => f.id)));
  readonly incomingIds = computed(() => new Set(this.incoming().map((f) => f.id)));
  readonly outgoingIds = computed(() => new Set(this.outgoing().map((f) => f.id)));
  private loading?: Promise<void>;
  private lastUser: number | null = null;

  constructor() {
    // Reset and reload when the account changes (sign in, sign out, impersonation).
    effect(() => {
      const me = this.auth.me();
      const id = me?.role === 'user' ? (me.userId ?? null) : null;
      untracked(() => {
        if (id === this.lastUser) return;
        this.lastUser = id;
        this.friends.set([]);
        this.incoming.set([]);
        this.outgoing.set([]);
        this.loaded.set(false);
        this.loading = undefined;
        if (id) void this.load();
      });
    });
  }

  async load(): Promise<void> {
    const me = this.auth.me();
    if (me?.role !== 'user') return;
    if (this.loading) return this.loading;
    this.loading = (async () => {
      try {
        const r = await this.api.get<{ friends: FriendView[]; incoming?: FriendRequestView[]; outgoing?: FriendRequestView[] }>('/api/me/friends');
        this.friends.set(r.friends ?? []);
        this.incoming.set(r.incoming ?? []);
        this.outgoing.set(r.outgoing ?? []);
      } catch {
        /* keep the previous lists */
      } finally {
        this.loaded.set(true);
        this.loading = undefined;
      }
    })();
    return this.loading;
  }

  isFriend(id: number | null | undefined): boolean {
    return id != null && this.ids().has(id);
  }

  hasIncoming(id: number | null | undefined): boolean {
    return id != null && this.incomingIds().has(id);
  }

  hasOutgoing(id: number | null | undefined): boolean {
    return id != null && this.outgoingIds().has(id);
  }

  /** Sends a request (or accepts one the other person already sent). */
  async request(target: { id?: number; name?: string }): Promise<FriendRequestState> {
    const body = target.id !== undefined ? { userId: target.id } : { name: target.name };
    const r = await this.api.post<{ state: FriendRequestState }>('/api/me/friends', body);
    await this.load();
    return r.state;
  }

  async accept(id: number): Promise<void> {
    await this.api.post(`/api/me/friend-requests/${id}/accept`);
    await this.load();
  }

  async decline(id: number): Promise<void> {
    await this.api.post(`/api/me/friend-requests/${id}/decline`);
    await this.load();
  }

  async cancel(id: number): Promise<void> {
    await this.api.delete(`/api/me/friend-requests/${id}`);
    await this.load();
  }

  async remove(id: number): Promise<void> {
    await this.api.delete(`/api/me/friends/${id}`);
    await this.load();
  }
}
