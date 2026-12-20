import { ChangeDetectionStrategy, Component, HostListener, OnInit, computed, inject, input, output, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Icon } from '../../utils/icon';
import type { Automation, AutomationAction, AutomationTrigger } from '../../models/automation.models';
import { PTZ_MANUAL_PAUSE_SEC, PTZ_OP_LABELS, type PtzActionOp, type PtzState, type PtzTour, type PtzTourStep } from '../../models/cctv-ptz.models';
import { Hint } from '../../utils/hint';

type PtzAction = Extract<AutomationAction, { kind: 'cctv_ptz' }>;

interface TourDraft {
  id?: string;
  name: string;
  loop: boolean;
  steps: PtzTourStep[];
}

interface ScheduleDraft {
  when: 'schedule' | 'sunrise' | 'sunset';
  time: string;
  days: number[];
  offsetMin: number;
  op: PtzActionOp;
  target: string;
}

const DAYS = [
  { v: 1, l: 'Pn' }, { v: 2, l: 'Wt' }, { v: 3, l: 'Śr' }, { v: 4, l: 'Cz' }, { v: 5, l: 'Pt' }, { v: 6, l: 'So' }, { v: 0, l: 'Nd' },
];

/**
 * Trasy (sekwencje pozycji z postojem, jednorazowo albo w pętli) i harmonogram obrotu kamery.
 * Harmonogram to zwykłe automatyzacje z akcją „obrót kamery”, więc widać je też w zakładce Automatyzacje.
 */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-ptz-planner',
  imports: [Hint, Icon],
  template: `
    <div class="fixed inset-0 z-[70] bg-black/75 flex items-center justify-center p-3" (click)="close()" (pointerdown)="$event.stopPropagation()">
      <div class="w-full max-w-2xl max-h-[92vh] overflow-hidden flex flex-col rounded-2xl bg-slate-900 border border-slate-700 shadow-2xl text-slate-200"
        (click)="$event.stopPropagation()" role="dialog" aria-modal="true" [attr.aria-label]="'Trasy i harmonogram — ' + cameraName()">
        <div class="px-5 py-3 border-b border-slate-800 flex items-center gap-3">
          <mat-icon class="text-rose-400">event_repeat</mat-icon>
          <div class="flex-1 min-w-0">
            <div class="font-bold text-white truncate">Trasy i harmonogram</div>
            <div class="text-[11px] text-slate-400 truncate">{{ cameraName() }}</div>
          </div>
          <button type="button" (click)="close()" class="p-1.5 rounded-lg hover:bg-white/10 cursor-pointer" aria-label="Zamknij"><mat-icon>close</mat-icon></button>
        </div>

        <div class="flex gap-1 px-5 pt-3">
          <button type="button" (click)="tab.set('tours')" class="tab" [class.tab-on]="tab() === 'tours'"><mat-icon class="text-base !w-4 !h-4">route</mat-icon>Trasy</button>
          <button type="button" (click)="tab.set('schedule')" class="tab" [class.tab-on]="tab() === 'schedule'"><mat-icon class="text-base !w-4 !h-4">schedule</mat-icon>Harmonogram</button>
        </div>

        <div class="flex-1 overflow-y-auto px-5 py-4 space-y-4 text-sm">
          @if (tab() === 'tours') {
            @if (state().presets.length === 0) {
              <div class="text-amber-200 bg-amber-950/50 border border-amber-800/50 rounded-xl px-3 py-2 text-xs">
                Trasa składa się z zapisanych pozycji. Najpierw ustaw kamerę krzyżakiem i zapisz kilka pozycji („Zapisz” w panelu obok podglądu).
              </div>
            }
            @if (tourDraft(); as d) {
              <div class="space-y-3 rounded-xl border border-slate-700 bg-slate-950/50 p-3">
                <div class="flex flex-wrap items-end gap-3">
                  <div class="flex-1 min-w-40">
                    <label class="lbl" for="tour-name">Nazwa trasy</label>
                    <input id="tour-name" class="field" [value]="d.name" (input)="patchTour({ name: val($event) })" placeholder="np. Obchód podwórka" maxlength="40" />
                  </div>
                  <label class="flex items-center gap-2 text-xs pb-2 cursor-pointer">
                    <input type="checkbox" class="accent-rose-500" [checked]="d.loop" (change)="patchTour({ loop: checked($event) })" />
                    <mat-icon class="text-base !w-4 !h-4 text-slate-400">repeat</mat-icon>W pętli (bez końca)
                  </label>
                </div>
                <div class="space-y-1.5">
                  <div class="lbl !mb-1">Kroki: pozycja i postój</div>
                  @for (s of d.steps; track $index; let i = $index, first = $first, last = $last) {
                    <div class="flex items-center gap-2">
                      <span class="w-5 text-right text-slate-500 text-xs">{{ i + 1 }}.</span>
                      <select class="field !w-auto flex-1 min-w-0" [value]="s.presetId" (change)="patchStep(i, { presetId: val($event) })" [attr.aria-label]="'Pozycja w kroku ' + (i + 1)">
                        @for (p of state().presets; track p.id) { <option [value]="p.id" [selected]="p.id === s.presetId">{{ p.name }}</option> }
                      </select>
                      <input type="number" min="1" max="3600" class="field !w-20" [value]="s.dwellSec" (input)="patchStep(i, { dwellSec: num($event) })" [attr.aria-label]="'Postój w kroku ' + (i + 1) + ' (sekundy)'" />
                      <span class="text-xs text-slate-500">s</span>
                      <button type="button" (click)="moveStep(i, -1)" [disabled]="first" class="icon-btn" aria-label="Wyżej"><mat-icon class="text-base !w-4 !h-4">arrow_upward</mat-icon></button>
                      <button type="button" (click)="moveStep(i, 1)" [disabled]="last" class="icon-btn" aria-label="Niżej"><mat-icon class="text-base !w-4 !h-4">arrow_downward</mat-icon></button>
                      <button type="button" (click)="removeStep(i)" class="icon-btn hover:!text-rose-300" aria-label="Usuń krok"><mat-icon class="text-base !w-4 !h-4">close</mat-icon></button>
                    </div>
                  }
                  <button type="button" (click)="addStep()" [disabled]="!state().presets.length" class="text-xs text-rose-300 hover:text-rose-200 cursor-pointer flex items-center gap-1 disabled:opacity-40">
                    <mat-icon class="text-sm !w-4 !h-4">add</mat-icon>Dodaj pozycję
                  </button>
                </div>
                <div appHint class="text-[11px] text-slate-500">
                  Postój liczy się od dojazdu kamery. Ruszenie kamery z panelu wstrzymuje trasę na {{ pauseMin }} min, potem jedzie dalej.
                </div>
                <div class="flex justify-end gap-2">
                  <button type="button" (click)="tourDraft.set(null)" class="btn-secondary">Anuluj</button>
                  <button type="button" (click)="saveTour()" [disabled]="saving()" class="btn-primary">{{ saving() ? 'Zapisywanie…' : 'Zapisz trasę' }}</button>
                </div>
              </div>
            } @else {
              <button type="button" (click)="newTour()" [disabled]="!state().presets.length" class="btn-primary flex items-center gap-1 disabled:opacity-40">
                <mat-icon class="text-base !w-4 !h-4">add</mat-icon>Nowa trasa
              </button>
            }

            <div class="space-y-2">
              @for (t of state().tours; track t.id) {
                <div class="flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-950/40 px-3 py-2">
                  <mat-icon class="text-slate-400 text-base !w-5 !h-5">{{ t.loop ? 'repeat' : 'route' }}</mat-icon>
                  <div class="flex-1 min-w-0">
                    <div class="font-semibold text-white truncate">{{ t.name }}
                      @if (state().running?.tourId === t.id) { <span class="ml-1 text-[10px] font-bold uppercase text-rose-300">jedzie</span> }
                    </div>
                    <div class="text-[11px] text-slate-400 truncate">{{ tourSummary(t) }}</div>
                  </div>
                  @if (state().running?.tourId === t.id) {
                    <button type="button" (click)="stopTour()" class="icon-btn !text-rose-300" [attr.aria-label]="'Zatrzymaj trasę ' + t.name" title="Zatrzymaj"><mat-icon>stop</mat-icon></button>
                  } @else {
                    <button type="button" (click)="startTour(t)" [disabled]="!t.steps.length" class="icon-btn !text-emerald-300" [attr.aria-label]="'Uruchom trasę ' + t.name" title="Uruchom"><mat-icon>play_arrow</mat-icon></button>
                  }
                  <button type="button" (click)="editTour(t)" class="icon-btn" [attr.aria-label]="'Edytuj trasę ' + t.name" title="Edytuj"><mat-icon class="text-base !w-5 !h-5">edit</mat-icon></button>
                  <button type="button" (click)="removeTour(t)" class="icon-btn hover:!text-rose-300" [attr.aria-label]="'Usuń trasę ' + t.name" title="Usuń"><mat-icon class="text-base !w-5 !h-5">delete</mat-icon></button>
                </div>
              } @empty {
                <div class="text-xs text-slate-500">Brak tras.</div>
              }
            </div>
          } @else {
            <p appHint class="text-xs text-slate-400">
              O wybranej godzinie (albo o wschodzie / zachodzie słońca) kamera obraca się na pozycję albo zaczyna lub kończy trasę.
              Np. „7:00 w dni robocze — uruchom trasę Obchód” i „22:00 — obróć na Brama”. Wpisy widać też w zakładce Automatyzacje.
            </p>

            @if (schedDraft(); as d) {
              <div class="space-y-3 rounded-xl border border-slate-700 bg-slate-950/50 p-3">
                <div class="flex flex-wrap items-end gap-3">
                  <div>
                    <label class="lbl" for="sched-when">Kiedy</label>
                    <select id="sched-when" class="field !w-auto" [value]="d.when" (change)="patchSched({ when: $any(val($event)) })">
                      <option value="schedule">O godzinie</option>
                      <option value="sunrise">O wschodzie słońca</option>
                      <option value="sunset">O zachodzie słońca</option>
                    </select>
                  </div>
                  @if (d.when === 'schedule') {
                    <div>
                      <label class="lbl" for="sched-time">Godzina</label>
                      <input id="sched-time" type="time" class="field !w-auto" [value]="d.time" (input)="patchSched({ time: val($event) })" />
                    </div>
                  } @else {
                    <div>
                      <label class="lbl" for="sched-off">Przesunięcie (min)</label>
                      <input id="sched-off" type="number" class="field !w-24" [value]="d.offsetMin" (input)="patchSched({ offsetMin: num($event) })" />
                    </div>
                  }
                </div>
                @if (d.when === 'schedule') {
                  <div>
                    <div class="lbl">Dni (żaden = codziennie)</div>
                    <div class="flex flex-wrap gap-1">
                      @for (day of days; track day.v) {
                        <button type="button" (click)="toggleDay(day.v)" class="px-2.5 py-1 rounded-lg border text-xs cursor-pointer"
                          [class.bg-rose-600]="d.days.includes(day.v)" [class.border-rose-500]="d.days.includes(day.v)" [class.text-white]="d.days.includes(day.v)"
                          [class.border-slate-700]="!d.days.includes(day.v)" [class.text-slate-400]="!d.days.includes(day.v)">{{ day.l }}</button>
                      }
                    </div>
                  </div>
                }
                <div class="flex flex-wrap items-end gap-3">
                  <div>
                    <label class="lbl" for="sched-op">Co zrobić</label>
                    <select id="sched-op" class="field !w-auto" [value]="d.op" (change)="setOp($any(val($event)))">
                      @for (o of ops; track o) { <option [value]="o" [selected]="o === d.op">{{ opLabels[o] }}</option> }
                    </select>
                  </div>
                  @if (d.op === 'preset') {
                    <div class="flex-1 min-w-40">
                      <label class="lbl" for="sched-target">Pozycja</label>
                      <select id="sched-target" class="field" [value]="d.target" (change)="patchSched({ target: val($event) })">
                        @for (p of state().presets; track p.id) { <option [value]="p.id" [selected]="p.id === d.target">{{ p.name }}</option> }
                      </select>
                    </div>
                  } @else if (d.op === 'tour') {
                    <div class="flex-1 min-w-40">
                      <label class="lbl" for="sched-target">Trasa</label>
                      <select id="sched-target" class="field" [value]="d.target" (change)="patchSched({ target: val($event) })">
                        @for (t of state().tours; track t.id) { <option [value]="t.id" [selected]="t.id === d.target">{{ t.name }}</option> }
                      </select>
                    </div>
                  }
                </div>
                <div class="flex justify-end gap-2">
                  <button type="button" (click)="schedDraft.set(null)" class="btn-secondary">Anuluj</button>
                  <button type="button" (click)="saveSchedule()" [disabled]="saving()" class="btn-primary">{{ saving() ? 'Zapisywanie…' : 'Dodaj do harmonogramu' }}</button>
                </div>
              </div>
            } @else {
              <button type="button" (click)="newSchedule()" class="btn-primary flex items-center gap-1"><mat-icon class="text-base !w-4 !h-4">add</mat-icon>Dodaj wpis</button>
            }

            <div class="space-y-2">
              @for (a of schedules(); track a.id) {
                <div class="flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-950/40 px-3 py-2" [class.opacity-50]="!a.enabled">
                  <mat-icon class="text-slate-400 text-base !w-5 !h-5">{{ a.trigger.kind === 'sun' ? (a.trigger.event === 'sunrise' ? 'wb_twilight' : 'bedtime') : 'schedule' }}</mat-icon>
                  <div class="flex-1 min-w-0">
                    <div class="font-semibold text-white truncate">{{ whenText(a.trigger) }} — {{ actionText(a) }}</div>
                    @if (a.lastResult) { <div class="text-[11px] text-slate-500 truncate">Ostatnio: {{ a.lastResult }}</div> }
                  </div>
                  <label class="flex items-center gap-1 text-xs cursor-pointer" [title]="a.enabled ? 'Wyłącz wpis' : 'Włącz wpis'">
                    <input type="checkbox" class="accent-rose-500" [checked]="a.enabled" (change)="toggleSchedule(a, checked($event))" [attr.aria-label]="'Wpis włączony: ' + whenText(a.trigger)" />
                  </label>
                  <button type="button" (click)="removeSchedule(a)" class="icon-btn hover:!text-rose-300" aria-label="Usuń wpis harmonogramu" title="Usuń"><mat-icon class="text-base !w-5 !h-5">delete</mat-icon></button>
                </div>
              } @empty {
                <div class="text-xs text-slate-500">Brak wpisów w harmonogramie tej kamery.</div>
              }
            </div>
          }

          @if (error(); as e) { <div class="text-rose-300 text-xs bg-rose-950/60 rounded-lg px-3 py-2">{{ e }}</div> }
        </div>
      </div>
    </div>
  `,
  styles: [
    `.lbl { display:block; font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:.05em; color:#94a3b8; margin-bottom:.35rem; }
     .field { width:100%; background:#020617; border:1px solid #334155; border-radius:.6rem; padding:.45rem .6rem; color:#e2e8f0; font-size:.85rem; }
     .field:focus { outline:none; border-color:#f43f5e; }
     .btn-primary { background:#e11d48; color:#fff; font-weight:700; font-size:.85rem; padding:.5rem 1rem; border-radius:.75rem; cursor:pointer; }
     .btn-primary:disabled { opacity:.5; cursor:default; }
     .btn-secondary { background:#1e293b; color:#cbd5e1; font-size:.85rem; padding:.5rem 1rem; border-radius:.75rem; cursor:pointer; }
     .tab { display:flex; align-items:center; gap:.35rem; padding:.4rem .8rem; border-radius:.6rem; font-size:.8rem; color:#94a3b8; cursor:pointer; }
     .tab-on { background:#1e293b; color:#fff; font-weight:700; }
     .icon-btn { padding:.3rem; border-radius:.5rem; color:#94a3b8; cursor:pointer; display:flex; }
     .icon-btn:hover { background:rgba(255,255,255,.08); color:#fff; }
     .icon-btn:disabled { opacity:.3; cursor:default; }`,
  ],
})
export class PtzPlanner implements OnInit {
  private readonly http = inject(HttpClient);

