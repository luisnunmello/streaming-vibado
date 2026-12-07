import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';
import { CHANGELOG } from '../core/changelog';
import { TPipe } from '../core/i18n.service';
import { APP_VERSION } from '../core/version';
import { Topbar } from '../shared/topbar';

/** The full history of release notes, newest first. Public: it needs no account. */
@Component({
  selector: 'app-changelog-page',
  imports: [Topbar, RouterLink, TPipe],
  template: `
    <app-topbar />
    <main class="page">
      <div class="row head">
        <h1 class="page-title">{{ 'Changelog' | t }}</h1>
        <span class="badge" [title]="'Current version' | t">v{{ version }}</span>
        <span class="spacer"></span>
        <a routerLink="/" class="btn small">{{ 'Back' | t }}</a>
      </div>
      <p class="muted intro">{{ 'Everything that changed, newest first.' | t }}</p>
      @for (r of releases; track r.version) {
        <section class="card release">
          <h2 class="ver">
            {{ 'Version {v}' | t: { v: r.version } }}
            @if (r.version === version) {
              <span class="badge good">{{ 'current' | t }}</span>
            }
          </h2>
          <ul>
            @for (e of r.entries; track e) {
              <li>{{ e | t }}</li>
            }
          </ul>
        </section>
      }
    </main>
  `,
  styles: `
    .intro {
      margin: -0.6rem 0 1rem;
    }
    .release {
      margin-bottom: 1rem;
    }
    .ver {
      display: flex;
      align-items: center;
      gap: 0.6rem;
      margin: 0 0 0.6rem;
      font-size: 1.05rem;
    }
    ul {
      margin: 0;
      padding-left: 1.2rem;
      line-height: 1.55;
    }
    li {
      margin-bottom: 0.45rem;
    }
  `,
})
export class ChangelogPage {
  protected readonly releases = CHANGELOG;
  protected readonly version = APP_VERSION;
}
