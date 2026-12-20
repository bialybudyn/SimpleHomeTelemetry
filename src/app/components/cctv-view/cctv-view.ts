import {
  ChangeDetectionStrategy,
  Component,
  HostListener,
  OnDestroy,
  PLATFORM_ID,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { Icon } from '../../utils/icon';
import { firstValueFrom } from 'rxjs';
import { CctvPlayers, CctvStreamCanvas } from './cctv-players';
import { CctvClient, type CctvQuality as Quality, type CctvStreamStatus as StreamStatus } from './cctv-client';
import { CctvCameras, type CctvCamera as Camera } from '../../services/cctv-cameras';
import { PtzPad } from './ptz-pad';
import { SonoffPanel } from './sonoff-panel';
import { VendorPanel } from './vendor-panel';
import type { VendorApi } from '../../models/cctv-vendor.models';
import { RecordingsPanel } from './recordings-panel';
import { SnapshotGallery } from './snapshot-gallery';
import { ScheduleEditor } from './schedule-editor';
import { CameraAudio } from './camera-audio';
import type { CameraSchedule, ScheduleState, SunInfo } from '../../models/cctv-schedule.models';
import { Hint } from '../../utils/hint';

interface Draft {
  id: string | null;
  name: string;
  url: string;
  sub_url: string;
  enabled: boolean;
  /** Obrót przez ONVIF; undefined = wykryj automatycznie po zapisaniu. */
  ptz?: boolean;
  ptz_invert_pan?: boolean;
  ptz_invert_tilt?: boolean;
  ptz_tilt_min?: number | null;
  /** Szukaj kamery pod nowym adresem IP (po MAC). */
  find_moved?: boolean;
  mac?: string;
  /** Hasło API Sonoff: undefined = bez zmian, null = usuń, tekst = nowe. */
  sonoff_password?: string | null;
  sonoff_api?: boolean;
  /** API producenta: '' = brak. */
  vendor_api?: VendorApi | '';
  person_alarm?: boolean;
  /** Harmonogram czuwania: null = całą dobę. */
  alarm_schedule?: CameraSchedule | null;
  /** Harmonogram działania kamery: null = całą dobę. */
  active_schedule?: CameraSchedule | null;
}

/** Podpowiedź API po adresie RTSP (Hikvision /Streaming/Channels, Hanwha /profileN/media.smp). */
function guessVendor(url: string): VendorApi | null {
  if (/\/Streaming\/Channels\//i.test(url) || /\/ISAPI\//i.test(url)) return 'hikvision';
  if (/\/profile\d+\/media\.smp/i.test(url)) return 'hanwha';
  return null;
}

const SLOTS = 9;
const EMPTY_DRAFT: Draft = { id: null, name: '', url: '', sub_url: '', enabled: true };

/**
 * CCTV: podgląd kamer RTSP na żywo w siatce 3×3, powiększenie po kliknięciu.
 * Obraz przychodzi jednym WebSocketem (/ws/cctv) jako klatki JPEG i nie jest nigdzie zapisywany.
 */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-cctv-view',
  imports: [Hint, Icon, CctvStreamCanvas, PtzPad, SonoffPanel, VendorPanel, RecordingsPanel, ScheduleEditor, CameraAudio, SnapshotGallery],
  providers: [CctvPlayers],
  template: `
    <div class="space-y-4">
      <div class="p-5 rounded-2xl bg-slate-900 border border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-3 shadow-xl">
        <div>
          <div class="inline-flex items-center gap-2 text-xs font-mono text-rose-400 mb-1">
            <mat-icon class="text-sm !w-4 !h-4">videocam</mat-icon>
            <span>RTSP · podgląd na żywo</span>
          </div>
          <h2 class="text-xl font-bold text-white tracking-tight">Kamery CCTV</h2>
          <p appHint class="text-xs text-slate-400 mt-1">Podgląd idzie z serwera do przeglądarki tylko wtedy, gdy ktoś ogląda. Nagrania (wg ustawień kamery) i zdjęcia ze zdarzeń z 48 h trzyma serwer.</p>
        </div>
        <div class="flex items-center gap-2">
          <span class="text-xs font-mono px-2 py-1 rounded-lg border"
            [class.border-emerald-700]="socketState() === 'open'" [class.text-emerald-300]="socketState() === 'open'"
            [class.border-amber-700]="socketState() !== 'open'" [class.text-amber-300]="socketState() !== 'open'">
            {{ socketState() === 'open' ? 'połączono' : 'łączenie…' }}
          </span>
          <button (click)="snapshotsOpen.set(!snapshotsOpen())"
            class="px-3 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
            [class.bg-amber-600]="snapshotsOpen()" [class.text-white]="snapshotsOpen()" [class.bg-slate-800]="!snapshotsOpen()" [class.text-slate-200]="!snapshotsOpen()"
            title="Zdjęcia z kamer z ostatnich 48 h (ruch, otwarcie, osoba, automatyzacje)">
            <mat-icon class="text-sm !w-4 !h-4">photo_library</mat-icon>
            Zdjęcia (48 h)
          </button>
          <button (click)="toggleManage()"
            class="px-3 py-2 rounded-xl text-xs font-bold bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center gap-1.5 cursor-pointer">
            <mat-icon class="text-sm !w-4 !h-4">{{ manage() ? 'close' : 'settings' }}</mat-icon>
            {{ manage() ? 'Zamknij ustawienia' : 'Zarządzaj kamerami' }}
          </button>
        </div>
      </div>

      @if (snapshotsOpen()) {
        <app-snapshot-gallery [cameras]="cameras()" (closed)="snapshotsOpen.set(false)" />
      }

      @if (message(); as m) {
        <div class="px-4 py-2 rounded-xl text-sm" [class.bg-emerald-950]="m.ok" [class.text-emerald-300]="m.ok" [class.bg-rose-950]="!m.ok" [class.text-rose-300]="!m.ok">{{ m.text }}</div>
      }

      @if (manage()) {
        <!-- Lista i formularz kamer -->
        <div class="p-5 rounded-2xl bg-slate-900 border border-slate-800 space-y-4">
          <div class="space-y-2">
            @for (c of cameras(); track c.id; let i = $index) {
              <div class="flex flex-wrap items-center gap-2 p-2.5 rounded-xl bg-slate-950/70 border border-slate-800 text-xs">
                <span class="w-6 text-center font-mono text-slate-500">{{ i + 1 }}</span>
                <div class="min-w-0 flex-1">
                  <div class="font-bold text-white truncate">{{ c.name }} @if (!c.enabled) { <span class="text-slate-500 font-normal">(wyłączona)</span> }</div>
                  <div class="font-mono text-slate-500 truncate">{{ c.url }}</div>
                </div>
                <button (click)="move(i, -1)" [disabled]="i === 0" class="p-1 rounded hover:bg-slate-800 text-slate-400 disabled:opacity-30 cursor-pointer" title="W górę"><mat-icon class="text-sm !w-4 !h-4">arrow_upward</mat-icon></button>
                <button (click)="move(i, 1)" [disabled]="i === cameras().length - 1" class="p-1 rounded hover:bg-slate-800 text-slate-400 disabled:opacity-30 cursor-pointer" title="W dół"><mat-icon class="text-sm !w-4 !h-4">arrow_downward</mat-icon></button>
                <button (click)="edit(c)" class="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer">Edytuj</button>
                <button (click)="remove(c)" class="px-2 py-1 rounded-lg bg-rose-950 hover:bg-rose-900 text-rose-300 cursor-pointer">Usuń</button>
              </div>
            } @empty {
              <div class="text-sm text-slate-400">Nie dodano jeszcze żadnej kamery.</div>
            }
          </div>

          @if (cameras().length < slots || draft().id) {
            <div class="p-4 rounded-xl bg-slate-950/70 border border-slate-800 space-y-3 text-xs">
              <div class="font-bold text-white text-sm">{{ draft().id ? 'Edycja kamery' : 'Nowa kamera' }}</div>
              <label class="block space-y-1">
                <span class="text-slate-400">Nazwa</span>
                <input [value]="draft().name" (input)="patch({ name: $any($event.target).value })" maxlength="40"
                  class="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white" placeholder="np. Wjazd" />
              </label>
              <label class="block space-y-1">
                <span class="text-slate-400">Strumień główny (powiększenie)</span>
                <input [value]="draft().url" (input)="patch({ url: $any($event.target).value })" autocomplete="off" spellcheck="false"
                  class="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white font-mono" placeholder="rtsp://użytkownik:hasło@192.168.1.50:554/…" />
              </label>
              <label class="block space-y-1">
                <span class="text-slate-400">Strumień pomocniczy, niska rozdzielczość (kafelek) — opcjonalny, odciąża serwer</span>
                <input [value]="draft().sub_url" (input)="patch({ sub_url: $any($event.target).value })" autocomplete="off" spellcheck="false"
                  class="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white font-mono" placeholder="rtsp://…" />
              </label>
              <label class="flex items-center gap-2 text-slate-300">
                <input type="checkbox" class="accent-rose-500" [checked]="draft().enabled" (change)="patch({ enabled: $any($event.target).checked })" />
                Pokazuj na siatce
              </label>
              <label class="flex items-start gap-2 text-slate-300">
                <input type="checkbox" class="accent-rose-500 mt-0.5" [checked]="draft().ptz === true" (change)="patch({ ptz: $any($event.target).checked })" />
                <span>
                  Sterowanie obrotem (PTZ przez ONVIF)
                  <span class="block text-[11px] text-slate-500">
                    @if (draft().ptz === undefined) {
                      Wykrywane automatycznie po zapisaniu i przy „Sprawdź połączenie”.
                    } @else {
                      Logowanie tymi samymi danymi co RTSP. W kamerach Sonoff, Tapo i Reolink ONVIF trzeba włączyć w aplikacji.
                    }
                  </span>
                </span>
              </label>
              @if (draft().ptz !== false) {
                <label class="flex items-start gap-2 text-slate-300">
                  <input type="checkbox" class="accent-cyan-500 mt-0.5" [checked]="draft().ptz_invert_pan === true" (change)="patch({ ptz_invert_pan: $any($event.target).checked })" />
                  <span>
                    Odwróć obrót w poziomie
                    <span class="block text-[11px] text-slate-500">Zaznacz, jeśli strzałka „w prawo” obraca kamerę w lewo (tak ma np. Sonoff CAM-PT2).</span>
                  </span>
                </label>
                <label class="flex items-start gap-2 text-slate-300">
                  <input type="checkbox" class="accent-cyan-500 mt-0.5" [checked]="draft().ptz_invert_tilt === true" (change)="patch({ ptz_invert_tilt: $any($event.target).checked })" />
                  <span>
                    Odwróć obrót w pionie
                    <span class="block text-[11px] text-slate-500">Zaznacz, jeśli strzałka „w górę” obraca kamerę w dół (np. obraz obrócony o 180°). Obrót obrazu w ustawieniach Sonoff przełącza obie osie sam.</span>
                  </span>
                </label>
                <label class="flex flex-wrap items-center gap-2 text-slate-300">
                  <span>Najniżej w dół</span>
                  <input type="number" min="-90" max="0" step="1" placeholder="bez limitu" [value]="draft().ptz_tilt_min ?? ''"
                    (input)="patch({ ptz_tilt_min: $any($event.target).value === '' ? null : +$any($event.target).value })"
                    class="w-24 px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-white" aria-label="Najniżej w dół, stopnie" />
                  <span class="text-slate-400">°</span>
                  <span class="block basis-full text-[11px] text-slate-500">Kamera nie zejdzie niżej (strzałki, śledzenie, trasy). Ustaw, jeśli na dole widać obudowę — w Sonoff CAM-PT2 ok. −32°.</span>
                </label>
              }
              @if (draft().id) {
                <label class="flex items-start gap-2 text-slate-300">
                  <input type="checkbox" class="mt-1 accent-sky-500" [checked]="draft().find_moved !== false" (change)="patch({ find_moved: $any($event.target).checked })" />
                  <span>
                    Znajdź kamerę, gdy zmieni adres IP
                    <span appHint class="block text-[11px] text-slate-500">
                      @if (draft().mac) { MAC {{ draft().mac }}. } @else { MAC zostanie zapamiętany, gdy kamera odpowie. }
                      Gdy kamera przestanie odpowiadać (np. router po zaniku prądu da jej inny adres), panel poszuka jej w sieci po MAC i sam poprawi adres. Najpewniej i tak zarezerwować adres w routerze.
                    </span>
                  </span>
                </label>
              }
              <label class="block text-slate-300">
                <span>Hasło panelu kamery Sonoff (opcjonalnie)</span>
                <div class="flex items-center gap-2 mt-1">
                  <input type="password" autocomplete="new-password" [value]="draft().sonoff_password ?? ''"
                    [placeholder]="draft().sonoff_api && draft().sonoff_password !== null ? 'zapisane — wpisz, aby zmienić' : 'hasło z http://IP-kamery'"
                    (input)="patch({ sonoff_password: $any($event.target).value || undefined })"
                    class="flex-1 px-2 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-white" />
                  @if (draft().sonoff_api && draft().sonoff_password !== null) {
                    <button type="button" (click)="patch({ sonoff_password: null })" class="px-2 py-1.5 rounded-lg text-xs text-rose-300 hover:bg-rose-500/10 cursor-pointer">Usuń</button>
                  }
                </div>
                <span class="block text-[11px] text-slate-500 mt-1">
                  Kamery Sonoff z panelem WWW (np. CAM-PT2): panel odczyta prawdziwą pozycję obrotu i doda ustawienia kamery — noktowizję, syrenę, śledzenie wbudowane, aktualizacje.
                </span>
              </label>
              <label class="block text-slate-300">
                <span>API kamery (ustawienia i wykrywanie)</span>
                <select [value]="draft().vendor_api ?? ''" (change)="patch({ vendor_api: $any($event.target).value })"
                  class="mt-1 w-full px-2 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-white">
                  <option value="">brak</option>
                  <option value="hikvision">Hikvision (ISAPI)</option>
                  <option value="hanwha">Hanwha Wisenet (SUNAPI)</option>
                </select>
                @if (!draft().vendor_api && suggestedVendor(); as g) {
                  <button type="button" (click)="patch({ vendor_api: g })" class="mt-1 text-[11px] text-cyan-300 hover:underline cursor-pointer">
                    Adres wygląda na kamerę {{ g === 'hikvision' ? 'Hikvision' : 'Hanwha Wisenet' }} — włącz jej API
                  </button>
                }
                <span class="block text-[11px] text-slate-500 mt-1">
                  Logowanie tymi samymi danymi co RTSP (konto administratora kamery). Dodaje okno ustawień — wykrywanie ruchu, wtargnięcie w strefę, przekroczenie linii, twarze, dzień/noc, obraz —
                  a wykrycia kamery trafiają na oś czasu nagrań i mogą podnosić alarm.
                </span>
              </label>
              <div class="rounded-lg border border-slate-800 p-2.5 space-y-1.5">
                <div class="text-slate-300">Harmonogram działania kamery
                  <span class="block text-[11px] text-slate-500">Poza nim kamera zostaje w sieci, ale panel nie pokazuje obrazu, nie nagrywa, nie wykrywa i nie śledzi.</span>
                </div>
                <app-schedule-editor [value]="draft().active_schedule" [sun]="sun()" [state]="savedActiveState()" verb="działa" (changed)="patch({ active_schedule: $event })" />
              </div>
              <div class="rounded-lg border border-slate-800 p-2.5 space-y-2">
                <label class="flex items-start gap-2 text-slate-300">
                  <input type="checkbox" class="accent-rose-500 mt-0.5" [checked]="draft().person_alarm === true" (change)="patch({ person_alarm: $any($event.target).checked })" />
                  <span>
                    Alarm, gdy kamera wykryje osobę
                    <span class="block text-[11px] text-slate-500">
                      @if (draft().vendor_api) {
                        Wykrywa sama kamera: wtargnięcie w strefę, przekroczenie linii albo twarz (włącz je w oknie Ustawienia kamery). Sam ruch trafia tylko na oś czasu.
                      } @else {
                        Wykrywa sama kamera (ONVIF, np. Sonoff „wykrywanie ludzi” — włącz je w aplikacji eWeLink).
                      }
                      Panel podnosi alarm: baner, dźwięk, powiadomienia i zdjęcie z tej chwili.
                    </span>
                  </span>
                </label>
                @if (draft().person_alarm) {
                  <div class="pl-6 space-y-1">
                    <div class="text-[11px] text-slate-400">Czuwanie — kiedy kamera wykrywa i podnosi alarm</div>
                    <app-schedule-editor [value]="draft().alarm_schedule" [sun]="sun()" verb="czuwa" (changed)="patch({ alarm_schedule: $event })" />
                  </div>
                }
              </div>
              <details class="text-slate-400">
                <summary class="cursor-pointer">Typowe adresy RTSP</summary>
                <ul class="mt-2 space-y-1 font-mono text-[11px] text-slate-500">
                  <li>Hikvision: rtsp://user:hasło&#64;IP:554/Streaming/Channels/101 (pomocniczy: …/102)</li>
                  <li>Dahua: rtsp://user:hasło&#64;IP:554/cam/realmonitor?channel=1&amp;subtype=0 (pomocniczy: subtype=1)</li>
                  <li>Reolink: rtsp://user:hasło&#64;IP:554/h264Preview_01_main (pomocniczy: …_sub)</li>
                </ul>
              </details>

              <div class="flex flex-wrap gap-2 justify-end">
                @if (draft().id) {
                  <button (click)="resetDraft()" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer">Anuluj</button>
                }
                <button (click)="test()" [disabled]="busy() || !draft().url" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer disabled:opacity-40">
                  {{ testing() ? 'Łączę…' : 'Sprawdź połączenie' }}
                </button>
                <button (click)="saveDraft()" [disabled]="busy()" class="px-4 py-1.5 rounded-lg font-bold bg-rose-700 hover:bg-rose-600 text-white cursor-pointer disabled:opacity-40">
                  {{ draft().id ? 'Zapisz zmiany' : 'Dodaj kamerę' }}
                </button>
              </div>
              @if (testImage(); as img) {
                <img [src]="img" alt="Klatka testowa z kamery" class="w-full max-w-md rounded-lg border border-slate-800" />
              }
            </div>
          }
        </div>
      }

      <!-- Siatka 3×3 -->
      <div class="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
        @for (slot of grid(); track $index) {
          @if (slot; as c) {
            <button (click)="zoom(c)" class="relative aspect-video rounded-xl overflow-hidden bg-black border border-slate-800 hover:border-rose-500/60 cursor-zoom-in group text-left">
              <canvas [appCctvStream]="c.id + ':sub'" [class.invisible]="!isLive(c.id, 'sub')" class="absolute inset-0 w-full h-full object-cover"></canvas>
              @if (!isLive(c.id, 'sub')) {
                <div class="absolute inset-0 flex flex-col items-center justify-center gap-2 text-slate-500 text-xs p-4 text-center">
                  <mat-icon [class.animate-pulse]="!errorOf(c.id, 'sub')">{{ errorOf(c.id, 'sub') ? 'videocam_off' : 'videocam' }}</mat-icon>
                  <span>{{ errorOf(c.id, 'sub') || (c.enabled ? 'Łączenie z kamerą…' : 'Kamera wyłączona') }}</span>
                </div>
              }
              <div class="absolute inset-x-0 top-0 p-2 flex items-center justify-between bg-gradient-to-b from-black/70 to-transparent text-[11px] font-mono">
                <span class="text-white font-bold truncate flex items-center gap-1">
                  {{ c.name }}
                  @if (c.ptz) {
                    <mat-icon class="text-sm !w-4 !h-4 text-slate-300" title="Kamera obrotowa">control_camera</mat-icon>
                  }
                </span>
                @if (statusOf(c.id, 'sub')?.state === 'live') {
                  <span class="flex items-center gap-1 text-rose-300"><span class="w-1.5 h-1.5 rounded-full bg-rose-500 animate-pulse"></span>LIVE</span>
                }
              </div>
              <mat-icon class="absolute bottom-2 right-2 text-white/0 group-hover:text-white/80 transition-colors">zoom_in</mat-icon>
            </button>
          } @else {
            <button (click)="openNew()" class="aspect-video rounded-xl border border-dashed border-slate-800 bg-slate-900/40 hover:border-slate-600 text-slate-600 hover:text-slate-400 flex flex-col items-center justify-center gap-1 text-xs cursor-pointer">
              <mat-icon>add</mat-icon>
              Dodaj kamerę
            </button>
          }
        }
      </div>
    </div>

    <!-- Powiększenie -->
    @if (zoomed(); as c) {
      <div class="fixed inset-0 z-50 bg-black/95 flex flex-col" (click)="closeZoom()">
        <div class="flex items-center justify-between gap-3 p-3 text-sm" (click)="$event.stopPropagation()">
          <div class="flex items-center gap-2 min-w-0">
            <span class="w-2 h-2 rounded-full bg-rose-500 animate-pulse shrink-0"></span>
            <span class="font-bold text-white truncate">{{ c.name }}</span>
            @if (statusOf(c.id, 'main'); as st) {
              <span class="text-xs font-mono text-slate-400">{{ st.state === 'live' ? st.fps + ' kl/s' : '' }}</span>
            }
          </div>
          <div class="flex items-center gap-1">
            @if (c.ptz) {
              <button (click)="ptzVisible.set(!ptzVisible())" class="px-2 py-1.5 rounded-lg hover:bg-white/10 text-xs flex items-center gap-1 cursor-pointer"
                [class.text-rose-300]="ptzVisible()" [class.text-slate-300]="!ptzVisible()" [title]="ptzVisible() ? 'Ukryj sterowanie obrotem' : 'Pokaż sterowanie obrotem'">
                <mat-icon class="text-lg !w-5 !h-5">control_camera</mat-icon>
                <span class="hidden sm:inline">Obrót</span>
              </button>
            }
            <button (click)="recordingsOpen.set(true)" class="px-2 py-1.5 rounded-lg hover:bg-white/10 text-xs flex items-center gap-1 cursor-pointer text-slate-300" title="Nagrania z dysku serwera, oś czasu z alarmami">
              <mat-icon class="text-lg !w-5 !h-5" [class.text-rose-400]="!!c.record">video_library</mat-icon>
              <span class="hidden sm:inline">Nagrania</span>
            </button>
            @if (c.vendor_api) {
              <button (click)="vendorOpen.set(true)" class="px-2 py-1.5 rounded-lg hover:bg-white/10 text-xs flex items-center gap-1 cursor-pointer text-slate-300" title="Ustawienia kamery (wykrywanie, strefa, linia, dzień/noc…)">
                <mat-icon class="text-lg !w-5 !h-5">tune</mat-icon>
                <span class="hidden sm:inline">Ustawienia</span>
              </button>
            }
            @if (c.sonoff_api) {
              @for (k of [c.id]; track k) { <app-camera-audio [cameraId]="k" /> }
              <button (click)="sonoffOpen.set(true)" class="px-2 py-1.5 rounded-lg hover:bg-white/10 text-xs flex items-center gap-1 cursor-pointer text-slate-300" title="Ustawienia kamery (noktowizja, syrena, śledzenie…)">
                <mat-icon class="text-lg !w-5 !h-5">tune</mat-icon>
                <span class="hidden sm:inline">Ustawienia</span>
              </button>
            }
            <button (click)="step(-1)" class="p-2 rounded-lg hover:bg-white/10 text-white cursor-pointer" title="Poprzednia kamera"><mat-icon>chevron_left</mat-icon></button>
            <button (click)="step(1)" class="p-2 rounded-lg hover:bg-white/10 text-white cursor-pointer" title="Następna kamera"><mat-icon>chevron_right</mat-icon></button>
            <button (click)="closeZoom()" class="p-2 rounded-lg hover:bg-white/10 text-white cursor-pointer" title="Zamknij (Esc)"><mat-icon>close</mat-icon></button>
          </div>
        </div>
        <div class="relative flex-1 min-h-0 flex items-center justify-center p-2">
          <canvas [appCctvStream]="c.id + ':main'" [class.hidden]="!isLive(c.id, 'main')" class="max-w-full max-h-full object-contain cursor-zoom-out"></canvas>
          @if (!isLive(c.id, 'main')) {
            <div class="text-slate-400 text-sm flex items-center gap-2">
              <mat-icon>{{ errorOf(c.id, 'main') ? 'videocam_off' : 'hourglass_top' }}</mat-icon>
              {{ errorOf(c.id, 'main') || 'Łączenie ze strumieniem głównym…' }}
            </div>
          }
          @if (c.ptz && ptzVisible()) {
            <app-ptz-pad [cameraId]="c.id" [cameraName]="c.name" class="absolute bottom-3 right-3 sm:bottom-5 sm:right-5" />
          }
          @if (recordingsOpen()) {
            <app-recordings-panel [cameraId]="c.id" [cameraName]="c.name" [record]="c.record ?? 'off'" [schedule]="c.record_schedule" [scheduleState]="c.record_state" [sun]="sun()" [recordQuality]="c.record_quality ?? 'main'" [hasSub]="!!c.sub_url"
              (changed)="load()" (closed)="recordingsOpen.set(false)" (click)="$event.stopPropagation()" />
          }
          @if (vendorOpen() && c.vendor_api) {
            <app-vendor-panel [cameraId]="c.id" [cameraName]="c.name" (closed)="vendorOpen.set(false)" (click)="$event.stopPropagation()" />
          }
          @if (sonoffOpen() && c.sonoff_api) {
            <app-sonoff-panel [cameraId]="c.id" [cameraName]="c.name" (changed)="load()" (closed)="sonoffOpen.set(false)" (click)="$event.stopPropagation()" />
          }
        </div>
      </div>
    }
  `,
})
export class CctvView implements OnDestroy {
  private readonly http = inject(HttpClient);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));

  readonly slots = SLOTS;
  readonly cameras = signal<Camera[]>([]);
  readonly manage = signal(false);
  readonly draft = signal<Draft>({ ...EMPTY_DRAFT });
  readonly busy = signal(false);
  readonly testing = signal(false);
  readonly testImage = signal<string | null>(null);
  readonly message = signal<{ text: string; ok: boolean } | null>(null);
  readonly zoomedId = signal<string | null>(null);
  /** Krzyżak obrotu w powiększeniu (na telefonie można go schować, żeby nie zasłaniał obrazu). */
  readonly ptzVisible = signal(true);
  /** Okno ustawień kamery Sonoff (lokalne API). */
  readonly sonoffOpen = signal(false);
  /** Okno ustawień kamery Hikvision/Hanwha (API producenta). */
  readonly vendorOpen = signal(false);
  readonly recordingsOpen = signal(false);
  readonly snapshotsOpen = signal(false);
  /** Dzisiejszy wschód i zachód słońca (opis harmonogramów). */
  readonly sun = signal<SunInfo | null>(null);

  /** Stan zapisanego harmonogramu działania (tylko gdy formularz go nie zmienił). */
  savedActiveState(): ScheduleState | undefined {
    const d = this.draft();
    const c = this.cameras().find((x) => x.id === d.id);
    if (!c || JSON.stringify(c.active_schedule ?? null) !== JSON.stringify(d.active_schedule ?? null)) return undefined;
    return c.active_state;
  }
  private readonly hidden = signal(false);

  /** Odtwarzacze strumieni: równe tempo wyświetlania mimo nierównego przychodzenia klatek. */
  private readonly players = inject(CctvPlayers);
  private readonly client = new CctvClient(this.players);
  readonly socketState = this.client.socketState;
  /** Lista kamer dla reszty panelu (przypisanie kamer do czujników ruchu). */
  private readonly shared = inject(CctvCameras);

  private messageTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly onVisibility = () => this.hidden.set(document.hidden);

  readonly grid = computed<(Camera | null)[]>(() => {
    const list = this.cameras().slice(0, SLOTS);
    return [...list, ...Array<Camera | null>(SLOTS - list.length).fill(null)];
  });

  readonly zoomed = computed(() => this.cameras().find((c) => c.id === this.zoomedId()) ?? null);

  /** Strumienie, które trzeba teraz odbierać: powiększona kamera albo kafelki siatki. */
  private readonly wanted = computed<{ id: string; quality: Quality }[]>(() => {
    if (this.hidden()) return [];
    const z = this.zoomed();
    if (z) return [{ id: z.id, quality: 'main' }];
    return this.cameras()
      .slice(0, SLOTS)
      .filter((c) => c.enabled)
      .map((c) => ({ id: c.id, quality: 'sub' as Quality }));
  });

  constructor() {
    if (!this.browser) return;
    document.addEventListener('visibilitychange', this.onVisibility);
    void this.load();
    this.client.connect();
    effect(() => {
      const streams = this.wanted();
      // Bez śledzenia klatek: inaczej każda klatka wysyłałaby subskrypcję od nowa
      untracked(() => this.client.subscribe(streams));
    });
    // Zmiany listy kamer widzi też Pulpit (wybór kamery przy czujniku ruchu)
    effect(() => {
      const list = this.cameras();
      untracked(() => this.shared.set(list));
    });
  }

  ngOnDestroy(): void {
    if (!this.browser) return;
    document.removeEventListener('visibilitychange', this.onVisibility);
    if (this.messageTimer) clearTimeout(this.messageTimer);
    this.client.close();
  }

  @HostListener('document:keydown', ['$event'])
  onKey(e: KeyboardEvent): void {
    if (!this.zoomedId()) return;
    // Otwarte okno tras/harmonogramu samo obsługuje klawisze (Escape zamyka tylko je)
    if (typeof document !== 'undefined' && document.querySelector('app-ptz-planner')) return;
    if (e.key === 'Escape') this.closeZoom();
    // Kamera obrotowa: strzałki obracają kamerę (obsługuje je krzyżak PTZ)
    else if (this.zoomed()?.ptz && this.ptzVisible()) return;
    else if (e.key === 'ArrowRight') this.step(1);
    else if (e.key === 'ArrowLeft') this.step(-1);
  }

  // --- podgląd ---

  isLive(id: string, q: Quality): boolean {
    return this.client.isLive(id, q);
  }

  statusOf(id: string, q: Quality): StreamStatus | undefined {
    return this.client.statusOf(id, q);
  }

  errorOf(id: string, q: Quality): string | null {
    return this.client.errorOf(id, q);
  }

  zoom(c: Camera): void {
    if (c.enabled) this.zoomedId.set(c.id);
  }

  closeZoom(): void {
    this.sonoffOpen.set(false);
    this.vendorOpen.set(false);
    this.recordingsOpen.set(false);
    this.zoomedId.set(null);
  }

  step(dir: number): void {
    const list = this.cameras().slice(0, SLOTS).filter((c) => c.enabled);
    if (list.length === 0) return;
    const i = list.findIndex((c) => c.id === this.zoomedId());
    this.zoomedId.set(list[(i + dir + list.length) % list.length].id);
  }

  // --- konfiguracja ---

  async load(): Promise<void> {
    try {
      const res = await firstValueFrom(this.http.get<{ cameras: Camera[]; sun?: SunInfo }>('/api/cctv'));
      this.cameras.set(res.cameras);
      this.sun.set(res.sun ?? null);
    } catch {
      this.flash('Nie udało się pobrać listy kamer.', false);
    }
  }

  toggleManage(): void {
    this.manage.update((v) => !v);
    this.resetDraft();
  }

  openNew(): void {
    this.manage.set(true);
    this.resetDraft();
  }

  edit(c: Camera): void {
    this.draft.set({
      id: c.id, name: c.name, url: c.url, sub_url: c.sub_url, enabled: c.enabled, ptz: c.ptz, ptz_invert_pan: c.ptz_invert_pan, ptz_invert_tilt: c.ptz_invert_tilt, ptz_tilt_min: c.ptz_tilt_min ?? null, find_moved: c.find_moved, mac: c.mac, sonoff_api: c.sonoff_api, vendor_api: c.vendor_api ?? '',
      person_alarm: c.person_alarm,
      alarm_schedule: c.alarm_schedule ?? (c.person_alarm_from && c.person_alarm_to ? { kind: 'hours', from: c.person_alarm_from, to: c.person_alarm_to } : null),
      active_schedule: c.active_schedule ?? null,
    });
    this.testImage.set(null);
  }

  resetDraft(): void {
    this.draft.set({ ...EMPTY_DRAFT });
    this.testImage.set(null);
  }

  suggestedVendor(): VendorApi | null {
    return guessVendor(this.draft().url);
  }

  patch(p: Partial<Draft>): void {
    this.draft.update((d) => ({ ...d, ...p }));
  }

  async saveDraft(): Promise<void> {
    const d = this.draft();
    const body = {
      name: d.name, url: d.url, sub_url: d.sub_url, enabled: d.enabled, ...(d.ptz !== undefined ? { ptz: d.ptz } : {}),
      ptz_invert_pan: d.ptz_invert_pan === true,
      ptz_invert_tilt: d.ptz_invert_tilt === true,
      ptz_tilt_min: d.ptz_tilt_min ?? '',
      ...(d.find_moved !== undefined ? { find_moved: d.find_moved } : {}),
      ...(d.sonoff_password !== undefined ? { sonoff_password: d.sonoff_password } : {}),
      vendor_api: d.vendor_api ?? '',
      person_alarm: d.person_alarm === true,
      alarm_schedule: d.alarm_schedule ?? null,
      active_schedule: d.active_schedule ?? null,
    };
    this.busy.set(true);
    try {
      const req = d.id
        ? this.http.put<{ cameras: Camera[] }>(`/api/cctv/cameras/${encodeURIComponent(d.id)}`, body)
        : this.http.post<{ cameras: Camera[] }>('/api/cctv/cameras', body);
      const res = await firstValueFrom(req);
      this.cameras.set(res.cameras);
      this.flash(d.id ? 'Zapisano zmiany kamery.' : 'Dodano kamerę.', true);
      // Obrót (ONVIF) serwer wykrywa w tle — po chwili pobieramy wynik
      if (res.cameras.some((c) => c.ptz === undefined)) setTimeout(() => void this.load(), 4000);
      this.resetDraft();
      // Zmieniony adres: serwer zamknął stary strumień, więc zapisujemy się od nowa
      this.client.resubscribe();
    } catch (err) {
      this.flash(this.errorText(err), false);
    } finally {
      this.busy.set(false);
    }
  }

  async remove(c: Camera): Promise<void> {
    if (!confirm(`Usunąć kamerę „${c.name}” z panelu?`)) return;
    try {
      const res = await firstValueFrom(this.http.delete<{ cameras: Camera[] }>(`/api/cctv/cameras/${encodeURIComponent(c.id)}`));
      this.cameras.set(res.cameras);
      if (this.draft().id === c.id) this.resetDraft();
    } catch (err) {
      this.flash(this.errorText(err), false);
    }
  }

  async move(i: number, dir: number): Promise<void> {
    const list = [...this.cameras()];
    const j = i + dir;
    if (j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    this.cameras.set(list);
    try {
      const res = await firstValueFrom(this.http.post<{ cameras: Camera[] }>('/api/cctv/reorder', { ids: list.map((c) => c.id) }));
      this.cameras.set(res.cameras);
    } catch (err) {
      this.flash(this.errorText(err), false);
      void this.load();
    }
  }

  async test(): Promise<void> {
    const d = this.draft();
    this.testing.set(true);
    this.busy.set(true);
    this.testImage.set(null);
    try {
      const res = await firstValueFrom(
        this.http.post<{ success: boolean; message: string; image?: string; ptz?: boolean }>('/api/cctv/test', { id: d.id ?? undefined, url: d.url }),
      );
      this.flash(res.message, res.success);
      if (typeof res.ptz === 'boolean') this.patch({ ptz: res.ptz });
      if (res.image) this.testImage.set(`data:image/jpeg;base64,${res.image}`);
    } catch (err) {
      this.flash(this.errorText(err), false);
    } finally {
      this.testing.set(false);
      this.busy.set(false);
    }
  }

  private errorText(err: unknown): string {
    const e = err as { error?: { message?: string } };
    return e?.error?.message || 'Operacja nie powiodła się.';
  }

  private flash(text: string, ok: boolean): void {
    this.message.set({ text, ok });
    if (this.messageTimer) clearTimeout(this.messageTimer);
    this.messageTimer = setTimeout(() => this.message.set(null), 8000);
  }
}
