import { Rooms } from '../../services/rooms';
import { ChangeDetectionStrategy, Component, PLATFORM_ID, computed, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Icon } from '../../utils/icon';
import { toPcm16 } from '../../utils/pcm';
import { WakeListener } from '../../services/wake-listener';
import { Telemetry } from '../../services/telemetry';
import { Auth } from '../../services/auth';
import { normalizeSearch } from '../../services/device-search';
import type { Device } from '../../models/telemetry.models';
import { HelpIcon } from '../help-icon/help-icon';

interface VoiceResponse {
  success: boolean;
  heard?: string;
  ok?: boolean;
  reply?: string;
  devices?: string[];
  audio?: string | null;
  message?: string;
}

type State = 'idle' | 'listening' | 'thinking';

type ListenState = 'off' | 'starting' | 'listening' | 'error';

interface CameraListenSettings {
  enabled: boolean;
  camera_ids: string[];
  reply_tv: boolean;
  gain_db: Record<string, number | undefined>;
  sensitivity: 'low' | 'normal' | 'high';
  noise_filter: boolean;
}

interface CameraListenInfo {
  settings: CameraListenSettings;
  status: {
    state: ListenState;
    message: string | null;
    cameras: { id: string; name: string; state: ListenState; message: string | null; last_wake: number | null; gain_db?: number; level?: { peak_db: number; rms_db: number } | null; noise_filter?: boolean | null }[];
    last_wake: number | null;
    history: { at: number; camera?: string; heard: string; reply: string; ok: boolean }[];
  };
  cameras: { id: string; name: string; enabled: boolean; audio?: boolean | null }[];
}

const MAX_SEC = 8;
const SILENCE_MS = 1100;
const NO_SPEECH_MS = 4500;

/** Typowe nazwy pomieszczeń — do podpowiedzi pomieszczenia z nazwy urządzenia. */
const ROOM_WORDS = [
  'Salon', 'Sypialnia', 'Kuchnia', 'Łazienka', 'Korytarz', 'Jadalnia', 'Gabinet', 'Taras', 'Ganek', 'Garaż',
  'Przedpokój', 'Hol', 'Strych', 'Piwnica', 'Pralnia', 'Kotłownia', 'Ogród', 'Balkon', 'Wiatrołap', 'Spiżarnia', 'Toaleta', 'Garderoba',
];

