import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import type { Automation, AutomationAction } from '../../models/automation.models';
import type { Device } from '../../models/telemetry.models';
import { VACUUM_MODE_LABELS, VACUUM_SUCTION_LABELS, vacuumFaultText, type VacuumRun } from '../../models/vacuum.models';
import { formatEuropeanDate, format24hTime } from '../../utils/date-format';
import { ConfirmDialog } from '../../services/confirm-dialog';
import { Icon } from '../../utils/icon';

const DAYS = [
  { v: 1, l: 'Pn' }, { v: 2, l: 'Wt' }, { v: 3, l: 'Śr' }, { v: 4, l: 'Cz' }, { v: 5, l: 'Pt' }, { v: 6, l: 'So' }, { v: 0, l: 'Nd' },
];

interface Draft {
  id: string | null;
  time: string;
  days: number[];
  mode: string;
  suction: string;
}

/** Okienko odkurzacza: harmonogram (zapisywany jako automatyzacje) i historia sprzątań. */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-vacuum-panel',
  imports: [Icon],
  template: `
    @if (schedules(); as list) {
      <section class="space-y-2">
        <div class="flex items-center justify-between gap-2">
          <h4 class="text-sm font-bold text-white">Harmonogram sprzątania</h4>
          @if (!draft()) {
            <button (click)="add()" class="px-3 py-1.5 rounded-lg bg-teal-700 hover:bg-teal-600 text-white text-xs font-semibold flex items-center gap-1 cursor-pointer">
              <mat-icon class="text-sm !w-4 !h-4">add</mat-icon>Dodaj
            </button>
          }
        </div>
        @for (a of list; track a.id) {
          @if (draft()?.id !== a.id) {
            <div class="flex items-center gap-3 px-3 py-2 rounded-xl bg-slate-950/80 border border-slate-800 text-xs" [class.opacity-60]="!a.enabled">
              <span class="text-lg font-bold text-white tabular-nums">{{ timeOf(a) }}</span>
              <span class="flex-1 min-w-0 text-slate-300">{{ summary(a) }}</span>
              <button (click)="toggle(a)" [disabled]="busy()" class="px-2.5 py-1 rounded-lg border font-semibold cursor-pointer" [class]="a.enabled ? 'bg-teal-950/60 border-teal-700/80 text-teal-300' : 'bg-slate-900 border-slate-700 text-slate-400'">{{ a.enabled ? 'Włączony' : 'Wyłączony' }}</button>
              <button (click)="edit(a)" class="p-1 text-slate-400 hover:text-white cursor-pointer" aria-label="Zmień"><mat-icon class="text-base !w-4 !h-4">edit</mat-icon></button>
              <button (click)="remove(a)" [disabled]="busy()" class="p-1 text-slate-400 hover:text-rose-400 cursor-pointer" aria-label="Usuń"><mat-icon class="text-base !w-4 !h-4">delete_outline</mat-icon></button>
            </div>
          }
        }
        @if (!list.length && !draft()) { <p class="text-xs text-slate-500">Brak zaplanowanych sprzątań.</p> }
        @if (draft(); as d) {
          <div class="p-3 rounded-xl bg-slate-950/80 border border-teal-800/60 space-y-3 text-xs">
            <div class="flex flex-wrap items-center gap-3">
              <input type="time" [value]="d.time" (input)="patch({ time: $any($event.target).value })" aria-label="Godzina" class="px-2 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-white text-sm" />
              <div class="flex gap-1">
                @for (day of days; track day.v) {
                  <button (click)="toggleDay(day.v)" [attr.aria-pressed]="d.days.includes(day.v)" class="w-8 h-8 rounded-lg font-semibold cursor-pointer" [class]="d.days.includes(day.v) ? 'bg-teal-700 text-white' : 'bg-slate-800 text-slate-400'">{{ day.l }}</button>
                }
              </div>
            </div>
            <div class="flex flex-wrap gap-3">
              @if (modes().length) {
                <label class="flex items-center gap-1.5 text-slate-300">Tryb
                  <select (change)="patch({ mode: $any($event.target).value })" class="px-2 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-white">
                    @for (m of modes(); track m) { <option [value]="m" [selected]="m === d.mode">{{ modeLabel(m) }}</option> }
                  </select>
                </label>
              }
              @if (suctions().length) {
                <label class="flex items-center gap-1.5 text-slate-300">Siła ssania
                  <select (change)="patch({ suction: $any($event.target).value })" class="px-2 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-white">
                    <option value="" [selected]="!d.suction">bez zmian</option>
                    @for (s of suctions(); track s) { <option [value]="s" [selected]="s === d.suction">{{ suctionLabel(s) }}</option> }
                  </select>
                </label>
              }
            </div>
            <div class="flex items-center gap-2">
              <button (click)="save()" [disabled]="busy() || !d.time || !d.days.length" class="px-3 py-1.5 rounded-lg bg-teal-700 hover:bg-teal-600 text-white font-semibold cursor-pointer disabled:opacity-40">Zapisz</button>
              <button (click)="draft.set(null)" class="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-300 cursor-pointer">Anuluj</button>
              @if (!d.days.length) { <span class="text-amber-300">Wybierz dzień.</span> }
            </div>
          </div>
        }
        @if (error()) { <p class="text-xs text-rose-400">{{ error() }}</p> }
      </section>
    }

    <section class="space-y-2 mt-6">
      <h4 class="text-sm font-bold text-white">Historia sprzątań</h4>
      <div class="space-y-1.5 max-h-64 overflow-y-auto pr-1">
        @for (r of runs(); track r.id) {
          <div class="flex flex-wrap items-center gap-x-4 gap-y-0.5 px-3 py-2 rounded-lg bg-slate-950/80 border border-slate-800 text-xs">
            <span class="font-mono text-slate-200">{{ when(r) }}</span>
            <span class="text-slate-300">{{ r.minutes }} min</span>
            @if (r.area) { <span class="text-slate-300">{{ r.area }} m²</span> }
            @if (r.batteryUsed) { <span class="text-slate-400">zużył {{ r.batteryUsed }}% baterii</span> }
            <span class="ml-auto font-semibold" [class]="r.result === 'done' ? 'text-emerald-400' : r.result === null ? 'text-teal-300' : 'text-amber-300'">{{ resultText(r) }}</span>
          </div>
        } @empty {
          <p class="text-xs text-slate-500">Panel zapisze tu każde sprzątanie od teraz. Wcześniejszych odkurzacz nie pamięta.</p>
        }
      </div>
    </section>
  `,
})
export class VacuumPanel {
  readonly device = input.required<Device>();

