import { ChangeDetectionStrategy, Component, OnDestroy, OnInit, computed, inject, output, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Icon } from '../../utils/icon';
import { Telemetry } from '../../services/telemetry';
import { FIREPLACE_HOURS, FIREPLACE_MAX_HOURS, FIREPLACE_OFF, type FireplaceMode } from '../../models/heating.models';
import { Hint } from '../../utils/hint';

/**
 * „Kominek”: gdy pali się w kominku z wężownicą, wszystkie termostaty dostają jedną temperaturę
 * na wybrany czas, a piec gazowy stoi. Po czasie głowice wracają do poprzednich nastaw.
 */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-fireplace-panel',
  imports: [Hint, Icon],
  template: `
    <div class="rounded-2xl border p-3 space-y-3" [class]="state().active ? 'bg-amber-950/40 border-amber-700/70' : 'bg-slate-950/60 border-slate-800'">
      <div class="flex items-start gap-3">
        <div class="w-9 h-9 rounded-xl flex items-center justify-center shrink-0" [class]="state().active ? 'bg-amber-500/25 text-amber-300' : 'bg-slate-800 text-slate-400'">
          <mat-icon [class.animate-pulse]="state().active">fireplace</mat-icon>
        </div>
        <div class="flex-1 min-w-0">
          <div class="font-bold text-white flex items-center gap-2">
            Kominek
            @if (state().active) { <span class="text-[10px] font-black uppercase px-1.5 py-0.5 rounded bg-amber-500 text-amber-950">działa</span> }
          </div>
          @if (state().active) {
            <div class="text-xs text-amber-200">
              {{ fmt(state().temp) }}°C na {{ state().devices.length }} termostatach do <b>{{ clock(state().until!) }}</b> (zostało {{ left() }})
              · {{ state().pauseBoiler ? 'piec gazowy wstrzymany' : 'piec gazowy działa normalnie' }}
            </div>
          } @else {
            <div appHint class="text-[11px] text-slate-400">
              Gdy kominek z wężownicą grzeje wodę: wszystkie termostaty ({{ thermostatCount() }}) ustawią się na jedną temperaturę na wybrany czas, potem wrócą do swoich nastaw.
            </div>
          }
        </div>
        @if (state().active) {
          <div class="flex flex-col sm:flex-row gap-1.5 shrink-0">
            <button type="button" (click)="extend()" [disabled]="busy()" class="px-2.5 py-1.5 rounded-lg bg-amber-800/60 hover:bg-amber-700 text-amber-50 text-xs font-bold cursor-pointer disabled:opacity-50">+1 h</button>
            <button type="button" (click)="stop()" [disabled]="busy()" class="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50">Zakończ</button>
          </div>
        }
      </div>

      <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div class="flex items-center gap-1.5">
          <span class="text-[11px] text-slate-400">Temperatura</span>
          <button type="button" (click)="temp.set(clampTemp(temp() - 0.5))" class="w-8 h-8 rounded-lg bg-slate-800 hover:bg-slate-700 text-white flex items-center justify-center cursor-pointer" aria-label="Obniż temperaturę kominka"><mat-icon class="text-base !w-4 !h-4">remove</mat-icon></button>
          <span class="w-16 text-center font-mono font-bold text-lg text-amber-200">{{ fmt(temp()) }}°</span>
          <button type="button" (click)="temp.set(clampTemp(temp() + 0.5))" class="w-8 h-8 rounded-lg bg-slate-800 hover:bg-slate-700 text-white flex items-center justify-center cursor-pointer" aria-label="Podnieś temperaturę kominka"><mat-icon class="text-base !w-4 !h-4">add</mat-icon></button>
        </div>
        <label class="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
          <input type="checkbox" class="accent-amber-500" [checked]="pauseBoiler()" (change)="pauseBoiler.set($any($event.target).checked)" />
          Wstrzymaj piec gazowy (ochrona przed zamarzaniem działa dalej)
        </label>
      </div>

      <div class="flex flex-wrap items-center gap-1.5">
        <span class="text-[11px] text-slate-400 mr-1">Na ile</span>
        @for (h of hours; track h) {
          <button type="button" (click)="setHours(h)" class="px-2.5 py-1 rounded-lg border text-xs cursor-pointer"
            [class]="!custom() && duration() === h * 60 ? 'bg-amber-600 border-amber-500 text-white font-bold' : 'border-slate-700 text-slate-300 hover:border-slate-500'">{{ h }} h</button>
        }
        <label class="flex items-center gap-1 text-xs text-slate-400">
          inne:
          <input type="number" min="0.5" [max]="maxHours" step="0.5" class="w-16 px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-white"
            [value]="custom() ? duration() / 60 : ''" (input)="customHours($any($event.target).value)" placeholder="h" aria-label="Czas trwania w godzinach" />
          h
        </label>
        <span class="text-[11px] text-slate-500">do {{ endPreview() }}</span>
      </div>

      <div class="flex items-center justify-between gap-2">
        @if (error(); as e) { <span class="text-xs text-rose-300">{{ e }}</span> } @else { <span></span> }
        <button type="button" (click)="start()" [disabled]="busy() || thermostatCount() === 0"
          class="px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-500 text-white text-sm font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50">
          <mat-icon class="text-base !w-4 !h-4">fireplace</mat-icon>{{ state().active ? 'Zmień ustawienia kominka' : 'Włącz kominek' }}
        </button>
      </div>
    </div>
  `,
})
export class FireplacePanel implements OnInit, OnDestroy {
  private readonly http = inject(HttpClient);
  private readonly telemetry = inject(Telemetry);
  readonly changed = output<void>();