/**
 * Sterowanie głosem: przycisk mikrofonu w rogu panelu. Nagranie (PCM 16 kHz) idzie na serwer,
 * który rozpoznaje mowę offline i wykonuje polecenie; odpowiedź tekstem i głosem.
 * W tym samym oknie edytor pomieszczeń („włącz światło w salonie”).
 */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-voice-control',
  imports: [Icon, HelpIcon],
  template: `
    <!-- Przycisk mikrofonu -->
    <button
      type="button"
      (click)="micClick()"
      class="fixed z-40 right-4 bottom-4 sm:right-6 sm:bottom-6 w-14 h-14 rounded-full flex items-center justify-center shadow-xl border transition-all cursor-pointer"
      [class]="state() === 'listening' ? 'bg-rose-600 border-rose-400 text-white scale-110 animate-pulse' : state() === 'thinking' ? 'bg-amber-600 border-amber-400 text-white' : 'bg-cyan-600 hover:bg-cyan-500 border-cyan-400/60 text-white'"
      [title]="state() === 'listening' ? 'Słucham… (kliknij, żeby zakończyć)' : 'Sterowanie głosem'"
      aria-label="Sterowanie głosem">
      <mat-icon class="!text-3xl !w-8 !h-8">{{ state() === 'thinking' ? 'hourglass_top' : 'mic' }}</mat-icon>
      @if (wake.enabled()) {
        <span class="absolute top-0.5 right-0.5 w-3 h-3 rounded-full border-2 border-slate-900"
          [class]="wake.state() === 'listening' ? 'bg-emerald-400' : wake.state() === 'error' ? 'bg-rose-400' : 'bg-amber-400'"
          [title]="wake.state() === 'listening' ? 'Słucham „hej dom”' : (wake.message() ?? 'Nasłuch „hej dom”')"></span>
      }
    </button>

    <!-- „hej dom” z mikrofonu tego urządzenia: czekam na polecenie / wynik -->
    @if (!open() && wakeBubble(); as b) {
      <div class="fixed z-40 right-4 bottom-22 sm:right-6 sm:bottom-24 max-w-[min(22rem,calc(100vw-2rem))] rounded-xl px-3 py-2 text-sm shadow-xl border"
        [class]="b.kind === 'wake' ? 'bg-cyan-950/95 border-cyan-700 text-cyan-100' : b.ok ? 'bg-emerald-950/95 border-emerald-800 text-emerald-100' : 'bg-amber-950/95 border-amber-800 text-amber-100'">
        @if (b.kind === 'wake') {
          <span class="animate-pulse">Słucham polecenia…</span>
        } @else {
          @if (b.heard) { <div class="text-xs opacity-70">„{{ b.heard }}”</div> }
          <div>{{ b.reply }}</div>
        }
      </div>
    }

    @if (open()) {
      <div class="fixed z-40 right-4 bottom-22 sm:right-6 sm:bottom-24 w-[min(26rem,calc(100vw-2rem))] max-h-[75vh] flex flex-col rounded-2xl border border-slate-700 bg-slate-900/95 backdrop-blur shadow-2xl">
        <div class="flex items-center justify-between px-4 py-3 border-b border-slate-800">
          <div class="flex gap-1">
            <button type="button" (click)="tab.set('voice')" class="px-3 py-1 rounded-lg text-sm cursor-pointer" [class]="tab() === 'voice' ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-white'">Głos</button>
            @if (isAdmin()) {
              <button type="button" (click)="openRooms()" class="px-3 py-1 rounded-lg text-sm cursor-pointer" [class]="tab() === 'rooms' ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-white'">Pomieszczenia</button>
              <button type="button" (click)="openCamera()" class="px-3 py-1 rounded-lg text-sm cursor-pointer" [class]="tab() === 'camera' ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-white'">Kamera</button>
            }
          </div>
          <button type="button" (click)="close()" class="text-slate-400 hover:text-white cursor-pointer" title="Zamknij"><mat-icon>close</mat-icon></button>
        </div>

        @if (tab() === 'voice') {
          <div class="p-4 space-y-3 overflow-y-auto">
            @if (state() === 'listening') {
              <div class="flex items-center gap-3">
                <div class="flex items-end gap-0.5 h-8">
                  @for (b of bars(); track $index) {
                    <span class="w-1.5 rounded bg-rose-400 transition-all" [style.height.%]="b"></span>
                  }
                </div>
                <span class="text-sm text-rose-200">{{ speaking() ? 'Słucham…' : 'Mów teraz' }}</span>
              </div>
            } @else if (state() === 'thinking') {
              <div class="text-sm text-amber-200">Rozpoznaję i wykonuję…</div>
            }

            @if (heard()) {
              <div class="text-xs text-slate-400">Usłyszałem: <span class="text-slate-200">„{{ heard() }}”</span></div>
            }
            @if (reply()) {
              <div class="rounded-xl px-3 py-2 text-sm" [class]="replyOk() ? 'bg-emerald-950/60 border border-emerald-800 text-emerald-100' : 'bg-amber-950/60 border border-amber-800 text-amber-100'">{{ reply() }}</div>
            }
            @if (error()) {
              <div class="rounded-xl px-3 py-2 text-sm bg-rose-950/60 border border-rose-800 text-rose-100">{{ error() }}</div>
            }

            <form (submit)="$event.preventDefault(); sendText()" class="flex gap-2">
              <input #cmd type="text" [value]="typed()" (input)="typed.set(cmd.value)" placeholder="…albo wpisz polecenie" maxlength="200"
                class="flex-1 min-w-0 bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-cyan-500" />
              <button type="submit" [disabled]="!typed().trim() || state() !== 'idle'" class="px-3 rounded-lg bg-slate-700 hover:bg-slate-600 disabled:opacity-40 text-white cursor-pointer"><mat-icon class="!w-5 !h-5 text-lg">send</mat-icon></button>
            </form>

            <label class="flex items-center gap-2 text-xs text-slate-400 cursor-pointer select-none">
              <input type="checkbox" [checked]="speak()" (change)="setSpeak($any($event.target).checked)" class="accent-cyan-500" /> Odpowiadaj głosem
            </label>

            <div class="rounded-lg border border-slate-800 px-3 py-2 space-y-1">
              <label class="flex items-center gap-2 text-sm text-slate-200 cursor-pointer select-none">
                <input type="checkbox" [checked]="wake.enabled()" (change)="wake.setEnabled($any($event.target).checked)" class="accent-cyan-500" />
                Słuchaj „hej dom” na tym urządzeniu
              </label>
              @if (wake.enabled()) {
                <div class="text-xs" [class]="wake.state() === 'listening' ? 'text-emerald-300' : wake.state() === 'error' ? 'text-rose-300' : 'text-amber-300'">
                  {{ wake.state() === 'listening' ? 'Słucham — powiedz „hej dom”, a potem polecenie.' : wake.state() === 'starting' ? 'Uruchamiam…' : '' }}{{ wake.message() ?? '' }}
                </div>
              }
              <app-help-icon topic="hotword" />
            </div>

            @if (appHome) {
              <div class="rounded-lg border border-slate-800 px-3 py-2 space-y-1">
                <div class="text-sm text-slate-200">Nasłuch „hej dom” w tle</div>
                <p class="text-[11px] text-slate-500">Osobny, natywny nasłuch — działa też po zamknięciu aplikacji i przy zgaszonym ekranie. Włączysz go w ustawieniach aplikacji.</p>
                <a [href]="appHome + '#app'" class="inline-flex items-center gap-1.5 text-xs text-cyan-300 hover:text-cyan-200 underline">Otwórz ustawienia aplikacji</a>
              </div>

              <details class="rounded-lg border border-slate-800 px-3 py-2 text-xs text-slate-400">
                <summary class="cursor-pointer text-sm text-slate-200 hover:text-white select-none">Mów przyciskiem bocznym (dwuklik)</summary>
                <div class="mt-2 space-y-1.5">
                  <p>Aplikacja ma osobną ikonę <b>„SimpleHome — Mów”</b> — po jej otwarciu od razu mówisz polecenie (bez „hej dom”), mikrofon działa tylko wtedy.</p>
                  <p>Żeby wywoływać ją przyciskiem, przypisz ją raz w telefonie: <b>Ustawienia → Zaawansowane funkcje → Przycisk boczny → Naciśnij dwukrotnie → Aplikacje</b> (kółko ⚙) → wybierz <b>„SimpleHome — Mów”</b> albo skrót <b>„Mów do domu”</b>.</p>
                  <p class="text-slate-500">Jest też jako skrót na ekranie głównym: przytrzymaj ikonę aplikacji → „Mów do domu”.</p>
                </div>
              </details>
            }

            <details class="text-xs text-slate-400">
              <summary class="cursor-pointer hover:text-slate-200">Przykładowe polecenia</summary>
              <ul class="mt-2 space-y-1 list-disc pl-5">
                @for (ex of examples; track ex) {
                  <li><button type="button" class="hover:text-cyan-300 cursor-pointer text-left" (click)="typed.set(ex); sendText()">{{ ex }}</button></li>
                }
              </ul>
              <p class="mt-2 text-slate-500">Rozpoznawanie mowy działa na serwerze, nagranie nie wychodzi z domu. Urządzenia rozpoznaję po nazwie i pomieszczeniu.</p>
            </details>
          </div>
        } @else if (tab() === 'camera') {
          <div class="p-4 space-y-3 overflow-y-auto text-sm">
            <app-help-icon topic="hotword" />
            @if (cam(); as c) {
              <div class="flex items-start gap-2 rounded-lg px-3 py-2 border"
                [class]="c.status.state === 'listening' ? 'border-emerald-700/60 bg-emerald-950/40 text-emerald-200' : c.status.state === 'error' ? 'border-rose-700/60 bg-rose-950/40 text-rose-200' : 'border-slate-700 bg-slate-950/60 text-slate-300'">
                <mat-icon class="!text-lg !w-5 !h-5 shrink-0">{{ c.status.state === 'listening' ? 'hearing' : c.status.state === 'error' ? 'error' : c.status.state === 'starting' ? 'hourglass_top' : 'hearing_disabled' }}</mat-icon>
                <div class="text-xs space-y-0.5 min-w-0">
                  <div class="font-semibold">{{ c.status.state === 'listening' ? 'Słucham' : c.status.state === 'starting' ? 'Uruchamiam…' : c.status.state === 'error' ? 'Problem z nasłuchem' : 'Nasłuch wyłączony' }}</div>
                  @if (c.status.message) { <div class="opacity-80">{{ c.status.message }}</div> }
                  @for (k of c.status.cameras; track k.id) {
                    <div class="flex items-baseline gap-1.5">
                      <span class="inline-block w-2 h-2 rounded-full shrink-0" [class]="k.state === 'listening' ? 'bg-emerald-400' : k.state === 'error' ? 'bg-rose-400' : k.state === 'starting' ? 'bg-amber-400' : 'bg-slate-500'"></span>
                      <span><b>{{ k.name }}</b>: {{ k.state === 'listening' ? 'słucha' : k.state === 'starting' ? 'uruchamiam' : k.state === 'error' ? 'błąd' : 'nie słucha' }}@if (k.message) { — {{ k.message }} }</span>
                    </div>
                    @if (k.level; as lv) {
                      <div class="flex items-center gap-1.5 pl-3.5 opacity-80" [title]="'Szczyt ' + lv.peak_db + ' dB, średnio ' + lv.rms_db + ' dB (ostatnie 10 s' + (k.gain_db ? ', wzmocnienie +' + k.gain_db + ' dB' : '') + ')'">
                        <span class="w-16 h-1.5 rounded-full bg-slate-700 overflow-hidden"><span class="block h-full" [style.width.%]="levelPct(lv.peak_db)" [class]="lv.peak_db > -3 ? 'bg-rose-400' : lv.peak_db >= -30 ? 'bg-emerald-400' : 'bg-amber-400'"></span></span>
                        <span>szczyt {{ lv.peak_db }} dB{{ lv.peak_db < -30 ? ' — cicho, zwiększ wzmocnienie' : '' }}</span>
                      </div>
                    }
                  }
                  @if (c.status.last_wake) { <div class="opacity-70">Ostatnie „hej dom”: {{ timeOf(c.status.last_wake) }}</div> }
                </div>
              </div>
              <label class="flex items-center gap-2 cursor-pointer select-none text-slate-200">
                <input type="checkbox" class="accent-cyan-500" [checked]="camForm().enabled" (change)="patchCam({ enabled: $any($event.target).checked })" /> Słuchaj „hej dom”
              </label>
              <div class="space-y-1">
                <div class="flex items-center justify-between gap-2">
                  <span class="text-xs text-slate-400">Kamery, które słuchają</span>
                  <button type="button" (click)="loadCamera(true)" [disabled]="probing()" class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 text-xs cursor-pointer whitespace-nowrap">{{ probing() ? 'Sprawdzam…' : 'Sprawdź mikrofony' }}</button>
                </div>
                @for (k of c.cameras; track k.id) {
                  <label class="flex items-center gap-2 cursor-pointer select-none text-slate-200 pl-1">
                    <input type="checkbox" class="accent-cyan-500" [checked]="camForm().camera_ids.includes(k.id)" (change)="toggleCam(k.id, $any($event.target).checked)" />
                    {{ k.name }}<span class="text-xs" [class]="k.audio === true ? 'text-emerald-400/80' : 'text-slate-500'">{{ k.audio === true ? '· mikrofon' : k.audio === false ? '· bez dźwięku' : '' }}</span>
                    @if (camForm().camera_ids.includes(k.id)) {
                      <select class="ml-auto bg-slate-950 border border-slate-700 rounded-md px-1 py-0.5 text-xs text-slate-200" [attr.aria-label]="'Wzmocnienie ' + k.name" (click)="$event.preventDefault(); $event.stopPropagation()" (change)="setGain(k.id, +$any($event.target).value)">
                        @for (g of gains; track g) {
                          <option [value]="g" [selected]="(camForm().gain_db[k.id] ?? 0) === g">{{ g ? '+' + g + ' dB' : 'bez wzmocnienia' }}</option>
                        }
                      </select>
                    }
                  </label>
                }
              </div>
              <div class="flex items-center gap-2 text-xs text-slate-400">
                <span>Czułość</span>
                <select class="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-slate-200" (change)="patchCam({ sensitivity: $any($event.target).value })" aria-label="Czułość">
                  <option value="low" [selected]="camForm().sensitivity === 'low'">mniejsza (mniej pomyłek)</option>
                  <option value="normal" [selected]="camForm().sensitivity === 'normal'">normalna</option>
                  <option value="high" [selected]="camForm().sensitivity === 'high'">większa (z daleka)</option>
                </select>
              </div>
              <label class="flex items-center gap-2 cursor-pointer select-none text-xs text-slate-400">
                <input type="checkbox" class="accent-cyan-500" [checked]="camForm().noise_filter !== false" (change)="patchCam({ noise_filter: $any($event.target).checked })" /> Filtr szumu WebRTC (wycisza stały szum i wyrównuje głośność; nie odfiltruje telewizora ani rozmowy)
                @if (camForm().noise_filter !== false && filterMissing(c.status.cameras)) {
                  <span class="text-amber-300/90">· niedostępny na serwerze</span>
                }
              </label>
              <label class="flex items-center gap-2 cursor-pointer select-none text-xs text-slate-400">
                <input type="checkbox" class="accent-cyan-500" [checked]="camForm().reply_tv" (change)="patchCam({ reply_tv: $any($event.target).checked })" /> Odpowiadaj głosem na telewizorze (z ustawień komunikatów; trwa kilka sekund i przerywa oglądanie)
              </label>
              <div class="flex justify-end">
                <button type="button" (click)="saveCamera()" [disabled]="savingCam()" class="px-4 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 disabled:opacity-40 text-white text-sm cursor-pointer">Zapisz</button>
              </div>
              @if (c.status.history.length) {
                <div class="border-t border-slate-800 pt-2 space-y-1.5">
                  <div class="text-[11px] uppercase tracking-wide text-slate-500">Ostatnie polecenia</div>
                  @for (h of c.status.history; track h.at) {
                    <div class="text-xs">
                      <span class="text-slate-500">{{ timeOf(h.at) }}@if (h.camera && c.status.cameras.length > 1) { · {{ h.camera }} }</span> <span class="text-slate-200">„{{ h.heard }}”</span>
                      <div [class]="h.ok ? 'text-emerald-300/90' : 'text-amber-300/90'">{{ h.reply }}</div>
                    </div>
                  }
                </div>
              }
              
            } @else {
              <p class="text-xs text-slate-500">Wczytuję…</p>
            }
          </div>
        } @else {
          <div class="flex flex-col min-h-0">
            <div class="px-4 pt-3 pb-2 text-xs text-slate-400 space-y-2">
              <p>Przypisz urządzenia do pomieszczeń — wtedy zadziała „włącz światło w salonie” albo „wyłącz wszystko w kuchni”.</p>
              <div class="flex flex-wrap gap-2">
                <button type="button" (click)="suggestRooms()" class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer">Podpowiedz z nazw</button>
                <input #flt type="search" [value]="roomFilter()" (input)="roomFilter.set(flt.value)" placeholder="Filtruj…" class="flex-1 min-w-24 bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-slate-200 focus:outline-none focus:border-cyan-500" />
              </div>
            </div>
            <datalist id="voice-rooms">
              @for (r of roomNames(); track r) { <option [value]="r"></option> }
            </datalist>
            <div class="overflow-y-auto px-4 pb-2 space-y-1.5">
              @for (d of roomDevices(); track d.ieee_address) {
                <div class="flex items-center gap-2">
                  <span class="flex-1 min-w-0 truncate text-sm text-slate-200" [title]="d.friendly_name">{{ d.friendly_name }}</span>
                  <input type="text" list="voice-rooms" maxlength="40" placeholder="—" [value]="roomOf(d)" (input)="setRoom(d, $any($event.target).value)"
                    class="w-36 bg-slate-950 border rounded-lg px-2 py-1 text-sm text-white focus:outline-none focus:border-cyan-500"
                    [class]="isDirty(d) ? 'border-cyan-600' : 'border-slate-700'" />
                </div>
              }
            </div>
            <div class="flex items-center justify-between gap-2 px-4 py-3 border-t border-slate-800">
              <span class="text-xs text-slate-500">{{ dirtyCount() ? 'Zmian: ' + dirtyCount() : roomNames().length + ' pomieszczeń' }}</span>
              <button type="button" (click)="saveRooms()" [disabled]="!dirtyCount() || savingRooms()" class="px-4 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 disabled:opacity-40 text-white text-sm cursor-pointer">Zapisz</button>
            </div>
          </div>
        }
      </div>
    }
  `,
})
export class VoiceControl {
  private readonly http = inject(HttpClient);
  private readonly telemetry = inject(Telemetry);
  private readonly auth = inject(Auth);
  /** Edycja pomieszczeń i konfiguracja nasłuchu kamer — tylko admin. Głos (polecenia) ma każdy. */
  readonly isAdmin = computed(() => this.auth.isAdmin());
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  /** Adres skorupy aplikacji (gdy panel działa w apce) — przycisk powrotu do ustawień aplikacji. */
  readonly appHome = this.browser && typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('apphome') : null;

