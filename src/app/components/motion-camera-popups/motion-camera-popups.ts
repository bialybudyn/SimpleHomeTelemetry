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
import { format24hTime, formatEuropeanDate, formatEuropeanDateTime } from '../../utils/date-format';
import { Telemetry } from '../../services/telemetry';
import { CctvCameras, type CctvCamera } from '../../services/cctv-cameras';
import { CctvPlayers, CctvStreamCanvas } from '../cctv-view/cctv-players';
import { CctvClient, type CctvStreamRequest } from '../cctv-view/cctv-client';
import { cameraSensorActive, isOpenSensor, sensorCameraWhen, type Device, type MotionSnapshotInfo } from '../../models/telemetry.models';

/** Ile okienek naraz (każde to osobny strumień z kamery). */
const MAX_POPUPS = 4;
/** Okienko znika po tylu ms od końca ruchu (gdy wszystkie jego czujniki zgłoszą brak ruchu). */
const CLOSE_AFTER_MS = 30_000;

interface Popup {
  cameraId: string;
  /** Czujniki, które otworzyły okienko (nazwa ostatniego jest w nagłówku). */
  sensors: string[];
  sensorName: string;
  /** Ostatni czujnik to czujnik otwarcia (napis „Otwarte” zamiast „Ruch”). */
  open: boolean;
  /** Okienko otworzyła automatyzacja (zdjęcie po obrocie), a nie czujnik. */
  auto?: boolean;
  /** Czas ostatniego wykrycia ruchu. */
  motionAt: number;
  /** Od kiedy żaden z czujników nie widzi ruchu (null = ruch trwa). */
  idleSince: number | null;
}