  readonly hours = FIREPLACE_HOURS;
  readonly maxHours = FIREPLACE_MAX_HOURS;
  readonly state = signal<FireplaceMode>(FIREPLACE_OFF);
  readonly temp = signal(22);
  readonly duration = signal(180); // minuty
  readonly custom = signal(false);
  readonly pauseBoiler = signal(true);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  private readonly tick = signal(Date.now());
  private timer: ReturnType<typeof setInterval> | null = null;

  readonly thermostatCount = computed(() => this.telemetry.devices().filter((d) => !d.is_deleted && typeof d.current_heating_setpoint === 'number').length);
  readonly left = computed(() => {
    const until = this.state().until;
    const ms = until ? Date.parse(until) - this.tick() : 0;
    if (ms <= 0) return '0 min';
    const h = Math.floor(ms / 3600_000);
    const m = Math.ceil((ms % 3600_000) / 60_000);
    return h ? `${h} h ${m} min` : `${m} min`;
  });
  readonly endPreview = computed(() => this.clock(new Date(this.tick() + this.duration() * 60_000).toISOString()));

  ngOnInit(): void {
    void this.load();
    this.timer = setInterval(() => this.tick.set(Date.now()), 30_000);
  }

  ngOnDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  fmt(v: number): string {
    return v.toLocaleString('pl-PL', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  }
  clock(iso: string): string {
    return new Date(iso).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
  }
  clampTemp(v: number): number {
    return Math.max(5, Math.min(30, Math.round(v * 2) / 2));
  }

  setHours(h: number): void {
    this.custom.set(false);
    this.duration.set(h * 60);
  }

  customHours(v: string): void {
    const h = Number(String(v).replace(',', '.'));
    if (!Number.isFinite(h) || h <= 0) return;
    this.custom.set(true);
    this.duration.set(Math.round(Math.min(this.maxHours, Math.max(0.25, h)) * 60));
  }

  private async load(): Promise<void> {
    try {
      const res = await firstValueFrom(this.http.get<{ fireplace: FireplaceMode }>('/api/heating/fireplace'));
      this.apply(res.fireplace);
    } catch {
      // bez stanu panel i tak pozwala włączyć tryb
    }
  }

  private apply(f: FireplaceMode): void {
    this.state.set(f);
    this.temp.set(f.temp);
    this.pauseBoiler.set(f.pauseBoiler);
    this.tick.set(Date.now());
  }

  start(): Promise<void> {
    return this.send(this.http.post<{ fireplace: FireplaceMode }>('/api/heating/fireplace', { temp: this.temp(), minutes: this.duration(), pauseBoiler: this.pauseBoiler() }));
  }

  /** +1 h od bieżącego końca. */
  extend(): Promise<void> {
    const until = this.state().until;
    const minutes = Math.min(this.maxHours * 60, Math.round(((until ? Date.parse(until) : Date.now()) - Date.now()) / 60_000) + 60);
    return this.send(this.http.post<{ fireplace: FireplaceMode }>('/api/heating/fireplace', { temp: this.state().temp, minutes, pauseBoiler: this.state().pauseBoiler }));
  }

  stop(): Promise<void> {
    return this.send(this.http.delete<{ fireplace: FireplaceMode }>('/api/heating/fireplace'));
  }

  private async send(req: ReturnType<HttpClient['get']>): Promise<void> {
    this.busy.set(true);
    this.error.set(null);
    try {
      const res = (await firstValueFrom(req)) as { fireplace: FireplaceMode };
      this.apply(res.fireplace);
      this.changed.emit();
    } catch (e) {
      this.error.set((e as { error?: { message?: string } })?.error?.message || 'Nie udało się zmienić trybu kominka.');
    } finally {
      this.busy.set(false);
    }
  }
}
