import { ChangeDetectionStrategy, Component, effect, HostListener, inject, signal } from '@angular/core';
import { Icon } from '../../utils/icon';
import { ConfirmDialog } from '../../services/confirm-dialog';

/** Wspólne okienko potwierdzenia — umieszczone raz w app.html. */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-confirm-dialog',
  imports: [Icon],
  template: `
    @if (dialog.current(); as c) {
      <div class="fixed inset-0 z-[60] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4" (click)="dialog.answer(false)">
        <div
          role="alertdialog"
          aria-modal="true"
          [attr.aria-label]="c.title"
          class="w-full max-w-md rounded-2xl bg-slate-900 border shadow-2xl p-6 space-y-4"
          [class.border-rose-800]="c.danger"
          [class.border-slate-700]="!c.danger"
          (click)="$event.stopPropagation()"
        >
          <div class="flex items-start gap-3">
            <div class="w-11 h-11 rounded-xl flex items-center justify-center shrink-0"
              [class.bg-rose-950]="c.danger" [class.text-rose-400]="c.danger"
              [class.bg-slate-800]="!c.danger" [class.text-cyan-300]="!c.danger">
              <mat-icon>{{ c.icon || (c.danger ? 'power_settings_new' : 'help') }}</mat-icon>
            </div>
            <div class="min-w-0">
              <h3 class="text-base font-bold text-white">{{ c.title }}</h3>
              @if (c.message) {
                <p class="text-sm text-slate-400 mt-1 whitespace-pre-line">{{ c.message }}</p>
              }
            </div>
          </div>
          <!-- Drugie potwierdzenie: przyciski zamienione miejscami, potwierdzenie aktywne po chwili -->
          <div class="flex gap-2 pt-1" [class.justify-end]="!c.armDelayMs" [class.justify-between]="!!c.armDelayMs" [class.flex-row-reverse]="!!c.armDelayMs">
            <button type="button" (click)="dialog.answer(false)" class="px-4 py-2 rounded-xl text-sm font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer">
              {{ c.cancelLabel || 'Anuluj' }}
            </button>
            <button type="button" (click)="armed() && dialog.answer(true)" [disabled]="!armed()" class="px-4 py-2 rounded-xl text-sm font-bold text-white cursor-pointer disabled:opacity-40 disabled:cursor-wait"
              [class.bg-rose-600]="c.danger" [class.hover:bg-rose-500]="c.danger"
              [class.bg-cyan-600]="!c.danger" [class.hover:bg-cyan-500]="!c.danger">
              {{ c.confirmLabel || 'Potwierdź' }}
            </button>
          </div>
        </div>
      </div>
    }
  `,
})
export class ConfirmDialogHost {
  readonly dialog = inject(ConfirmDialog);
  /** Czy przycisk potwierdzenia już działa (armDelayMs). */
  readonly armed = signal(true);
  private armTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    effect(() => {
      const c = this.dialog.current();
      if (this.armTimer) clearTimeout(this.armTimer);
      const delay = c?.armDelayMs ?? 0;
      this.armed.set(delay <= 0);
      if (delay > 0) this.armTimer = setTimeout(() => this.armed.set(true), delay);
    });
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    this.dialog.answer(false);
  }
}
