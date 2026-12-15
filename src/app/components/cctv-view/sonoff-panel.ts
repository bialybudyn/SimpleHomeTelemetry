import { ChangeDetectionStrategy, Component, OnInit, inject, input, output, signal } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Icon } from '../../utils/icon';

interface SonoffState {
  info: { name: string; model: string; firmware: string; mac: string; id: string } | null;
  position: { x: number; y: number } | null;
  smartTrace: boolean | null;
  motion: { motion_enable: boolean; humanoid: boolean; sensitivity: number } | null;
  alarm: { enableAlarm: boolean; duration: number; soundId: string; moveAlarmType: number; humanoidAlarmType: number } | null;
  night: { infraredSetting: number; nightVision: number; lightStrength: number } | null;
  screen: { watermarkDisplay: boolean; screenFlip: boolean } | null;
  speakerVolume: number | null;
  microphoneVolume: number | null;
  update: { available: string | null; changelog: string | null; running: boolean; auto: boolean | null } | null;
  system: { uptimeSec: number; ramFreeKb: number; time: string } | null;
  wifi: { ssid: string; rssi: number; connected: boolean } | null;
  resolution: string | null;
}

interface Opt {
  v: number;
  l: string;
}

const NIGHT_MODES: Opt[] = [
  { v: 0, l: 'Inteligentna' },
  { v: 1, l: 'Podczerwień' },
  { v: 2, l: 'Białe światło' },
  { v: 3, l: 'Wyłączona' },
];
const IR_MODES: Opt[] = [
  { v: 0, l: 'Auto' },
  { v: 1, l: 'Zawsze' },
  { v: 2, l: 'Nigdy' },
];
const LIGHT: Opt[] = [
  { v: 0, l: '50%' },
  { v: 1, l: '80%' },
  { v: 2, l: '100%' },
];
const SENS: Opt[] = [
  { v: 0, l: 'Niska' },
  { v: 1, l: 'Średnia' },
  { v: 2, l: 'Wysoka' },
];
const ALARM_TYPES: Opt[] = [
  { v: 0, l: 'Nic' },
  { v: 1, l: 'Dźwięk' },
  { v: 2, l: 'Światło' },
  { v: 3, l: 'Dźwięk i światło' },
];
const SOUNDS = [
  { v: 'alarm1', l: 'Alarm' },
  { v: 'alarm2', l: 'Syrena' },
  { v: 'alarm3', l: 'Komunikat' },
];

