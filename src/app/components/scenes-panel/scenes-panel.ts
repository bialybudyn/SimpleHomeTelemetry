import { ChangeDetectionStrategy, Component, DestroyRef, PLATFORM_ID, computed, effect, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Icon } from '../../utils/icon';
import { Telemetry } from '../../services/telemetry';
import { SCENE_ICONS, type Automation, type SceneRunInfo } from '../../models/automation.models';
import { CollapsibleSection } from '../collapsible-section/collapsible-section';
import { HelpIcon } from '../help-icon/help-icon';

type RunState = 'running' | 'ok' | 'partial' | 'error';

/** Sekcja „Sceny” na Pulpicie: przyciski uruchamiające automatyzacje oznaczone w edytorze jako sceny. */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-scenes-panel',
  imports: [Icon, CollapsibleSection, HelpIcon],
  template: `
    @if (scenes().length) {
      <app-collapsible-section sectionId="dashboard.scenes" title="Sceny" icon="touch_app" iconClass="text-fuchsia-400">
        <app-help-icon section-actions topic="scenes" />
        <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
          @for (s of scenes(); track s.id) {
            <button type="button" (click)="press(s)" [disabled]="states()[s.id] === 'running' || !!running()[s.id]?.ending" [title]="running()[s.id] ? 'Zakończ: ' + s.name : s.name"
              class="flex items-center gap-3 p-3 rounded-xl bg-slate-950 border text-left cursor-pointer transition-colors active:bg-slate-800 disabled:cursor-wait"
              [class]="borderOf(states()[s.id], !!running()[s.id])">
              <span class="w-10 h-10 shrink-0 rounded-lg bg-slate-900 border border-slate-800 flex items-center justify-center">
                @switch (states()[s.id]) {
                  @case ('running') { <mat-icon class="animate-spin text-slate-300">sync</mat-icon> }
                  @case ('ok') { <mat-icon class="text-emerald-400">check_circle</mat-icon> }
                  @case ('partial') { <mat-icon class="text-amber-400">error</mat-icon> }
                  @case ('error') { <mat-icon class="text-rose-400">error</mat-icon> }
                  @default { <mat-icon [style.color]="colorOf(s)" [class.animate-pulse]="!!running()[s.id]">{{ s.scene!.icon }}</mat-icon> }
                }
              </span>
              <span class="min-w-0">
                <span class="block text-sm font-bold text-white leading-tight line-clamp-2">{{ s.name }}</span>
                @if (running()[s.id]; as r) {
                  <span class="block text-[11px] text-orange-300">{{ progress(s, r) }}</span>
                } @else if (s.room) { <span class="block text-[11px] text-slate-400 truncate">{{ s.room }}</span> }
              </span>
            </button>
          }
        </div>
        <div aria-live="polite">
          @if (problem(); as p) { <div class="mt-3 text-xs text-amber-300">{{ p }}</div> }
        </div>
      </app-collapsible-section>
    }
  `,
})
export class ScenesPanel {
  private readonly http = inject(HttpClient);
  private readonly telemetry = inject(Telemetry);
  private readonly automations = signal<Automation[]>([]);
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  readonly scenes = computed(() => this.automations().filter((a) => a.scene && a.enabled).sort((a, b) => a.name.localeCompare(b.name, 'pl', { numeric: true })));
  readonly states = signal<Record<string, RunState | undefined>>({});
  /** Trwające sceny z automatycznym końcem. */
  readonly running = signal<Record<string, SceneRunInfo | undefined>>({});
  readonly problem = signal<string | null>(null);

  constructor() {
    if (isPlatformBrowser(inject(PLATFORM_ID))) {
      effect(() => {
        this.telemetry.automationsVersion();
        void this.load();
      });
    }
    inject(DestroyRef).onDestroy(() => this.timers.forEach((t) => clearTimeout(t)));
  }

  private async load(): Promise<void> {
    try {
      const res = await firstValueFrom(this.http.get<{ automations: Automation[]; running?: SceneRunInfo[] }>('/api/automations'));
      this.automations.set(res.automations ?? []);
      this.running.set(Object.fromEntries((res.running ?? []).map((r) => [r.id, r])));
    } catch {
      // brak połączenia — zostają poprzednie przyciski
    }
  }

  /** Trwającą scenę naciśnięcie kończy, pozostałe uruchamia. */
  press(s: Automation): void {
    void (this.running()[s.id] ? this.stop(s) : this.run(s));
  }

  private async stop(s: Automation): Promise<void> {
    this.problem.set(null);
    this.setState(s.id, 'running');
    try {
      await firstValueFrom(this.http.post(`/api/automations/${encodeURIComponent(s.id)}/stop`, {}));
    } catch {
      this.problem.set(`Nie udało się zakończyć sceny „${s.name}”. Sprawdź połączenie z panelem.`);
    }
    this.setState(s.id, undefined);
    void this.load();
  }

  /** „19,8 → 21 · do 20:15”; sam czas, gdy koniec nie zależy od liczby. */
  progress(s: Automation, r: SceneRunInfo): string {
    if (r.ending) return 'Wyłączam…';
    const until = `do ${new Date(r.deadline).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' })}`;
    const c = s.until?.items[0];
    const now = c && (this.telemetry.devices().find((d) => d.ieee_address === c.deviceId) as unknown as Record<string, unknown> | undefined)?.[c.attribute];
    return typeof now === 'number' && typeof c?.value === 'number' ? `${now.toLocaleString('pl-PL', { maximumFractionDigits: 1 })} → ${c.value.toLocaleString('pl-PL')} · ${until}` : `Trwa · ${until}`;
  }

  async run(s: Automation): Promise<void> {
    if (this.states()[s.id] === 'running') return;
    clearTimeout(this.timers.get(s.id));
    this.problem.set(null);
    this.setState(s.id, 'running');
    try {
      const res = await firstValueFrom(this.http.post<{ failed?: string[]; skipped?: string }>(`/api/automations/${encodeURIComponent(s.id)}/run`, {}));
      const failed = res.failed ?? [];
      this.setState(s.id, failed.length || res.skipped ? 'partial' : 'ok');
      if (res.skipped) this.problem.set(`„${s.name}” — nie uruchamiam: ${res.skipped}.`);
      if (failed.length) this.problem.set(`„${s.name}” — nie udało się: ${failed.join('; ')}`);
    } catch {
      this.setState(s.id, 'error');
      this.problem.set(`Nie udało się uruchomić sceny „${s.name}”. Sprawdź połączenie z panelem.`);
    }
    this.timers.set(s.id, setTimeout(() => this.setState(s.id, undefined), 4000));
  }

  private setState(id: string, state: RunState | undefined): void {
    this.states.update((m) => ({ ...m, [id]: state }));
  }

  colorOf(s: Automation): string {
    return SCENE_ICONS.find((i) => i.icon === s.scene?.icon)?.color ?? '#7dd3fc';
  }

  borderOf(state: RunState | undefined, active = false): string {
    if (state === 'ok') return 'border-emerald-700';
    if (state === 'partial') return 'border-amber-700';
    if (state === 'error') return 'border-rose-700';
    if (active) return 'border-orange-600';
    return 'border-slate-800 hover:border-fuchsia-700';
  }
}