  readonly cameraId = input.required<string>();
  readonly cameraName = input('');
  readonly state = input.required<PtzState>();
  readonly changed = output<PtzState>();
  readonly closed = output<void>();

  readonly days = DAYS;
  readonly ops: PtzActionOp[] = ['tour', 'preset', 'stop_tour', 'home'];
  readonly opLabels = PTZ_OP_LABELS;
  readonly pauseMin = PTZ_MANUAL_PAUSE_SEC / 60;

  readonly tab = signal<'tours' | 'schedule'>('tours');
  readonly tourDraft = signal<TourDraft | null>(null);
  readonly schedDraft = signal<ScheduleDraft | null>(null);
  readonly automations = signal<Automation[]>([]);
  readonly saving = signal(false);
  readonly error = signal<string | null>(null);

  /** Wpisy harmonogramu tej kamery: automatyzacje czasowe z akcją obrotu. */
  readonly schedules = computed(() =>
    this.automations().filter(
      (a) => (a.trigger.kind === 'schedule' || a.trigger.kind === 'sun') && a.actions.some((x) => x.kind === 'cctv_ptz' && x.cameraId === this.cameraId()),
    ),
  );

  ngOnInit(): void {
    void this.loadAutomations();
  }

  @HostListener('document:keydown.escape', ['$event'])
  onEscape(e: Event): void {
    e.stopImmediatePropagation();
    this.close();
  }

