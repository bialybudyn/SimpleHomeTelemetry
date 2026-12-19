import { ChangeDetectionStrategy, Component, input, output, signal } from '@angular/core';
import { Icon } from '../../utils/icon';

/** Klawiatura PIN-u alarmu (duże przyciski na panel ścienny; działa też z klawiatury). */
@Component({
  selector: 'app-pin-pad',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon],
  host: { '(keydown)': 'key($event)' },
  template: `
    <div class="inline-flex flex-col items-center gap-2 select-none" role="group" [attr.aria-label]="label()">
      <div class="text-xs font-semibold" [class]="dark() ? 'text-rose-900' : 'text-slate-300'">{{ label() }}</div>
      <div class="flex gap-2 h-4 items-center" aria-live="polite" [attr.aria-label]="'Wpisano cyfr: ' + pin().length">
        @for (i of dots(); track $index) {
          <span class="w-3 h-3 rounded-full" [class]="i ? (dark() ? 'bg-rose-950' : 'bg-white') : (dark() ? 'bg-rose-950/25' : 'bg-slate-700')"></span>
        }
      </div>
      <div class="grid grid-cols-3 gap-2">
        @for (d of digits; track d) {
          <button type="button" (click)="add(d)" [disabled]="busy()"
            class="w-16 h-14 rounded-xl text-2xl font-bold cursor-pointer disabled:opacity-50"
            [class]="dark() ? 'bg-white/90 hover:bg-white text-rose-950' : 'bg-slate-800 hover:bg-slate-700 text-white'">{{ d }}</button>
        }
        <button type="button" (click)="back()" [disabled]="busy()" aria-label="Usuń cyfrę"
          class="w-16 h-14 rounded-xl cursor-pointer flex items-center justify-center disabled:opacity-50"
          [class]="dark() ? 'bg-white/40 text-rose-950' : 'bg-slate-900 text-slate-300'"><mat-icon>backspace</mat-icon></button>
        <button type="button" (click)="add('0')" [disabled]="busy()"
          class="w-16 h-14 rounded-xl text-2xl font-bold cursor-pointer disabled:opacity-50"
          [class]="dark() ? 'bg-white/90 hover:bg-white text-rose-950' : 'bg-slate-800 hover:bg-slate-700 text-white'">0</button>
        <button type="button" (click)="ok()" [disabled]="busy() || pin().length < 4" aria-label="Zatwierdź PIN"
          class="w-16 h-14 rounded-xl cursor-pointer flex items-center justify-center disabled:opacity-40 bg-emerald-600 hover:bg-emerald-500 text-white"><mat-icon>check</mat-icon></button>
      </div>
      @if (error(); as e) { <div class="text-xs font-semibold text-center max-w-[14rem]" [class]="dark() ? 'text-white' : 'text-rose-400'">{{ e }}</div> }
    </div>
  `,
})
export class PinPad {
  readonly label = input('PIN alarmu');
  readonly error = input<string | null>(null);
  readonly busy = input(false);
  /** Na czerwonym tle ekranu alarmu. */
  readonly dark = input(false);
  readonly submitted = output<string>();
  readonly pin = signal('');
  readonly digits = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];

  dots(): boolean[] {
    const n = this.pin().length;
    return Array.from({ length: Math.max(4, n) }, (_, i) => i < n);
  }
  add(d: string): void {
    if (this.pin().length < 8) this.pin.update((p) => p + d);
  }
  back(): void {
    this.pin.update((p) => p.slice(0, -1));
  }
  ok(): void {
    if (this.pin().length < 4) return;
    this.submitted.emit(this.pin());
    this.pin.set('');
  }
  key(e: KeyboardEvent): void {
    if (/^\d$/.test(e.key)) this.add(e.key);
    else if (e.key === 'Backspace') this.back();
    else if (e.key === 'Enter') this.ok();
    else return;
    e.preventDefault();
  }
}
