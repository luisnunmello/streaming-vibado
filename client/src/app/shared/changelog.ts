import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { releaseFor, type Release } from '../core/changelog';
import { I18nService, TPipe } from '../core/i18n.service';
import { APP_VERSION } from '../core/version';
import { Modal } from './modal';

/** localStorage: the browser has loaded the app before (keeps the very first visit quiet). */
const VISITED_KEY = 'changelog.visited';
/** localStorage: the user chose "Don't show again". */
const DISMISSED_KEY = 'changelog.dismissed';
/** sessionStorage: already shown in this tab session, so a regular close re-shows it next session. */
const SHOWN_KEY = 'changelog.shown';

const safeGet = (store: Storage, key: string): string | null => {
  try {
    return store.getItem(key);
  } catch {
    return null;
  }
};
const safeSet = (store: Storage, key: string, value: string): void => {
  try {
    store.setItem(key, value);
  } catch {
    /* storage unavailable */
  }
};
const safeLength = (store: Storage): number => {
  try {
    return store.length;
  } catch {
    return 0;
  }
};

/**
 * Shows the release notes for the running version once per browser session. A first-ever visit does not
 * show them; a regular close makes them appear again next session; "Don't show again" stops them.
 */
@Component({
  selector: 'app-changelog',
  imports: [Modal, TPipe],
  template: `
    @if (release(); as r) {
      <app-modal [open]="open()" [title]="title()" (closed)="close()">
        <ul class="entries">
          @for (e of r.entries; track e) {
            <li>{{ e | t }}</li>
          }
        </ul>
        <div class="actions">
          <button type="button" class="btn small" (click)="seeAll()">{{ 'See all changes' | t }}</button>
          <span class="spacer"></span>
          <button type="button" class="btn" (click)="close()">{{ 'Close' | t }}</button>
          <button type="button" class="btn danger" (click)="dismiss()">{{ "Don't show again" | t }}</button>
        </div>
      </app-modal>
    }
  `,
  styles: `
    .entries {
      margin: 0 0 1rem;
      padding-left: 1.2rem;
      line-height: 1.55;
    }
    .entries li {
      margin-bottom: 0.5rem;
    }
    .actions {
      display: flex;
      gap: 0.6rem;
      justify-content: flex-end;
      flex-wrap: wrap;
    }
  `,
})
export class Changelog implements OnInit {
  private readonly i18n = inject(I18nService);
  private readonly router = inject(Router);
  protected readonly release = signal<Release | null>(null);
  protected readonly open = signal(false);
  protected readonly title = computed(() => this.i18n.t("What's new in {v}", { v: this.release()?.version ?? '' }));

  ngOnInit(): void {
    const current = releaseFor(APP_VERSION);
    if (!current) return;
    this.release.set(current);

    const dismissed = safeGet(localStorage, DISMISSED_KEY) === '1';
    const shown = safeGet(sessionStorage, SHOWN_KEY) === '1';
    // `visited` covers every load after the first. `length > 0` covers existing users the first time
    // this feature runs in their browser: they already have app state from an older version.
    const returning = safeGet(localStorage, VISITED_KEY) !== null || safeLength(localStorage) > 0;
    safeSet(localStorage, VISITED_KEY, '1');

    if (!dismissed && !shown && returning) {
      safeSet(sessionStorage, SHOWN_KEY, '1');
      this.open.set(true);
    }
  }

  protected close(): void {
    // Regular close: nothing is persisted, so the notes come back the next time the site is opened.
    this.open.set(false);
  }

  /** Opens the full history page and closes the notes for this session. */
  protected seeAll(): void {
    this.open.set(false);
    void this.router.navigateByUrl('/changelog');
  }

  protected dismiss(): void {
    safeSet(localStorage, DISMISSED_KEY, '1');
    this.open.set(false);
  }
}
