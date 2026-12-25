import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { SoundService } from './sound.service';
import { Device, type types } from 'mediasoup-client';
import { ApiService } from './api.service';
import type { Limits, ViewerPerson } from './models';
import { SignalingService } from './signaling.service';
import {
  DEFAULT_SETTINGS,
  clampSettings,
  distinctPresets,
  isPresetActive,
  loadSettings,
  saveSettings,
  type Preset,
  type StreamSettings,
  type StreamStats,
} from './stream-settings';

export type StreamerState = 'idle' | 'starting' | 'live';
type Codec = 'h264' | 'vp8' | 'vp9' | 'av1';
type Layout = 'single' | 'simulcast' | 'svc';

interface AudioMixer {
  ctx: AudioContext;
  master: GainNode;
  screenGain?: GainNode;
  screenSource?: MediaStreamAudioSourceNode;
  deviceGain?: GainNode;
  track: MediaStreamTrack;
}

export interface RoomInfo {
  slug: string;
  name: string;
  visibility: 'public' | 'private';
  ownerName: string;
}

/** Capture + publish the screen into a room the signed-in user owns. */
@Injectable({ providedIn: 'root' })
export class StreamerService {
  private readonly sound = inject(SoundService);
  private readonly sig = inject(SignalingService);
  private readonly api = inject(ApiService);

  readonly state = signal<StreamerState>('idle');
  readonly error = signal<string | null>(null);
  readonly notice = signal<string | null>(null);
  readonly viewers = signal(0);
  /** Who is watching (names come a moment after the count; capped at 200 by the server). */
  readonly viewerList = signal<{ count: number; names: string[]; people: ViewerPerson[] }>({ count: 0, names: [], people: [] });
  readonly preview = signal<MediaStream | null>(null);
  readonly stats = signal<StreamStats | null>(null);
  /** Native size of the captured surface. */
  readonly source = signal<{ width: number; height: number; fps: number } | null>(null);
  readonly hasAudio = signal(false);
  readonly room = signal<RoomInfo | null>(null);
  /** The account's limits; null for the admin. */
  readonly limits = signal<Limits | null>(null);
  readonly changingSource = signal(false);
  /** What the browser is encoding with while live. hardware: true/false when it can tell, null when it cannot. */
  readonly encoder = signal<{ name: string; hardware: boolean | null } | null>(null);
  /** Before going live: whether the browser reports hardware encoding for the chosen codec and size (null = unknown). */
  readonly hardwareSupport = signal<boolean | null>(null);
  /** The browser is encoding in software (live), or says it would (before going live): some options may not work. */
  readonly softwareEncoding = computed(() => (this.state() === 'live' ? this.encoder()?.hardware === false : this.state() === 'idle' && this.hardwareSupport() === false));
  /** The stream settings. The ones that can change live reach the running encoder as they change. */
  readonly settings = signal<StreamSettings>({ ...DEFAULT_SETTINGS });
  /** Another tab asked to change the screen. Only this tab can open the picker, so it shows a button for it. */
  readonly changeRequested = signal(false);
  readonly presetChoices = computed(() => distinctPresets(this.limits()));
  private settingsReady = false;
  private applyTimer?: ReturnType<typeof setTimeout>;
  private channel?: BroadcastChannel;

  /** Settings the running stream was last given. */
  private current?: StreamSettings;
  private rtpCapabilities?: types.RtpCapabilities;
  private device?: Device;
  private transport?: types.Transport;
  private videoProducer?: types.Producer;
  private audioProducer?: types.Producer;
  private displayStream?: MediaStream;
  private micStream?: MediaStream;
  private mixer?: AudioMixer;
  private layout: Layout = 'single';
  private activeCodec: Codec = 'h264';
  private statsTimer?: ReturnType<typeof setInterval>;
  private appliedFps = 0;
  private appliedHeight = 0;
  private nudges = 0;
  private lastNudgeAt = 0;
  private lastBytes = 0;
  private lastStatsAt = 0;
  private unsubs: Array<() => void> = [];
  /** The connection dropped while streaming and the stream is being restored. */
  private reconnecting = false;
  private resuming = false;
  /** The connection was lost, so this window is not yet the room's owner on the new one. */
  private needsRejoin = false;

  constructor() {
    // When the limits change (live, from the admin), pull the current settings inside them. If that changes
    // anything, the effect below sends it on to the running encoder.
    effect(() => {
      const limits = this.limits();
      if (!untracked(() => this.settingsReady)) return;
      untracked(() =>
        this.settings.update((cur) => {
          const next = clampSettings(cur, limits);
          return JSON.stringify(next) === JSON.stringify(cur) ? cur : next;
        }),
      );
    });
    // Remember the settings and push the live-adjustable ones to the running encoder.
    effect(() => {
      const cur = this.settings();
      if (!untracked(() => this.settingsReady)) return;
      saveSettings(cur);
      untracked(() => {
        clearTimeout(this.applyTimer);
        this.applyTimer = setTimeout(() => void this.applyLive(cur), 150);
      });
    });
    // Ask the browser whether it can encode the chosen codec and size in hardware (so the studio can warn before going live).
    effect(() => {
      const s = this.settings();
      if (!untracked(() => this.settingsReady)) return;
      untracked(() => {
        clearTimeout(this.probeTimer);
        this.probeTimer = setTimeout(() => void this.probeHardware(s), 400);
      });
    });
    this.startControlHost();
  }

