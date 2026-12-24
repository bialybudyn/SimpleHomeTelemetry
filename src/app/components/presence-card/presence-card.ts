import { ChangeDetectionStrategy, Component, PLATFORM_ID, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { Icon } from '../../utils/icon';
import { Telemetry } from '../../services/telemetry';
import { PresenceMap } from './presence-map';
import type { PresenceSnapshot } from '../../models/presence.models';

/**
 * Pulpit: „kto jest w domu” (geofencing) + rozwijana mapa rodziny na żywo (pozycje GPS
 * udostępniane z aplikacji). Renderuje się, gdy obecność jest skonfigurowana albo ktoś
 * udostępnia pozycję. Stan na żywo z telemetrii (zdarzenia WS „presence”).
 */
@Component({
  selector: 'app-presence-card',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, PresenceMap],
  template: `
    @if (telemetry.presence(); as s) {
      @if (s.configured || shared(s)) {
        <div class="rounded-2xl bg-slate-900/70 border border-slate-800 overflow-hidden">
          <div class="p-4 flex flex-wrap items-center gap-x-4 gap-y-2">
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
            <button type="button" (click)="toggleMap()" class="ml-auto inline-flex items-center gap-1 text-xs text-slate-400 hover:text-sky-300 cursor-pointer" [title]="mapOpen() ? 'Ukryj mapę rodziny' : 'Pokaż mapę rodziny'">
              <mat-icon class="text-sm !w-4 !h-4">{{ mapOpen() ? 'expand_less' : 'map' }}</mat-icon>
              {{ mapOpen() ? 'Ukryj mapę' : 'Mapa rodziny' }}
            </button>
          </div>
          @if (mapOpen()) {
            <div class="px-4 pb-4"><app-presence-map /></div>
          }
        </div>
      }
    }
  `,
})
export class PresenceCard {
  readonly telemetry = inject(Telemetry);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  readonly mapOpen = signal<boolean>(this.browser && localStorage.getItem('presence.map.open') === '1');

  /** Czy ktokolwiek udostępnia pozycję (wtedy pokaż kartę nawet bez skonfigurowanej podsieci). */
  shared(s: PresenceSnapshot): boolean {
    return (s.people ?? []).some((p) => p.sharing && p.lat != null);
  }

  toggleMap(): void {
    const v = !this.mapOpen();
    this.mapOpen.set(v);
    if (this.browser) localStorage.setItem('presence.map.open', v ? '1' : '0');
  }
}
