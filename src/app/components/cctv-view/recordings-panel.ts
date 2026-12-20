import { ChangeDetectionStrategy, Component, ElementRef, OnDestroy, OnInit, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Icon } from '../../utils/icon';
import { ScheduleEditor } from './schedule-editor';
import type { CameraSchedule, ScheduleState, SunInfo } from '../../models/cctv-schedule.models';
import type {
  RecordingEvent,
  RecordingEventKind,
  RecordingSegment,
  RecordingSettings,
  RecordingTimeline,
  RecordingUsage,
} from '../../models/cctv-recording.models';
import { Hint } from '../../utils/hint';

type Mode = 'off' | 'continuous' | 'events';

const DAY = 86_400_000;
const HOUR = 3_600_000;

const KINDS: { k: RecordingEventKind; l: string; color: string; icon: string; vendor?: true }[] = [
  { k: 'person', l: 'osoba', color: '#f43f5e', icon: 'person' },
  { k: 'motion', l: 'ruch', color: '#f59e0b', icon: 'directions_run' },
  { k: 'zone', l: 'strefa', color: '#e879f9', icon: 'policy', vendor: true },
  { k: 'line', l: 'linia', color: '#facc15', icon: 'timeline', vendor: true },
  { k: 'face', l: 'twarz', color: '#fb7185', icon: 'face', vendor: true },
  { k: 'tamper', l: 'zasłonięcie', color: '#a3a3a3', icon: 'visibility_off', vendor: true },
  { k: 'sensor', l: 'czujnik', color: '#38bdf8', icon: 'sensors' },
  { k: 'alarm', l: 'alarm', color: '#dc2626', icon: 'warning' },
];

const startOfDay = (ms: number): number => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
const pad = (n: number) => String(n).padStart(2, '0');
const hms = (ms: number) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
const hm = (ms: number) => hms(ms).slice(0, 5);

interface Seg extends Omit<RecordingSegment, 'start' | 'end'> {
  start: number;
  end: number;
}
interface Ev extends Omit<RecordingEvent, 'at'> {
  at: number;
}

