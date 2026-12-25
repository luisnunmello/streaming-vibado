import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { ApiService } from './api.service';
import { AuthService } from './auth.service';
import type { FriendView } from './models';

/** The signed-in user's friends, shared by the friends page and the viewer lists. */
@Injectable({ providedIn: 'root' })
export class FriendsService {
  private readonly api = inject(ApiService);
  private readonly auth = inject(AuthService);

  readonly friends = signal<FriendView[]>([]);
  readonly loaded = signal(false);
  readonly ids = computed(() => new Set(this.friends().map((f) => f.id)));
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
        this.friends.set((await this.api.get<{ friends: FriendView[] }>('/api/me/friends')).friends);
      } catch {
        /* keep the previous list */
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

  async add(target: { id?: number; name?: string }): Promise<void> {
    const body = target.id !== undefined ? { userId: target.id } : { name: target.name };
    const { friend } = await this.api.post<{ friend: { id: number; name: string } }>('/api/me/friends', body);
    this.friends.update((list) => (list.some((f) => f.id === friend.id) ? list : [...list, { ...friend, live: null }]));
  }

  async remove(id: number): Promise<void> {
    await this.api.delete(`/api/me/friends/${id}`);
    this.friends.update((list) => list.filter((f) => f.id !== id));
  }
}