  close(): void {
    this.closed.emit();
  }

  val(e: Event): string {
    return (e.target as HTMLInputElement | HTMLSelectElement).value;
  }
  num(e: Event): number {
    return Number((e.target as HTMLInputElement).value);
  }
  checked(e: Event): boolean {
    return (e.target as HTMLInputElement).checked;
  }

  private presetName(id: string): string {
    return this.state().presets.find((p) => p.id === id)?.name ?? '(usunięta)';
  }

  tourSummary(t: PtzTour): string {
    if (!t.steps.length) return 'brak pozycji — edytuj trasę';
    const total = t.steps.reduce((s, x) => s + x.dwellSec, 0);
    return `${t.steps.map((s) => `${this.presetName(s.presetId)} ${s.dwellSec} s`).join(' → ')}${t.loop ? ' ↻' : ''} · postoje razem ${fmtDuration(total)}`;
  }

  // --- trasy ---

  newTour(): void {
    const presets = this.state().presets;
    this.tourDraft.set({ name: '', loop: true, steps: presets.slice(0, 2).map((p) => ({ presetId: p.id, dwellSec: 15 })) });
  }

  editTour(t: PtzTour): void {
    this.tourDraft.set(structuredClone({ id: t.id, name: t.name, loop: t.loop, steps: t.steps }));
  }