/**
 * Nagrania kamery z dysku serwera: oś czasu doby z nagranymi odcinkami i zdarzeniami
 * (osoba, ruch, czujnik, alarm panelu), odtwarzacz z przechodzeniem do następnego pliku,
 * tryb nagrywania kamery i rotacja (limit GB / dni).
 */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-recordings-panel',
  imports: [Hint, Icon, ScheduleEditor],
  template: `
    <div class="fixed inset-0 z-[70] bg-black/80 flex items-center justify-center p-2 sm:p-3" (click)="closed.emit()" (pointerdown)="$event.stopPropagation()">
      <div class="w-full max-w-4xl max-h-[96vh] overflow-hidden flex flex-col rounded-2xl bg-slate-900 border border-slate-700 shadow-2xl text-slate-200" (click)="$event.stopPropagation()">
        <div class="flex items-center justify-between gap-3 px-4 py-2.5 border-b border-slate-800">
          <div class="min-w-0 font-bold text-white truncate flex items-center gap-2">
            <mat-icon class="text-rose-300">video_library</mat-icon> Nagrania — {{ cameraName() }}
            @if (tl()?.recording) {
              <span class="text-[11px] font-normal text-rose-300 flex items-center gap-1"><span class="w-2 h-2 rounded-full bg-rose-500 animate-pulse"></span>nagrywa</span>
            }
          </div>
          <button (click)="closed.emit()" class="p-2 rounded-lg hover:bg-white/10 cursor-pointer" title="Zamknij"><mat-icon>close</mat-icon></button>
        </div>

        <div class="overflow-y-auto p-3 space-y-3 text-sm">
          <!-- tryb nagrywania -->
          <div class="flex flex-wrap items-center gap-1.5 text-xs">
            <span class="text-slate-400 mr-1">Nagrywanie:</span>
            @for (m of modes; track m.v) {
              <button (click)="setMode(m.v)" [disabled]="busy()" class="px-2.5 py-1 rounded-lg border cursor-pointer disabled:opacity-50"
                [class]="mode() === m.v ? 'bg-rose-600 border-rose-500 text-white' : 'border-slate-700 text-slate-300 hover:bg-white/5'" [title]="m.t">{{ m.l }}</button>
            }
            @if (hasSub() && mode() !== 'off') {
              <label class="flex items-center gap-1.5 ml-2 text-slate-400" title="Strumień pomocniczy zajmuje kilka razy mniej miejsca, ale ma niższą rozdzielczość">
                <input type="checkbox" class="accent-rose-500" [checked]="quality() === 'sub'" (change)="setQuality($any($event.target).checked ? 'sub' : 'main')" />mniejsza jakość (mniej miejsca)
              </label>
            }
          </div>
          @if (mode() !== 'off') {
            <details class="rounded-lg border border-slate-800 p-2.5" [open]="!!sched()">
              <summary class="cursor-pointer text-xs text-slate-300 flex items-center gap-1.5">
                <mat-icon class="text-sm !w-4 !h-4">schedule</mat-icon> Harmonogram nagrywania
                <span class="text-slate-500">— {{ schedSummary() }}</span>
              </summary>
              <div class="mt-2">
                <app-schedule-editor [value]="sched()" [sun]="sun()" [state]="scheduleState()" verb="nagrywa" [disabled]="busy()" (changed)="setSchedule($event)" />
                <p appHint class="mt-1.5 text-[11px] text-slate-500">Poza harmonogramem kamera nie nagrywa i nic nie trafia na dysk. Podgląd na żywo działa zawsze.</p>
              </div>
            </details>
          }
          @if (mode() !== 'off' && tl()?.error) {
            <div class="p-2 rounded-lg bg-amber-950/40 border border-amber-800/60 text-[11px] text-amber-200">Nie nagrywa: {{ tl()!.error }}</div>
          }

          <!-- odtwarzacz -->
          <div class="relative rounded-xl overflow-hidden bg-black aspect-video">
            <video #video class="w-full h-full" controls playsinline muted (timeupdate)="onTime()" (ended)="onEnded()" (loadedmetadata)="onLoaded()" (error)="onVideoError()"></video>
            @if (!playing()) {
              <div class="absolute inset-0 flex items-center justify-center text-slate-500 text-xs text-center px-6 pointer-events-none">
                {{ segs().length ? 'Kliknij na osi czasu albo w zdarzenie, żeby odtworzyć.' : mode() === 'off' ? 'Włącz nagrywanie powyżej — nagrania pojawią się tutaj.' : 'Brak nagrań w tym dniu.' }}
              </div>
            } @else {
              <div class="absolute top-2 left-2 px-2 py-0.5 rounded bg-black/60 text-white text-xs font-mono pointer-events-none">{{ fmtDate(playhead()) }} {{ hmsOf(playhead()) }}</div>
            }
            @if (note()) {
              <div class="absolute bottom-12 left-1/2 -translate-x-1/2 px-2 py-1 rounded bg-black/70 text-amber-200 text-[11px] pointer-events-none">{{ note() }}</div>
            }
          </div>

          <!-- nawigacja -->
          <div class="flex flex-wrap items-center gap-1.5 text-xs">
            <button (click)="shiftDay(-1)" class="p-1 rounded-lg hover:bg-white/10 cursor-pointer" title="Poprzedni dzień"><mat-icon>chevron_left</mat-icon></button>
            <input type="date" [value]="dateValue()" (change)="pickDate($any($event.target).value)" class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-white" />
            <button (click)="shiftDay(1)" [disabled]="isToday()" class="p-1 rounded-lg hover:bg-white/10 cursor-pointer disabled:opacity-30" title="Następny dzień"><mat-icon>chevron_right</mat-icon></button>
            @if (!isToday()) { <button (click)="goToday()" class="px-2 py-1 rounded-lg border border-slate-700 hover:bg-white/5 cursor-pointer">dziś</button> }
            <span class="ml-auto text-slate-500">Skala:</span>
            @for (z of zooms; track z.h) {
              <button (click)="setZoom(z.h)" class="px-2 py-1 rounded-lg border cursor-pointer" [class]="zoom() === z.h ? 'bg-slate-700 border-slate-500 text-white' : 'border-slate-700 text-slate-400 hover:bg-white/5'">{{ z.l }}</button>
            }
            @if (zoom() < 24) {
              <button (click)="pan(-1)" class="p-1 rounded-lg hover:bg-white/10 cursor-pointer" title="Wcześniej"><mat-icon class="text-base">skip_previous</mat-icon></button>
              <button (click)="pan(1)" class="p-1 rounded-lg hover:bg-white/10 cursor-pointer" title="Później"><mat-icon class="text-base">skip_next</mat-icon></button>
            }
          </div>

          <!-- oś czasu -->
          <div>
            <div #bar class="relative h-16 rounded-lg bg-slate-950 border border-slate-800 cursor-crosshair select-none overflow-hidden" (click)="onBarClick($event)"
              (pointermove)="hover.set(barTime($event))" (pointerleave)="hover.set(null)">
              @for (b of blocks(); track b.start) {
                <div class="absolute bottom-0 h-9 bg-emerald-600/60 border-y border-emerald-500/60" [style.left.%]="pct(b.start)" [style.width.%]="Math.max(0.15, pct(b.end) - pct(b.start))"></div>
              }
              @for (e of visibleEvents(); track $index) {
                <div class="absolute top-0 bottom-0 w-[2px] -ml-px" [style.left.%]="pct(e.at)" [style.background]="colorOf(e.kind)" [title]="hmsOf(e.at) + ' · ' + e.label"></div>
                <div class="absolute top-0.5 w-2.5 h-2.5 -ml-[5px] rounded-full ring-1 ring-black" [style.left.%]="pct(e.at)" [style.background]="colorOf(e.kind)"></div>
              }
              @if (playing() && playhead() >= viewStart() && playhead() <= viewEnd()) {
                <div class="absolute top-0 bottom-0 w-0.5 bg-white shadow-[0_0_4px_white]" [style.left.%]="pct(playhead())"></div>
              }
              @if (isToday() && now() <= viewEnd()) {
                <div class="absolute top-0 bottom-0 right-0 bg-slate-800/40" [style.left.%]="pct(now())"></div>
              }
              @if (hover(); as h) {
                <div class="absolute top-0 bottom-0 w-px bg-white/30 pointer-events-none" [style.left.%]="pct(h)"></div>
                <div class="absolute bottom-0.5 px-1 rounded bg-black/70 text-[10px] font-mono text-white pointer-events-none -translate-x-1/2" [style.left.%]="Math.min(95, Math.max(5, pct(h)))">{{ hmOf(h) }}</div>
              }
            </div>
            <div class="relative h-4 text-[10px] text-slate-500 font-mono">
              @for (t of ticks(); track t) {
                <span class="absolute -translate-x-1/2" [style.left.%]="pct(t)">{{ hmOf(t) }}</span>
              }
            </div>
          </div>

          <!-- legenda / filtr + zdarzenia -->
          <div class="flex flex-wrap items-center gap-1.5 text-[11px]">
            @for (k of kinds; track k.k) {
              <!-- Wykrycia z API Hikvision/Hanwha tylko, gdy jakieś są -->
              @if (!k.vendor || countOf(k.k)) {
                <button (click)="toggleKind(k.k)" class="px-2 py-0.5 rounded-full border flex items-center gap-1 cursor-pointer"
                  [class]="hidden().includes(k.k) ? 'border-slate-800 text-slate-600' : 'border-slate-600 text-slate-200'">
                  <span class="w-2 h-2 rounded-full" [style.background]="k.color"></span>{{ k.l }} ({{ countOf(k.k) }})
                </button>
              }
            }
            <span class="flex items-center gap-1 text-slate-500 ml-1"><span class="w-3 h-2 bg-emerald-600/60 border border-emerald-500/60"></span>nagranie</span>
            @if (current(); as s) {
              <a [href]="fileUrl(s.file) + '?download=1'" class="ml-auto px-2 py-0.5 rounded-lg border border-slate-700 hover:bg-white/5 flex items-center gap-1 text-slate-300" title="Pobierz odtwarzaną minutę (MP4)">
                <mat-icon class="text-sm !w-4 !h-4">download</mat-icon>pobierz {{ hmOf(s.start) }}
              </a>
            }
          </div>
          @if (listed().length) {
            <div class="max-h-40 overflow-y-auto rounded-lg border border-slate-800 divide-y divide-slate-800/70">
              @for (e of listed(); track $index) {
                <button (click)="seek(e.at - 5000)" class="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-white/5 cursor-pointer">
                  <span class="font-mono text-slate-400">{{ hmsOf(e.at) }}</span>
                  <mat-icon class="text-sm !w-4 !h-4" [style.color]="colorOf(e.kind)">{{ iconOf(e.kind) }}</mat-icon>
                  <span class="flex-1 truncate">{{ e.label }}</span>
                  @if (!hasVideoAt(e.at)) { <span class="text-[10px] text-slate-600">bez nagrania</span> }
                </button>
              }
            </div>
          }

          <!-- rotacja -->
          <details class="rounded-lg border border-slate-800 p-2.5 text-xs" [open]="settingsOpen()">
            <summary class="cursor-pointer text-slate-300 flex items-center gap-1.5">
              <mat-icon class="text-sm !w-4 !h-4">storage</mat-icon> Miejsce i rotacja nagrań
              @if (usage(); as u) { <span class="text-slate-500">— zajęte {{ gb(u.totalBytes) }} z {{ u.settings.maxGb }} GB{{ u.freeBytes !== null ? ', wolne na dysku ' + gb(u.freeBytes) : '' }}</span> }
            </summary>
            @if (usage(); as u) {
              <div class="mt-2 space-y-2">
                <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <label class="text-slate-400">Limit miejsca (wszystkie kamery)
                    <span class="flex items-center gap-1 mt-1"><input type="number" min="1" [value]="form().maxGb" (input)="setForm({ maxGb: +$any($event.target).value })" class="w-24 px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-white" /> GB</span>
                  </label>
                  <label class="text-slate-400">Trzymaj najdłużej
                    <span class="flex items-center gap-1 mt-1"><input type="number" min="1" max="365" [value]="form().maxDays" (input)="setForm({ maxDays: +$any($event.target).value })" class="w-24 px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-white" /> dni</span>
                  </label>
                  <label class="text-slate-400">„Tylko zdarzenia”: zapas przed i po
                    <span class="flex items-center gap-1 mt-1"><input type="number" min="0" max="600" [value]="form().eventPadSec" (input)="setForm({ eventPadSec: +$any($event.target).value })" class="w-24 px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-white" /> s</span>
                  </label>
                </div>
                <p appHint class="text-[11px] text-slate-500">Gdy nagrania przekroczą limit miejsca albo wiek, najstarsze minuty są usuwane automatycznie (co 5 minut). Alarmy i zdarzenia na osi czasu znikają razem z nimi.</p>
                <div class="flex items-center gap-2">
                  <button (click)="saveSettings()" [disabled]="busy()" class="px-3 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white cursor-pointer disabled:opacity-50">Zapisz rotację</button>
                  @for (c of u.cameras; track c.id) {
                    @if (c.id === cameraId()) { <span class="text-slate-500">Ta kamera: {{ gb(c.bytes) }}{{ c.oldest ? ', od ' + fmtDate(Date.parse(c.oldest)) + ' ' + hmOf(Date.parse(c.oldest)) : '' }}{{ perHour() ? ' · ok. ' + perHour() + ' GB/h' : '' }}</span> }
                  }
                </div>
              </div>
            }
          </details>
          @if (message(); as m) { <div class="text-xs" [class]="m.ok ? 'text-emerald-300' : 'text-rose-300'">{{ m.text }}</div> }
        </div>
      </div>
    </div>
  `,
})
export class RecordingsPanel implements OnInit, OnDestroy {
  private readonly http = inject(HttpClient);
  readonly cameraId = input.required<string>();
  readonly cameraName = input<string>('');
  readonly record = input<Mode>('off');
  readonly recordQuality = input<'main' | 'sub'>('main');
  readonly hasSub = input<boolean>(false);
  readonly schedule = input<CameraSchedule | undefined>(undefined);
  readonly scheduleState = input<ScheduleState | undefined>(undefined);
  readonly sun = input<SunInfo | null>(null);
  readonly closed = output<void>();
  readonly changed = output<void>();