/**
 * Funkcje kamery Sonoff z jej lokalnego API (OpenEdge): śledzenie wbudowane, wykrywanie ruchu,
 * alarm z syreną/światłem, noktowizja, głośność, aktualizacje, kalibracja i restart.
 */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-sonoff-panel',
  imports: [Icon],
  template: `
    <div class="fixed inset-0 z-[70] bg-black/75 flex items-center justify-center p-3" (click)="closed.emit()" (pointerdown)="$event.stopPropagation()">
      <div class="w-full max-w-2xl max-h-[92vh] overflow-hidden flex flex-col rounded-2xl bg-slate-900 border border-slate-700 shadow-2xl text-slate-200" (click)="$event.stopPropagation()">
        <div class="flex items-center justify-between gap-3 px-4 py-3 border-b border-slate-800">
          <div class="min-w-0">
            <div class="font-bold text-white truncate flex items-center gap-2"><mat-icon class="text-cyan-300">tune</mat-icon> {{ cameraName() }}</div>
            @if (st()?.info; as i) {
              <div class="text-[11px] text-slate-400 font-mono">{{ i.model }} · firmware {{ i.firmware }}</div>
            }
          </div>
          <div class="flex items-center gap-1">
            <button (click)="load()" [disabled]="busy()" class="p-2 rounded-lg hover:bg-white/10 cursor-pointer disabled:opacity-40" title="Odśwież"><mat-icon>refresh</mat-icon></button>
            <button (click)="closed.emit()" class="p-2 rounded-lg hover:bg-white/10 cursor-pointer" title="Zamknij"><mat-icon>close</mat-icon></button>
          </div>
        </div>

        <div class="overflow-y-auto p-4 space-y-3 text-sm">
          @if (error()) {
            <div class="p-3 rounded-lg bg-rose-950/60 border border-rose-800 text-rose-200 text-xs">{{ error() }}</div>
          }
          @if (note()) {
            <div class="p-3 rounded-lg bg-emerald-950/50 border border-emerald-800 text-emerald-200 text-xs">{{ note() }}</div>
          }
          @if (!st() && busy()) {
            <div class="text-slate-400 text-xs">Odczytywanie ustawień kamery…</div>
          }

          @if (st(); as s) {
            <!-- Stan -->
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
              <div class="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
                <div class="text-slate-500">Wi-Fi</div>
                <div class="font-mono font-bold" [class.text-emerald-300]="(s.wifi?.rssi ?? -100) > -65" [class.text-amber-300]="(s.wifi?.rssi ?? -100) <= -65">
                  {{ s.wifi ? s.wifi.rssi + ' dBm' : '—' }}
                </div>
                <div class="text-[10px] text-slate-500 truncate">{{ s.wifi?.ssid }}</div>
              </div>
              <div class="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
                <div class="text-slate-500">Działa od</div>
                <div class="font-mono font-bold text-white">{{ s.system ? uptime(s.system.uptimeSec) : '—' }}</div>
              </div>
              <div class="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
                <div class="text-slate-500">Pozycja</div>
                <div class="font-mono font-bold text-white">{{ s.position ? s.position.x.toFixed(0) + '° / ' + s.position.y.toFixed(0) + '°' : '—' }}</div>
              </div>
              <div class="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
                <div class="text-slate-500">Strumień</div>
                <div class="font-mono font-bold text-white">{{ s.resolution ?? '—' }}</div>
              </div>
            </div>

            <!-- Śledzenie wbudowane -->
            @if (s.smartTrace !== null) {
              <section class="p-3 rounded-xl border border-slate-800 bg-slate-950/40 space-y-1">
                <label class="flex items-start gap-2 cursor-pointer">
                  <input type="checkbox" class="accent-cyan-500 mt-0.5" [checked]="s.smartTrace" [disabled]="busy()" (change)="set('tracking', { smartTrace: chk($event) })" />
                  <span>
                    <span class="font-semibold text-white">Śledzenie człowieka w kamerze</span>
                    <span class="block text-[11px] text-slate-500">
                      Wbudowane w kamerę — śledzi tylko ludzi, reaguje szybciej niż śledzenie panelu (które łapie też psa). Działa jedno albo drugie: włączenie tego wyłącza śledzenie panelu.
                    </span>
                  </span>
                </label>
              </section>
            }

            <!-- Noktowizja -->
            @if (s.night; as n) {
              <section class="p-3 rounded-xl border border-slate-800 bg-slate-950/40 space-y-2">
                <div class="font-semibold text-white flex items-center gap-1.5"><mat-icon class="text-indigo-300 !w-5 !h-5 text-lg">nightlight</mat-icon> Noktowizja</div>
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="text-[11px] text-slate-400 w-20">Tryb</span>
                  @for (o of nightModes; track o.v) {
                    <button class="chip" [class.on]="n.nightVision === o.v" [disabled]="busy()" (click)="set('night', { nightVision: o.v })">{{ o.l }}</button>
                  }
                </div>
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="text-[11px] text-slate-400 w-20">Podczerwień</span>
                  @for (o of irModes; track o.v) {
                    <button class="chip" [class.on]="n.infraredSetting === o.v" [disabled]="busy()" (click)="set('night', { infraredSetting: o.v })">{{ o.l }}</button>
                  }
                </div>
                <div class="flex flex-wrap items-center gap-1.5">
                  <span class="text-[11px] text-slate-400 w-20">Światło</span>
                  @for (o of light; track o.v) {
                    <button class="chip" [class.on]="n.lightStrength === o.v" [disabled]="busy()" (click)="set('night', { lightStrength: o.v })">{{ o.l }}</button>
                  }
                </div>
              </section>
            }

            <!-- Wykrywanie ruchu i alarm -->
            @if (s.motion; as m) {
              <section class="p-3 rounded-xl border border-slate-800 bg-slate-950/40 space-y-2">
                <label class="flex items-start gap-2 cursor-pointer">
                  <input type="checkbox" class="accent-cyan-500 mt-0.5" [checked]="m.motion_enable" [disabled]="busy()" (change)="set('motion', { motion_enable: chk($event) })" />
                  <span>
                    <span class="font-semibold text-white">Wykrywanie ruchu w kamerze</span>
                    <span class="block text-[11px] text-slate-500">Potrzebne do odstraszania poniżej i powiadomień w eWeLink. Wyłączenie może też wyłączyć alarm osoby w panelu — korzysta z wykrywania w kamerze.</span>
                  </span>
                </label>
                @if (m.motion_enable) {
                  <div class="flex flex-wrap items-center gap-1.5 pl-6">
                    <span class="text-[11px] text-slate-400 w-20">Co wykrywa</span>
                    <button class="chip" [class.on]="!m.humanoid" [disabled]="busy()" (click)="set('motion', { humanoid: false })">Każdy ruch</button>
                    <button class="chip" [class.on]="m.humanoid" [disabled]="busy()" (click)="set('motion', { humanoid: true })">Tylko ludzi</button>
                  </div>
                  <div class="flex flex-wrap items-center gap-1.5 pl-6">
                    <span class="text-[11px] text-slate-400 w-20">Czułość</span>
                    @for (o of sens; track o.v) {
                      <button class="chip" [class.on]="m.sensitivity === o.v" [disabled]="busy()" (click)="set('motion', { sensitivity: o.v })">{{ o.l }}</button>
                    }
                  </div>
                }
              </section>
            }

            @if (s.alarm; as a) {
              <section class="p-3 rounded-xl border border-slate-800 bg-slate-950/40 space-y-2">
                <label class="flex items-start gap-2 cursor-pointer">
                  <input type="checkbox" class="accent-rose-500 mt-0.5" [checked]="a.enableAlarm" [disabled]="busy()" (change)="set('alarm', { enableAlarm: chk($event) })" />
                  <span>
                    <span class="font-semibold text-white">Odstraszanie: syrena / światło z kamery</span>
                    <span class="block text-[11px] text-slate-500">Kamera sama włącza dźwięk lub białe światło, gdy wykryje ruch albo człowieka.</span>
                  </span>
                </label>
                @if (a.enableAlarm) {
                  <div class="flex flex-wrap items-center gap-1.5 pl-6">
                    <span class="text-[11px] text-slate-400 w-20">Przy ruchu</span>
                    @for (o of alarmTypes; track o.v) {
                      <button class="chip" [class.on]="a.moveAlarmType === o.v" [disabled]="busy()" (click)="set('alarm', { moveAlarmType: o.v })">{{ o.l }}</button>
                    }
                  </div>
                  <div class="flex flex-wrap items-center gap-1.5 pl-6">
                    <span class="text-[11px] text-slate-400 w-20">Przy człowieku</span>
                    @for (o of alarmTypes; track o.v) {
                      <button class="chip" [class.on]="a.humanoidAlarmType === o.v" [disabled]="busy()" (click)="set('alarm', { humanoidAlarmType: o.v })">{{ o.l }}</button>
                    }
                  </div>
                  <div class="flex flex-wrap items-center gap-1.5 pl-6">
                    <span class="text-[11px] text-slate-400 w-20">Dźwięk</span>
                    @for (o of sounds; track o.v) {
                      <button class="chip" [class.on]="a.soundId === o.v" [disabled]="busy()" (click)="set('alarm', { soundId: o.v })">{{ o.l }}</button>
                    }
                  </div>
                  <div class="flex flex-wrap items-center gap-2 pl-6">
                    <span class="text-[11px] text-slate-400 w-20">Czas</span>
                    <input type="range" min="1" max="60" [value]="a.duration" [disabled]="busy()" (change)="set('alarm', { duration: num($event) })" class="accent-rose-500 w-40" />
                    <span class="font-mono text-xs">{{ a.duration }} s</span>
                  </div>
                }
              </section>
            }

            <!-- Dźwięk i obraz -->
            <section class="p-3 rounded-xl border border-slate-800 bg-slate-950/40 space-y-2">
              <div class="font-semibold text-white flex items-center gap-1.5"><mat-icon class="text-amber-300 !w-5 !h-5 text-lg">volume_up</mat-icon> Dźwięk i obraz</div>
              @if (s.speakerVolume !== null) {
                <div class="flex items-center gap-2">
                  <span class="text-[11px] text-slate-400 w-20">Głośnik</span>
                  <input type="range" min="0" max="100" [value]="s.speakerVolume" [disabled]="busy()" (change)="set('audio', { speakerVolume: num($event) })" class="accent-amber-400 w-40" />
                  <span class="font-mono text-xs">{{ s.speakerVolume }}%</span>
                </div>
              }
              @if (s.microphoneVolume !== null) {
                <div class="flex items-center gap-2">
                  <span class="text-[11px] text-slate-400 w-20">Mikrofon</span>
                  <input type="range" min="0" max="100" [value]="s.microphoneVolume" [disabled]="busy()" (change)="set('audio', { microphoneVolume: num($event) })" class="accent-amber-400 w-40" />
                  <span class="font-mono text-xs">{{ s.microphoneVolume }}%</span>
                </div>
              }
              @if (s.screen; as sc) {
                <label class="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" class="accent-cyan-500" [checked]="sc.watermarkDisplay" [disabled]="busy()" (change)="set('screen', { watermarkDisplay: chk($event) })" />
                  <span>Data i godzina na obrazie</span>
                </label>
                <label class="flex items-start gap-2 cursor-pointer">
                  <input type="checkbox" class="accent-cyan-500 mt-0.5" [checked]="sc.screenFlip" [disabled]="busy()" (change)="set('screen', { screenFlip: chk($event) })" />
                  <span>Obróć obraz o 180° (kamera na suficie lub do góry nogami)
                    <span class="block text-[11px] text-slate-500">Panel od razu odwraca sterowanie w obu osiach (lewo/prawo i góra/dół), a zapisane pozycje dalej wskazują te same miejsca. Podgląd połączy się ponownie.</span>
                  </span>
                </label>
              }
            </section>

            <!-- Konserwacja -->
            <section class="p-3 rounded-xl border border-slate-800 bg-slate-950/40 space-y-2">
              <div class="font-semibold text-white flex items-center gap-1.5"><mat-icon class="text-slate-300 !w-5 !h-5 text-lg">build</mat-icon> Konserwacja</div>
              @if (s.update; as u) {
                <div class="text-xs text-slate-300">
                  Oprogramowanie {{ s.info?.firmware }}:
                  @if (u.running) {
                    <span class="text-amber-300 font-bold">aktualizacja w toku…</span>
                  } @else if (u.available) {
                    <span class="text-emerald-300 font-bold">dostępna wersja {{ u.available }}</span>
                  } @else {
                    <span class="text-slate-400">aktualne</span>
                  }
                </div>
                @if (u.auto !== null) {
                  <label class="flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" class="accent-cyan-500" [checked]="u.auto" [disabled]="busy()" (change)="set('update', { auto: chk($event) })" />
                    <span>Aktualizuj automatycznie w nocy</span>
                  </label>
                }
              }
              <div class="flex flex-wrap gap-2 pt-1">
                @if (s.update?.available && !s.update?.running) {
                  <button class="btn" [disabled]="busy()" (click)="act('update', 'Zaktualizować oprogramowanie kamery? Przez kilka minut nie będzie obrazu.')">
                    <mat-icon class="!w-4 !h-4 text-base">system_update</mat-icon> Aktualizuj
                  </button>
                }
                <button class="btn" [disabled]="busy()" (click)="act('calibrate', 'Skalibrować obrót? Kamera przejedzie przez cały zakres i wróci na środek (ok. 30 s).')">
                  <mat-icon class="!w-4 !h-4 text-base">explore</mat-icon> Kalibruj obrót
                </button>
                <button class="btn" [disabled]="busy()" (click)="act('reboot', 'Uruchomić kamerę ponownie? Obraz wróci po ok. minucie.')">
                  <mat-icon class="!w-4 !h-4 text-base">restart_alt</mat-icon> Restart kamery
                </button>
              </div>
              <div class="text-[11px] text-slate-500">Kalibracja przydaje się, gdy kamera „zgubiła” pozycję (np. ktoś obrócił ją ręką).</div>
            </section>
          }
        </div>
      </div>
    </div>
  `,
  styles: `
    .chip { padding: 4px 10px; border-radius: 8px; border: 1px solid rgb(51 65 85); font-size: 12px; color: rgb(203 213 225); cursor: pointer; }
    .chip:hover { background: rgb(30 41 59); }
    .chip.on { background: rgb(8 145 178 / 0.25); border-color: rgb(34 211 238); color: white; font-weight: 600; }
    .chip:disabled, .btn:disabled { opacity: 0.5; cursor: default; }
    .btn { display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: 8px; background: rgb(30 41 59); border: 1px solid rgb(51 65 85); font-size: 12px; cursor: pointer; }
    .btn:hover { background: rgb(51 65 85); }
  `,
})
export class SonoffPanel implements OnInit {
  private readonly http = inject(HttpClient);
  readonly cameraId = input.required<string>();
  readonly cameraName = input<string>('');
  readonly closed = output<void>();
  /** Zmieniono coś, co wpływa na śledzenie panelu (np. włączono śledzenie w kamerze). */
  readonly changed = output<void>();

