import { ChangeDetectionStrategy, Component, HostListener, OnDestroy, effect, inject, input, signal, untracked } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom, type Observable } from 'rxjs';
import { Icon } from '../../utils/icon';
import { TOUR_RESUME_OPTIONS, TRACK_RETURN_OPTIONS, type PtzSavedPreset, type PtzState, type PtzTour, type PtzTracking, type TrackSensitivity } from '../../models/cctv-ptz.models';
import { PtzPlanner } from './ptz-planner';
import { Hint } from '../../utils/hint';
import { Auth } from '../../services/auth';
import { ConfirmDialog } from '../../services/confirm-dialog';

type Dir = 'up' | 'down' | 'left' | 'right';

const VECTORS: Record<Dir, { pan: number; tilt: number }> = {
  up: { pan: 0, tilt: 1 },
  down: { pan: 0, tilt: -1 },
  left: { pan: -1, tilt: 0 },
  right: { pan: 1, tilt: 0 },
};

const KEY_DIRS: Record<string, Dir> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };

/** Co ile ponawiać ruch przy wciśniętym przycisku (serwer zatrzymuje kamerę po 2,5 s bez potwierdzenia). */
const REPEAT_MS = 1000;
/** Odświeżanie stanu (pozycja, działająca trasa) przy otwartym panelu. */
const POLL_MS = 3000;