  readonly open = signal(false);
  readonly tab = signal<'voice' | 'rooms' | 'camera'>('voice');
  readonly state = signal<State>('idle');
  readonly speaking = signal(false);
  readonly bars = signal<number[]>(new Array(12).fill(8));
  readonly heard = signal('');
  readonly reply = signal('');
  readonly replyOk = signal(true);
  readonly error = signal<string | null>(null);
  readonly typed = signal('');
  readonly speak = signal(this.browser ? localStorage.getItem('voice.speak') !== '0' : true);

  readonly examples = [
    'włącz światło w salonie',
    'wyłącz wszystko w salonie',
    'ustaw ogrzewanie na 21 stopni',
    'tryb automatyczny',
    'jaka jest temperatura w sypialni',
    'czy drzwi są zamknięte',
    'czy piec grzeje',
    'włącz kominek na 3 godziny',
    'wyłącz telewizor',
    'jaka będzie pogoda jutro',
    'czy w sobotę będzie padać',
    'jaka jest nastawa termostatu w sypialni',
    'które głowice grzeją',
    'obróć kamerę na kuchnię',
    'obróć kamerę trochę w lewo',
    'włącz trasę kamery',
    'gdzie patrzy kamera',
    'włącz YouTube',
    'kanał 5',
    'co leci na telewizorze',
    'ile produkują panele',
    'ile dziś zużyliśmy prądu',
    'czy ktoś był na tarasie',
    'przypomnij mi za 20 minut o piekarniku',
    'wyłącz światło w salonie za godzinę',
    'minutnik na 10 minut',
    'dobranoc',
    'wychodzę',
    'lumos maxima',
    'nox',
    'podlej ogród przez 15 minut',
    'zakręć wodę',
  ];