  readonly st = signal<SonoffState | null>(null);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  readonly note = signal<string | null>(null);

  readonly nightModes = NIGHT_MODES;
  readonly irModes = IR_MODES;
  readonly light = LIGHT;
  readonly sens = SENS;
  readonly alarmTypes = ALARM_TYPES;
  readonly sounds = SOUNDS;

  private get base(): string {
    return `/api/cctv/cameras/${encodeURIComponent(this.cameraId())}/sonoff`;
  }

  ngOnInit(): void {
    void this.load();
  }

  async load(): Promise<void> {
    await this.run(async () => {
      const r = await firstValueFrom(this.http.get<{ state: SonoffState }>(this.base));
      this.st.set(r.state);
    });
  }

  async set(section: string, values: Record<string, unknown>): Promise<void> {
    this.note.set(null);
    await this.run(async () => {
      const r = await firstValueFrom(this.http.put<{ state: SonoffState }>(`${this.base}/${section}`, values));
      this.st.set(r.state);
      if (section === 'tracking' || section === 'screen') this.changed.emit();
    });
  }

  async act(action: 'reboot' | 'calibrate' | 'update', question: string): Promise<void> {
    if (!confirm(question)) return;
    this.note.set(null);
    await this.run(async () => {
      await firstValueFrom(this.http.post(`${this.base}/action/${action}`, {}));
      this.note.set(
        action === 'reboot' ? 'Kamera uruchamia się ponownie.' : action === 'calibrate' ? 'Kalibracja ruszyła — kamera wróci na środek.' : 'Aktualizacja ruszyła. Nie odłączaj zasilania kamery.',
      );
    });
  }

  private async run(fn: () => Promise<void>): Promise<void> {
    this.busy.set(true);
    this.error.set(null);
    try {
      await fn();
    } catch (err) {
      this.error.set(err instanceof HttpErrorResponse ? (err.error?.message ?? err.message) : String(err));
    } finally {
      this.busy.set(false);
    }
  }

  chk(e: Event): boolean {
    return (e.target as HTMLInputElement).checked;
  }

  num(e: Event): number {
    return Number((e.target as HTMLInputElement).value);
  }

  uptime(sec: number): string {
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
  }
}