  patchTour(p: Partial<TourDraft>): void {
    this.tourDraft.update((d) => (d ? { ...d, ...p } : d));
  }

  patchStep(i: number, p: Partial<PtzTourStep>): void {
    this.tourDraft.update((d) => (d ? { ...d, steps: d.steps.map((s, j) => (j === i ? { ...s, ...p } : s)) } : d));
  }

  addStep(): void {
    const presets = this.state().presets;
    this.tourDraft.update((d) => {
      if (!d || !presets.length) return d;
      // Kolejna pozycja z listy po ostatnio dodanej — zwykle tak buduje się obchód
      const last = d.steps.at(-1)?.presetId;
      const next = presets[(presets.findIndex((p) => p.id === last) + 1) % presets.length];
      return { ...d, steps: [...d.steps, { presetId: next.id, dwellSec: d.steps.at(-1)?.dwellSec ?? 15 }] };
    });
  }

  removeStep(i: number): void {
    this.tourDraft.update((d) => (d ? { ...d, steps: d.steps.filter((_, j) => j !== i) } : d));
  }

  moveStep(i: number, delta: number): void {
    this.tourDraft.update((d) => {
      if (!d) return d;
      const steps = [...d.steps];
      const j = i + delta;
      if (j < 0 || j >= steps.length) return d;
      [steps[i], steps[j]] = [steps[j], steps[i]];
      return { ...d, steps };
    });
  }

