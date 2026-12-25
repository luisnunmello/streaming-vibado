import { Component, ElementRef, OnDestroy, OnInit, computed, effect, inject, signal, viewChild } from '@angular/core';
import { I18nService, TPipe } from '../core/i18n.service';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { Subscription, combineLatest } from 'rxjs';
import { ApiService } from '../core/api.service';
import { AuthService } from '../core/auth.service';
import { FriendsService } from '../core/friends.service';
import { localControls, StreamerRemote } from '../core/stream-controls';
import { StreamerService } from '../core/streamer.service';
import { ViewerService, type Quality } from '../core/viewer.service';
import type { ViewerPerson } from '../core/models';
import { BugReport } from '../shared/bug-report';
import { ControlBar } from '../shared/control-bar';

const NICK_KEY = 'viewerNickname';

@Component({
  selector: 'app-viewer',
  imports: [RouterLink, BugReport, ControlBar, TPipe],
  templateUrl: './viewer.html',
  styleUrl: './viewer.scss',
  host: { '(document:fullscreenchange)': 'onFullscreenChange()' },
})
export class Viewer implements OnInit, OnDestroy {
  protected readonly v = inject(ViewerService);
  protected readonly i18n = inject(I18nService);
  private readonly route = inject(ActivatedRoute);
  private readonly api = inject(ApiService);
  protected readonly auth = inject(AuthService);
  protected readonly friends = inject(FriendsService);
  private readonly streamer = inject(StreamerService);
  private readonly remote = inject(StreamerRemote);
  private readonly video = viewChild.required<ElementRef<HTMLVideoElement>>('video');
  private readonly stage = viewChild.required<ElementRef<HTMLElement>>('stage');

  protected readonly muted = signal(true);
  protected readonly volume = signal(1);
  protected readonly showStats = signal(false);
  protected readonly fullscreen = signal(false);
  protected readonly controlsVisible = signal(true);
  protected readonly needsUnmute = computed(() => this.muted() && this.v.hasAudio());

  // ---- streamer controls, for the owner of the room (the admin owns the main room)
  protected readonly slug = signal('');
  /** The signed-in visitor owns this room. */
  protected readonly mine = signal(false);
  protected readonly showControls = signal(false);
  /** The stream is running in this very tab (the studio was left without stopping it). */
  protected readonly localActive = computed(() => this.streamer.state() !== 'idle' && this.streamer.room()?.slug === this.slug());
  private readonly localCtl = localControls(this.streamer);
  private readonly remoteCtl = this.remote.forRoom(() => this.slug());
  /** Controls to show: this tab's stream, or the studio tab's. */
  protected readonly ctl = computed(() => (this.localActive() ? this.localCtl : this.remoteCtl));
  protected readonly canControl = computed(() => this.mine() && (this.localActive() || this.remoteCtl.live()));
  private pingTimer?: ReturnType<typeof setInterval>;
  protected readonly qualities: { value: Quality; label: string }[] = [
    { value: 'auto', label: 'Auto' },
    { value: 'high', label: 'High' },
    { value: 'medium', label: 'Medium' },
    { value: 'low', label: 'Low' },
  ];
  private hideTimer?: ReturnType<typeof setTimeout>;
  private sub?: Subscription;

  /** Every new track: make sure the element is playing (it can stay black after tracks arrive late). */
  private readonly replay = effect(() => {
    if (!this.v.trackCount()) return;
    const el = this.video().nativeElement;
    if (el.srcObject !== this.v.stream) el.srcObject = this.v.stream;
    this.play();
  });

  /** The browser refused to start the video, even muted: the visitor has to click once. */
  protected readonly playBlocked = signal(false);

  /**
   * Starts the element. `muted` is set as a property every time: the template's `muted`
   * attribute is added after the element exists, which browsers ignore, so the element would
   * otherwise be unmuted and autoplay is refused for visitors the browser does not trust yet
   * (Chrome's media engagement, Brave). A refusal while unmuted falls back to muted playback.
   */
  private play(): void {
    const el = this.video().nativeElement;
    el.muted = this.muted();
    el.play()
      .then(() => this.playBlocked.set(false))
      .catch((e: unknown) => {
        const name = (e as { name?: string })?.name ?? 'Error';
        if (name === 'AbortError') return; // a newer load or play() took over
        this.v.note(`play() refused (${name}, muted=${el.muted})`);
        if (!el.muted) {
          this.muted.set(true);
          this.play();
        } else {
          this.playBlocked.set(true);
        }
      });
  }

  protected clickToPlay(): void {
    this.setMuted(false); // runs inside the click, so unmuted playback is allowed
  }

  // ---- who is watching
  protected readonly showViewers = signal(false);
  protected readonly adding = signal<number | null>(null);
  protected readonly friendError = signal<string | null>(null);

  protected toggleViewers(): void {
    this.showViewers.update((v) => !v);
    if (this.showViewers()) void this.friends.load();
  }

