import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { AuthService } from '../core/auth.service';
import { TPipe } from '../core/i18n.service';
import { Topbar } from '../shared/topbar';

/** Creates an account without an access code. It can watch and make friends right away; streaming needs a code. */
@Component({
  selector: 'app-register',
  imports: [FormsModule, RouterLink, Topbar, TPipe],
  template: `
    <app-topbar />
    <main class="center">
      <form class="card box" (ngSubmit)="submit()">
        <h1>{{ 'Create account' | t }}</h1>
        <p class="muted">{{ 'You can watch streams and make friends right away. To stream, you will need to redeem an access code.' | t }}</p>
        <div class="field">
          <label for="name">{{ 'Name' | t }}</label>
          <input id="name" type="text" name="name" [(ngModel)]="name" autocomplete="username" autofocus required maxlength="24" />
        </div>
        <div class="field">
          <label for="pw">{{ 'Password' | t }}</label>
          <input id="pw" type="password" name="pw" [(ngModel)]="password" autocomplete="new-password" required />
        </div>
        <div class="field">
          <label for="pw2">{{ 'Repeat password' | t }}</label>
          <input id="pw2" type="password" name="pw2" [(ngModel)]="password2" autocomplete="new-password" required />
        </div>
        <label class="check remember"><input type="checkbox" name="remember" [(ngModel)]="remember" /> {{ 'Remember me (stay signed in for 30 days)' | t }}</label>
        <button class="btn primary wide" type="submit" [class.busy]="busy()" [disabled]="busy() || !name || !password || !password2">{{ 'Create account' | t }}</button>
        @if (error()) {
          <p class="error">{{ error() | t }}</p>
        }
        <p class="alt">{{ 'Already have an account?' | t }} <a routerLink="/login">{{ 'Sign in' | t }}</a></p>
        <p class="alt">{{ 'Have an invite key?' | t }} <a routerLink="/activate">{{ 'Activate your account' | t }}</a></p>
      </form>
    </main>
  `,
  styles: `
    .center {
      min-height: calc(100dvh - 60px);
      display: grid;
      place-items: center;
      padding: 1rem;
    }
    .box {
      width: min(400px, 100%);
      h1 {
        margin: 0 0 0.3rem;
        font-size: 1.4rem;
      }
      .muted {
        margin: 0 0 1.2rem;
        font-size: 0.92rem;
      }
    }
    .wide {
      width: 100%;
    }
    .remember {
      margin: 0.2rem 0 1.1rem;
    }
    .alt {
      margin: 1rem 0 0;
      font-size: 0.88rem;
      text-align: center;
      color: var(--muted);
    }
  `,
})
export class Register {
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  protected name = '';
  protected password = '';
  protected password2 = '';
  protected remember = false;
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);

  protected async submit(): Promise<void> {
    if (this.password !== this.password2) {
      this.error.set('The passwords do not match.');
      return;
    }
    this.busy.set(true);
    this.error.set(null);
    try {
      await this.auth.register(this.name.trim(), this.password, this.remember);
      await this.router.navigateByUrl('/dashboard/rooms');
    } catch (e: any) {
      this.error.set(e.message);
    } finally {
      this.busy.set(false);
    }
  }
}
