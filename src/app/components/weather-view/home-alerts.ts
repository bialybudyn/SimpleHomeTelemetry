import { ChangeDetectionStrategy, Component, OnDestroy, PLATFORM_ID, computed, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Icon } from '../../utils/icon';
import { StormSettingsPanel } from './storm-settings';
import type { PowiatInfo, WeatherAlert, WeatherAlertSettings, WeatherAlertsInfo } from '../../models/weather-alerts.models';
import { Hint } from '../../utils/hint';

/**
 * Ostrzeżenia IMGW dla powiatu domu: burze, upał, mróz, silny wiatr, intensywne opady…
 * Wybór powiatu, lista aktualnych ostrzeżeń, powiadomienia i komunikaty na telewizorze.
 */
@Component({
  selector: 'app-home-alerts',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Hint, Icon, StormSettingsPanel],
  template: `
    <section class="rounded-2xl border p-4 space-y-3 text-sm"
      [class]="topLevel() >= 3 ? 'border-rose-600/80 bg-rose-950/40' : topLevel() === 2 ? 'border-orange-600/70 bg-orange-950/30' : topLevel() === 1 ? 'border-amber-600/60 bg-amber-950/25' : 'border-slate-800 bg-slate-900/40'">
      <div class="flex flex-wrap items-center gap-2">
        <mat-icon class="text-lg !w-5 !h-5" [class]="topLevel() ? 'text-amber-400' : 'text-cyan-400'">thunderstorm</mat-icon>
        <h3 class="font-bold text-white">Ostrzeżenia dla domu</h3>
        @if (info(); as i) {
          <span class="text-xs text-slate-400">{{ i.powiat ?? 'wybierz powiat' }}</span>
          @if (i.settings.teryt) {
            <span class="text-xs" [class]="i.alerts.length ? 'text-amber-300' : 'text-emerald-400'">{{ i.alerts.length ? i.alerts.length + ' aktywne' : 'brak ostrzeżeń' }}</span>
          }
          <span class="flex-1"></span>
          @if (i.settings.teryt) {
            <button (click)="sayNow()" [disabled]="busy()" class="px-2.5 py-1 rounded-lg border border-slate-700 text-slate-200 text-xs flex items-center gap-1 hover:bg-white/5 disabled:opacity-50 cursor-pointer" title="Przeczytaj aktualne ostrzeżenia na telewizorach">
              <mat-icon class="text-sm !w-4 !h-4">record_voice_over</mat-icon>Przeczytaj na TV
            </button>
          }
          <button (click)="showSettings.set(!showSettings())" class="px-2.5 py-1 rounded-lg border border-slate-700 text-slate-200 text-xs flex items-center gap-1 hover:bg-white/5 cursor-pointer">
            <mat-icon class="text-sm !w-4 !h-4">tune</mat-icon>Ustawienia
          </button>
        }
      </div>

      @if (info(); as i) {
        @if (!i.settings.teryt && !showSettings()) {
          <p class="text-xs text-slate-400">Wybierz swój powiat, a panel będzie pilnował ostrzeżeń IMGW (burze, upał, mróz, silny wiatr, opady) i powie o nich na telewizorze.
            <button (click)="showSettings.set(true)" class="text-cyan-300 hover:text-cyan-200 underline cursor-pointer">Wybierz powiat</button></p>
        }

        @for (a of i.alerts; track a.id) {
          <div class="rounded-xl border p-3 space-y-1" [class]="a.level >= 3 ? 'border-rose-600/70 bg-rose-950/50' : a.level === 2 ? 'border-orange-600/60 bg-orange-950/40' : 'border-amber-600/50 bg-amber-950/30'">
            <div class="flex flex-wrap items-center gap-2">
              <span class="px-1.5 py-0.5 rounded-md text-[11px] font-bold" [class]="a.level >= 3 ? 'bg-rose-600 text-white' : a.level === 2 ? 'bg-orange-500 text-black' : 'bg-amber-400 text-black'">{{ a.level }}°</span>
              <span class="font-bold text-white">{{ a.event }}</span>
              <span class="text-xs text-slate-300">{{ when(a) }}</span>
              @if (a.probability) { <span class="text-[11px] text-slate-400">prawdopodobieństwo {{ a.probability }}%</span> }
            </div>
            @if (a.text) { <p class="text-xs text-slate-200 leading-relaxed">{{ a.text }}</p> }
            @if (a.comment) { <p class="text-[11px] text-slate-400 leading-relaxed">{{ a.comment }}</p> }
          </div>
        }
        @if (i.error) { <p class="text-[11px] text-amber-300">IMGW nie odpowiada: {{ i.error }}</p> }
        <div class="rounded-xl border border-yellow-900/40 bg-yellow-950/10 p-3">
          <app-storm-settings [compact]="!showSettings()" />
        </div>

        @if (showSettings()) {
          <div class="rounded-xl border border-slate-800 bg-slate-950/50 p-3 space-y-3 text-xs">
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-slate-400 w-24">Powiat</span>
              <select [value]="voiv()" (change)="voiv.set($any($event.target).value)" class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-white" aria-label="Województwo">
                <option value="">— województwo —</option>
                @for (v of voivodeships(); track v) { <option [value]="v" [selected]="v === voiv()">{{ v }}</option> }
              </select>
              <select (change)="save({ teryt: $any($event.target).value || null })" class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-white" aria-label="Powiat" [disabled]="!voiv()">
                <option value="">— powiat —</option>
                @for (p of powiatyIn(); track p.code) { <option [value]="p.code" [selected]="p.code === i.settings.teryt">{{ p.name }}</option> }
              </select>
              <button (click)="locate()" [disabled]="busy()" class="px-2 py-1 rounded-lg border border-slate-700 text-slate-200 flex items-center gap-1 hover:bg-white/5 disabled:opacity-50 cursor-pointer" title="Ustal powiat z położenia tego urządzenia (lokalizacja przeglądarki)">
                <mat-icon class="text-sm !w-4 !h-4">my_location</mat-icon>Wykryj
              </button>
              @if (i.settings.teryt) {
                <button (click)="save({ teryt: null })" class="text-slate-400 hover:text-rose-300 cursor-pointer">wyłącz</button>
              }
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-slate-400 w-24">Zgłaszaj od</span>
              @for (l of levels; track l.v) {
                <button (click)="save({ minLevel: l.v })" class="px-2 py-0.5 rounded-md cursor-pointer" [class]="i.settings.minLevel === l.v ? 'bg-white/20 text-white' : 'text-slate-400 hover:text-white'">{{ l.l }}</button>
              }
            </div>
            <label class="flex items-center gap-2 text-slate-200">
              <input type="checkbox" class="accent-cyan-500" [checked]="i.settings.notify" (change)="save({ notify: $any($event.target).checked })" />
              Powiadomienie w panelu i na telefonie
            </label>
            <div class="flex flex-wrap items-center gap-2 text-slate-200">
              <label class="flex items-center gap-2">
                <input type="checkbox" class="accent-violet-500" [checked]="i.settings.announce" (change)="save({ announce: $any($event.target).checked })" />
                Powiedz na telewizorze
              </label>
              @if (i.settings.announce) {
                <span class="text-slate-400">od stopnia</span>
                <select (change)="save({ announceLevel: $any(+$any($event.target).value) })" class="px-2 py-0.5 rounded-lg bg-slate-950 border border-slate-700 text-white">
                  @for (l of levels; track l.v) { <option [value]="l.v" [selected]="i.settings.announceLevel === l.v">{{ l.v }}</option> }
                </select>
              }
            </div>
            <p appHint class="text-[11px] text-slate-500">Panel sprawdza IMGW co 10 minut. Na telewizorze mówi każde nowe ostrzeżenie raz, na telewizorach i z głosem z Automatyzacje → Komunikaty głosowe; w ciszy nocnej tylko ostrzeżenia 3 stopnia. Własne reakcje (np. komunikat tylko o burzach) dodasz w Automatyzacjach: wyzwalacz „Ostrzeżenie IMGW”.</p>
          </div>
        }
        @if (msg()) { <p class="text-[11px]" [class]="msgErr() ? 'text-rose-300' : 'text-emerald-300'">{{ msg() }}</p> }
      } @else {
        <p class="text-xs text-slate-500">Wczytywanie…</p>
      }
    </section>
  `,
})
export class HomeAlerts implements OnDestroy {
  private readonly http = inject(HttpClient);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));

  readonly info = signal<WeatherAlertsInfo | null>(null);
  readonly powiaty = signal<PowiatInfo[]>([]);
  readonly voiv = signal('');
  readonly showSettings = signal(false);
  readonly busy = signal(false);
  readonly msg = signal('');
  readonly msgErr = signal(false);
  readonly levels = [
    { v: 1 as const, l: '1° (żółte)' },
    { v: 2 as const, l: '2° (pomarańczowe)' },
    { v: 3 as const, l: '3° (czerwone)' },
  ];

  readonly topLevel = computed(() => Math.max(0, ...(this.info()?.alerts ?? []).map((a) => a.level)));
  readonly voivodeships = computed(() => [...new Set(this.powiaty().map((p) => p.voivodeship))].sort((a, b) => a.localeCompare(b, 'pl')));
  readonly powiatyIn = computed(() =>
    this.powiaty()
      .filter((p) => p.voivodeship === this.voiv())
      .sort((a, b) => a.name.localeCompare(b.name, 'pl')),
  );

  private timer: ReturnType<typeof setInterval> | null = null;

  constructor() {
    if (!this.browser) return;
    void this.load();
    void this.loadPowiaty();
    this.timer = setInterval(() => void this.load(), 5 * 60_000);
  }

  ngOnDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async load(): Promise<void> {
    try {
      this.info.set(await firstValueFrom(this.http.get<WeatherAlertsInfo>('/api/weather-alerts')));
      this.syncVoiv();
    } catch {
      // bez zmian — spróbujemy przy następnym odświeżeniu
    }
  }

  private async loadPowiaty(): Promise<void> {
    try {
      const r = await firstValueFrom(this.http.get<{ powiaty: PowiatInfo[] }>('/api/weather-alerts/powiaty'));
      this.powiaty.set(r.powiaty);
      this.syncVoiv();
    } catch {
      // lista powiatów niedostępna
    }
  }

  private syncVoiv(): void {
    const code = this.info()?.settings.teryt;
    const p = code ? this.powiaty().find((x) => x.code === code) : undefined;
    if (p && !this.voiv()) this.voiv.set(p.voivodeship);
  }

  when(a: WeatherAlert): string {
    const f = (s: string) => {
      const m = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)/.exec(s);
      return m ? `${Number(m[3])}.${m[2]} ${m[4]}:${m[5]}` : s;
    };
    return `${f(a.from)} – ${f(a.to)}`;
  }

  async save(patch: Partial<WeatherAlertSettings>): Promise<void> {
    this.busy.set(true);
    try {
      const r = await firstValueFrom(this.http.put<WeatherAlertsInfo & { success: boolean }>('/api/weather-alerts', patch));
      this.info.set(r);
      this.syncVoiv();
      this.note('Zapisano.', false);
    } catch (err) {
      this.note(this.errText(err), true);
    } finally {
      this.busy.set(false);
    }
  }

  async sayNow(): Promise<void> {
    this.busy.set(true);
    try {
      const r = await firstValueFrom(this.http.post<{ targets: string[] }>('/api/weather-alerts/say', {}));
      this.note(`Czytam na ${r.targets.length} TV.`, false);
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
          const r = await firstValueFrom(
            this.http.get<{ near: string | null }>('/api/weather-alerts/powiaty', { params: { lat: pos.coords.latitude, lon: pos.coords.longitude } }),
          );
          if (!r.near) return this.note('Położenie poza Polską — wybierz powiat z listy.', true);
          const p = this.powiaty().find((x) => x.code === r.near);
          if (p) this.voiv.set(p.voivodeship);
          await this.save({ teryt: r.near });
        } catch (err) {
          this.note(this.errText(err), true);
        } finally {
          this.busy.set(false);
        }
      },
      () => {
        this.busy.set(false);
        this.note('Brak zgody na położenie — wybierz powiat z listy.', true);
      },
      { timeout: 15_000 },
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