/**
 * Okienka podglądu kamer na Pulpicie: gdy czujnik ruchu z przypisaną kamerą wykryje ruch,
 * w rogu ekranu otwiera się mały podgląd (strumień pomocniczy). Kliknięcie powiększa go na cały
 * ekran (strumień główny). Okienko jest widoczne, dopóki czujnik pokazuje ruch, i zamyka się samo
 * 30 s po jego ustaniu albo krzyżykiem (wtedy wraca dopiero przy następnym wykryciu ruchu).
 */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-motion-camera-popups',
  imports: [Icon, CctvStreamCanvas],
  providers: [CctvPlayers],
  template: `
    @if (popups().length > 0) {
      <div class="fixed bottom-4 right-4 z-40 flex flex-col-reverse gap-3 items-end pointer-events-none max-h-[calc(100vh-2rem)]">
        @for (p of popups(); track p.cameraId) {
          @if (cameraOf(p.cameraId); as c) {
            <div
              class="pointer-events-auto w-72 sm:w-80 rounded-2xl overflow-hidden bg-black border shadow-2xl shadow-black/60 motion-popup-in"
              [class.border-rose-500]="p.idleSince === null"
              [class.border-slate-700]="p.idleSince !== null"
            >
              <button
                type="button"
                (click)="expand(p.cameraId)"
                class="relative block w-full aspect-video cursor-zoom-in group text-left"
                [attr.aria-label]="'Powiększ podgląd kamery ' + c.name"
              >
                <canvas [appCctvStream]="c.id + ':sub'" [class.invisible]="!client.isLive(c.id, 'sub')" class="absolute inset-0 w-full h-full object-cover"></canvas>
                @if (!client.isLive(c.id, 'sub')) {
                  <div class="absolute inset-0 flex flex-col items-center justify-center gap-1.5 text-slate-500 text-[11px] p-3 text-center">
                    <mat-icon [class.animate-pulse]="!client.errorOf(c.id, 'sub')">{{ client.errorOf(c.id, 'sub') ? 'videocam_off' : 'videocam' }}</mat-icon>
                    <span>{{ client.errorOf(c.id, 'sub') || 'Łączenie z kamerą…' }}</span>
                  </div>
                }
                <div class="absolute inset-x-0 top-0 p-2 pr-10 flex items-center gap-1.5 bg-gradient-to-b from-black/80 to-transparent text-[11px] font-mono">
                  @if (p.idleSince === null) {
                    <span class="w-2 h-2 rounded-full bg-rose-500 animate-pulse shrink-0"></span>
                  } @else {
                    <span class="w-2 h-2 rounded-full bg-slate-500 shrink-0"></span>
                  }
                  <span class="text-white font-bold truncate">{{ c.name }}</span>
                </div>
                <div class="absolute inset-x-0 bottom-0 p-2 flex items-center justify-between gap-2 bg-gradient-to-t from-black/80 to-transparent text-[10px] font-mono">
                  <span class="flex items-center gap-1 truncate" [class.text-rose-300]="p.idleSince === null" [class.text-slate-300]="p.idleSince !== null">
                    <mat-icon class="!text-[14px] !w-3.5 !h-3.5">directions_run</mat-icon>
                    <span class="truncate">{{ p.auto ? 'Automatyzacja: ' : p.open ? (p.idleSince === null ? 'Otwarte: ' : 'Zamknięte: ') : p.idleSince === null ? 'Ruch: ' : 'Ruch ustał: ' }}{{ p.sensorName }}</span>
                  </span>
                  <mat-icon class="!text-[16px] !w-4 !h-4 text-white/60 group-hover:text-white shrink-0">open_in_full</mat-icon>
                </div>
              </button>
              <button
                type="button"
                (click)="dismiss(p.cameraId)"
                class="absolute-close"
                title="Zamknij podgląd"
                aria-label="Zamknij podgląd"
              >
                <mat-icon class="!text-[18px] !w-[18px] !h-[18px]">close</mat-icon>
              </button>
              <!-- Klatka z chwili wykrycia ruchu -->
              @if (snapshotOf(c.id); as snap) {
                <button
                  type="button"
                  (click)="expand(c.id, 'snapshot')"
                  class="motion-snap"
                  [title]="'Klatka z chwili wykrycia ruchu (' + snapTime(snap) + ') — kliknij, aby powiększyć'"
                  aria-label="Powiększ klatkę z chwili wykrycia ruchu"
                >
                  <img [src]="snapUrl(snap)" alt="" class="w-full h-full object-cover" />
                  <span class="absolute inset-x-0 bottom-0 px-1 py-px bg-black/75 text-[9px] font-mono text-amber-200 flex items-center gap-0.5">
                    <mat-icon class="!text-[10px] !w-2.5 !h-2.5">photo_camera</mat-icon>{{ snapTime(snap) }}
                  </span>
                </button>
              }
            </div>
          }
        }
      </div>
    }

    <!-- Pełny ekran po kliknięciu -->
    @if (expanded(); as c) {
      <div class="fixed inset-0 z-50 bg-black/95 flex flex-col" (click)="collapse()">
        <div class="flex items-center justify-between gap-3 p-3 text-sm" (click)="$event.stopPropagation()">
          <div class="flex items-center gap-2 min-w-0">
            <span class="w-2 h-2 rounded-full bg-rose-500 animate-pulse shrink-0"></span>
            <span class="font-bold text-white truncate">{{ c.name }}</span>
            @if (expandedPopup(); as p) {
              <span class="text-xs text-slate-400 truncate">· {{ p.auto ? 'automatyzacja' : p.open ? (p.idleSince === null ? 'otwarte' : 'zamknięte') : p.idleSince === null ? 'ruch' : 'ruch ustał' }}: {{ p.sensorName }}</span>
            }
            @if (client.statusOf(c.id, 'main'); as st) {
              <span class="text-xs font-mono text-slate-500">{{ st.state === 'live' ? st.fps + ' kl/s' : '' }}</span>
            }
          </div>
          <div class="flex items-center gap-1">
            @if (snapshotOf(c.id); as snap) {
              <div class="flex rounded-lg border border-white/15 overflow-hidden mr-1 text-xs">
                <button (click)="expandMode.set('live')" class="px-2.5 py-1.5 flex items-center gap-1 cursor-pointer"
                  [class.bg-rose-600]="expandMode() === 'live'" [class.text-white]="expandMode() === 'live'" [class.text-slate-300]="expandMode() !== 'live'">
                  <mat-icon class="!text-[16px] !w-4 !h-4">videocam</mat-icon>Na żywo
                </button>
                <button (click)="expandMode.set('snapshot')" class="px-2.5 py-1.5 flex items-center gap-1 cursor-pointer"
                  [class.bg-amber-600]="expandMode() === 'snapshot'" [class.text-white]="expandMode() === 'snapshot'" [class.text-slate-300]="expandMode() !== 'snapshot'">
                  <mat-icon class="!text-[16px] !w-4 !h-4">photo_camera</mat-icon>Wykrycie {{ snapTime(snap) }}
                </button>
              </div>
            }
            <button (click)="collapse()" class="p-2 rounded-lg hover:bg-white/10 text-white cursor-pointer" title="Zmniejsz do okienka (Esc)"><mat-icon>close_fullscreen</mat-icon></button>
            <button (click)="dismiss(c.id)" class="p-2 rounded-lg hover:bg-white/10 text-white cursor-pointer" title="Zamknij podgląd"><mat-icon>close</mat-icon></button>
          </div>
        </div>
        @if (expandMode() === 'snapshot' && snapshotOf(c.id); as snap) {
          <div class="flex-1 min-h-0 flex flex-col items-center justify-center gap-2 p-2">
            <img [src]="snapUrl(snap)" alt="Klatka z chwili wykrycia ruchu" class="max-w-full min-h-0 flex-1 object-contain cursor-zoom-out" />
            <div class="text-xs text-slate-300 font-mono text-center" (click)="$event.stopPropagation()">
              Klatka z chwili wykrycia ruchu: <span class="text-amber-300">{{ snapDateTime(snap) }}</span> · {{ snap.sensor_name }}
              @if (snap.delay_ms >= 500) {
                <span class="text-slate-500">· klatka {{ (snap.delay_ms / 1000).toFixed(1) }} s po wykryciu</span>
              } @else if (snap.delay_ms <= -100) {
                <span class="text-slate-500">· klatka {{ (-snap.delay_ms / 1000).toFixed(1) }} s przed wykryciem</span>
              }
            </div>
            <button
              type="button"
              (click)="$event.stopPropagation(); expandMode.set('live')"
              class="px-5 py-2.5 rounded-xl text-sm font-bold bg-rose-600 hover:bg-rose-500 text-white flex items-center gap-2 cursor-pointer shadow-lg shadow-black/50"
            >
              <mat-icon class="!w-5 !h-5">videocam</mat-icon>
              Przejdź do kamery na żywo
            </button>
          </div>
        } @else {
        <div class="flex-1 min-h-0 flex items-center justify-center p-2">
          <canvas [appCctvStream]="c.id + ':main'" [class.hidden]="!client.isLive(c.id, 'main')" class="max-w-full max-h-full object-contain cursor-zoom-out"></canvas>
          @if (!client.isLive(c.id, 'main')) {
            <div class="text-slate-400 text-sm flex items-center gap-2">
              <mat-icon>{{ client.errorOf(c.id, 'main') ? 'videocam_off' : 'hourglass_top' }}</mat-icon>
              {{ client.errorOf(c.id, 'main') || 'Łączenie ze strumieniem głównym…' }}
            </div>
          }
        </div>
        }
      </div>
    }
  `,
  styles: `
    .motion-popup-in {
      position: relative;
      animation: motion-popup-in 0.25s ease-out;
    }
    @keyframes motion-popup-in {
      from { opacity: 0; transform: translateY(12px) scale(0.97); }
      to { opacity: 1; transform: none; }
    }
    .absolute-close {
      position: absolute;
      top: 0.35rem;
      right: 0.35rem;
      display: flex;
      align-items: center;
      justify-content: center;
      width: 1.75rem;
      height: 1.75rem;
      border-radius: 9999px;
      background: rgb(0 0 0 / 0.6);
      color: white;
      cursor: pointer;
    }
    .motion-snap {
      position: absolute;
      left: 0.4rem;
      bottom: 2.1rem;
      width: 5.5rem;
      aspect-ratio: 16 / 9;
      border-radius: 0.4rem;
      overflow: hidden;
      border: 2px solid rgb(251 191 36 / 0.9);
      box-shadow: 0 4px 12px rgb(0 0 0 / 0.6);
      background: black;
      cursor: zoom-in;
    }
    .motion-snap:hover {
      border-color: white;
    }
    .absolute-close:hover {
      background: rgb(225 29 72 / 0.85);
    }
  `,
})
export class MotionCameraPopups implements OnDestroy {
  private readonly telemetry = inject(Telemetry);
  private readonly http = inject(HttpClient);
  private readonly camerasService = inject(CctvCameras);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  private readonly players = inject(CctvPlayers);
  readonly client = new CctvClient(this.players);