  private readonly video = viewChild<ElementRef<HTMLVideoElement>>('video');
  private readonly bar = viewChild<ElementRef<HTMLDivElement>>('bar');

  readonly Math = Math;
  readonly Date = Date;
  readonly kinds = KINDS;
  readonly modes: { v: Mode; l: string; t: string }[] = [
    { v: 'off', l: 'wyłączone', t: 'Nie nagrywaj tej kamery' },
    { v: 'continuous', l: 'ciągłe', t: 'Nagrywaj bez przerwy (w godzinach harmonogramu)' },
    { v: 'events', l: 'tylko zdarzenia', t: 'Zostaw tylko minuty wokół wykrycia osoby/ruchu, czujnika i alarmów' },
  ];
  readonly zooms = [
    { h: 24, l: '24 h' },
    { h: 6, l: '6 h' },
    { h: 1, l: '1 h' },
  ];

  readonly mode = signal<Mode>('off');
  readonly sched = signal<CameraSchedule | null>(null);
  readonly schedSummary = computed(() => {
    const s = this.sched();
    if (!s) return 'całą dobę';
    const what = s.kind === 'night' ? 'od zachodu do wschodu' : s.kind === 'day' ? 'od wschodu do zachodu' : s.kind === 'hours' ? `${s.from}–${s.to}` : 'całą dobę';
    const names = ['nd', 'pn', 'wt', 'śr', 'cz', 'pt', 'so'];
    return s.days?.length ? `${what}, ${s.days.map((d) => names[d]).join(' ')}` : what;
  });
  readonly quality = signal<'main' | 'sub'>('main');
  readonly day = signal(startOfDay(Date.now()));
  readonly zoom = signal(24);
  readonly viewStart = signal(startOfDay(Date.now()));
  readonly tl = signal<RecordingTimeline | null>(null);
  readonly usage = signal<RecordingUsage | null>(null);
  readonly form = signal<RecordingSettings>({ maxGb: 30, maxDays: 7, eventPadSec: 30 });
  readonly settingsOpen = signal(false);
  readonly busy = signal(false);
  readonly message = signal<{ text: string; ok: boolean } | null>(null);
  readonly note = signal<string | null>(null);
  readonly hidden = signal<RecordingEventKind[]>([]);
  readonly hover = signal<number | null>(null);
  readonly now = signal(Date.now());
  readonly playing = signal(false);
  readonly playhead = signal(0);
  readonly current = signal<Seg | null>(null);
  private pendingOffset = 0;
  private refresh: ReturnType<typeof setInterval> | null = null;
  private noteTimer: ReturnType<typeof setTimeout> | null = null;

