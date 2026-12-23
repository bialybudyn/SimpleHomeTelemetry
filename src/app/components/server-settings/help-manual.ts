import { ChangeDetectionStrategy, Component, effect, inject } from '@angular/core';
import { Icon } from '../../utils/icon';
import { Help } from '../../services/help';
import { HELP_TOPICS } from '../../help/help-content';

/**
 * Moduł „Instrukcja obsługi" w Ustawieniach: pełne wyjaśnienia funkcji panelu w jednym miejscu.
 * Ikony „i" przy kafelkach prowadzą tu i przewijają do właściwego tematu.
 */
@Component({
  selector: 'app-help-manual',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon],
  template: `
    <div class="space-y-4">
      <div class="p-5 rounded-2xl bg-slate-900/80 border border-slate-800">
        <h3 class="text-lg font-bold text-white flex items-center gap-2">
          <mat-icon class="!w-5 !h-5 text-cyan-300">menu_book</mat-icon>Instrukcja obsługi
        </h3>
        <p class="text-xs text-slate-400 mt-1">Jak działają najważniejsze funkcje domu. Ikona „i" przy kafelkach prowadzi tutaj.</p>
      </div>

      @for (t of topics; track t.key) {
        <section
          [id]="'help-' + t.key"
          class="p-5 rounded-2xl border transition-colors scroll-mt-24"
          [class.bg-slate-900/80]="help.topic() !== t.key"
          [class.border-slate-800]="help.topic() !== t.key"
          [class.bg-cyan-950/40]="help.topic() === t.key"
          [class.border-cyan-600]="help.topic() === t.key"
        >
          <h4 class="text-sm font-bold text-white flex items-center gap-2">
            <mat-icon class="!w-5 !h-5 text-cyan-300">{{ t.icon }}</mat-icon>{{ t.title }}
          </h4>
          <div class="mt-2 space-y-2">
            @for (p of t.body; track p) {
              <p class="text-[13px] text-slate-300 leading-relaxed">{{ p }}</p>
            }
          </div>
        </section>
      }
    </div>
  `,
})
export class HelpManual {
  readonly help = inject(Help);
  readonly topics = Object.entries(HELP_TOPICS).map(([key, t]) => ({ key, ...t }));

  constructor() {
    // Po wejściu z ikony „i" przewiń do wybranego tematu.
    effect(() => {
      const t = this.help.topic();
      if (!t) return;
      setTimeout(() => {
        document.getElementById('help-' + t)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 60);
    });
  }
}