  // --- nagrywanie ---
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private proc: ScriptProcessorNode | null = null;
  private chunks: Float32Array[] = [];
  private startedAt = 0;
  private lastVoiceAt = 0;
  private noiseFloor = 0.005;
  private warmed = false;
  private player: HTMLAudioElement | null = null;

  micClick(): void {
    if (this.state() === 'listening') {
      void this.finish();
      return;
    }
    if (this.state() !== 'idle') return;
    this.open.set(true);
    this.tab.set('voice');
    void this.startListening();
  }

  close(): void {
    this.stopCapture();
    this.state.set('idle');
    this.open.set(false);
  }

  setSpeak(v: boolean): void {
    this.speak.set(v);
    localStorage.setItem('voice.speak', v ? '1' : '0');
    this.wake.setSpeak(v);
  }

  // --- „hej dom” z mikrofonu tego urządzenia ---
  readonly wake = inject(WakeListener);
  /** Zegar dla dymka (znika po kilku sekundach). */
  private readonly tickNow = signal(Date.now());
  private readonly tickTimer = this.browser ? setInterval(() => this.tickNow.set(Date.now()), 1000) : null;
  readonly wakeBubble = computed<{ kind: 'wake' } | { kind: 'result'; heard: string; reply: string; ok: boolean } | null>(() => {
    const now = this.tickNow();
    const w = this.wake.woke();
    const r = this.wake.last();
    if (w && now - w < 12_000 && (!r || r.at < w)) return { kind: 'wake' };
    if (r && now - r.at < 8_000) return { kind: 'result', heard: r.heard, reply: r.reply, ok: r.ok };
    return null;
  });