  readonly popups = signal<Popup[]>([]);
  readonly expandedId = signal<string | null>(null);
  /** Powiększenie: obraz na żywo albo klatka z chwili wykrycia ruchu. */
  readonly expandMode = signal<'live' | 'snapshot'>('live');
  /** Ostatnia klatka z wykrycia ruchu dla każdej kamery (obraz trzyma serwer w pamięci). */
  private readonly snapshots = signal<ReadonlyMap<string, MotionSnapshotInfo>>(new Map());
  private readonly hidden = signal(false);

  /** Poprzedni stan ruchu każdego czujnika — okienko otwiera dopiero zmiana na „ruch”. */
  private readonly lastMotion = new Map<string, boolean>();
  /** Kamery zamknięte krzyżykiem — nie wracają, dopóki ruch nie zacznie się od nowa. */
  private readonly dismissed = new Set<string>();
  private connected = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly onVisibility = () => this.hidden.set(document.hidden);

  private readonly cameraMap = computed(() => new Map(this.camerasService.cameras().map((c) => [c.id, c])));

  /** Czujniki ruchu i otwarcia z przypisaną kamerą. */
  private readonly watched = computed(() =>
    this.telemetry.devices().filter((d) => !!d.motion_camera_id),
  );

  readonly expanded = computed(() => {
    const id = this.expandedId();
    return id ? this.cameraMap().get(id) ?? null : null;
  });