/**
 * Sterowanie obrotem kamery w powiększonym podglądzie: krzyżak „trzymaj, żeby obracać”
 * (mysz, dotyk, strzałki), pozycja domowa, prędkość, zapamiętane pozycje i trasy.
 * Edycja tras i harmonogram — w oknie „Trasy i harmonogram”.
 */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-ptz-pad',
  imports: [Hint, Icon, PtzPlanner],
  template: `
    <div class="flex flex-col items-center gap-2 select-none" (click)="$event.stopPropagation()">
      <div class="relative w-36 h-36 rounded-full bg-black/55 border border-white/15 backdrop-blur-sm touch-none" role="group" aria-label="Obrót kamery">
        @for (d of dirs; track d.dir) {
          <button
            type="button"
            [class]="'absolute w-12 h-12 rounded-full flex items-center justify-center text-white hover:bg-white/15 cursor-pointer transition-colors ' + d.pos"
            [class.bg-rose-600]="active() === d.dir"
            (pointerdown)="press(d.dir, $event)"
            (pointerup)="release()"
            (pointercancel)="release()"
            (lostpointercapture)="release()"
            (contextmenu)="$event.preventDefault()"
            [attr.aria-label]="d.label"
            [title]="d.label + ' (przytrzymaj)'"
          >
            <mat-icon class="text-3xl !w-8 !h-8">{{ d.icon }}</mat-icon>
          </button>
        }
        <button
          type="button"
          (click)="home()"
          class="absolute inset-0 m-auto w-11 h-11 rounded-full bg-white/10 hover:bg-white/25 text-white flex items-center justify-center cursor-pointer"
          title="Pozycja domowa"
          aria-label="Pozycja domowa"
        >
          <mat-icon class="text-xl !w-5 !h-5">home</mat-icon>
        </button>
      </div>

      <div class="flex items-center gap-1 text-[11px] font-mono">
        @for (s of speeds; track s.value) {
          <button type="button" (click)="speed.set(s.value)"
            class="px-2 py-1 rounded-md border cursor-pointer"
            [class.bg-white/20]="speed() === s.value" [class.border-white/40]="speed() === s.value" [class.text-white]="speed() === s.value"
            [class.border-white/10]="speed() !== s.value" [class.text-slate-400]="speed() !== s.value">
            {{ s.label }}
          </button>
        }
      </div>

      @if (!restricted()) {
        <div class="flex flex-wrap items-center justify-center gap-1 text-[11px]">
          <button type="button" (click)="setHome()" [disabled]="busy()" class="px-2 py-1 rounded-md border border-white/15 text-slate-200 hover:bg-white/10 flex items-center gap-1 cursor-pointer disabled:opacity-50" title="Obecny widok stanie się pozycją domową (przycisk ⌂, powroty po czujnikach i śledzeniu)">
            <mat-icon class="text-sm !w-4 !h-4">push_pin</mat-icon>Ustaw tu pozycję domową
          </button>
          @if (state()?.home) {
            <button type="button" (click)="clearHome()" [disabled]="busy()" class="px-2 py-1 rounded-md border border-white/15 text-slate-400 hover:text-white hover:bg-white/10 cursor-pointer disabled:opacity-50" title="Pozycja domowa wraca na środek zakresu obrotu">
              Przywróć środek
            </button>
          }
        </div>
      }

      @if (state(); as st) {
        @if (st.running; as run) {
          <div class="w-60 max-w-full rounded-xl bg-rose-950/85 border border-rose-500/40 px-2 py-1.5 text-xs text-rose-100 flex items-center gap-2">
            <mat-icon class="text-base !w-4 !h-4 shrink-0">{{ run.pausedUntil ? 'pause' : 'route' }}</mat-icon>
            <div class="flex-1 min-w-0">
              <div class="font-bold truncate">{{ run.name }}</div>
              <div class="text-[10px] text-rose-200/80">
                @if (run.pausedUntil) { wstrzymana do {{ clock(run.pausedUntil) }} (sterowanie ręczne) }
                @else { krok {{ run.step + 1 }} z {{ stepsOf(run.tourId) }} }
              </div>
            </div>
            <button type="button" (click)="stopTour()" class="p-1 rounded-md hover:bg-white/15 cursor-pointer" title="Zatrzymaj trasę" aria-label="Zatrzymaj trasę">
              <mat-icon class="text-base !w-4 !h-4">stop</mat-icon>
            </button>
          </div>
        }

        @if (st.light !== undefined) {
          <div class="w-60 max-w-full rounded-xl border px-2 py-1.5 text-xs flex items-center gap-2"
            [class.bg-amber-950/85]="st.light" [class.border-amber-400/40]="st.light" [class.bg-black/60]="!st.light" [class.border-white/10]="!st.light">
            <mat-icon class="text-base !w-4 !h-4 shrink-0" [class.text-amber-300]="st.light" [class.text-slate-400]="!st.light">{{ st.light ? 'flashlight_on' : 'flashlight_off' }}</mat-icon>
            <div class="flex-1 min-w-0">
              <div class="font-bold text-white">Białe światło</div>
              <div class="text-[10px]" [class.text-amber-200/80]="st.light" [class.text-slate-500]="!st.light">{{ st.light ? 'świeci po ciemku, obraz w kolorze' : 'noktowizja bez światła' }}</div>
            </div>
            <button type="button" role="switch" [attr.aria-checked]="st.light" (click)="setLight(!st.light)" [disabled]="busy()"
              class="w-9 h-5 rounded-full relative cursor-pointer disabled:opacity-40 shrink-0" [class.bg-amber-500]="st.light" [class.bg-slate-600]="!st.light"
              [title]="st.light ? 'Wyłącz białe światło' : 'Włącz białe światło (kamera świeci, gdy jest ciemno)'" aria-label="Białe światło">
              <span class="absolute top-0.5 w-4 h-4 rounded-full bg-white transition-all" [class.left-0.5]="!st.light" [class.left-4.5]="st.light"></span>
            </button>
          </div>
        }

        @if (st.tracking; as tr) {
          <div class="w-60 max-w-full rounded-xl border px-2 py-1.5 text-xs space-y-1.5"
            [class.bg-emerald-950/85]="tr.enabled" [class.border-emerald-500/40]="tr.enabled" [class.bg-black/60]="!tr.enabled" [class.border-white/10]="!tr.enabled">
            <div class="flex items-center gap-2">
              <mat-icon class="text-base !w-4 !h-4 shrink-0" [class.text-emerald-300]="tr.enabled" [class.text-slate-400]="!tr.enabled">{{ tr.enabled ? 'track_changes' : 'gps_not_fixed' }}</mat-icon>
              <div class="flex-1 min-w-0">
                <div class="font-bold text-white">{{ tr.mode === 'camera' ? 'Śledzenie człowieka' : 'Śledzenie ruchu' }}</div>
                <div class="text-[10px]" [class.text-emerald-200/80]="tr.enabled" [class.text-slate-500]="!tr.enabled">{{ trackingNote(tr) }}</div>
              </div>
              @if (tr.enabled || tr.cameraAvailable) {
                <button type="button" (click)="trackSettings.set(!trackSettings())" class="p-1 rounded-md hover:bg-white/15 text-slate-300 cursor-pointer" title="Ustawienia śledzenia" aria-label="Ustawienia śledzenia">
                  <mat-icon class="text-base !w-4 !h-4">tune</mat-icon>
                </button>
              }
              <button type="button" role="switch" [attr.aria-checked]="tr.enabled" (click)="setTracking({ enabled: !tr.enabled })" [disabled]="busy()"
                class="w-9 h-5 rounded-full relative cursor-pointer disabled:opacity-40 shrink-0" [class.bg-emerald-500]="tr.enabled" [class.bg-slate-600]="!tr.enabled"
                [title]="tr.enabled ? 'Wyłącz śledzenie' : tr.mode === 'camera' ? 'Włącz: kamera sama obraca się za człowiekiem' : 'Włącz: kamera obraca się za ruchem (człowiek, pies…)'" aria-label="Śledzenie">
                <span class="absolute top-0.5 w-4 h-4 rounded-full bg-white transition-all" [class.left-0.5]="!tr.enabled" [class.left-4.5]="tr.enabled"></span>
              </button>
            </div>
            @if (trackSettings() && (tr.enabled || tr.cameraAvailable)) {
              <div class="space-y-1.5 pt-1 border-t border-white/10">
                @if (tr.cameraAvailable) {
                  <div class="flex items-center gap-1">
                    <span class="text-slate-400 w-16 shrink-0">Śledzi</span>
                    <button type="button" (click)="setTracking({ mode: 'camera' })" [disabled]="busy()" class="px-1.5 py-0.5 rounded-md cursor-pointer"
                      [class.bg-white/25]="tr.mode === 'camera'" [class.text-white]="tr.mode === 'camera'" [class.text-slate-400]="tr.mode !== 'camera'"
                      title="Wbudowane w kamerę (jak „Inteligentne śledzenie” w eWeLink) — szybkie, tylko ludzie">człowieka</button>
                    <button type="button" (click)="setTracking({ mode: 'panel' })" [disabled]="busy()" class="px-1.5 py-0.5 rounded-md cursor-pointer"
                      [class.bg-white/25]="tr.mode === 'panel'" [class.text-white]="tr.mode === 'panel'" [class.text-slate-400]="tr.mode !== 'panel'"
                      title="Panel analizuje obraz — każdy ruch, także pies, wolniej">każdy ruch</button>
                  </div>
                }
                @if (st.tours.length) {
                  <label class="flex items-center gap-1" title="Ruch wstrzymuje trasę; kamera śledzi, a po tym czasie bez ruchu trasa jedzie dalej od tej samej pozycji">
                    <span class="text-slate-400 w-16 shrink-0">Do trasy</span>
                    <select class="flex-1 bg-black/60 border border-white/15 rounded-md px-1 py-0.5 text-white" (change)="setTracking({ tourResumeSec: +val($event) })">
                      @for (r of tourResumeOptions(tr.tourResumeSec); track r) { <option [value]="r" [selected]="tr.tourResumeSec === r">{{ returnLabel(r) }}</option> }
                    </select>
                  </label>
                }
                @if (tr.mode === 'camera') {
                  <div class="text-[10px] text-slate-500">Śledzi sama kamera (to samo co „Inteligentne śledzenie” w eWeLink) — szybko, tylko ludzi.</div>
                } @else {
                <div class="flex items-center gap-1">
                  <span class="text-slate-400 w-16 shrink-0">Czułość</span>
                  @for (s of sensitivities; track s.v) {
                    <button type="button" (click)="setTracking({ sensitivity: s.v })" class="px-1.5 py-0.5 rounded-md cursor-pointer"
                      [class.bg-white/25]="tr.sensitivity === s.v" [class.text-white]="tr.sensitivity === s.v" [class.text-slate-400]="tr.sensitivity !== s.v" [title]="s.hint">{{ s.l }}</button>
                  }
                </div>
                <label class="flex items-center gap-1">
                  <span class="text-slate-400 w-16 shrink-0">Powrót</span>
                  <select class="flex-1 bg-black/60 border border-white/15 rounded-md px-1 py-0.5 text-white" (change)="setTracking({ returnSec: +val($event) })">
                    @for (r of returnOptions; track r) { <option [value]="r" [selected]="tr.returnSec === r">{{ returnLabel(r) }}</option> }
                  </select>
                </label>
                @if (tr.returnSec > 0) {
                  <label class="flex items-center gap-1">
                    <span class="text-slate-400 w-16 shrink-0">Dokąd</span>
                    <select class="flex-1 bg-black/60 border border-white/15 rounded-md px-1 py-0.5 text-white" (change)="setTracking({ returnTo: val($event) })">
                      <option value="home" [selected]="tr.returnTo === 'home'">pozycja domowa ⌂</option>
                      @for (p of st.presets; track p.id) { <option [value]="p.id" [selected]="tr.returnTo === p.id">{{ p.name }}</option> }
                    </select>
                  </label>
                }
                <div appHint class="text-[10px] text-slate-500">Kamera obraca się za każdym ruchem — także za psem. Ręczne sterowanie wstrzymuje śledzenie; śledzenie wstrzymuje trasę.</div>
                }
              </div>
            }
          </div>
        }

        <div class="w-60 max-w-full rounded-xl bg-black/60 border border-white/10 p-2 text-xs space-y-1.5 max-h-[40vh] overflow-y-auto">
          <div class="flex items-center justify-between text-slate-300">
            <span class="font-bold flex items-center gap-1"><mat-icon class="text-sm !w-4 !h-4">bookmark</mat-icon>Pozycje</span>
            <button type="button" (click)="savePreset()" [disabled]="busy()" class="flex items-center gap-0.5 text-rose-300 hover:text-rose-200 cursor-pointer disabled:opacity-40" title="Zapamiętaj bieżący widok">
              <mat-icon class="text-sm !w-4 !h-4">bookmark_add</mat-icon>Zapisz
            </button>
          </div>
          @if (st.mode === 'absolute' && !st.position) {
            <div class="text-[11px] text-amber-200/90 bg-amber-950/60 rounded-md px-2 py-1">
              Kamera nie podaje, gdzie patrzy. Kliknij <b>⌂</b> w środku krzyżaka — potem panel śledzi obrót i można zapisywać pozycje.
            </div>
          }
          @for (p of st.presets; track p.id) {
            <div class="flex items-center gap-1">
              <button type="button" (click)="gotoPreset(p)" class="flex-1 min-w-0 text-left px-2 py-1 rounded-md bg-white/5 hover:bg-white/15 text-white truncate cursor-pointer" [title]="'Obróć na: ' + p.name">{{ p.name }}</button>
              @if (st.mode === 'absolute') {
                <button type="button" (click)="renamePreset(p)" class="p-1 rounded-md text-slate-500 hover:text-white cursor-pointer" [attr.aria-label]="'Zmień nazwę pozycji ' + p.name" title="Zmień nazwę">
                  <mat-icon class="text-sm !w-4 !h-4">edit</mat-icon>
                </button>
              }
              <button type="button" (click)="removePreset(p)" class="p-1 rounded-md text-slate-500 hover:text-rose-300 cursor-pointer" [attr.aria-label]="'Usuń pozycję ' + p.name" title="Usuń">
                <mat-icon class="text-sm !w-4 !h-4">delete</mat-icon>
              </button>
            </div>
          } @empty {
            <div class="text-slate-500 text-[11px]">Brak zapisanych pozycji. Ustaw widok i kliknij „Zapisz”.</div>
          }

          <div class="pt-1.5 mt-1 border-t border-white/10 flex items-center justify-between text-slate-300">
            <span class="font-bold flex items-center gap-1"><mat-icon class="text-sm !w-4 !h-4">route</mat-icon>Trasy</span>
            <button type="button" (click)="plannerOpen.set(true)" class="flex items-center gap-0.5 text-rose-300 hover:text-rose-200 cursor-pointer" title="Tworzenie tras i harmonogram obrotu">
              <mat-icon class="text-sm !w-4 !h-4">event_repeat</mat-icon>Trasy i harmonogram
            </button>
          </div>
          @for (t of st.tours; track t.id) {
            <div class="flex items-center gap-1">
              <div class="flex-1 min-w-0 px-2 py-1 text-white truncate flex items-center gap-1">
                @if (t.loop) { <mat-icon class="text-sm !w-4 !h-4 text-slate-400" title="W pętli">repeat</mat-icon> }
                <span class="truncate">{{ t.name }}</span>
                <span class="text-slate-500 shrink-0">· {{ t.steps.length }}</span>
              </div>
              @if (st.running?.tourId === t.id) {
                <button type="button" (click)="stopTour()" class="p-1 rounded-md text-rose-300 hover:bg-white/15 cursor-pointer" [attr.aria-label]="'Zatrzymaj trasę ' + t.name" title="Zatrzymaj">
                  <mat-icon class="text-base !w-4 !h-4">stop</mat-icon>
                </button>
              } @else {
                <button type="button" (click)="startTour(t)" [disabled]="!t.steps.length" class="p-1 rounded-md text-emerald-300 hover:bg-white/15 cursor-pointer disabled:opacity-30" [attr.aria-label]="'Uruchom trasę ' + t.name" title="Uruchom">
                  <mat-icon class="text-base !w-4 !h-4">play_arrow</mat-icon>
                </button>
              }
            </div>
          } @empty {
            <div class="text-slate-500 text-[11px]">Trasa to kolejne pozycje z czasem postoju, np. Brama 20 s → Ogród 20 s, w pętli.</div>
          }
        </div>
      } @else if (!error()) {
        <div class="text-[11px] text-slate-400">Łączenie z kamerą…</div>
      }

      @if (error(); as e) {
        <div class="max-w-60 text-[11px] text-rose-300 bg-rose-950/80 rounded-lg px-2 py-1 text-center">{{ e }}</div>
      }
      <div class="text-[10px] text-slate-500 text-center">Strzałki na klawiaturze też obracają kamerę</div>
    </div>

    @if (plannerOpen() && state(); as st) {
      @defer (on immediate) {
        <app-ptz-planner [cameraId]="cameraId()" [cameraName]="cameraName()" [state]="st" (changed)="state.set($event)" (closed)="plannerOpen.set(false)" />
      }
    }
  `,
})
export class PtzPad implements OnDestroy {
  private readonly http = inject(HttpClient);

