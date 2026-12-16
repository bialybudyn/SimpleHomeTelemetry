import { ChangeDetectionStrategy, Component, DestroyRef, PLATFORM_ID, computed, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Icon } from '../../utils/icon';
import type { FireplaceMode, HeatingController, HeatingStatus, HeatingTargetAssessment, HeatingTargetHistory } from '../../models/heating.models';
import { HeatingModal } from './heating-modal';
import { FireplacePanel } from './fireplace-panel';

type Panel = 'details' | 'fireplace' | 'vacation';

/**
 * Kafelki pieców na Pulpicie: grzeje / nie grzeje, boost, kominek, urlop, a w rozwinięciu —
 * czy temperatura z czujników doszła do zadanej. Kliknięcie otwiera okno pieca z wykresem.
 * Bez utworzonego pieca nic nie pokazuje.
 */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-heating-tiles',
  imports: [Icon, HeatingModal, FireplacePanel],
  template: `
    @if (controllers().length) {
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-3">
        @for (c of controllers(); track c.id) {
          @let s = statusOf(c.id);
          <div class="rounded-2xl border bg-slate-900/80 overflow-hidden" [class]="s?.relayOn ? 'border-orange-700/70 shadow-[0_0_24px_-8px_rgba(249,115,22,0.45)]' : 'border-slate-800'" [class.opacity-70]="!c.enabled">
            <!-- Główna część: kliknięcie otwiera okno pieca z wykresem -->
            <button type="button" (click)="open(c)" class="w-full text-left p-4 cursor-pointer hover:bg-slate-800/30 transition-colors" [title]="'Otwórz ' + c.name + ': wykres i ustawienia'">
              <div class="flex items-center justify-between gap-3">
                <div class="flex items-center gap-2 min-w-0">
                  <div class="w-10 h-10 rounded-xl flex items-center justify-center shrink-0" [class]="s?.relayOn ? 'bg-orange-600/25 text-orange-400' : 'bg-slate-800 text-slate-500'">
                    <mat-icon [class.animate-pulse]="s?.relayOn">local_fire_department</mat-icon>
                  </div>
                  <div class="min-w-0">
                    <div class="font-bold text-white truncate">{{ c.name }}</div>
                    <div class="text-[11px] text-slate-400 truncate">{{ modeLabel(c) }}</div>
                  </div>
                </div>
                <div class="text-right shrink-0">
                  <div class="text-sm font-black tracking-wide" [class]="s?.relayOn ? 'text-orange-300' : 'text-slate-400'">
                    {{ !c.enabled ? 'WYŁĄCZONY' : s?.relayOn === null || !s ? 'stan nieznany' : s.relayOn ? 'GRZEJE' : 'nie grzeje' }}
                  </div>
                  @if (s?.relaySince) { <div class="text-[10px] text-slate-500">od {{ clock(s!.relaySince!) }}</div> }
                </div>
              </div>
              <div class="mt-3 flex items-baseline gap-3 font-mono">
                <span class="text-3xl font-bold text-white">{{ s?.currentTemp != null ? fmt(s!.currentTemp!) + '°' : '—' }}</span>
                <mat-icon class="text-slate-600 !w-4 !h-4 text-base self-center">arrow_forward</mat-icon>
                <span class="text-xl font-bold" [class]="s?.targetTemp != null ? 'text-orange-300' : 'text-slate-500'">{{ s?.targetTemp != null ? fmt(s!.targetTemp!) + '°' : 'wył.' }}</span>
                @if (verdictNow(c.id); as v) {
                  <span class="ml-auto text-[11px] font-sans px-2 py-0.5 rounded-lg border" [class]="v.ok ? 'border-emerald-800 bg-emerald-950/50 text-emerald-300' : 'border-amber-800 bg-amber-950/40 text-amber-300'">{{ v.text }}</span>
                }
              </div>
              @if (s?.reason) { <div class="mt-1 text-[11px] text-slate-500 truncate" [title]="s!.reason">{{ s!.reason }}</div> }
            </button>

            <!-- Szybkie przyciski -->
            <div class="px-4 pb-3 flex flex-wrap gap-2">
              <button type="button" (click)="boost(c, !s?.boostUntil)" [disabled]="busy()" class="tbtn" [class.tbtn-amber]="!!s?.boostUntil" [title]="s?.boostUntil ? 'Zakończ boost' : '+' + c.boostDelta + '°C na ' + c.boostMinutes + ' min'">
                <mat-icon class="!w-4 !h-4 text-sm">rocket_launch</mat-icon>{{ s?.boostUntil ? 'Boost do ' + clock(s!.boostUntil!) : 'Boost' }}
              </button>
              <button type="button" (click)="toggle(c.id, 'fireplace')" class="tbtn" [class.tbtn-amber]="fireplaceOn()" [class.tbtn-sel]="panelOf(c.id) === 'fireplace'">
                <mat-icon class="!w-4 !h-4 text-sm">fireplace</mat-icon>{{ fireplaceOn() ? 'Kominek do ' + clock(fireplace()!.until!) : 'Kominek' }}
              </button>
              <button type="button" (click)="toggle(c.id, 'vacation')" class="tbtn" [class.tbtn-sky]="!!c.vacationUntil" [class.tbtn-sel]="panelOf(c.id) === 'vacation'">
                <mat-icon class="!w-4 !h-4 text-sm">luggage</mat-icon>{{ c.vacationUntil ? 'Urlop do ' + day(c.vacationUntil) : 'Urlop' }}
              </button>
              <button type="button" (click)="toggle(c.id, 'details')" class="tbtn ml-auto" [class.tbtn-sel]="panelOf(c.id) === 'details'" [attr.aria-expanded]="panelOf(c.id) === 'details'">
                <mat-icon class="!w-4 !h-4 text-sm">fact_check</mat-icon>Dogrzanie
                <mat-icon class="!w-4 !h-4 text-sm transition-transform" [style.transform]="panelOf(c.id) === 'details' ? 'rotate(180deg)' : 'none'">expand_more</mat-icon>
              </button>
            </div>
            @if (error(); as e) { <div class="px-4 pb-2 text-[11px] text-rose-300">{{ e }}</div> }

            @switch (panelOf(c.id)) {
              @case ('fireplace') {
                <div class="px-4 pb-4"><app-fireplace-panel (changed)="reload()" /></div>
              }
              @case ('vacation') {
                <div class="px-4 pb-4">
                  <div class="p-3 rounded-xl bg-slate-950/60 border border-slate-800 space-y-2">
                    @if (c.vacationUntil) {
                      <div class="text-xs text-sky-300">Urlop: {{ fmt(c.vacationTemp) }}°C do {{ day(c.vacationUntil) }}, potem wraca harmonogram.</div>
                      <button type="button" (click)="vacation(c, null)" [disabled]="busy()" class="tbtn tbtn-sky w-full justify-center">Zakończ urlop</button>
                    } @else {
                      <div class="text-[11px] text-slate-400">Do końca wybranego dnia utrzymuj niższą temperaturę.</div>
                      <div class="flex gap-2">
                        <input type="date" class="field" [min]="today()" [value]="vacDate()" (input)="vacDate.set(val($event))" aria-label="Urlop do dnia" />
                        <input type="number" step="0.5" min="5" max="25" class="field !w-20" [value]="vacTemp() ?? c.vacationTemp" (input)="vacTemp.set(num($event))" aria-label="Temperatura na urlop" />
                        <span class="self-center text-xs text-slate-400">°C</span>
                      </div>
                      <button type="button" (click)="vacation(c, vacDate())" [disabled]="!vacDate() || busy()" class="tbtn tbtn-sky w-full justify-center">Ustaw urlop</button>
                    }
                  </div>
                </div>
              }
              @case ('details') {
                <div class="px-4 pb-4 space-y-3">
                  <!-- Czujniki teraz -->
                  @if (s && s.targetTemp !== null) {
                    <div>
                      <div class="lbl">Czujniki teraz (zadana {{ fmt(s.targetTemp) }}°)</div>
                      <div class="flex flex-wrap gap-1.5">
                        @for (x of s.sensors; track x.id) {
                          @let ok = x.temp !== null && x.temp >= s.targetTemp - 0.1;
                          <span class="px-2 py-1 rounded-lg border text-[11px] flex items-center gap-1" [class]="x.stale || x.temp === null ? 'border-slate-700 text-slate-500' : ok ? 'border-emerald-800 bg-emerald-950/40 text-emerald-300' : 'border-amber-800 bg-amber-950/30 text-amber-300'">
                            <mat-icon class="!w-3.5 !h-3.5 text-xs">{{ x.stale || x.temp === null ? 'help' : ok ? 'check_circle' : 'south' }}</mat-icon>
                            {{ x.name }}: {{ x.temp !== null ? fmt(x.temp) + '°' : '—' }}{{ !x.stale && x.temp !== null && !ok ? ' (−' + fmt(s.targetTemp - x.temp) + ')' : '' }}
                          </span>
                        }
                      </div>
                    </div>
                  }
                  <!-- Odcinki z ostatniej doby -->
                  <div>
                    <div class="lbl">Ostatnia doba: czy doszło do zadanej (temperatura {{ c.aggregate === 'min' ? 'najzimniejszego czujnika' : 'średnia z czujników' }})</div>
                    @if (history()[c.id]; as h) {
                      @if (h.report.length) {
                        <div class="space-y-1">
                          @for (a of h.report; track a.from) {
                            @let v = verdict(a, s?.heatRate ?? null);
                            <div class="flex items-center gap-2 text-[11px] px-2 py-1.5 rounded-lg bg-slate-950/60 border" [class]="v.ok === true ? 'border-emerald-900/70' : v.ok === false ? 'border-amber-900/70' : 'border-slate-800'">
                              <mat-icon class="!w-4 !h-4 text-sm shrink-0" [class]="v.ok === true ? 'text-emerald-400' : v.ok === false ? 'text-amber-400' : 'text-slate-500'">{{ v.ok === true ? 'check_circle' : v.ok === false ? 'error' : 'hourglass_top' }}</mat-icon>
                              <span class="font-mono text-slate-300 shrink-0">{{ clockMs(a.from) }}–{{ a.ongoing ? 'teraz' : clockMs(a.to) }}</span>
                              <span class="font-mono text-orange-300 shrink-0">{{ fmt(a.target) }}°</span>
                              <span class="text-slate-300 min-w-0">{{ v.text }}</span>
                              @if (a.estimated) { <span class="ml-auto text-slate-600 shrink-0" title="Zadana odtworzona z harmonogramu — historia nastaw zapisuje się od teraz">≈</span> }
                            </div>
                          }
                        </div>
                      } @else {
                        <div class="text-[11px] text-slate-500">Brak odcinków z temperaturą zadaną w ostatniej dobie.</div>
                      }
                    } @else {
                      <div class="text-[11px] text-slate-500">Wczytywanie…</div>
                    }
                  </div>
                  <button type="button" (click)="open(c)" class="text-xs text-orange-300 hover:text-orange-200 cursor-pointer flex items-center gap-1"><mat-icon class="!w-4 !h-4 text-sm">show_chart</mat-icon>Wykres z maską temperatury zadanej</button>
                </div>
              }
            }
          </div>
        }
      </div>
    }

    @if (selected(); as sel) {
      @defer (on immediate) {
        <app-heating-modal [controller]="sel" [status]="statusOf(sel.id)" (closed)="selected.set(null)" (changed)="reload()" />
      }
    }
  `,
  styles: [
    `.tbtn { display:inline-flex; align-items:center; gap:.3rem; padding:.35rem .65rem; border-radius:.6rem; font-size:.75rem; font-weight:700; background:#1e293b; color:#cbd5e1; border:1px solid #334155; cursor:pointer; }
     .tbtn:hover { background:#273449; }
     .tbtn:disabled { opacity:.5; cursor:default; }
     .tbtn-amber { background:rgba(180,83,9,.35); border-color:#b45309; color:#fcd34d; }
     .tbtn-sky { background:rgba(3,105,161,.35); border-color:#0369a1; color:#7dd3fc; }
     .tbtn-sel { outline:2px solid rgba(249,115,22,.5); outline-offset:1px; }
     .lbl { display:block; font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:.05em; color:#94a3b8; margin-bottom:.35rem; }
     .field { width:100%; background:#020617; border:1px solid #334155; border-radius:.6rem; padding:.4rem .55rem; color:#e2e8f0; font-size:.85rem; }`,
  ],
})
export class HeatingTiles {
  private readonly http = inject(HttpClient);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));

  readonly controllers = signal<HeatingController[]>([]);
  private readonly statuses = signal<HeatingStatus[]>([]);
  readonly fireplace = signal<FireplaceMode | null>(null);
  readonly history = signal<Record<string, HeatingTargetHistory>>({});
  readonly selected = signal<HeatingController | null>(null);
  private readonly panels = signal<Record<string, Panel | null>>({});
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  readonly vacDate = signal('');
  readonly vacTemp = signal<number | null>(null);

  readonly fireplaceOn = computed(() => {
    const f = this.fireplace();
    return !!f?.active && !!f.until && Date.parse(f.until) > Date.now();
  });

  constructor() {
    if (!this.browser) return;
    void this.reload();
    const timer = setInterval(() => void this.reload(), 15_000);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }

  async reload(): Promise<void> {
    try {
      const res = await firstValueFrom(this.http.get<{ controllers: HeatingController[]; statuses: HeatingStatus[]; fireplace?: FireplaceMode }>('/api/heating'));
      this.controllers.set(res.controllers ?? []);
      this.statuses.set(res.statuses ?? []);
      this.fireplace.set(res.fireplace ?? null);
      const sel = this.selected();
      if (sel) this.selected.set(res.controllers.find((c) => c.id === sel.id) ?? sel);
      for (const [id, p] of Object.entries(this.panels())) if (p === 'details') void this.loadHistory(id);
    } catch {
      // brak połączenia — zostają poprzednie dane
    }
  }

  private async loadHistory(id: string): Promise<void> {
    try {
      const h = await firstValueFrom(this.http.get<HeatingTargetHistory>(`/api/heating/${encodeURIComponent(id)}/target-history?hours=24`));
      this.history.update((m) => ({ ...m, [id]: h }));
    } catch {
      // zostaje poprzednia ocena
    }
  }

  statusOf(id: string): HeatingStatus | null {
    return this.statuses().find((s) => s.id === id) ?? null;
  }
  panelOf(id: string): Panel | null {
    return this.panels()[id] ?? null;
  }
  toggle(id: string, p: Panel): void {
    const next = this.panelOf(id) === p ? null : p;
    this.panels.update((m) => ({ ...m, [id]: next }));
    this.error.set(null);
    if (next === 'details') void this.loadHistory(id);
  }
  open(c: HeatingController): void {
    this.selected.set(c);
  }

  async boost(c: HeatingController, on: boolean): Promise<void> {
    await this.control(c.id, { boost: on });
  }
  async vacation(c: HeatingController, date: string | null): Promise<void> {
    if (date === null) {
      await this.control(c.id, { vacationUntil: null });
      return;
    }
    const ok = await this.control(c.id, { vacationUntil: new Date(`${date}T23:59:00`).toISOString(), vacationTemp: this.vacTemp() ?? c.vacationTemp });
    if (ok) {
      this.vacDate.set('');
      this.vacTemp.set(null);
      this.panels.update((m) => ({ ...m, [c.id]: null }));
    }
  }
  private async control(id: string, body: Record<string, unknown>): Promise<boolean> {
    this.busy.set(true);
    this.error.set(null);
    try {
      await firstValueFrom(this.http.post(`/api/heating/${encodeURIComponent(id)}/control`, body));
      await this.reload();
      return true;
    } catch (e) {
      this.error.set((e as { error?: { message?: string } })?.error?.message || 'Nie udało się zmienić ustawień pieca.');
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  /** Krótka ocena „teraz” na kafelku: czy temperatura sterująca doszła do zadanej. */
  verdictNow(id: string): { ok: boolean; text: string } | null {
    const s = this.statusOf(id);
    if (!s || s.currentTemp === null || s.targetTemp === null) return null;
    const diff = s.targetTemp - s.currentTemp;
    if (diff <= 0.1) return { ok: true, text: 'dogrzane' };
    return { ok: false, text: `brakuje ${this.fmt(diff)}°` };
  }

  /** Opis odcinka: doszło / nie doszło / jeszcze grzeje. */
  verdict(a: HeatingTargetAssessment, heatRate: number | null): { ok: boolean | null; text: string } {
    if (a.lastTemp === null) return { ok: null, text: 'brak odczytów z czujników' };
    if (a.alreadyWarm) {
      const dropped = a.minTemp !== null && a.minTemp < a.target - 0.1;
      return dropped
        ? { ok: false, text: `było ciepło, ale spadło do ${this.fmt(a.minTemp!)}°` }
        : { ok: true, text: `utrzymane (od ${this.fmt(a.startTemp!)}°, najmniej ${this.fmt(a.minTemp!)}°)` };
    }
    if (a.reachedAt !== null) {
      return { ok: true, text: `dogrzane o ${this.clockMs(a.reachedAt)}, po ${this.duration(a.reachedAt - a.from)} (start ${this.fmt(a.startTemp!)}°)` };
    }
    const missing = a.target - (a.maxTemp ?? a.lastTemp);
    if (a.ongoing) {
      const eta = heatRate && heatRate > 0 ? ` · ok. ${this.duration(((a.target - a.lastTemp) / heatRate) * 3600_000)} przy ${this.fmt(heatRate)}°C/h` : '';
      return { ok: null, text: `jeszcze nie: ${this.fmt(a.lastTemp)}°, brakuje ${this.fmt(a.target - a.lastTemp)}°${eta}` };
    }
    return { ok: false, text: `nie doszło: najwyżej ${this.fmt(a.maxTemp!)}°, zabrakło ${this.fmt(missing)}°` };
  }

  modeLabel(c: HeatingController): string {
    if (c.vacationUntil) return `urlop do ${this.day(c.vacationUntil)}`;
    if (c.boostUntil && Date.parse(c.boostUntil) > Date.now()) return `boost +${c.boostDelta}°C`;
    return c.mode === 'auto' ? 'harmonogram' : c.mode === 'manual' ? `ręcznie ${this.fmt(c.manualTemp)}°C` : 'wyłączony';
  }

  // --- formatowanie ---
  fmt(v: number): string {
    return (Math.round(v * 10) / 10).toLocaleString('pl-PL', { maximumFractionDigits: 1 });
  }
  clock(iso: string): string {
    return new Date(iso).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
  }
  clockMs(ms: number): string {
    return new Date(ms).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
  }
  day(iso: string): string {
    return new Date(iso).toLocaleDateString('pl-PL', { day: 'numeric', month: 'short' });
  }
  duration(ms: number): string {
    const min = Math.max(1, Math.round(ms / 60_000));
    const h = Math.floor(min / 60);
    return h ? `${h} h ${min % 60} min` : `${min} min`;
  }
  today(): string {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  val(e: Event): string {
    return (e.target as HTMLInputElement).value;
  }
  num(e: Event): number {
    return Number((e.target as HTMLInputElement).value);
  }
}
