import { ChangeDetectionStrategy, Component, OnDestroy, PLATFORM_ID, inject, input, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Icon } from '../../utils/icon';
import { STORM_RADII, type StormSettings, type StormStatus } from '../../models/storm.models';
import { Hint } from '../../utils/hint';

/**
 * Alarm burzowy: wyładowania PERUN w promieniu od domu → jeden alarm na burzę (TV, powiadomienie).
 * Używany w karcie ostrzeżeń (Pogoda) i w komunikatach głosowych (Automatyzacje).
 */
@Component({
  selector: 'app-storm-settings',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Hint, Icon],
  template: `
    @if (st(); as s) {
      <div class="space-y-2 text-xs">
        <div class="flex flex-wrap items-center gap-2">
          <mat-icon class="text-base !w-4 !h-4 text-yellow-300">bolt</mat-icon>
          <span class="font-bold text-white">Alarm burzowy</span>
          @if (s.settings.enabled) {
            <span [class]="s.nearest && s.nearest.km <= s.settings.radiusKm ? 'text-rose-300' : s.nearest ? 'text-amber-300' : 'text-emerald-400'">{{ statusText(s) }}</span>
          } @else {
            <span class="text-slate-500">wyłączony</span>
          }
        </div>
        @if (!compact()) {
          <div class="flex flex-wrap items-center gap-2 text-slate-200">
            <label class="flex items-center gap-2">
              <input type="checkbox" class="accent-yellow-500" [checked]="s.settings.enabled" (change)="save({ enabled: $any($event.target).checked })" />
              Pilnuj wyładowań wokół domu
            </label>
            <span class="text-slate-400">promień</span>
            <select (change)="save({ radiusKm: +$any($event.target).value })" class="px-2 py-0.5 rounded-lg bg-slate-950 border border-slate-700 text-white" aria-label="Promień alarmu">
              @for (r of radii; track r) { <option [value]="r" [selected]="s.settings.radiusKm === r">{{ r }} km</option> }
            </select>
          </div>
          <div class="flex flex-wrap items-center gap-3 text-slate-200">
            <label class="flex items-center gap-2">
              <input type="checkbox" class="accent-violet-500" [checked]="s.settings.announce" (change)="save({ announce: $any($event.target).checked })" />
              Powiedz na telewizorze
            </label>
            <label class="flex items-center gap-2">
              <input type="checkbox" class="accent-cyan-500" [checked]="s.settings.notify" (change)="save({ notify: $any($event.target).checked })" />
              Powiadomienie
            </label>
          </div>
          <div class="flex flex-wrap items-center gap-2 text-slate-400">
            <span>Dom:
              @if (s.home; as h) {
                {{ h.lat.toFixed(3) }}, {{ h.lon.toFixed(3) }} <span class="text-slate-500">({{ h.source === 'home' ? 'zapisane położenie' : 'środek powiatu — ustaw dokładne' }})</span>
              } @else { <span class="text-amber-300">nieznany — wybierz powiat albo ustaw położenie</span> }
            </span>
            <button (click)="locate()" [disabled]="busy()" class="px-2 py-0.5 rounded-lg border border-slate-700 text-slate-200 flex items-center gap-1 hover:bg-white/5 disabled:opacity-50 cursor-pointer" title="Zapisz położenie tego urządzenia jako położenie domu (też dla wschodu i zachodu słońca w automatyzacjach)">
              <mat-icon class="text-sm !w-4 !h-4">my_location</mat-icon>Ustaw z tego urządzenia
            </button>
          </div>
          <p appHint class="text-[11px] text-slate-500">Dane: system wykrywania wyładowań PERUN (IMGW-PIB), co 5 min, opóźnienie ok. 5 min. Alarm jest jeden na burzę — kolejne wyładowania nic nie mówią; następna burza wywoła alarm po godzinie bez wyładowań w promieniu. W ciszy nocnej telewizor milczy, powiadomienie przychodzi.</p>
        }
        @if (msg()) { <p class="text-[11px]" [class]="msgErr() ? 'text-rose-300' : 'text-emerald-300'">{{ msg() }}</p> }
      </div>
    }
  `,
})
export class StormSettingsPanel implements OnDestroy {
  /** Tylko stan (bez ustawień). */
  readonly compact = input(false);

  private readonly http = inject(HttpClient);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  readonly st = signal<StormStatus | null>(null);
  readonly busy = signal(false);
  readonly msg = signal('');
  readonly msgErr = signal(false);
  readonly radii = STORM_RADII;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor() {
    if (!this.browser) return;
    void this.load();
    this.timer = setInterval(() => void this.load(), 60_000);
  }

  ngOnDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async load(): Promise<void> {
    try {
      this.st.set(await firstValueFrom(this.http.get<StormStatus>('/api/storm')));
    } catch {
      // spróbujemy za minutę
    }
  }

  statusText(s: StormStatus): string {
    if (s.error) return `brak danych PERUN (${s.error})`;
    if (!s.home) return 'brak położenia domu';
    if (!s.checkedAt) return 'sprawdzam…';
    const alarm = s.alarmedAt ? ' · alarm tej burzy już był' : '';
    if (!s.nearest) return `brak wyładowań w 100 km (15 min)${alarm}`;
    const hm = new Date(s.nearest.time).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
    return `najbliższe wyładowanie ${s.nearest.km} km (${hm}), w 100 km: ${s.within100}${alarm}`;
  }

  async save(patch: Partial<StormSettings>): Promise<void> {
    this.busy.set(true);
    try {
      this.st.set(await firstValueFrom(this.http.put<StormStatus>('/api/storm', patch)));
      this.note('Zapisano.', false);
    } catch (err) {
      this.note(this.errText(err), true);
    } finally {
      this.busy.set(false);
    }
  }

  locate(): void {
    if (!navigator.geolocation) return this.note('Ta przeglądarka nie podaje położenia.', true);
    this.busy.set(true);
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        try {
          this.st.set(await firstValueFrom(this.http.put<StormStatus>('/api/storm/home', { lat: pos.coords.latitude, lon: pos.coords.longitude })));
          this.note('Zapisano położenie domu.', false);
        } catch (err) {
          this.note(this.errText(err), true);
        } finally {
          this.busy.set(false);
        }
      },
      () => {
        this.busy.set(false);
        this.note('Brak zgody na położenie.', true);
      },
      { timeout: 15_000, enableHighAccuracy: true },
    );
  }

  private note(text: string, err: boolean): void {
    this.msg.set(text);
    this.msgErr.set(err);
    setTimeout(() => this.msg() === text && this.msg.set(''), 5000);
  }

  private errText(err: unknown): string {
    if (err instanceof HttpErrorResponse) return (err.error as { message?: string } | null)?.message ?? err.message;
    return err instanceof Error ? err.message : String(err);
  }
}