  readonly cameraId = input.required<string>();
  readonly cameraName = input('');

  readonly dirs: { dir: Dir; icon: string; label: string; pos: string }[] = [
    { dir: 'up', icon: 'keyboard_arrow_up', label: 'Obróć w górę', pos: 'top-0 left-1/2 -translate-x-1/2' },
    { dir: 'down', icon: 'keyboard_arrow_down', label: 'Obróć w dół', pos: 'bottom-0 left-1/2 -translate-x-1/2' },
    { dir: 'left', icon: 'keyboard_arrow_left', label: 'Obróć w lewo', pos: 'left-0 top-1/2 -translate-y-1/2' },
    { dir: 'right', icon: 'keyboard_arrow_right', label: 'Obróć w prawo', pos: 'right-0 top-1/2 -translate-y-1/2' },
  ];
  readonly speeds = [
    { value: 0.25, label: 'wolno' },
    { value: 0.6, label: 'średnio' },
    { value: 1, label: 'szybko' },
  ];

  readonly speed = signal(0.6);
  readonly active = signal<Dir | null>(null);
  readonly state = signal<PtzState | null>(null);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  readonly plannerOpen = signal(false);
  readonly trackSettings = signal(false);
  readonly returnOptions = TRACK_RETURN_OPTIONS;

