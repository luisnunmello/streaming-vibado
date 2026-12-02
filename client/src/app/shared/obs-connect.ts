import { Component, OnInit, inject, input, signal } from '@angular/core';
import { ApiService } from '../core/api.service';
import { TPipe } from '../core/i18n.service';
import { absoluteUrl, copyText } from '../core/util';

/** Shows the WHIP URL and the room's stream key, and lets the owner generate or revoke it. */
@Component({
  selector: 'app-obs-connect',
  imports: [TPipe],
  template: `
    <p class="hint">{{ 'Stream into this room from OBS. Viewers watch it like any other stream.' | t }}</p>
    <ol class="steps">
      <li>{{ 'In OBS: Settings → Stream, choose the WHIP service (OBS 30 or newer).' | t }}</li>
      <li>{{ 'Paste the server URL and the stream key below.' | t }}</li>
      <li>{{ 'Click Start Streaming. Keep the browser studio closed.' | t }}</li>
    </ol>

    <div class="field">
      <span class="label">{{ 'Server URL' | t }}</span>
      <div class="row">
        <input readonly [value]="url" />
        <button type="button" class="btn small" (click)="copy(url)">{{ 'Copy' | t }}</button>
      </div>
    </div>

    @if (key()) {
      <div class="field">
        <span class="label">{{ 'Stream key' | t }} <small>{{ 'shown once' | t }}</small></span>
        <div class="row">
          <input readonly class="key" [value]="key()" />
          <button type="button" class="btn small" (click)="copy(key()!)">{{ 'Copy' | t }}</button>
        </div>
      </div>
      <p class="notice">{{ 'This key is shown only now. If you lose it, create a new one.' | t }}</p>
    } @else if (hint()) {
      <p class="muted">{{ 'A key is set, ending in {hint}.' | t: { hint: hint() ?? '' } }}</p>
    }

    @if (error()) {
      <p class="error">{{ error() }}</p>
    }

    <div class="row actions">
      <button type="button" class="btn" [disabled]="busy()" (click)="generate()">{{ (hint() ? 'Create a new key' : 'Generate stream key') | t }}</button>
      @if (hint()) {
        <button type="button" class="btn danger" [disabled]="busy()" (click)="revoke()">{{ 'Revoke key' | t }}</button>
      }
    </div>

    <p class="hint">{{ 'Stop the browser studio before starting OBS: a room has one streamer.' | t }}</p>
  `,
  styles: `
    .steps {
      margin: 0 0 0.9rem;
      padding-left: 1.2rem;
      line-height: 1.5;
    }
    .field {
      margin: 0.7rem 0;
    }
    .row {
      display: flex;
      gap: 0.5rem;
      align-items: center;
    }
    input {
      flex: 1;
      min-width: 0;
    }
    .key {
      font-family: monospace;
    }
    .actions {
      margin: 0.9rem 0 0.5rem;
    }
  `,
})
export class ObsConnect implements OnInit {
  private readonly api = inject(ApiService);
  readonly roomId = input.required<string>();
  /** The WHIP endpoint on this origin; the dev proxy and nginx both forward /whip. */
  protected readonly url = absoluteUrl('/whip');
  protected readonly key = signal<string | null>(null);
  protected readonly hint = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);

  async ngOnInit(): Promise<void> {
    try {
      const info = await this.api.get<{ hasKey: boolean; hint?: string }>(`/api/rooms/${this.roomId()}/ingest`);
      if (info.hasKey && info.hint) this.hint.set(info.hint);
    } catch {
      /* the buttons still work */
    }
  }

  protected async generate(): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      const res = await this.api.post<{ key: string; hint: string }>(`/api/rooms/${this.roomId()}/ingest`);
      this.key.set(res.key);
      this.hint.set(res.hint);
    } catch (e: any) {
      this.error.set(e?.message ?? String(e));
    } finally {
      this.busy.set(false);
    }
  }

  protected async revoke(): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      await this.api.delete(`/api/rooms/${this.roomId()}/ingest`);
      this.key.set(null);
      this.hint.set(null);
    } catch (e: any) {
      this.error.set(e?.message ?? String(e));
    } finally {
      this.busy.set(false);
    }
  }

  protected copy(text: string): void {
    void copyText(text);
  }
}