  async saveTour(): Promise<void> {
    const d = this.tourDraft();
    if (!d) return;
    if (!d.name.trim()) return void this.error.set('Podaj nazwę trasy.');
    if (await this.stateCall(this.http.post<{ state: PtzState }>(this.url('/ptz/tours'), d))) this.tourDraft.set(null);
  }

  async removeTour(t: PtzTour): Promise<void> {
    const used = this.automations().some((a) => a.actions.some((x) => x.kind === 'cctv_ptz' && x.target === t.id));
    if (!confirm(`Usunąć trasę „${t.name}”?${used ? '\nUżywa jej harmonogram — ten wpis przestanie działać.' : ''}`)) return;
    await this.stateCall(this.http.delete<{ state: PtzState }>(this.url(`/ptz/tours/${encodeURIComponent(t.id)}`)));
  }

  startTour(t: PtzTour): void {
    void this.stateCall(this.http.post<{ state: PtzState }>(this.url(`/ptz/tours/${encodeURIComponent(t.id)}/start`), {}));
  }

  stopTour(): void {
    void this.stateCall(this.http.post<{ state: PtzState }>(this.url('/ptz/tours-stop'), {}));
  }

  private async stateCall(req: ReturnType<HttpClient['post']>): Promise<boolean> {
    this.saving.set(true);
    this.error.set(null);
    try {
      const res = (await firstValueFrom(req)) as { state: PtzState };
      if (res.state) this.changed.emit(res.state);
      return true;
    } catch (err) {
      this.error.set(message(err));
      return false;
    } finally {
      this.saving.set(false);
    }
  }

