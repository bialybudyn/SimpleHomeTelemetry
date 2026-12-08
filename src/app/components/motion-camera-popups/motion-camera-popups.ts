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
import { MatIconModule } from '@angular/material/icon';
import { Telemetry } from '../../services/telemetry';
import { CctvCameras, type CctvCamera } from '../../services/cctv-cameras';
import { CctvPlayers, CctvStreamCanvas } from '../cctv-view/cctv-players';
import { CctvClient, type CctvStreamRequest } from '../cctv-view/cctv-client';
import type { Device } from '../../models/telemetry.models';

/** Ile okienek naraz (każde to osobny strumień z kamery). */
const MAX_POPUPS = 4;
/** Okienko znika po tylu ms od końca ruchu (gdy wszystkie jego czujniki zgłoszą brak ruchu). */
const CLOSE_AFTER_MS = 30_000;

interface Popup {
  cameraId: string;
  /** Czujniki, które otworzyły okienko (nazwa ostatniego jest w nagłówku). */
  sensors: string[];
  sensorName: string;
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
  imports: [MatIconModule, CctvStreamCanvas],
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
                    <span class="truncate">{{ p.idleSince === null ? 'Ruch: ' : 'Ruch ustał: ' }}{{ p.sensorName }}</span>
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
              <span class="text-xs text-slate-400 truncate">· {{ p.idleSince === null ? 'ruch' : 'ruch ustał' }}: {{ p.sensorName }}</span>
            }
            @if (client.statusOf(c.id, 'main'); as st) {
              <span class="text-xs font-mono text-slate-500">{{ st.state === 'live' ? st.fps + ' kl/s' : '' }}</span>
            }
          </div>
          <div class="flex items-center gap-1">
            <button (click)="collapse()" class="p-2 rounded-lg hover:bg-white/10 text-white cursor-pointer" title="Zmniejsz do okienka (Esc)"><mat-icon>close_fullscreen</mat-icon></button>
            <button (click)="dismiss(c.id)" class="p-2 rounded-lg hover:bg-white/10 text-white cursor-pointer" title="Zamknij podgląd"><mat-icon>close</mat-icon></button>
          </div>
        </div>
        <div class="flex-1 min-h-0 flex items-center justify-center p-2">
          <canvas [appCctvStream]="c.id + ':main'" [class.hidden]="!client.isLive(c.id, 'main')" class="max-w-full max-h-full object-contain cursor-zoom-out"></canvas>
          @if (!client.isLive(c.id, 'main')) {
            <div class="text-slate-400 text-sm flex items-center gap-2">
              <mat-icon>{{ client.errorOf(c.id, 'main') ? 'videocam_off' : 'hourglass_top' }}</mat-icon>
              {{ client.errorOf(c.id, 'main') || 'Łączenie ze strumieniem głównym…' }}
            </div>
          }
        </div>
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
    .absolute-close:hover {
      background: rgb(225 29 72 / 0.85);
    }
  `,
})
export class MotionCameraPopups implements OnDestroy {
  private readonly telemetry = inject(Telemetry);
  private readonly camerasService = inject(CctvCameras);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  private readonly players = inject(CctvPlayers);
  readonly client = new CctvClient(this.players);

  readonly popups = signal<Popup[]>([]);
  readonly expandedId = signal<string | null>(null);
  private readonly hidden = signal(false);

  /** Poprzedni stan ruchu każdego czujnika — okienko otwiera dopiero zmiana na „ruch”. */
  private readonly lastMotion = new Map<string, boolean>();
  /** Kamery zamknięte krzyżykiem — nie wracają, dopóki ruch nie zacznie się od nowa. */
  private readonly dismissed = new Set<string>();
  private connected = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly onVisibility = () => this.hidden.set(document.hidden);

  private readonly cameraMap = computed(() => new Map(this.camerasService.cameras().map((c) => [c.id, c])));

  /** Czujniki ruchu z przypisaną kamerą. */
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

  expand(cameraId: string): void {
    this.expandedId.set(cameraId);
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
      const motion = d.occupancy === true;
      const prev = this.lastMotion.get(d.ieee_address);
      this.lastMotion.set(d.ieee_address, motion);
      const cameraId = d.motion_camera_id!;
      if (motion && prev === false) {
        // Nowy ruch: okienko otwiera się nawet, jeśli wcześniej zamknięto je krzyżykiem
        this.dismissed.delete(cameraId);
        this.open(d, now);
      } else if (motion) {
        // Ruch trwa (np. przy otwarciu Pulpitu albo zaraz po przypisaniu kamery) — okienko ma być widoczne
        const shown = this.popups().some((p) => p.cameraId === cameraId);
        if (!shown && !this.dismissed.has(cameraId)) this.open(d, now);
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
          motionAt: now,
          idleSince: null,
        };
        return list.map((p) => (p === existing ? updated : p));
      }
      const next = [...list, { cameraId, sensors: [d.ieee_address], sensorName: d.friendly_name, motionAt: now, idleSince: null }];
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