  readonly viewEnd = computed(() => this.viewStart() + this.zoom() * HOUR);
  readonly isToday = computed(() => this.day() === startOfDay(this.now()));
  readonly dateValue = computed(() => {
    const d = new Date(this.day());
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  });
  readonly segs = computed<Seg[]>(() => (this.tl()?.segments ?? []).map((s) => ({ ...s, start: Date.parse(s.start), end: Date.parse(s.end) })));
  readonly events = computed<Ev[]>(() => (this.tl()?.events ?? []).map((e) => ({ ...e, at: Date.parse(e.at) })));
  /** Sąsiednie minuty sklejone w ciągłe bloki (rysowanie). */
  readonly blocks = computed(() => {
    const out: { start: number; end: number }[] = [];
    for (const s of this.segs()) {
      if (s.end <= this.viewStart() || s.start >= this.viewEnd()) continue;
      const last = out.at(-1);
      if (last && s.start - last.end < 5000) last.end = Math.max(last.end, s.end);
      else out.push({ start: s.start, end: s.end });
    }
    return out;
  });
  readonly visibleEvents = computed(() => this.events().filter((e) => !this.hidden().includes(e.kind) && e.at >= this.viewStart() && e.at <= this.viewEnd()));
  readonly listed = computed(() => this.events().filter((e) => !this.hidden().includes(e.kind)).slice().reverse());
  readonly ticks = computed(() => {
    // Widok doby zaczyna się o północy; krótsze skale wyrównane do pełnych godzin / 10 minut
    const step = this.zoom() === 24 ? 3 * HOUR : this.zoom() === 6 ? HOUR : 10 * 60_000;
    const first = this.zoom() === 24 ? this.viewStart() : Math.ceil(this.viewStart() / step) * step;
    const out: number[] = [];
    for (let t = first; t <= this.viewEnd() - step / 4; t += step) out.push(t);
    return out;
  });
  /** Szacunkowe tempo zapisu tej kamery (z ostatnich nagrań). */
  readonly perHour = computed(() => {
    const s = this.segs().filter((x) => !x.live && x.end - x.start > 30_000);
    if (s.length < 3) return null;
    const bytes = s.reduce((a, x) => a + x.size, 0);
    const ms = s.reduce((a, x) => a + (x.end - x.start), 0);
    return ((bytes / ms) * HOUR / 1024 ** 3).toFixed(2);
  });