  private url(path: string): string {
    return `/api/cctv/cameras/${encodeURIComponent(this.cameraId())}${path}`;
  }

  // --- harmonogram ---

  private async loadAutomations(): Promise<void> {
    try {
      const res = await firstValueFrom(this.http.get<{ automations: Automation[] }>('/api/automations'));
      this.automations.set(res.automations ?? []);
    } catch (err) {
      this.error.set(message(err));
    }
  }

  newSchedule(): void {
    const st = this.state();
    const op: PtzActionOp = st.tours.length ? 'tour' : st.presets.length ? 'preset' : 'home';
    this.schedDraft.set({ when: 'schedule', time: '07:00', days: [], offsetMin: 0, op, target: this.defaultTarget(op) });
  }

  private defaultTarget(op: PtzActionOp): string {
    if (op === 'tour') return this.state().tours[0]?.id ?? '';
    if (op === 'preset') return this.state().presets[0]?.id ?? '';
    return '';
  }

  patchSched(p: Partial<ScheduleDraft>): void {
    this.schedDraft.update((d) => (d ? { ...d, ...p } : d));
  }

  setOp(op: PtzActionOp): void {
    this.patchSched({ op, target: this.defaultTarget(op) });
  }

  toggleDay(v: number): void {
    this.schedDraft.update((d) => (d ? { ...d, days: d.days.includes(v) ? d.days.filter((x) => x !== v) : [...d.days, v].sort() } : d));
  }