  /** Gotowe czasy powrotu do trasy (plus bieżący, jeśli nietypowy). */
  tourResumeOptions(cur: number): number[] {
    return TOUR_RESUME_OPTIONS.includes(cur) ? TOUR_RESUME_OPTIONS : [...TOUR_RESUME_OPTIONS, cur].sort((a, b) => a - b);
  }
  readonly sensitivities: { v: TrackSensitivity; l: string; hint: string }[] = [
    { v: 'low', l: 'niska', hint: 'Tylko wyraźny, duży ruch' },
    { v: 'medium', l: 'średnia', hint: 'Człowiek i pies, bez firanek i drobiazgów' },
    { v: 'high', l: 'wysoka', hint: 'Także mały ruch — może reagować na firanki i światło' },
  ];

  trackingNote(t: PtzTracking): string {
    if (t.mode === 'camera') return t.enabled ? 'kamera sama śledzi ludzi' : 'kamera sama obraca się za człowiekiem';
    if (!t.enabled) return 'kamera obraca się za ruchem';
    if (!t.active) return 'uruchamianie…';
    if (t.paused) return `wstrzymane: ${t.paused}`;
    if (t.lastAimAt && Date.now() - Date.parse(t.lastAimAt) < 60_000) return `za ruchem · ${this.clock(t.lastAimAt)}`;
    return 'czeka na ruch';
  }