  private async startListening(): Promise<void> {
    this.error.set(null);
    this.heard.set('');
    this.reply.set('');
    this.player?.pause();
    if (!this.warmed) {
      this.warmed = true;
      void firstValueFrom(this.http.post('/api/voice/warmup', {})).catch(() => undefined);
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      this.error.set('Przeglądarka nie daje dostępu do mikrofonu. Panel musi być otwarty przez HTTPS — możesz też wpisać polecenie poniżej.');
      return;
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    } catch (e) {
      this.error.set(e instanceof DOMException && e.name === 'NotAllowedError' ? 'Brak zgody na mikrofon — zezwól w ustawieniach aplikacji lub strony.' : `Nie mogę włączyć mikrofonu: ${e instanceof Error ? e.message : e}`);
      return;
    }
    const ctx = new AudioContext();
    this.ctx = ctx;
    const src = ctx.createMediaStreamSource(this.stream);
    const proc = ctx.createScriptProcessor(4096, 1, 1);
    this.proc = proc;
    this.chunks = [];
    this.startedAt = performance.now();
    this.lastVoiceAt = 0;
    this.noiseFloor = 0.005;
    this.speaking.set(false);
    this.state.set('listening');
    this.beep(880);
    proc.onaudioprocess = (ev) => {
      const data = new Float32Array(ev.inputBuffer.getChannelData(0));
      this.chunks.push(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      const rms = Math.sqrt(sum / data.length);
      const now = performance.now();
      const elapsed = now - this.startedAt;
      if (elapsed < 300) this.noiseFloor = Math.max(this.noiseFloor, rms);
      const threshold = Math.max(0.015, this.noiseFloor * 2.5);
      if (rms > threshold && elapsed > 200) {
        this.lastVoiceAt = now;
        if (!this.speaking()) this.speaking.set(true);
      }
      this.bars.update((b) => [...b.slice(1), Math.min(100, 8 + rms * 900)]);
      const silentFor = now - this.lastVoiceAt;
      if ((this.lastVoiceAt && silentFor > SILENCE_MS) || elapsed > MAX_SEC * 1000 || (!this.lastVoiceAt && elapsed > NO_SPEECH_MS)) {
        void this.finish();
      }
    };
    src.connect(proc);
    proc.connect(ctx.destination);
  }

  private stopCapture(): number {
    const rate = this.ctx?.sampleRate ?? 48_000;
    if (this.proc) this.proc.onaudioprocess = null;
    this.proc?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    void this.ctx?.close().catch(() => undefined);
    this.proc = null;
    this.stream = null;
    this.ctx = null;
    return rate;
  }

  private async finish(): Promise<void> {
    if (this.state() !== 'listening') return;
    const rate = this.stopCapture();
    const hadVoice = !!this.lastVoiceAt;
    if (!hadVoice) {
      this.state.set('idle');
      this.reply.set('');
      this.error.set('Nic nie usłyszałem. Kliknij mikrofon i powiedz polecenie.');
      return;
    }
    this.beep(660);
    this.state.set('thinking');
    const pcm = toPcm16(this.chunks, rate);
    this.chunks = [];
    try {
      const res = await firstValueFrom(
        this.http.post<VoiceResponse>(`/api/voice/listen${this.speak() ? '?speak=1' : ''}`, pcm.buffer, { headers: { 'Content-Type': 'application/octet-stream' } }),
      );
      this.show(res);
    } catch (e) {
      this.error.set(e instanceof HttpErrorResponse ? (e.error?.message ?? e.message) : String(e));
    } finally {
      this.state.set('idle');
    }
  }

  async sendText(): Promise<void> {
    const text = this.typed().trim();
    if (!text || this.state() !== 'idle') return;
    this.error.set(null);
    this.state.set('thinking');
    try {
      const res = await firstValueFrom(this.http.post<VoiceResponse>('/api/voice/command', { text, speak: this.speak() }));
      this.show(res);
      this.typed.set('');
    } catch (e) {
      this.error.set(e instanceof HttpErrorResponse ? (e.error?.message ?? e.message) : String(e));
    } finally {
      this.state.set('idle');
    }
  }

  private show(res: VoiceResponse): void {
    this.heard.set(res.heard ?? '');
    this.reply.set(res.reply ?? res.message ?? '');
    this.replyOk.set(!!res.ok);
    if (res.audio) {
      this.player?.pause();
      this.player = new Audio(`data:audio/mpeg;base64,${res.audio}`);
      void this.player.play().catch(() => undefined);
    }
  }

  /** Krótki sygnał start/koniec nagrywania. */
  private beep(freq: number): void {
    try {
      const c = new AudioContext();
      const o = c.createOscillator();
      const g = c.createGain();
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.08, c.currentTime);
      g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + 0.15);
      o.connect(g).connect(c.destination);
      o.start();
      o.stop(c.currentTime + 0.16);
      o.onended = () => void c.close();
    } catch {
      /* brak dźwięku nie przeszkadza */
    }
  }

  // --- pomieszczenia ---
  private readonly edits = signal<Record<string, string>>({});
  readonly roomFilter = signal('');
  readonly savingRooms = signal(false);

  private readonly assignable = computed(() =>
    this.telemetry
      .devices()
      .filter((d) => !d.is_deleted)
      .slice()
      .sort((a, b) => a.friendly_name.localeCompare(b.friendly_name, 'pl')),
  );

  readonly roomDevices = computed(() => {
    const q = normalizeSearch(this.roomFilter().trim());
    const edits = this.edits();
    return this.assignable().filter((d) => !q || normalizeSearch(`${d.friendly_name} ${edits[d.ieee_address] ?? d.room ?? ''}`).includes(q));
  });

  private readonly roomsSvc = inject(Rooms);
  readonly roomNames = computed(() => {
    const set = new Set<string>(this.roomsSvc.list());
    for (const d of this.assignable()) if (d.room) set.add(d.room);
    for (const v of Object.values(this.edits())) if (v.trim()) set.add(v.trim());
    return [...set].sort((a, b) => a.localeCompare(b, 'pl'));
  });

  readonly dirtyCount = computed(() => this.assignable().filter((d) => this.isDirty(d)).length);

  // ── Nasłuch „hej dom” w kamerze ──
  readonly cam = signal<CameraListenInfo | null>(null);
  filterMissing(cams: { noise_filter?: boolean | null }[]): boolean {
    return cams.some((k) => k.noise_filter === false);
  }

  readonly camForm = signal<CameraListenSettings>({ enabled: false, camera_ids: [], reply_tv: false, sensitivity: 'normal', gain_db: {}, noise_filter: true });
  readonly probing = signal(false);
  readonly savingCam = signal(false);
  private camPoll: ReturnType<typeof setInterval> | null = null;

  openCamera(): void {
    this.tab.set('camera');
    void this.loadCamera(false, true);
    if (this.browser && !this.camPoll) {
      this.camPoll = setInterval(() => {
        if (!this.open() || this.tab() !== 'camera') {
          clearInterval(this.camPoll!);
          this.camPoll = null;
          return;
        }
        void this.loadCamera(false);
      }, 5000);
    }
  }

  async loadCamera(probe: boolean, resetForm = false): Promise<void> {
    if (probe) this.probing.set(true);
    try {
      const r = await firstValueFrom(this.http.get<CameraListenInfo>(`/api/voice/camera${probe ? '?probe=1' : ''}`));
      const prev = this.cam();
      // Wynik sprawdzenia mikrofonów zostaje przy odświeżaniu stanu
      if (prev && !probe) r.cameras = r.cameras.map((k) => ({ ...k, audio: k.audio ?? prev.cameras.find((p) => p.id === k.id)?.audio }));
      this.cam.set(r);
      if (resetForm || !prev) this.camForm.set({ ...r.settings, camera_ids: [...(r.settings.camera_ids ?? [])], gain_db: { ...(r.settings.gain_db ?? {}) } });
    } catch (e) {
      this.error.set(e instanceof HttpErrorResponse ? (e.error?.message ?? e.message) : String(e));
    } finally {
      this.probing.set(false);
    }
  }

  readonly gains = [0, 6, 12, 18, 24, 30];

  setGain(id: string, db: number): void {
    this.camForm.update((f) => ({ ...f, gain_db: { ...f.gain_db, [id]: db } }));
  }

  /** Pasek poziomu: −60 dB … 0 dB. */
  levelPct(db: number): number {
    return Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
  }

  toggleCam(id: string, on: boolean): void {
    this.camForm.update((f) => ({ ...f, camera_ids: on ? [...new Set([...f.camera_ids, id])] : f.camera_ids.filter((x) => x !== id) }));
  }

  patchCam(p: Partial<CameraListenSettings>): void {
    this.camForm.update((f) => ({ ...f, ...p }));
  }

  async saveCamera(): Promise<void> {
    this.savingCam.set(true);
    try {
      const r = await firstValueFrom(this.http.put<{ settings: CameraListenSettings; status: CameraListenInfo['status'] }>('/api/voice/camera', this.camForm()));
      this.camForm.set({ ...r.settings });
      this.cam.update((c) => (c ? { ...c, settings: r.settings, status: r.status } : c));
      setTimeout(() => void this.loadCamera(false), 1500);
    } catch (e) {
      const msg = e instanceof HttpErrorResponse ? (e.error?.message ?? e.message) : String(e);
      this.cam.update((c) => (c ? { ...c, status: { ...c.status, state: 'error', message: msg } } : c));
    } finally {
      this.savingCam.set(false);
    }
  }

  timeOf(ms: number): string {
    const d = new Date(ms);
    const today = new Date().toDateString() === d.toDateString();
    return d.toLocaleString('pl-PL', today ? { hour: '2-digit', minute: '2-digit', second: '2-digit' } : { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  }

  openRooms(): void {
    this.tab.set('rooms');
    void this.roomsSvc.load(true);
  }

  roomOf(d: Device): string {
    return this.edits()[d.ieee_address] ?? d.room ?? '';
  }

  isDirty(d: Device): boolean {
    const e = this.edits()[d.ieee_address];
    return e !== undefined && e.trim() !== (d.room ?? '');
  }

  setRoom(d: Device, v: string): void {
    this.edits.update((e) => ({ ...e, [d.ieee_address]: v }));
  }

  /** Pomieszczenie z nazwy: „Czujnik C Salon” → Salon, „Łazienka Góra” → Łazienka (gdy jeszcze nie ma). */
  suggestRooms(): void {
    const known = [...new Set([...this.roomNames(), ...ROOM_WORDS])];
    const next = { ...this.edits() };
    for (const d of this.assignable()) {
      if ((next[d.ieee_address] ?? d.room ?? '').trim()) continue;
      const words = normalizeSearch(d.friendly_name).split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
      const hit = known.find((r) => {
        const rn = normalizeSearch(r);
        return words.some((w) => w === rn || (rn.length >= 5 && w.startsWith(rn.slice(0, -1))));
      });
      if (hit) next[d.ieee_address] = hit;
    }
    this.edits.set(next);
  }

  async saveRooms(): Promise<void> {
    const rooms: Record<string, string | null> = {};
    for (const d of this.assignable()) if (this.isDirty(d)) rooms[d.ieee_address] = this.edits()[d.ieee_address].trim() || null;
    this.savingRooms.set(true);
    try {
      await firstValueFrom(this.http.put('/api/voice/rooms', { rooms }));
      // Stan urządzeń przyjdzie przez WebSocket (device_updated); lokalnie od razu
      this.telemetry.devices.update((list) => list.map((d) => (d.ieee_address in rooms ? { ...d, room: rooms[d.ieee_address] } : d)));
      this.edits.set({});
    } catch (e) {
      this.error.set(e instanceof HttpErrorResponse ? (e.error?.message ?? e.message) : String(e));
      this.tab.set('voice');
    } finally {
      this.savingRooms.set(false);
    }
  }
}