  private readonly http = inject(HttpClient);
  private readonly confirm = inject(ConfirmDialog);

  readonly days = DAYS;
  /** null = konto bez dostępu do automatyzacji (harmonogram ukryty) albo jeszcze nie wczytano. */
  readonly schedules = signal<Automation[] | null>(null);
  readonly runs = signal<VacuumRun[]>([]);
  readonly draft = signal<Draft | null>(null);
  readonly busy = signal(false);
  readonly error = signal('');

  readonly modes = computed(() => this.device().vacuum_caps?.modes ?? []);
  readonly suctions = computed(() => this.device().vacuum_caps?.suction ?? []);

  private readonly id = computed(() => this.device().ieee_address);
  private readonly status = computed(() => this.device().vacuum_status);

  constructor() {
    effect(() => {
      this.id();
      untracked(() => {
        this.draft.set(null);
        void this.loadSchedules();
      });
    });
    // Zmiana stanu robota (ruszył, wrócił) zmienia historię
    effect(() => {
      this.id();
      this.status();
      untracked(() => void this.loadRuns());
    });
  }

  private async loadRuns(): Promise<void> {
    const id = this.id();
    try {
      const r = await firstValueFrom(this.http.get<{ runs: VacuumRun[] }>(`/api/devices/${encodeURIComponent(id)}/vacuum-runs`));
      if (id === this.id()) this.runs.set(r.runs);
    } catch {
      this.runs.set([]);
    }
  }

  private async loadSchedules(): Promise<void> {
    try {
      const r = await firstValueFrom(this.http.get<{ automations: Automation[] }>('/api/automations'));
      this.schedules.set(r.automations.filter((a) => a.trigger.kind === 'schedule' && !!this.startAction(a)).sort((a, b) => this.timeOf(a).localeCompare(this.timeOf(b))));
    } catch {
      this.schedules.set(null);
    }
  }

  private commandOf(act: AutomationAction): Record<string, unknown> | null {
    return act.kind === 'device_command' && act.deviceId === this.id() ? act.command : null;
  }

  /** Polecenie „sprzątaj” dla tego robota w danej automatyzacji. */
  private startAction(a: Automation): Record<string, unknown> | undefined {
    return a.actions.map((x) => this.commandOf(x)).find((c) => !!c && (c['state'] === 'ON' || c['vacuum_action'] === 'start' || !!c['vacuum_mode'])) ?? undefined;
  }

  private suctionOf(a: Automation): string {
    return String(a.actions.map((x) => this.commandOf(x)?.['vacuum_suction']).find(Boolean) ?? '');
  }

