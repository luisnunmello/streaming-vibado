import { Component } from '@angular/core';
import { RouterOutlet } from '@angular/router';
import { Changelog } from './shared/changelog';
import { DialogHost } from './shared/dialog-host';
import { ToastHost } from './shared/toast-host';

@Component({
  imports: [RouterOutlet, DialogHost, ToastHost, Changelog],
  selector: 'app-root',
  template: '<router-outlet /><app-dialog-host /><app-toast-host /><app-changelog />',
})
export class App {}
