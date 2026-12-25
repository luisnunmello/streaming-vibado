import { Component, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { DialogService } from '../../core/dialog.service';
import { FriendsService } from '../../core/friends.service';
import { I18nService, TPipe } from '../../core/i18n.service';
import type { FriendRequestView, FriendView } from '../../core/models';

/** Friends list: send/answer requests, remove friends, and jump to a friend's live room. */
@Component({
  selector: 'app-friends',
  imports: [FormsModule, RouterLink, TPipe],
  template: `
    <div class="head row">
      <h1 class="page-title">{{ 'Friends' | t }}</h1>
    </div>
    <p class="muted intro">{{ "Adding someone sends a request they must accept. Friends can watch each other's friends-only rooms." | t }}</p>

    <div class="card">
      <h2>{{ 'Add a friend' | t }}</h2>
      <p class="muted">{{ 'They need to accept the request before you are friends.' | t }}</p>
      <form class="row addform" (ngSubmit)="add()">
        <input type="text" name="friend" [(ngModel)]="newName" [placeholder]="'Name' | t" maxlength="24" autocomplete="off" />
        <button type="submit" class="btn primary" [disabled]="busy() || !newName.trim()">{{ 'Add friend' | t }}</button>
      </form>
      @if (error()) {
        <p class="error">{{ error() | t }}</p>
      }
      @if (added()) {
        <p class="notice">{{ added() | t }}</p>
      }
    </div>

    @if (incoming().length > 0) {
      <div class="card">
        <h2>{{ 'Requests to you' | t }}</h2>
        <table class="list stack">
          <tbody>
            @for (r of incoming(); track r.id) {
              <tr>
                <td>
                  <b>{{ r.name }}</b>
                </td>
                <td class="right">
                  <div class="actions">
                    <button type="button" class="btn small primary" [disabled]="acting()" (click)="accept(r)">{{ 'Accept' | t }}</button>
                    <button type="button" class="btn small" [disabled]="acting()" (click)="decline(r)">{{ 'Decline' | t }}</button>
                  </div>
                </td>
              </tr>
            }
          </tbody>
        </table>
      </div>
    }

    @if (outgoing().length > 0) {
      <div class="card">
        <h2>{{ 'Waiting for an answer' | t }}</h2>
        <table class="list stack">
          <tbody>
            @for (r of outgoing(); track r.id) {
              <tr>
                <td>
                  <b>{{ r.name }}</b>
                </td>
                <td class="right">
                  <div class="actions">
                    <button type="button" class="btn small" [disabled]="acting()" (click)="cancel(r)">{{ 'Cancel request' | t }}</button>
                  </div>
                </td>
              </tr>
            }
          </tbody>
        </table>
      </div>
    }

    <div class="card">
      <h2>{{ 'Your friends' | t }}</h2>
      @if (friends().length === 0) {
        <p class="muted">{{ 'No friends yet. Add someone by name, or from the viewers list while you watch a stream.' | t }}</p>
      } @else {
        <div class="table-wrap">
          <table class="list stack">
            <tbody>
              @for (f of friends(); track f.id) {
                <tr>
                  <td>
                    <b>{{ f.name }}</b>
                  </td>
                  <td [attr.data-label]="'Status' | t">
                    @if (f.live; as live) {
                      <span class="badge live">{{ 'LIVE' | t }}</span>
                      <span class="muted">{{ i18n.roomName({ name: live.name, ownerName: f.name, autoName: live.autoName }) }}</span>
                    } @else {
                      <span class="muted">{{ 'offline' | t }}</span>
                    }
                  </td>
                  <td class="right">
                    <div class="actions">
                      @if (f.live; as live) {
                        <a [routerLink]="['/r', live.slug]" class="btn small primary">{{ 'Watch' | t }}</a>
                      }
                      <button type="button" class="btn small" (click)="remove(f)">{{ 'Remove' | t }}</button>
                    </div>
                  </td>
                </tr>
              }
            </tbody>
          </table>
        </div>
      }
    </div>
  `,
  styles: `
    .intro {
      margin: -0.6rem 0 1rem;
    }
    .addform {
      input {
        flex: 1;
        min-width: 180px;
      }
    }
    .right {
      text-align: right;
    }
    .actions {
      display: flex;
      gap: 0.4rem;
      justify-content: flex-end;
      flex-wrap: wrap;
    }
    a.btn {
      text-decoration: none;
    }
  `,
})
export class Friends implements OnInit, OnDestroy {
  protected readonly friendsSvc = inject(FriendsService);
  private readonly dialog = inject(DialogService);
  protected readonly i18n = inject(I18nService);

  protected readonly friends = this.friendsSvc.friends;
  protected readonly incoming = this.friendsSvc.incoming;
  protected readonly outgoing = this.friendsSvc.outgoing;
  protected newName = '';
  protected readonly busy = signal(false);
  protected readonly acting = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly added = signal<string | null>(null);
  private timer?: ReturnType<typeof setInterval>;

  ngOnInit(): void {
    void this.friendsSvc.load();
    // Keep requests and the "live" indicators current.
    this.timer = setInterval(() => void this.friendsSvc.load(), 5000);
  }

  ngOnDestroy(): void {
    clearInterval(this.timer);
  }

  protected async add(): Promise<void> {
    const name = this.newName.trim();
    if (!name || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    this.added.set(null);
    try {
      const state = await this.friendsSvc.request({ name });
      this.newName = '';
      this.added.set(state === 'friends' ? 'Friend added.' : 'Friend request sent.');
    } catch (e: any) {
      this.error.set(e?.message ?? String(e));
    } finally {
      this.busy.set(false);
    }
  }

  protected async accept(r: FriendRequestView): Promise<void> {
    if (this.acting()) return;
    this.acting.set(true);
    this.error.set(null);
    try {
      await this.friendsSvc.accept(r.id);
    } catch (e: any) {
      this.error.set(e?.message ?? String(e));
    } finally {
      this.acting.set(false);
    }
  }

  protected async decline(r: FriendRequestView): Promise<void> {
    if (this.acting()) return;
    this.acting.set(true);
    this.error.set(null);
    try {
      await this.friendsSvc.decline(r.id);
    } catch (e: any) {
      this.error.set(e?.message ?? String(e));
    } finally {
      this.acting.set(false);
    }
  }

  protected async cancel(r: FriendRequestView): Promise<void> {
    if (this.acting()) return;
    this.acting.set(true);
    this.error.set(null);
    try {
      await this.friendsSvc.cancel(r.id);
    } catch (e: any) {
      this.error.set(e?.message ?? String(e));
    } finally {
      this.acting.set(false);
    }
  }

  protected async remove(f: FriendView): Promise<void> {
    const ok = await this.dialog.confirm('Remove {name} from your friends?', {
      title: 'Remove friend',
      confirmLabel: 'Remove',
      danger: true,
      params: { name: f.name },
    });
    if (!ok) return;
    this.error.set(null);
    try {
      await this.friendsSvc.remove(f.id);
    } catch (e: any) {
      this.error.set(e?.message ?? String(e));
    }
  }
}