  timeOf(a: Automation): string {
    return a.trigger.kind === 'schedule' ? a.trigger.time.padStart(5, '0') : '';
  }

  modeLabel(m: string): string { return VACUUM_MODE_LABELS[m] ?? m; }
  suctionLabel(s: string): string { return VACUUM_SUCTION_LABELS[s] ?? s; }

  summary(a: Automation): string {
    const d = a.trigger.kind === 'schedule' ? a.trigger.days : [];
    const days = !d.length || d.length === 7 ? 'codziennie' : DAYS.filter((x) => d.includes(x.v)).map((x) => x.l).join(', ');
    const mode = this.modeLabel(String(this.startAction(a)?.['vacuum_mode'] ?? 'smart'));
    const suction = this.suctionOf(a);
    return [days, `tryb: ${mode.toLowerCase()}`, suction && `ssanie: ${this.suctionLabel(suction).toLowerCase()}`].filter(Boolean).join(' · ');
  }

  add(): void {
    this.error.set('');
    this.draft.set({ id: null, time: '10:00', days: DAYS.map((d) => d.v), mode: 'smart', suction: '' });
  }

  edit(a: Automation): void {
    if (a.trigger.kind !== 'schedule') return;
    this.error.set('');
    this.draft.set({
      id: a.id,
      time: this.timeOf(a),
      days: a.trigger.days.length ? [...a.trigger.days] : DAYS.map((d) => d.v),
      mode: String(this.startAction(a)?.['vacuum_mode'] ?? 'smart'),
      suction: this.suctionOf(a),
    });
  }

  patch(p: Partial<Draft>): void {
    this.draft.update((d) => (d ? { ...d, ...p } : d));
  }

  toggleDay(v: number): void {
    this.draft.update((d) => (d ? { ...d, days: d.days.includes(v) ? d.days.filter((x) => x !== v) : [...d.days, v] } : d));
  }

  async save(): Promise<void> {
    const d = this.draft();
    if (!d) return;
    const deviceId = this.id();
    const old = this.schedules()?.find((a) => a.id === d.id);
    const actions: AutomationAction[] = [];
    // Siła ssania osobno i najpierw: robot ma ją przyjąć, zanim ruszy
    if (d.suction) actions.push({ kind: 'device_command', deviceId, command: { vacuum_suction: d.suction } });
    actions.push({ kind: 'device_command', deviceId, command: d.mode === 'smart' ? { state: 'ON' } : { state: 'ON', vacuum_mode: d.mode } });
    const trigger = { kind: 'schedule' as const, time: d.time, days: d.days.length === 7 ? [] : [...d.days].sort() };
    // Inne akcje i warunki dodane w widoku Automatyzacje zostają
    const body = old
      ? { ...old, trigger, actions: [...actions, ...old.actions.filter((x) => { const c = this.commandOf(x); return !c || (!c['vacuum_suction'] && !c['vacuum_mode'] && c['state'] !== 'ON' && c['vacuum_action'] !== 'start'); })] }
      : { name: `Sprzątanie: ${this.device().friendly_name}`, enabled: true, trigger, conditions: { logic: 'AND', items: [] }, actions, room: this.device().room ?? null };
    if (await this.send(old ? 'PUT' : 'POST', old?.id ?? null, body)) this.draft.set(null);
  }

  toggle(a: Automation): void {
    void this.send('PUT', a.id, { ...a, enabled: !a.enabled });
  }

  async remove(a: Automation): Promise<void> {
    const ok = await this.confirm.ask({ title: 'Usunąć z harmonogramu?', message: `${this.timeOf(a)}, ${this.summary(a)}`, confirmLabel: 'Usuń', danger: true });
    if (ok) await this.send('DELETE', a.id);
  }

  private async send(method: 'POST' | 'PUT' | 'DELETE', id: string | null, body?: unknown): Promise<boolean> {
    this.busy.set(true);
    this.error.set('');
    try {
      await firstValueFrom(this.http.request(method, id ? `/api/automations/${encodeURIComponent(id)}` : '/api/automations', { body }));
      await this.loadSchedules();
      return true;
    } catch (e) {
      this.error.set((e as { error?: { message?: string } }).error?.message ?? 'Nie udało się zapisać harmonogramu.');
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  when(r: VacuumRun): string {
    return `${formatEuropeanDate(r.started)} ${format24hTime(r.started).slice(0, 5)}`;
  }

  resultText(r: VacuumRun): string {
    if (r.result === null) return 'w trakcie';
    if (r.result === 'done') return 'wrócił do bazy';
    return r.result === 'fault' ? `przerwane: ${vacuumFaultText(r.fault)}` : 'przerwane';
  }
}