  private probeTimer?: ReturnType<typeof setTimeout>;

  private async probeHardware(s: StreamSettings): Promise<void> {
    try {
      const caps = (navigator as any).mediaCapabilities;
      if (!caps?.encodingInfo) return this.hardwareSupport.set(null);
      const height = s.height > 0 ? s.height : 1080;
      const info = await caps.encodingInfo({
        type: 'webrtc',
        video: { contentType: `video/${s.codec === 'h264' ? 'H264' : s.codec.toUpperCase()}`, width: Math.round((height * 16) / 9), height, bitrate: Math.round(s.bitrateMbps * 1_000_000), framerate: s.fps },
      });
      this.hardwareSupport.set(info?.supported === false ? null : typeof info?.powerEfficient === 'boolean' ? info.powerEfficient : null);
    } catch {
      this.hardwareSupport.set(null);
    }
  }

  patch(values: Partial<StreamSettings>): void {
    this.settings.update((cur) => ({ ...cur, ...values }));
  }

  applyPreset(p: Preset): void {
    this.settings.update((cur) => clampSettings({ ...cur, ...p.values }, this.limits()));
  }

  toggleMute(): void {
    this.patch({ muted: !this.settings().muted });
  }

  // ---------------------------------------------------------------- control from other tabs

  /** Status other tabs of this site (e.g. the viewer page of the room) use to show streamer controls. */
  /** Snapshot of the state other tabs and control bars show. */
  readonly status = computed(() => ({
    t: 'status' as const,
    slug: this.room()?.slug ?? null,
    live: this.state() === 'live',
    muted: this.settings().muted,
    changing: this.changingSource(),
    requested: this.changeRequested(),
    hasAudio: this.hasAudio(),
    source: this.settings().source,
    presets: this.presetChoices().map((p) => ({ label: p.label, active: isPresetActive(p, this.settings(), this.limits()) })),
  }));

  private startControlHost(): void {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel('streamer-control');
    this.channel = channel;
    channel.onmessage = (ev) => this.onRemoteCommand(ev.data);
    effect(() => {
      const st = this.status();
      if (st.slug) channel.postMessage(st);
    });
    // A heartbeat, so other tabs notice when this one goes away.
    setInterval(() => {
      const st = untracked(this.status);
      if (st.live) channel.postMessage(st);
    }, 2000);
  }

  private onRemoteCommand(msg: { t?: string; value?: boolean; index?: number }): void {
    if (msg?.t === 'hello') {
      const st = this.status();
      if (st.slug) this.channel?.postMessage(st);
      return;
    }
    if (this.state() !== 'live') return;
    switch (msg?.t) {
      case 'mute':
        this.patch({ muted: !!msg.value });
        break;
      case 'preset': {
        const p = this.presetChoices()[msg.index ?? -1];
        if (p) this.applyPreset(p);
        break;
      }
      case 'stop':
        void this.stop();
        break;
      case 'changeSource':
        // The picker needs a click in this tab: ask for it.
        this.changeRequested.set(true);
        try {
          window.focus();
        } catch {
          /* browsers may refuse */
        }
        break;
    }
  }

  // ---------------------------------------------------------------- room connection

