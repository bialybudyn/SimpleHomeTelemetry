import { ChangeDetectionStrategy, Component } from '@angular/core';

/**
 * Ikona z samohostowanego fontu Material Icons: <mat-icon>nazwa</mat-icon>.
 * Zamiast MatIcon z Angular Material, bo jego globalny styl (color/width/height poza warstwami CSS)
 * wygrywał z klasami Tailwinda — kolory ikon znikały, a rozmiary trzeba było wymuszać przez „!”.
 */
@Component({
  selector: 'mat-icon',
  template: '<ng-content />',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { 'aria-hidden': 'true', translate: 'no', class: 'notranslate' },
})
export class Icon {}