  readonly expandedPopup = computed(() => this.popups().find((p) => p.cameraId === this.expandedId()) ?? null);

  /** Powiększone okienko: tylko strumień główny; inaczej strumienie pomocnicze wszystkich okienek. */
  private readonly wanted = computed<CctvStreamRequest[]>(() => {
    if (this.hidden()) return [];
    const exp = this.expanded();
    if (exp) return [{ id: exp.id, quality: 'main' }];
    return this.popups()
      .filter((p) => this.cameraMap().has(p.cameraId))
      .map((p) => ({ id: p.cameraId, quality: 'sub' as const }));
  });

  constructor() {
    if (!this.browser) return;
    document.addEventListener('visibilitychange', this.onVisibility);
    void this.camerasService.load();
    void this.loadSnapshots();

    effect(() => {
      const snap = this.telemetry.lastMotionSnapshot();
      if (snap) untracked(() => {
        this.putSnapshot(snap);
        this.openForAutomation(snap);
      });
    });

    effect(() => {
      const devices = this.watched();
      untracked(() => this.onDevices(devices));
    });

    effect(() => {
      const streams = this.wanted();
      untracked(() => {
        // Połączenie z kamerami otwieramy dopiero przy pierwszym okienku
        if (streams.length > 0 && !this.connected) {
          this.connected = true;
          this.client.connect();
        }
        this.client.subscribe(streams);
      });
    });

    // Zegar do automatycznego zamykania okienek po ustaniu ruchu
    effect(() => {
      const any = this.popups().length > 0;
      untracked(() => {
        if (any && !this.timer) this.timer = setInterval(() => this.tick(), 1000);
        if (!any && this.timer) {
          clearInterval(this.timer);
          this.timer = null;
        }
      });
    });
  }