  ngOnInit(): void {
    this.mode.set(this.record());
    this.sched.set(this.schedule() ?? null);
    this.quality.set(this.recordQuality());
    void this.load();
    void this.loadUsage();
    this.refresh = setInterval(() => {
      this.now.set(Date.now());
      if (this.isToday()) void this.load();
    }, 30_000);
  }

  ngOnDestroy(): void {
    if (this.refresh) clearInterval(this.refresh);
    if (this.noteTimer) clearTimeout(this.noteTimer);
  }

  // --- dane ---

  async load(): Promise<void> {
    const from = this.day();
    try {
      const tl = await firstValueFrom(
        this.http.get<RecordingTimeline>(`/api/cctv/cameras/${encodeURIComponent(this.cameraId())}/recordings`, { params: { from, to: from + DAY } }),
      );
      this.tl.set(tl);
    } catch (err) {
      this.flash(this.err(err), false);
    }
  }

  async loadUsage(): Promise<void> {
    try {
      const r = await firstValueFrom(this.http.get<{ usage: RecordingUsage }>('/api/cctv/recordings'));
      this.usage.set(r.usage);
      this.form.set({ ...r.usage.settings });
    } catch {
      /* bez danych o miejscu */
    }
  }

  async setMode(m: Mode): Promise<void> {
    await this.saveCamera({ record: m }, () => this.mode.set(m));
  }