  whenText(t: AutomationTrigger): string {
    if (t.kind === 'schedule') {
      const days = t.days.length ? ` (${DAYS.filter((d) => t.days.includes(d.v)).map((d) => d.l).join(', ')})` : ' codziennie';
      return `${t.time}${days}`;
    }
    if (t.kind === 'sun') {
      const off = t.offsetMin ? ` ${t.offsetMin > 0 ? '+' : '−'}${Math.abs(t.offsetMin)} min` : '';
      return `${t.event === 'sunrise' ? 'Wschód' : 'Zachód'} słońca${off}`;
    }
    return '';
  }

  actionText(a: Automation): string {
    const act = a.actions.find((x): x is PtzAction => x.kind === 'cctv_ptz' && x.cameraId === this.cameraId());
    if (!act) return '';
    if (act.op === 'preset') return `obróć na „${this.presetName(act.target ?? '')}”`;
    if (act.op === 'tour') return `trasa „${this.state().tours.find((t) => t.id === act.target)?.name ?? '(usunięta)'}”`;
    return PTZ_OP_LABELS[act.op].toLowerCase();
  }

  async saveSchedule(): Promise<void> {
    const d = this.schedDraft();
    if (!d) return;
    if ((d.op === 'preset' || d.op === 'tour') && !d.target) return void this.error.set(d.op === 'tour' ? 'Najpierw utwórz trasę.' : 'Najpierw zapisz pozycję.');
    if (d.when === 'schedule' && !/^\d{1,2}:\d{2}$/.test(d.time)) return void this.error.set('Podaj godzinę.');
    const trigger: AutomationTrigger =
      d.when === 'schedule' ? { kind: 'schedule', time: d.time, days: d.days } : { kind: 'sun', event: d.when, offsetMin: d.offsetMin || 0 };
    const action: PtzAction = { kind: 'cctv_ptz', cameraId: this.cameraId(), op: d.op, ...(d.target ? { target: d.target } : {}) };
    const body = {
      name: `Kamera ${this.cameraName()}: ${this.whenText(trigger)}`,
      enabled: true,
      trigger,
      conditions: { logic: 'AND', items: [] },
      actions: [action],
      cooldownSec: 60,
    };
    this.saving.set(true);
    this.error.set(null);
    try {
      await firstValueFrom(this.http.post('/api/automations', body));
      this.schedDraft.set(null);
      await this.loadAutomations();
    } catch (err) {
      this.error.set(message(err));
    } finally {
      this.saving.set(false);
    }
  }

  async toggleSchedule(a: Automation, enabled: boolean): Promise<void> {
    try {
      await firstValueFrom(this.http.put(`/api/automations/${encodeURIComponent(a.id)}`, { ...a, enabled }));
      await this.loadAutomations();
    } catch (err) {
      this.error.set(message(err));
    }
  }

  async removeSchedule(a: Automation): Promise<void> {
    if (!confirm(`Usunąć wpis „${this.whenText(a.trigger)} — ${this.actionText(a)}”?`)) return;
    try {
      await firstValueFrom(this.http.delete(`/api/automations/${encodeURIComponent(a.id)}`));
      await this.loadAutomations();
    } catch (err) {
      this.error.set(message(err));
    }
  }
}

function message(err: unknown): string {
  const e = err as { error?: { message?: string } };
  return e?.error?.message || 'Nie udało się zapisać.';
}

function fmtDuration(sec: number): string {
  if (sec < 60) return `${sec} s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m} min ${s} s` : `${m} min`;
}