  ngOnDestroy(): void {
    if (!this.browser) return;
    document.removeEventListener('visibilitychange', this.onVisibility);
    if (this.timer) clearInterval(this.timer);
    this.client.close();
  }

  @HostListener('document:keydown', ['$event'])
  onKey(e: KeyboardEvent): void {
    if (e.key === 'Escape' && this.expandedId()) this.collapse();
  }

  cameraOf(id: string): CctvCamera | null {
    return this.cameraMap().get(id) ?? null;
  }

  expand(cameraId: string, mode: 'live' | 'snapshot' = 'live'): void {
    this.expandMode.set(mode);
    this.expandedId.set(cameraId);
  }

  snapshotOf(cameraId: string): MotionSnapshotInfo | null {
    return this.snapshots().get(cameraId) ?? null;
  }

  snapUrl(s: MotionSnapshotInfo): string {
    return `/api/cctv/cameras/${encodeURIComponent(s.camera_id)}/motion-snapshot?seq=${s.seq}`;
  }

  snapTime(s: MotionSnapshotInfo): string {
    const d = new Date(s.detected_at);
    const time = format24hTime(d, true);
    // Starsza niż dzisiejsza: z datą
    return d.toDateString() === new Date().toDateString() ? time : `${formatEuropeanDate(d)} ${time}`;
  }

  snapDateTime(s: MotionSnapshotInfo): string {
    return formatEuropeanDateTime(s.detected_at);
  }

  private async loadSnapshots(): Promise<void> {
    try {
      const res = await firstValueFrom(this.http.get<{ snapshots: MotionSnapshotInfo[] }>('/api/cctv/motion-snapshots'));
      for (const s of res.snapshots ?? []) this.putSnapshot(s);
    } catch {
      // bez klatek — okienko pokazuje tylko obraz na żywo
    }
  }

  /**
   * Zdjęcie z automatyzacji (np. po obrocie kamery na drzwi) — bez czujnika z przypisaną kamerą okienka
   * jeszcze nie ma: otwieramy je jak po ustaniu ruchu, więc samo zniknie po 30 s.
   */
  private openForAutomation(s: MotionSnapshotInfo): void {
    if (s.sensor_ieee || this.popups().some((p) => p.cameraId === s.camera_id)) return;
    const cam = this.cameraMap().get(s.camera_id);
    if (!cam?.enabled) return;
    const now = Date.now();
    this.dismissed.delete(s.camera_id);
    this.popups.update((list) => [...list, { cameraId: s.camera_id, sensors: [], sensorName: s.sensor_name, open: false, auto: true, motionAt: now, idleSince: now }].slice(-MAX_POPUPS));
  }

  private putSnapshot(s: MotionSnapshotInfo): void {
    const cur = this.snapshots().get(s.camera_id);
    if (cur && cur.seq >= s.seq) return;
    this.snapshots.update((m) => new Map(m).set(s.camera_id, s));
  }

  collapse(): void {
    this.expandedId.set(null);
  }

  dismiss(cameraId: string): void {
    if (this.expandedId() === cameraId) this.expandedId.set(null);
    // Ruch wciąż trwa — nie otwieramy okienka ponownie przy następnej wiadomości z czujnika
    const p = this.popups().find((x) => x.cameraId === cameraId);
    if (p?.sensors.some((s) => this.lastMotion.get(s) === true)) this.dismissed.add(cameraId);
    this.popups.update((list) => list.filter((p) => p.cameraId !== cameraId));
  }

