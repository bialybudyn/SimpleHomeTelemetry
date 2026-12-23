import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import { Icon } from '../../utils/icon';
import { Help } from '../../services/help';

/**
 * Mała ikona „i" przy kafelku. Zamiast długiego opisu — klik otwiera instrukcję obsługi
 * w Ustawieniach na właściwym temacie. Użycie: <app-help-icon topic="arm" />
 */
@Component({
  selector: 'app-help-icon',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon],
  template: `
    <button
      type="button"
      (click)="$event.stopPropagation(); help.open(topic())"
      class="inline-flex items-center justify-center w-5 h-5 rounded-full text-slate-400 hover:text-cyan-300 hover:bg-slate-700/60 cursor-pointer align-middle shrink-0"
      aria-label="Instrukcja obsługi"
      title="Jak to działa? — otwórz instrukcję"
    >
      <mat-icon class="!text-base !w-4 !h-4 leading-none">info</mat-icon>
    </button>
  `,
})
export class HelpIcon {
  readonly help = inject(Help);
  readonly topic = input.required<string>();
}