  /** How the viewer list should treat this person for the signed-in user. */
  protected requestState(p: ViewerPerson): 'anonymous' | 'self' | 'friend' | 'incoming' | 'outgoing' | 'none' {
    const me = this.auth.me();
    if (me?.role !== 'user' || p.id === null) return 'anonymous';
    if (p.id === me.userId) return 'self';
    if (this.friends.isFriend(p.id)) return 'friend';
    if (this.friends.hasIncoming(p.id)) return 'incoming';
    if (this.friends.hasOutgoing(p.id)) return 'outgoing';
    return 'none';
  }

  protected async requestFriend(p: ViewerPerson): Promise<void> {
    if (p.id === null || this.adding() !== null) return;
    this.adding.set(p.id);
    this.friendError.set(null);
    try {
      await this.friends.request({ id: p.id });
    } catch (e: any) {
      this.friendError.set(e?.message ?? String(e));
    } finally {
      this.adding.set(null);
    }
  }

  protected async acceptFriend(p: ViewerPerson): Promise<void> {
    if (p.id === null || this.adding() !== null) return;
    this.adding.set(p.id);
    this.friendError.set(null);
    try {
      await this.friends.accept(p.id);
    } catch (e: any) {
      this.friendError.set(e?.message ?? String(e));
    } finally {
      this.adding.set(null);
    }
  }

  protected async declineFriend(p: ViewerPerson): Promise<void> {
    if (p.id === null || this.adding() !== null) return;
    this.adding.set(p.id);
    this.friendError.set(null);
    try {
      await this.friends.decline(p.id);
    } catch (e: any) {
      this.friendError.set(e?.message ?? String(e));
    } finally {
      this.adding.set(null);
    }
  }
  /** Anonymous visitor who has not picked a nickname yet: asked before joining. */
  protected readonly askName = signal(false);
  protected readonly nickInput = signal('');
  private pending?: { slug: string; key?: string };

  /** Anonymous visitors keep their name between visits (the one they typed, or the random one they were given). */
  private readonly rememberName = effect(() => {
    const name = this.v.myName();
    if (name && !this.api.token()) {
      try {
        localStorage.setItem(NICK_KEY, name);
      } catch {
        /* storage blocked */
      }
    }
  });

  protected submitName(anonymous: boolean): void {
    const p = this.pending;
    if (!p) return;
    const nick = anonymous ? '' : this.nickInput().trim();
    this.askName.set(false);
    this.v.start(p.slug, p.key, nick);
  }

  ngOnInit(): void {
    void this.auth.ensureLoaded();
    this.sub = combineLatest([this.route.paramMap, this.route.queryParamMap]).subscribe(([params, query]) => {
      const slug = params.get('slug') ?? '';
      const key = query.get('key') ?? undefined;
      this.slug.set(slug);
      let nick: string | null = null;
      if (!this.api.token()) {
        try {
          nick = localStorage.getItem(NICK_KEY);
        } catch {
          /* storage blocked */
        }
      }
      if (this.api.token() || nick) {
        this.askName.set(false);
        this.v.start(slug, key, nick ?? undefined);
      } else {
        this.pending = { slug, key };
        this.v.stop();
        this.askName.set(true);
      }
      void this.checkOwnership(slug, key);
    });
    this.pingTimer = setInterval(() => this.mine() && this.remote.ping(), 3000);
    queueMicrotask(() => {
      const el = this.video().nativeElement;
      this.v.registerVideo(el);
      el.srcObject = this.v.stream;
      this.play();
    });
  }

  /** Asks the server whether the signed-in visitor owns this room (anonymous visitors never do). */
  private async checkOwnership(slug: string, key?: string): Promise<void> {
    this.mine.set(false);
    if (!this.api.token()) return;
    try {
      const info = await this.api.get<{ mine: boolean }>(`/api/rooms/${encodeURIComponent(slug)}/info${key ? '?key=' + encodeURIComponent(key) : ''}`);
      this.mine.set(!!info.mine);
      if (info.mine) this.remote.ping();
    } catch {
      /* not signed in, or the room is not visible: no controls */
    }
  }

  ngOnDestroy(): void {
    clearInterval(this.pingTimer);
    clearTimeout(this.hideTimer);
    this.sub?.unsubscribe();
    this.v.registerVideo(null);
    this.v.stop();
  }

  protected unmute(): void {
    this.setMuted(false);
  }

  protected toggleMute(): void {
    this.setMuted(!this.muted());
  }

  private setMuted(m: boolean): void {
    const el = this.video().nativeElement;
    el.muted = m;
    this.muted.set(m);
    if (!m && this.volume() === 0) this.setVolume(1);
    this.play();
  }

  protected setVolume(value: number): void {
    const el = this.video().nativeElement;
    this.volume.set(value);
    el.volume = value;
    if (value > 0 && this.muted()) this.setMuted(false);
    else if (value === 0) this.setMuted(true);
  }

  protected onFullscreenChange(): void {
    this.fullscreen.set(!!document.fullscreenElement);
  }

  protected async toggleFullscreen(): Promise<void> {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await this.stage().nativeElement.requestFullscreen().catch(() => undefined);
  }

  protected poke(): void {
    this.controlsVisible.set(true);
    clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => this.controlsVisible.set(false), 3000);
  }
}
