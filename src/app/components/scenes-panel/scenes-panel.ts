import { ChangeDetectionStrategy, Component, DestroyRef, PLATFORM_ID, computed, effect, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Icon } from '../../utils/icon';
import { Telemetry } from '../../services/telemetry';
import { SCENE_ICONS, type Automation } from '../../models/automation.models';
import { CollapsibleSection } from '../collapsible-section/collapsible-section';

type RunState = 'running' | 'ok' | 'partial' | 'error';

/** Sekcja „Sceny” na Pulpicie: przyciski uruchamiające automatyzacje oznaczone w edytorze jako sceny. */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-scenes-panel',
  imports: [Icon, CollapsibleSection],
  template: `
    @if (scenes().length) {
      <app-collapsible-section sectionId="dashboard.scenes" title="Sceny" icon="touch_app" iconClass="text-fuchsia-400">
        <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
          @for (s of scenes(); track s.id) {
            <button type="button" (click)="run(s)" [disabled]="states()[s.id] === 'running'" [title]="s.name"
              class="flex items-center gap-3 p-3 rounded-xl bg-slate-950 border text-left cursor-pointer transition-colors active:bg-slate-800 disabled:cursor-wait"
              [class]="borderOf(states()[s.id])">
              <span class="w-10 h-10 shrink-0 rounded-lg bg-slate-900 border border-slate-800 flex items-center justify-center">
                @switch (states()[s.id]) {
                  @case ('running') { <mat-icon class="animate-spin text-slate-300">sync</mat-icon> }
                  @case ('ok') { <mat-icon class="text-emerald-400">check_circle</mat-icon> }
                  @case ('partial') { <mat-icon class="text-amber-400">error</mat-icon> }
                  @case ('error') { <mat-icon class="text-rose-400">error</mat-icon> }
                  @default { <mat-icon [style.color]="colorOf(s)">{{ s.scene!.icon }}</mat-icon> }
                }
              </span>
              <span class="min-w-0">
                <span class="block text-sm font-bold text-white leading-tight line-clamp-2">{{ s.name }}</span>
                @if (s.room) { <span class="block text-[11px] text-slate-400 truncate">{{ s.room }}</span> }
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
      const res = await firstValueFrom(this.http.get<{ automations: Automation[] }>('/api/automations'));
      this.automations.set(res.automations ?? []);
    } catch {
      // brak połączenia — zostają poprzednie przyciski
    }
  }

  async run(s: Automation): Promise<void> {
    if (this.states()[s.id] === 'running') return;
    clearTimeout(this.timers.get(s.id));
    this.problem.set(null);
    this.setState(s.id, 'running');
    try {
      const res = await firstValueFrom(this.http.post<{ failed?: string[] }>(`/api/automations/${encodeURIComponent(s.id)}/run`, {}));
      const failed = res.failed ?? [];
      this.setState(s.id, failed.length ? 'partial' : 'ok');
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

  borderOf(state: RunState | undefined): string {
    if (state === 'ok') return 'border-emerald-700';
    if (state === 'partial') return 'border-amber-700';
    if (state === 'error') return 'border-rose-700';
    return 'border-slate-800 hover:border-fuchsia-700';
  }
}