  async setSchedule(s: CameraSchedule | null): Promise<void> {
    await this.saveCamera({ record_schedule: s }, () => this.sched.set(s), 'Zapisano harmonogram nagrywania.');
  }

  async setQuality(q: 'main' | 'sub'): Promise<void> {
    await this.saveCamera({ record_quality: q }, () => this.quality.set(q));
  }

  private async saveCamera(body: Record<string, unknown>, ok: () => void, msg?: string): Promise<void> {
    this.busy.set(true);
    try {
      await firstValueFrom(this.http.put(`/api/cctv/cameras/${encodeURIComponent(this.cameraId())}`, body));
      ok();
      this.changed.emit();
      this.flash(msg ?? (this.mode() === 'off' ? 'Nagrywanie wyłączone — dotychczasowe nagrania zostają do rotacji.' : 'Zapisano. Pierwsza minuta nagrania pojawi się za chwilę.'), true);
      setTimeout(() => void this.load(), 3000);
    } catch (err) {
      this.flash(this.err(err), false);
    } finally {
      this.busy.set(false);
    }
  }

  setForm(p: Partial<RecordingSettings>): void {
    this.form.update((f) => ({ ...f, ...p }));
  }

  async saveSettings(): Promise<void> {
    this.busy.set(true);
    try {
      const r = await firstValueFrom(this.http.put<{ usage: RecordingUsage }>('/api/cctv/recordings/settings', this.form()));
      this.usage.set(r.usage);
      this.form.set({ ...r.usage.settings });
      this.settingsOpen.set(true);
      this.flash('Zapisano rotację nagrań.', true);
      void this.load();
    } catch (err) {
      this.flash(this.err(err), false);
    } finally {
      this.busy.set(false);
    }
  }

  // --- oś czasu ---

  pct(t: number): number {
    return ((t - this.viewStart()) / (this.viewEnd() - this.viewStart())) * 100;
  }

  barTime(ev: MouseEvent): number {
    const el = this.bar()?.nativeElement;
    if (!el) return this.viewStart();
    const r = el.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
    return Math.round(this.viewStart() + x * (this.viewEnd() - this.viewStart()));
  }

  onBarClick(ev: MouseEvent): void {
    const t = this.barTime(ev);
    // Kliknięcie blisko zdarzenia: od kilku sekund przed nim
    const near = this.visibleEvents().find((e) => Math.abs(this.pct(e.at) - this.pct(t)) < 0.6);
    this.seek(near ? near.at - 5000 : t);
  }

  setZoom(h: number): void {
    const center = this.playing() ? this.playhead() : this.hover() ?? this.viewStart() + (this.viewEnd() - this.viewStart()) / 2;
    this.zoom.set(h);
    this.clampView(center - (h * HOUR) / 2);
  }

  pan(dir: number): void {
    this.clampView(this.viewStart() + dir * this.zoom() * HOUR * 0.75);
  }

  private clampView(start: number): void {
    const span = this.zoom() * HOUR;
    this.viewStart.set(Math.min(this.day() + DAY - span, Math.max(this.day(), start)));
  }