  returnLabel(sec: number): string {
    if (!sec) return 'zostań, gdzie skończyła';
    return sec < 60 ? `po ${sec} s spokoju` : `po ${sec / 60} min spokoju`;
  }

  val(e: Event): string {
    return (e.target as HTMLSelectElement).value;
  }

  async setTracking(patch: Partial<Pick<PtzTracking, 'enabled' | 'mode' | 'sensitivity' | 'returnSec' | 'returnTo' | 'tourResumeSec'>>): Promise<void> {
    await this.stateRequest(this.http.put<{ state: PtzState }>(this.url('/ptz/tracking'), patch));
  }

  async setLight(on: boolean): Promise<void> {
    await this.stateRequest(this.http.put<{ state: PtzState }>(this.url('/light'), { on }));
  }

  private repeat: ReturnType<typeof setInterval> | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  private errorTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    effect(() => {
      const id = this.cameraId();
      untracked(() => {
        this.release();
        this.state.set(null);
        this.plannerOpen.set(false);
        void this.loadState(id, true);
        if (this.poll) clearInterval(this.poll);
        this.poll = setInterval(() => {
          if (!this.active() && !this.busy()) void this.loadState(id, false);
        }, POLL_MS);
      });
    });
  }

  ngOnDestroy(): void {
    this.release();
    if (this.poll) clearInterval(this.poll);
    if (this.errorTimer) clearTimeout(this.errorTimer);
  }

  @HostListener('document:keydown', ['$event'])
  onKeyDown(e: KeyboardEvent): void {
    const dir = KEY_DIRS[e.key];
    if (!dir || isTyping(e) || this.plannerOpen()) return;
    e.preventDefault();
    if (!e.repeat && this.active() !== dir) this.start(dir);
  }

  @HostListener('document:keyup', ['$event'])
  onKeyUp(e: KeyboardEvent): void {
    if (KEY_DIRS[e.key] && this.active() === KEY_DIRS[e.key]) this.release();
  }

  @HostListener('window:blur')
  onBlur(): void {
    this.release();
  }

  press(dir: Dir, e: PointerEvent): void {
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    this.start(dir);
  }

  private start(dir: Dir): void {
    this.stopRepeat();
    this.active.set(dir);
    const send = () => this.command({ action: 'move', pan: VECTORS[dir].pan * this.speed(), tilt: VECTORS[dir].tilt * this.speed() });
    void send();
    this.repeat = setInterval(() => void send(), REPEAT_MS);
  }

  release(): void {
    if (!this.active()) return;
    this.active.set(null);
    this.stopRepeat();
    void this.command({ action: 'stop' }).then(() => this.loadState(this.cameraId(), false));
  }

  private stopRepeat(): void {
    if (this.repeat) clearInterval(this.repeat);
    this.repeat = null;
  }

  private readonly auth = inject(Auth);
  private readonly confirm = inject(ConfirmDialog);
  readonly restricted = () => !!this.auth.user()?.access;

  async setHome(): Promise<void> {
    const ok = await this.confirm.ask({
      title: 'Ustawić tu pozycję domową?',
      message: 'Na ten widok kamera wróci po kliknięciu ⌂, po czujnikach z powrotem i po śledzeniu (gdy powrót to „pozycja domowa”).',
      confirmLabel: 'Ustaw',
      icon: 'push_pin',
    });
    if (ok) await this.homeRequest('POST');
  }

  async clearHome(): Promise<void> {
    const ok = await this.confirm.ask({ title: 'Przywrócić pozycję domową na środek?', message: 'Kamera będzie wracać na środek zakresu obrotu.', confirmLabel: 'Przywróć' });
    if (ok) await this.homeRequest('DELETE');
  }

  private async homeRequest(method: 'POST' | 'DELETE'): Promise<void> {
    const id = this.cameraId();
    this.busy.set(true);
    try {
      await firstValueFrom(this.http.request(method, this.url('/ptz/home'), method === 'POST' ? { body: {} } : {}));
      await this.loadState(id, true);
    } catch (err) {
      this.showError(err);
    } finally {
      this.busy.set(false);
    }
  }

  home(): void {
    void this.command({ action: 'home' }).then(() => this.loadState(this.cameraId(), false));
  }

  gotoPreset(p: PtzSavedPreset): void {
    void this.command({ action: 'goto', preset: p.id }).then(() => this.loadState(this.cameraId(), false));
  }

  stepsOf(tourId: string): number {
    return this.state()?.tours.find((t) => t.id === tourId)?.steps.length ?? 0;
  }

  clock(iso: string): string {
    return new Date(iso).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  async savePreset(): Promise<void> {
    const st = this.state();
    if (st?.mode === 'absolute' && !st.position) {
      this.showError('Najpierw kliknij ⌂ (pozycja domowa) — kamera nie podaje, gdzie patrzy.');
      return;
    }
    const name = prompt('Nazwa pozycji (np. Wejście, Ogród):', `Pozycja ${(st?.presets.length ?? 0) + 1}`);
    if (!name?.trim()) return;
    await this.stateRequest(this.http.post<{ state: PtzState }>(this.url('/ptz/presets'), { name: name.trim() }));
  }

  async renamePreset(p: PtzSavedPreset): Promise<void> {
    const name = prompt('Nowa nazwa pozycji:', p.name);
    if (!name?.trim() || name.trim() === p.name) return;
    await this.stateRequest(this.http.put<{ state: PtzState }>(this.url(`/ptz/presets/${encodeURIComponent(p.id)}`), { name: name.trim() }));
  }

  async removePreset(p: PtzSavedPreset): Promise<void> {
    const used = this.state()?.tours.filter((t) => t.steps.some((s) => s.presetId === p.id)).map((t) => t.name) ?? [];
    const note = used.length ? `\nZniknie też z tras: ${used.join(', ')}.` : '';
    if (!confirm(`Usunąć pozycję „${p.name}”?${note}`)) return;
    await this.stateRequest(this.http.delete<{ state: PtzState }>(this.url(`/ptz/presets/${encodeURIComponent(p.id)}`)));
  }

  async startTour(t: PtzTour): Promise<void> {
    await this.stateRequest(this.http.post<{ state: PtzState }>(this.url(`/ptz/tours/${encodeURIComponent(t.id)}/start`), {}));
  }

  async stopTour(): Promise<void> {
    await this.stateRequest(this.http.post<{ state: PtzState }>(this.url('/ptz/tours-stop'), {}));
  }

  private async stateRequest(req: Observable<{ state: PtzState }>): Promise<void> {
    this.busy.set(true);
    try {
      const res = await firstValueFrom(req);
      if (res.state) this.state.set(res.state);
    } catch (err) {
      this.showError(err);
    } finally {
      this.busy.set(false);
    }
  }

  private async loadState(id: string, showErrors: boolean): Promise<void> {
    try {
      const res = await firstValueFrom(this.http.get<{ state: PtzState }>(`/api/cctv/cameras/${encodeURIComponent(id)}/ptz/state`));
      if (this.cameraId() === id) this.state.set(res.state);
    } catch (err) {
      if (showErrors && this.cameraId() === id) this.showError(err);
    }
  }

  private url(path: string): string {
    return `/api/cctv/cameras/${encodeURIComponent(this.cameraId())}${path}`;
  }

  private async command(body: Record<string, unknown>): Promise<void> {
    try {
      await firstValueFrom(this.http.post(this.url('/ptz'), body));
    } catch (err) {
      this.showError(err);
      if (body['action'] === 'move') {
        this.active.set(null);
        this.stopRepeat();
      }
    }
  }

  private showError(err: unknown): void {
    const e = err as { error?: { message?: string } };
    this.error.set(typeof err === 'string' ? err : e?.error?.message || 'Kamera nie przyjęła polecenia.');
    if (this.errorTimer) clearTimeout(this.errorTimer);
    this.errorTimer = setTimeout(() => this.error.set(null), 6000);
  }
}

function isTyping(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
}
