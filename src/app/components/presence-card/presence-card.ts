import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { Icon } from '../../utils/icon';
import { Telemetry } from '../../services/telemetry';

/**
 * Pulpit: „kto jest w domu” (geofencing sieciowy). Renderuje się tylko, gdy obecność
 * jest skonfigurowana (podsieć domowa w Ustawieniach → Obecność) — inaczej host jest pusty
 * i `empty:hidden` go chowa. Stan na żywo z telemetrii (zdarzenia WS „presence”).
 */
@Component({
  selector: 'app-presence-card',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon],
  template: `
    @if (telemetry.presence(); as s) {
      @if (s.configured) {
        <div class="p-4 rounded-2xl bg-slate-900/70 border border-slate-800 flex flex-wrap items-center gap-x-4 gap-y-2">
          <div class="flex items-center gap-2">
            <mat-icon class="text-base !w-5 !h-5" [class.text-emerald-400]="s.anyoneHome" [class.text-slate-500]="!s.anyoneHome">home_pin</mat-icon>
            <span class="font-bold text-white">Kto jest w domu</span>
            <span class="text-xs" [class.text-emerald-400]="s.anyoneHome" [class.text-slate-400]="!s.anyoneHome">{{ s.anyoneHome ? s.homeCount + ' w domu' : 'nikogo nie ma' }}</span>
          </div>
          @if (s.people.length) {
            <div class="flex flex-wrap gap-1.5">
              @for (p of s.people; track p.accountId) {
                <span class="px-2.5 py-1 rounded-lg text-xs flex items-center gap-1"
                  [class.bg-emerald-600]="p.home" [class.text-white]="p.home"
                  [class.bg-slate-800]="!p.home" [class.text-slate-300]="!p.home">
                  <mat-icon class="text-xs !w-3.5 !h-3.5">{{ p.home ? 'home' : p.seen ? 'logout' : 'help' }}</mat-icon>{{ p.name }}
                </span>
              }
            </div>
          }
        </div>
      }
    }
  `,
})
export class PresenceCard {
  readonly telemetry = inject(Telemetry);
}