  private onDevices(devices: Device[]): void {
    const now = Date.now();
    const seen = new Set<string>();
    for (const d of devices) {
      seen.add(d.ieee_address);
      const motion = cameraSensorActive(d);
      const prev = this.lastMotion.get(d.ieee_address);
      this.lastMotion.set(d.ieee_address, motion);
      const cameraId = d.motion_camera_id!;
      // zawsze / tylko przy uzbrojonym domu / w godzinach — ustawienie „Kiedy” na kafelku czujnika
      const when = sensorCameraWhen(d, this.telemetry.armState()?.armed === true, new Date(now));
      if (motion && prev === false) {
        if (!when) continue;
        // Nowy ruch: okienko otwiera się nawet, jeśli wcześniej zamknięto je krzyżykiem
        this.dismissed.delete(cameraId);
        this.open(d, now);
      } else if (motion) {
        // Ruch trwa (np. przy otwarciu Pulpitu albo zaraz po przypisaniu kamery) — okienko ma być widoczne
        const shown = this.popups().some((p) => p.cameraId === cameraId);
        if (!shown && when && !this.dismissed.has(cameraId)) this.open(d, now);
      } else if (prev === true) {
        this.sensorIdle(d.ieee_address, now);
      }
    }
    // Czujnik usunięty albo bez kamery — jego okienko kończy się jak po ustaniu ruchu
    for (const id of [...this.lastMotion.keys()]) {
      if (!seen.has(id)) {
        this.lastMotion.delete(id);
        this.sensorIdle(id, now);
      }
    }
  }

  private open(d: Device, now: number): void {
    const cameraId = d.motion_camera_id!;
    const cam = this.cameraMap().get(cameraId);
    // Lista kamer mogła się zmienić w innej karcie — przy nieznanej kamerze pobieramy ją jeszcze raz
    if (!cam) {
      void this.camerasService.load(true).then(() => {
        const c = this.cameraMap().get(cameraId);
        if (c?.enabled && this.lastMotion.get(d.ieee_address)) this.open(d, Date.now());
      });
      return;
    }
    if (!cam.enabled) return;
    this.popups.update((list) => {
      const existing = list.find((p) => p.cameraId === cameraId);
      if (existing) {
        const updated: Popup = {
          ...existing,
          sensors: existing.sensors.includes(d.ieee_address) ? existing.sensors : [...existing.sensors, d.ieee_address],
          sensorName: d.friendly_name,
          open: isOpenSensor(d),
          auto: false,
          motionAt: now,
          idleSince: null,
        };
        return list.map((p) => (p === existing ? updated : p));
      }
      const next = [...list, { cameraId, sensors: [d.ieee_address], sensorName: d.friendly_name, open: isOpenSensor(d), motionAt: now, idleSince: null }];
      // Za dużo okienek: najpierw znika to, w którym ruch ustał najdawniej
      while (next.length > MAX_POPUPS) {
        const victims = next.filter((p) => p.cameraId !== this.expandedId());
        const oldest = victims.reduce((a, b) => ((a.idleSince ?? a.motionAt) <= (b.idleSince ?? b.motionAt) ? a : b));
        next.splice(next.indexOf(oldest), 1);
      }
      return next;
    });
  }

  private sensorIdle(sensorId: string, now: number): void {
    this.popups.update((list) =>
      list.map((p) => {
        if (!p.sensors.includes(sensorId) || p.idleSince !== null) return p;
        const stillMoving = p.sensors.some((s) => s !== sensorId && this.lastMotion.get(s) === true);
        return stillMoving ? p : { ...p, idleSince: now };
      }),
    );
  }

  private tick(): void {
    const now = Date.now();
    const list = this.popups();
    // Powiększonego okienka nie zamykamy samoczynnie
    const keep = list.filter((p) => p.idleSince === null || now - p.idleSince < CLOSE_AFTER_MS || p.cameraId === this.expandedId());
    if (keep.length !== list.length) this.popups.set(keep);
  }
}