  /** Connects and joins the room as its owner. Rejects when the room is not yours. */
  async enter(slug: string, onSessionEnded: () => void, takeover = false): Promise<void> {
    await this.leave();
    const token = this.api.token();
    if (!token) throw new Error('Not signed in');
    this.sig.open(token);
    this.unsubs.push(
      this.sig.on<number>('viewerCount', (n) => {
        const before = this.viewers();
        this.viewers.set(n);
        if (this.state() === 'live') this.sound.play(n > before ? 'viewerJoin' : n < before ? 'viewerLeave' : 'viewerJoin');
      }),
      this.sig.on<{ count: number; names: string[]; people?: ViewerPerson[] }>('viewers', (v) =>
        this.viewerList.set({ count: v.count, names: v.names ?? [], people: v.people ?? [] }),
      ),
      // The studio was moved to another window: this one stops and lets go of the room.
      this.sig.on<{ reason?: string }>('ownerTaken', (d) => {
        this.error.set(d?.reason === 'obs' ? 'Your room is now streaming from OBS, so the studio stopped.' : 'This studio was moved to another window.');
        void this.stop(false);
      }),
      this.sig.on('sessionRevoked', () => {
        void this.stop(false);
        onSessionEnded();
      }),
      this.sig.on<{ reason: string }>('streamEnded', ({ reason }) => {
        this.notice.set(reason);
        void this.stop(false);
      }),
      // The admin changed this account's limits (or its preset): the studio follows at once.
      this.sig.on<{ limits: Limits }>('limits', ({ limits }) => {
        this.limits.set(limits);
        this.flash('Your limits were updated by the administrator.');
      }),
      this.sig.on<{ kind: string; message: string }>('limitsEnforced', ({ kind, message }) => {
        if (kind === 'audio') {
          this.audioProducer?.close();
          this.audioProducer = undefined;
          this.hasAudio.set(false);
        }
        this.flash(message);
      }),
      this.sig.on<string>('disconnect', (reason) => {
        // The server hung up on purpose (not a lost connection): nothing to come back to.
        if (reason === 'io server disconnect') {
          if (this.state() === 'idle') return;
          this.error.set('Lost connection to the server. The stream was stopped.');
          void this.stop(false);
          return;
        }
        // A new connection is not the room's owner yet, even while idle: it has to join the room again,
        // or starting a stream afterwards fails with "Not authorized".
        this.needsRejoin = true;
        if (this.state() === 'idle') return;
        // Keep the capture running; the socket reconnects by itself and the stream is published again.
        this.dropPublishing();
        this.reconnecting = true;
        this.notice.set('Lost connection to the server. Reconnecting…');
      }),
      this.sig.on('connect', () => {
        if (this.needsRejoin) void this.resume(slug);
      }),
    );
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error('Could not connect to the server'));
      }, 10_000);
      const off = this.sig.on('connect', () => {
        clearTimeout(timer);
        off();
        resolve();
      });
    });
    const res = await this.sig.request<{ role: string; room: RoomInfo; limits: Limits | null; rtpCapabilities: types.RtpCapabilities }>('joinRoom', { slug, takeover });
    if (res.role !== 'owner') throw new Error('This is not your room');
    this.room.set(res.room);
    this.limits.set(res.limits ?? null);
    this.settings.set(clampSettings(loadSettings({ adaptive: !!res.limits, codec: res.limits ? 'vp8' : 'h264' }), res.limits ?? null));
    this.settingsReady = true;
    this.rtpCapabilities = res.rtpCapabilities;
  }

  /** Closes the send side locally (the server is gone or unreachable) while the screen capture keeps running. */
  private dropPublishing(): void {
    this.videoProducer?.close();
    this.audioProducer?.close();
    this.transport?.close();
    this.videoProducer = this.audioProducer = this.transport = undefined;
    this.stats.set(null);
  }

  /** After a lost connection: join the room again (and publish the same capture if it was live), retrying until it works. */
  private async resume(slug: string): Promise<void> {
    if (this.resuming) return;
    this.resuming = true;
    try {
      while (this.needsRejoin && this.sig.connected()) {
        try {
          const res = await this.sig.request<{ role: string; room: RoomInfo; limits: Limits | null; rtpCapabilities: types.RtpCapabilities }>('joinRoom', { slug, takeover: true });
          if (res.role !== 'owner') throw new Error('This is not your room');
          this.room.set(res.room);
          this.limits.set(res.limits ?? null);
          this.rtpCapabilities = res.rtpCapabilities;
          if (this.reconnecting && this.state() !== 'idle') {
            await this.publish(this.current!);
            this.notice.set('Back online. The stream was restored.');
            setTimeout(() => this.notice() === 'Back online. The stream was restored.' && this.notice.set(null), 6000);
          } else if (this.state() === 'idle') {
            this.notice.set(null);
          }
          this.reconnecting = false;
          this.needsRejoin = false;
          return;
        } catch (e: any) {
          if (/not found|not your room/i.test(e?.message ?? '')) {
            this.reconnecting = false;
            this.needsRejoin = false;
            this.error.set('The room is gone, so the stream was stopped.');
            await this.stop(false);
            return;
          }
          this.dropPublishing();
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
    } finally {
      this.resuming = false;
    }
  }

  /** A message that goes away by itself. */
  private flash(message: string): void {
    this.notice.set(message);
    setTimeout(() => this.notice() === message && this.notice.set(null), 10_000);
  }

  async leave(): Promise<void> {
    await this.stop();
    this.needsRejoin = false;
    this.unsubs.forEach((u) => u());
    this.unsubs = [];
    this.sig.close();
    this.settingsReady = false;
    this.changeRequested.set(false);
    this.viewers.set(0);
    this.viewerList.set({ count: 0, names: [], people: [] });
    this.room.set(null);
    this.limits.set(null);
    this.error.set(null);
    this.notice.set(null);
  }

  // ---------------------------------------------------------------- start / stop

  async start(requested: StreamSettings): Promise<void> {
    if (this.state() !== 'idle' || !this.room()) return;
    const s = clampSettings(requested, this.limits());
    this.current = s;
    this.error.set(null);
    this.notice.set(null);
    const canCapture = s.source === 'camera' ? !!navigator.mediaDevices?.getUserMedia : !!navigator.mediaDevices?.getDisplayMedia;
    if (!canCapture) {
      this.error.set(
        s.source === 'camera'
          ? 'Camera access is not available. Use HTTPS (or localhost) and a browser with camera support.'
          : 'Screen capture is not available. Use HTTPS (or localhost) and a desktop Chromium-based browser.',
      );
      return;
    }
    // The server was restarted (or the connection dropped) and the room is still being joined again.
    for (let waited = 0; this.needsRejoin && waited < 15_000; waited += 250) await new Promise((r) => setTimeout(r, 250));
    if (this.needsRejoin) {
      this.error.set('Reconnecting to the server. Try again in a moment.');
      return;
    }
    this.state.set('starting');
    try {
      await this.capture(s);
      await this.publish(s);
      this.state.set('live');
      this.sound.play('streamStart');
      this.startStats();
    } catch (e: any) {
      if (e?.name === 'NotAllowedError') this.error.set(s.source === 'camera' ? 'Camera access was cancelled.' : 'Screen sharing was cancelled.');
      else if (s.source === 'camera' && e?.name === 'NotFoundError') this.error.set('No camera was found. Connect one and try again.');
      else if (s.source === 'camera' && e?.name === 'NotReadableError') this.error.set('The camera is being used by another application.');
      else this.error.set(e?.message ?? String(e));
      await this.stop(false);
    }
  }

  async stop(notifyServer = true): Promise<void> {
    const wasLive = this.state() === 'live';
    this.reconnecting = false;
    clearInterval(this.statsTimer);
    this.statsTimer = undefined;
    const producerIds = [this.videoProducer?.id, this.audioProducer?.id].filter((x): x is string => !!x);
    const transportId = this.transport?.id;
    this.videoProducer?.close();
    this.audioProducer?.close();
    this.transport?.close();
    this.videoProducer = this.audioProducer = this.transport = undefined;
    if (notifyServer && this.sig.connected() && transportId) {
      try {
        for (const producerId of producerIds) await this.sig.request('closeProducer', { producerId });
        await this.sig.request('closeTransport', { transportId });
      } catch {
        /* the server cleans up on disconnect anyway */
      }
    }
    this.displayStream?.getTracks().forEach((t) => {
      t.onended = null;
      t.stop();
    });
    this.micStream?.getTracks().forEach((t) => t.stop());
    this.mixer?.track.stop();
    void this.mixer?.ctx.close().catch(() => undefined);
    this.displayStream = this.micStream = this.mixer = undefined;
    this.changingSource.set(false);
    this.preview.set(null);
    this.stats.set(null);
    this.encoder.set(null);
    this.source.set(null);
    this.hasAudio.set(false);
    this.changeRequested.set(false);
    this.state.set('idle');
    if (wasLive) this.sound.play('streamStop');
  }

  // ---------------------------------------------------------------- capture

  /** Capture already at the chosen output height (never upscaled): feeding the encoder a 4K picture made Chrome start at a quarter size. */
  private captureConstraints(fps: number, height: number): MediaTrackConstraints {
    // Ask the capture for more than the target: Chrome's capture frame limiter drops frames so the result
    // lands at about 80% of an exact limit (60 became 48). The encoder's maxFramerate does the real limiting.
    return { frameRate: { ideal: Math.min(144, Math.round(fps * 1.5)), max: 144 }, width: { max: 3840 }, height: { max: height > 0 ? Math.min(height, 2160) : 2160 } };
  }

  private async capture(s: StreamSettings): Promise<void> {
    this.appliedFps = s.fps;
    this.appliedHeight = s.height;

    if (s.source === 'camera') {
      // A webcam, or the camera of the phone running this page.
      const camera = await navigator.mediaDevices.getUserMedia(this.cameraOptions(s));
      this.displayStream = camera;
      const video = camera.getVideoTracks()[0];
      video.contentHint = this.hintFor(s);
      video.onended = () => void this.stop();
      this.updateSource(video);

      // The microphone picked in the "Extra input" list (empty = the default one), kept apart from the camera.
      if (s.audioMode !== 'none') {
        try {
          this.micStream = await navigator.mediaDevices.getUserMedia({ audio: this.audioConstraints(s.audioDeviceId) });
        } catch {
          this.notice.set('The camera is on, but no microphone could be used. Choose a microphone or allow microphone access.');
        }
      }
      const mic = this.micStream?.getAudioTracks()[0];
      if (mic) this.mixer = this.createMixer(undefined, mic, s);
      this.preview.set(new MediaStream([video]));
      return;
    }

    const wantScreenAudio = s.audioMode !== 'none';
    const display = await navigator.mediaDevices.getDisplayMedia(this.displayOptions(s));
    this.displayStream = display;

    const video = display.getVideoTracks()[0];
    video.contentHint = this.hintFor(s);
    video.onended = () => void this.stop();
    this.updateSource(video);

    if (wantScreenAudio && display.getAudioTracks().length === 0) {
      this.notice.set('No screen audio was captured. In the picker, tick "Share system audio" (screen) or "Share tab audio" (tab).');
    }

    const screenAudio = display.getAudioTracks()[0];
    if (screenAudio || s.audioDeviceId) {
      let deviceAudio: MediaStreamTrack | undefined;
      if (s.audioDeviceId) {
        this.micStream = await navigator.mediaDevices.getUserMedia({ audio: this.audioConstraints(s.audioDeviceId) });
        deviceAudio = this.micStream.getAudioTracks()[0];
      }
      this.mixer = this.createMixer(screenAudio, deviceAudio, s);
    }
    this.preview.set(new MediaStream([video]));
  }

  /** Constraints for the microphone (the "extra input", or the camera's audio). */
  private audioConstraints(deviceId: string): MediaTrackConstraints {
    return { ...(deviceId ? { deviceId: { exact: deviceId } } : {}), echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 };
  }

  /** `getUserMedia` constraints for the camera source: the chosen device, or the rear camera by default. */
  private cameraOptions(s: StreamSettings): MediaStreamConstraints {
    const video: MediaTrackConstraints = { ...this.captureConstraints(s.fps, s.height) };
    if (s.videoDeviceId) video.deviceId = { exact: s.videoDeviceId };
    else video.facingMode = { ideal: 'environment' };
    return { video, audio: false };
  }

  /** Chromium-only options (ignored elsewhere), hence the loose typing. */
  private displayOptions(s: StreamSettings): any {
    const wantScreenAudio = s.audioMode !== 'none';
    return {
      video: { cursor: 'always', ...this.captureConstraints(s.fps, s.height) },
      audio: wantScreenAudio ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 } : false,
      systemAudio: wantScreenAudio ? 'include' : 'exclude',
      windowAudio: s.audioMode === 'window' ? 'window' : 'system',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
      monitorTypeSurfaces: 'include',
    };
  }

  /**
   * Switch to another screen, window or tab without stopping the stream: viewers keep watching,
   * the same connection and encoder are reused, only the picture (and screen audio) changes.
   */
  async changeSource(): Promise<void> {
    if (this.state() !== 'live' || !this.videoProducer || this.changingSource()) return;
    const s = this.current;
    if (!s) return;
    this.changingSource.set(true);
    this.changeRequested.set(false);
    this.error.set(null);
    this.notice.set(null);
    try {
      let stream: MediaStream;
      if (s.source === 'camera') {
        // Switch to the next camera; the microphone is a separate stream, so audio is left alone.
        const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
        if (cams.length < 2) {
          this.notice.set('No other camera was found.');
          return;
        }
        const cur = cams.findIndex((d) => d.deviceId === s.videoDeviceId);
        const next = cams[(cur + 1 + cams.length) % cams.length];
        stream = await navigator.mediaDevices.getUserMedia(this.cameraOptions({ ...s, videoDeviceId: next.deviceId }));
        this.current = { ...s, videoDeviceId: next.deviceId };
        this.patch({ videoDeviceId: next.deviceId });
      } else {
        try {
          stream = await navigator.mediaDevices.getDisplayMedia(this.displayOptions(s));
        } catch (e: any) {
          if (e?.name === 'NotAllowedError') return; // picker cancelled: keep the current source
          throw e;
        }
      }
      const video = stream.getVideoTracks()[0];
      video.contentHint = this.hintFor(s);
      await this.videoProducer.replaceTrack({ track: video });
      video.onended = () => void this.stop();

      // screen audio follows the new screen (the camera's microphone is a separate stream)
      if (s.source === 'screen') {
        const newAudio = stream.getAudioTracks()[0];
        const m = this.mixer;
        if (m && s.audioMode !== 'none') {
          m.screenSource?.disconnect();
          m.screenSource = undefined;
          if (newAudio) {
            if (!m.screenGain) {
              m.screenGain = m.ctx.createGain();
              m.screenGain.connect(m.master);
            }
            m.screenGain.gain.value = s.screenAudioGain;
            m.screenSource = m.ctx.createMediaStreamSource(new MediaStream([newAudio]));
            m.screenSource.connect(m.screenGain);
          } else {
            this.notice.set('The new source has no audio. Tick "Share system audio" or "Share tab audio" in the picker to include it.');
          }
        }
      }

      const old = this.displayStream;
      this.displayStream = stream;
      old?.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
      this.preview.set(new MediaStream([video]));
      this.updateSource(video);
      // the new surface may have a different size: refit the output to the chosen resolution
      await this.applyLive(this.current ?? s);
      this.nudges = 0;
      this.lastNudgeAt = performance.now();
    } catch (e: any) {
      this.error.set(e?.message ?? 'Could not change the source');
    } finally {
      this.changingSource.set(false);
    }
  }

  private hintFor(s: StreamSettings): string {
    return s.priority === 'motion' ? 'motion' : s.priority === 'detail' ? 'detail' : '';
  }

  private createMixer(screen: MediaStreamTrack | undefined, device: MediaStreamTrack | undefined, s: StreamSettings): AudioMixer {
    const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    const master = ctx.createGain();
    master.gain.value = s.muted ? 0 : 1;
    const dest = ctx.createMediaStreamDestination();
    master.connect(dest);
    const connect = (track: MediaStreamTrack | undefined, gain: number) => {
      if (!track) return undefined;
      const g = ctx.createGain();
      g.gain.value = gain;
      const source = ctx.createMediaStreamSource(new MediaStream([track]));
      source.connect(g).connect(master);
      return { gain: g, source };
    };
    const screen_ = connect(screen, s.screenAudioGain);
    const device_ = connect(device, s.deviceGain);
    return { ctx, master, screenGain: screen_?.gain, screenSource: screen_?.source, deviceGain: device_?.gain, track: dest.stream.getAudioTracks()[0] };
  }

  private updateSource(track: MediaStreamTrack) {
    const st = track.getSettings();
    this.source.set({ width: st.width ?? 0, height: st.height ?? 0, fps: Math.round(st.frameRate ?? 0) });
  }

  // ---------------------------------------------------------------- publish

  private async publish(s: StreamSettings): Promise<void> {
    this.device = new Device();
    await this.device.load({ routerRtpCapabilities: this.rtpCapabilities! });

    const params = await this.sig.request<any>('createTransport', { direction: 'send' });
    const transport = this.device.createSendTransport({
      id: params.id,
      iceParameters: params.iceParameters,
      iceCandidates: params.iceCandidates,
      dtlsParameters: params.dtlsParameters,
    });
    this.transport = transport;
    transport.on('connect', ({ dtlsParameters }, ok, fail) => {
      this.sig.request('connectTransport', { transportId: transport.id, dtlsParameters }).then(ok, fail);
    });
    transport.on('produce', ({ kind, rtpParameters, appData }, ok, fail) => {
      this.sig
        .request<{ id: string }>('produce', { transportId: transport.id, kind, rtpParameters, appData })
        .then(({ id }) => ok({ id }), fail);
    });
    transport.on('connectionstatechange', (state) => {
      if (state === 'failed' && this.state() !== 'idle' && !this.reconnecting && transport === this.transport) {
        this.error.set('The connection to the server failed (check that the WebRTC port is reachable).');
        void this.stop();
      }
    });

    const video = this.displayStream!.getVideoTracks()[0];
    const codec = this.pickCodec(s);
    this.activeCodec = codec.mimeType.split('/')[1].toLowerCase() as Codec;
    this.layout = !s.adaptive ? 'single' : this.activeCodec === 'vp9' || this.activeCodec === 'av1' ? 'svc' : 'simulcast';
    const maxBitrate = Math.round(s.bitrateMbps * 1_000_000);
    this.videoProducer = await transport.produce({
      track: video,
      // Closing a producer must not stop the capture: after a reconnect the same track is published again.
      stopTracks: false,
      codec,
      encodings: this.encodings(s),
      codecOptions: {
        // Start near the target instead of ramping up from a few hundred kbps.
        videoGoogleStartBitrate: Math.round((maxBitrate * 0.6) / 1000),
        videoGoogleMinBitrate: Math.round((maxBitrate * 0.25) / 1000),
        videoGoogleMaxBitrate: Math.round(maxBitrate / 1000),
      },
      appData: { source: s.source },
    });

    if (this.mixer) {
      this.audioProducer = await transport.produce({
        track: this.mixer.track,
        stopTracks: false,
        codecOptions: { opusStereo: true, opusFec: true, opusDtx: false, opusMaxPlaybackRate: 48000, opusMaxAverageBitrate: 128000, opusPtime: 20 },
        encodings: [{ maxBitrate: 128_000, priority: 'high' }],
        appData: { source: 'audio' },
      });
      this.hasAudio.set(true);
    }
  }

  private pickCodec(s: StreamSettings): types.RtpCodecCapability {
    const all = this.device!.rtpCapabilities.codecs ?? [];
    const matches = all.filter((c) => c.mimeType.toLowerCase() === `video/${s.codec}`);
    if (matches.length === 0) {
      const fallback = all.find((c) => c.kind === 'video' && /video\/(vp8|h264)/i.test(c.mimeType));
      if (!fallback) throw new Error(`Your browser cannot encode ${s.codec.toUpperCase()}.`);
      this.notice.set(`${s.codec.toUpperCase()} is not available in this browser; using ${fallback.mimeType.split('/')[1]}.`);
      return fallback;
    }
    if (s.codec === 'h264') {
      // Prefer Constrained Baseline (42e0..): every browser decodes it, Firefox decodes nothing higher.
      // A High/Main stream would be refused for those viewers, since the server does not transcode.
      const rank = (c: types.RtpCodecCapability) => {
        const p = String(c.parameters?.['profile-level-id'] ?? '').toLowerCase();
        return p.startsWith('42e') ? 3 : p.startsWith('42') ? 2 : 1;
      };
      return [...matches].sort((a, b) => rank(b) - rank(a))[0];
    }
    return matches[0];
  }

  private scaleFor(s: StreamSettings): number {
    const native = this.source()?.height ?? 0;
    if (!s.height || !native) return 1;
    return Math.max(1, native / s.height);
  }

  /**
   * One encoding normally. With "adaptive quality" there are three levels (about 100%, 40% and 15% of
   * the bitrate, at full, 1/2 and 1/4 size) so the server can pick a lower one for a viewer or when it is busy.
   */
  private encodings(s: StreamSettings): RTCRtpEncodingParameters[] {
    const maxBitrate = Math.round(s.bitrateMbps * 1_000_000);
    const scale = this.scaleFor(s);
    const common = { maxFramerate: s.fps };
    if (this.layout === 'simulcast') {
      // Chrome rejects `priority`/`networkPriority` when there is more than one encoding.
      return [
        { rid: 'r0', ...common, maxBitrate: Math.round(maxBitrate * 0.15), scaleResolutionDownBy: scale * 4 },
        { rid: 'r1', ...common, maxBitrate: Math.round(maxBitrate * 0.4), scaleResolutionDownBy: scale * 2 },
        { rid: 'r2', ...common, maxBitrate, scaleResolutionDownBy: scale },
      ];
    }
    const single: RTCRtpEncodingParameters & { scalabilityMode?: string } = {
      ...common,
      maxBitrate,
      scaleResolutionDownBy: scale,
      priority: 'high',
      networkPriority: 'high',
    };
    if (this.layout === 'svc') single.scalabilityMode = 'L3T3';
    return [single];
  }

  // ---------------------------------------------------------------- live adjustments

  async applyLive(requested: StreamSettings): Promise<void> {
    if (this.state() !== 'live') return;
    const s = clampSettings(requested, this.limits());
    this.current = s;
    const video = this.displayStream?.getVideoTracks()[0];
    if (video) {
      video.contentHint = this.hintFor(s);
      if (s.fps !== this.appliedFps || s.height !== this.appliedHeight) {
        this.appliedHeight = s.height;
        this.appliedFps = s.fps;
        // applyConstraints replaces the whole set, so the size caps must be sent again,
        // and we must wait for it before reading the (possibly changed) source size.
        try {
          await video.applyConstraints(this.captureConstraints(s.fps, s.height));
        } catch (e) {
          // Not applied: forget it so the next change tries again, and tell the streamer.
          console.warn('Could not change the capture frame rate / size', e);
          this.appliedFps = this.appliedHeight = 0;
          this.notice.set('The browser refused the new frame rate or resolution for this capture; it keeps the previous one.');
        }
      }
      this.updateSource(video);
    }
    // Update every layer through the sender: the library helper would give all layers the same values.
    try {
      const sender = this.videoProducer?.rtpSender;
      if (sender) {
        const params = sender.getParameters();
        const desired = this.encodings(s);
        params.encodings.forEach((e, i) => {
          const d = desired[i];
          if (!d) return;
          e.maxBitrate = d.maxBitrate;
          e.maxFramerate = d.maxFramerate;
          e.scaleResolutionDownBy = d.scaleResolutionDownBy;
        });
        await sender.setParameters(params);
      }
    } catch (e) {
      console.warn('Could not update encoder parameters', e);
    }
    const m = this.mixer;
    if (m) {
      const t = m.ctx.currentTime;
      m.master.gain.setTargetAtTime(s.muted ? 0 : 1, t, 0.02);
      m.screenGain?.gain.setTargetAtTime(s.screenAudioGain, t, 0.02);
      m.deviceGain?.gain.setTargetAtTime(s.deviceGain, t, 0.02);
    }
  }

  // ---------------------------------------------------------------- stats

  private startStats() {
    this.nudges = 0;
    this.startedAt = performance.now();
    this.lastNudgeAt = this.startedAt - 1500; // first check shortly after the first stats
    this.lastBytes = 0;
    this.lastStatsAt = 0;
    this.statsTimer = setInterval(() => void this.collectStats(), 1000);
  }

  private async collectStats() {
    const producer = this.videoProducer;
    if (!producer || !this.transport) return;
    // The capture size reported at the start can be provisional (the scale factor was computed from it).
    // When it settles on another value, rebuild the encoder parameters from the real size.
    const track = this.displayStream?.getVideoTracks()[0];
    const real = track?.getSettings();
    const known = this.source();
    if (real?.height && known && (real.height !== known.height || real.width !== known.width) && this.current) {
      this.updateSource(track!);
      await this.applyLive(this.current);
    }
    try {
      const [report, transportReport] = await Promise.all([producer.getStats(), this.transport.getStats()]);
      const outs: any[] = [];
      let remote: any;
      report.forEach((r: any) => {
        if (r.type === 'outbound-rtp' && r.kind === 'video') outs.push(r);
        if (r.type === 'remote-inbound-rtp' && r.kind === 'video') remote = r;
      });
      let available: number | null = null;
      transportReport.forEach((r: any) => {
        if (r.type === 'candidate-pair' && r.nominated && r.availableOutgoingBitrate) available = r.availableOutgoingBitrate / 1000;
      });
      if (outs.length === 0) return;
      // With several quality levels the biggest one describes the output; bytes are summed over all.
      const top = outs.reduce((a, b) => ((b.frameWidth ?? 0) > (a.frameWidth ?? 0) ? b : a));
      const bytes = outs.reduce((sum, o) => sum + (o.bytesSent ?? 0), 0);
      const now = performance.now();
      const bitrateKbps = this.lastStatsAt ? ((bytes - this.lastBytes) * 8) / (now - this.lastStatsAt) : 0;
      this.lastBytes = bytes;
      this.lastStatsAt = now;
      this.encoder.set({ name: String(top.encoderImplementation ?? ''), hardware: classifyEncoder(top.encoderImplementation, top.powerEfficientEncoder) });
      const reason = top.qualityLimitationReason as string | undefined;
      this.stats.set({
        bitrateKbps: Math.max(0, Math.round(bitrateKbps)),
        fps: Math.round(top.framesPerSecond ?? 0),
        width: top.frameWidth ?? 0,
        height: top.frameHeight ?? 0,
        limitation: reason === 'cpu' ? 'cpu' : reason === 'bandwidth' ? 'bandwidth' : reason && reason !== 'none' ? 'other' : 'none',
        encodeMs: top.framesEncoded ? Math.round((top.totalEncodeTime / top.framesEncoded) * 1000 * 10) / 10 : 0,
        rttMs: remote?.roundTripTime != null ? Math.round(remote.roundTripTime * 1000) : null,
        lossPct: remote?.fractionLost != null ? Math.round(remote.fractionLost * 1000) / 10 : 0,
        availableKbps: available != null ? Math.round(available) : null,
        layers: outs.length,
      });
      this.restoreResolutionIfStuck(top.frameHeight ?? 0, reason);
    } catch {
      /* transport closing */
    }
  }

  /** Resolution the top quality level should have: the source size divided by the scale we asked for. */
  private expectedHeight(): number {
    const s = this.current;
    const native = this.source()?.height ?? 0;
    return s && native ? Math.round(native / this.scaleFor(s)) : 0;
  }

  /**
   * Chrome starts encoding small while its bandwidth estimate is still ramping up, and does not always
   * come back to the requested size by itself (it only does after the encoder parameters are written again,
   * e.g. when the bitrate is changed). If the picture stays well below what was asked for and the CPU is not
   * the reason, write the parameters again, a few times at most.
   */
  private startedAt = 0;
  private restoreResolutionIfStuck(actualHeight: number, limitReason: string | undefined): void {
    const expected = this.expectedHeight();
    const now = performance.now();
    if (!expected || !actualHeight || this.nudges >= 10 || now - this.lastNudgeAt < 2000) return;
    // right after start Chrome may report 'cpu' while it is only ramping up, so only trust it later
    const early = now - this.startedAt < 15000;
    if (actualHeight >= expected * 0.85 || (limitReason === 'cpu' && !early)) return;
    this.nudges++;
    this.lastNudgeAt = now;
    void this.nudgeEncoder();
  }

  private async nudgeEncoder(): Promise<void> {
    const sender = this.videoProducer?.rtpSender;
    const s = this.current;
    if (!sender || !s) return;
    try {
      const desired = this.encodings(s);
      const write = async (bitrateFactor: number) => {
        const params = sender.getParameters();
        params.encodings.forEach((e, i) => {
          const d = desired[i];
          if (!d) return;
          e.maxBitrate = Math.round((d.maxBitrate ?? 0) * bitrateFactor);
          e.maxFramerate = d.maxFramerate;
          e.scaleResolutionDownBy = d.scaleResolutionDownBy;
        });
        await sender.setParameters(params);
      };
      // An identical write can be ignored, so go slightly lower first and then to the real value.
      await write(0.9);
      await new Promise((r) => setTimeout(r, 600)); // let the encoder act on the lower value first
      await write(1);
    } catch (e) {
      console.warn('Could not refresh the encoder', e);
    }
  }

  // ---------------------------------------------------------------- input devices

  async listAudioInputs(requestPermission: boolean): Promise<MediaDeviceInfo[]> {
    if (requestPermission) {
      try {
        // Labels are only exposed after the user granted microphone permission once.
        const tmp = await navigator.mediaDevices.getUserMedia({ audio: true });
        tmp.getTracks().forEach((t) => t.stop());
      } catch {
        /* denied: we still list what we can */
      }
    }
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications');
  }

  async listVideoInputs(requestPermission: boolean): Promise<MediaDeviceInfo[]> {
    if (requestPermission) {
      try {
        // Labels are only exposed after the user granted camera permission once.
        const tmp = await navigator.mediaDevices.getUserMedia({ video: true });
        tmp.getTracks().forEach((t) => t.stop());
      } catch {
        /* denied: we still list what we can */
      }
    }
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'videoinput');
  }
}

/**
 * Whether the encoder a stream is using is hardware. Chrome reports `powerEfficientEncoder`; otherwise the encoder's name tells
 * (libvpx, OpenH264, libaom are software; MediaFoundation, VideoToolbox, VAAPI, NVENC and the like are hardware).
 */
function classifyEncoder(name: unknown, powerEfficient: unknown): boolean | null {
  if (typeof powerEfficient === 'boolean') return powerEfficient;
  const n = String(name ?? '');
  if (/libvpx|openh264|libaom|svt|software/i.test(n)) return false;
  if (/mediafoundation|videotoolbox|vaapi|nvenc|nvidia|amf|qsv|mft|hardware|externalencoder/i.test(n)) return true;
  return null;
}