  shiftDay(dir: number): void {
    this.setDay(this.day() + dir * DAY + 2 * HOUR); // +2 h: zmiana czasu letni/zimowy
  }
  goToday(): void {
    this.setDay(Date.now());
  }
  pickDate(v: string): void {
    const [y, m, d] = v.split('-').map(Number);
    if (y && m && d) this.setDay(new Date(y, m - 1, d).getTime());
  }
  private setDay(ms: number): void {
    const day = startOfDay(Math.min(ms, Date.now()));
    this.day.set(day);
    this.zoom.set(24);
    this.viewStart.set(day);
    this.tl.set(null);
    void this.load();
  }

  toggleKind(k: RecordingEventKind): void {
    this.hidden.update((h) => (h.includes(k) ? h.filter((x) => x !== k) : [...h, k]));
  }
  countOf(k: RecordingEventKind): number {
    return this.events().filter((e) => e.kind === k).length;
  }
  colorOf(k: RecordingEventKind): string {
    return KINDS.find((x) => x.k === k)?.color ?? '#94a3b8';
  }
  iconOf(k: RecordingEventKind): string {
    return KINDS.find((x) => x.k === k)?.icon ?? 'circle';
  }
  hasVideoAt(t: number): boolean {
    return this.segs().some((s) => t >= s.start - 5000 && t < s.end);
  }

  // --- odtwarzanie ---

  fileUrl(file: string): string {
    return `/api/cctv/cameras/${encodeURIComponent(this.cameraId())}/recordings/${file}`;
  }

  seek(t: number): void {
    const segs = this.segs();
    let s = segs.find((x) => t >= x.start && t < x.end);
    if (!s) {
      s = segs.find((x) => x.start > t);
      if (!s) {
        this.showNote('Brak nagrania od tej chwili.');
        return;
      }
      this.showNote(`Brak nagrania o ${hm(t)} — od ${hms(s.start)}`);
      t = s.start;
    }
    this.play(s, t - s.start);
  }

  private play(s: Seg, offsetMs: number): void {
    const v = this.video()?.nativeElement;
    if (!v) return;
    this.current.set(s);
    this.playing.set(true);
    this.playhead.set(s.start + offsetMs);
    if (this.zoom() < 24 && (this.playhead() < this.viewStart() || this.playhead() > this.viewEnd())) this.clampView(this.playhead() - (this.zoom() * HOUR) / 2);
    const url = this.fileUrl(s.file);
    if (!v.src.endsWith(url)) {
      this.pendingOffset = offsetMs / 1000;
      v.src = url;
    } else {
      v.currentTime = offsetMs / 1000;
    }
    void v.play().catch(() => undefined);
  }

  onLoaded(): void {
    const v = this.video()?.nativeElement;
    if (!v) return;
    if (this.pendingOffset > 0) v.currentTime = Math.min(this.pendingOffset, Math.max(0, (v.duration || this.pendingOffset) - 0.5));
    this.pendingOffset = 0;
  }

  onTime(): void {
    const v = this.video()?.nativeElement;
    const s = this.current();
    if (v && s) this.playhead.set(s.start + v.currentTime * 1000);
  }

  /** Koniec minuty: następny plik, jeśli zaczyna się zaraz po nim. */
  onEnded(): void {
    const s = this.current();
    if (!s) return;
    const next = this.segs().find((x) => x.start > s.start);
    if (next && next.start - s.end < 10_000) this.play(next, 0);
    else if (next) this.showNote(`Przerwa w nagraniu — następne od ${hms(next.start)}`);
  }

  onVideoError(): void {
    if (this.current()) this.showNote('Nie udało się odtworzyć tej minuty.');
  }

  private showNote(text: string): void {
    this.note.set(text);
    if (this.noteTimer) clearTimeout(this.noteTimer);
    this.noteTimer = setTimeout(() => this.note.set(null), 4000);
  }

  // --- formatowanie ---

  hmsOf(t: number): string {
    return hms(t);
  }
  hmOf(t: number): string {
    return hm(t);
  }
  fmtDate(t: number): string {
    return new Date(t).toLocaleDateString('pl-PL', { day: 'numeric', month: 'short' });
  }
  gb(bytes: number): string {
    return `${(bytes / 1024 ** 3).toLocaleString('pl-PL', { maximumFractionDigits: bytes < 10 * 1024 ** 3 ? 2 : 0 })} GB`;
  }

  private flash(text: string, ok: boolean): void {
    this.message.set({ text, ok });
    setTimeout(() => this.message.set(null), 5000);
  }

  private err(err: unknown): string {
    if (err instanceof HttpErrorResponse) return (err.error as { message?: string })?.message ?? err.message;
    return String(err);
  }
}
