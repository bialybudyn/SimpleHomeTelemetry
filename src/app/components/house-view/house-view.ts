import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  PLATFORM_ID,
  computed,
  inject,
  output,
  signal,
} from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { Icon } from '../../utils/icon';
import { Telemetry } from '../../services/telemetry';
import { Rooms } from '../../services/rooms';
import { FloorPlan } from '../../services/floorplan';
import { CctvCameras } from '../../services/cctv-cameras';
import { Device } from '../../models/telemetry.models';
import type { FloorPlanRoom } from '../../models/floorplan.models';

const clamp01 = (n: number) => (n < 0 ? 0 : n > 1 ? 1 : n);
const COLLAPSE_KEY = 'houseViewCollapsed';

const SENSOR_CATS = new Set(['sensor', 'smoke', 'contact', 'occupancy', 'water_leak']);

const ICON: Record<string, string> = {
  plug: 'power',
  switch: 'toggle_on',
  climate: 'thermostat',
  valve: 'thermostat',
  fan: 'air',
  sensor: 'sensors',
  smoke: 'local_fire_department',
  contact: 'sensor_door',
  occupancy: 'directions_walk',
  water_leak: 'water_drop',
  tv: 'tv',
};

interface Marker {
  key: string;
  x: number; // 0..1
  y: number; // 0..1
  kind: 'device' | 'camera';
  device?: Device;
  cameraId?: string;
  cameraName?: string;
  icon: string;
  on: boolean;
  sensor: boolean;
  switchable: boolean;
  alarm: boolean;
  label: string;
}

/** Widok domu na Pulpicie: plan pięter z klikalnymi ikonami urządzeń, alarmem i podglądem kamer. */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-house-view',
  imports: [Icon],
  template: `
    <div class="rounded-2xl bg-slate-900/90 border border-slate-800 shadow-2xl relative overflow-hidden" [class]="collapsed() ? 'p-4 md:px-6' : 'p-6 space-y-4'">
      <div class="flex flex-col md:flex-row md:items-center justify-between gap-3" [class]="collapsed() ? '' : 'border-b border-slate-800/80 pb-4'">
        <button type="button" (click)="toggle()" [attr.aria-expanded]="!collapsed()" class="space-y-1 text-left cursor-pointer group min-w-0">
          <div class="inline-flex items-center gap-2 px-2.5 py-1 rounded-full text-xs font-semibold bg-gradient-to-r from-cyan-500/10 to-indigo-500/10 text-cyan-300 border border-cyan-500/20">
            <mat-icon class="text-sm !w-4 !h-4">home</mat-icon><span>Dom</span>
          </div>
          <h3 class="text-xl font-bold text-white tracking-tight flex items-center gap-2">
            Plan domu
            <mat-icon class="text-slate-400 group-hover:text-white transition-transform" [class.rotate-180]="!collapsed()">expand_more</mat-icon>
          </h3>
        </button>

        @if (!collapsed() && planFloors().length > 1) {
          <div class="flex flex-wrap items-center gap-1.5 shrink-0">
            @for (f of planFloors(); track f) {
              <button type="button" (click)="activeFloor.set(f)"
                class="px-3 py-1.5 rounded-lg text-sm font-semibold border transition-colors cursor-pointer"
                [class.bg-cyan-600]="activeFloor() === f" [class.text-white]="activeFloor() === f" [class.border-cyan-500]="activeFloor() === f"
                [class.bg-slate-950]="activeFloor() !== f" [class.text-slate-300]="activeFloor() !== f" [class.border-slate-800]="activeFloor() !== f">
                {{ f }}
              </button>
            }
          </div>
        }
      </div>

      @if (!collapsed()) {
        @if (!planFloors().length) {
          <div class="p-6 rounded-2xl bg-slate-950 border border-slate-800 text-center text-slate-400 text-sm space-y-1">
            <mat-icon class="text-slate-600 !w-8 !h-8 text-3xl">architecture</mat-icon>
            <p>Plan domu nie jest jeszcze narysowany.</p>
            <p class="text-xs text-slate-500">Narysuj pomieszczenia w <span class="text-cyan-400 font-semibold">Ustawieniach → Pomieszczenia → Plan domu</span>.</p>
          </div>
        } @else {
          <div class="relative w-full rounded-2xl border border-slate-800 overflow-hidden bg-slate-950" style="aspect-ratio: 1000 / 640;">
            <svg viewBox="0 0 1000 640" class="absolute inset-0 w-full h-full">
              @for (r of activePolys(); track r.room) {
                <polygon [attr.points]="svgPoints(r)"
                  [attr.fill]="roomAlarm(r) ? 'rgba(239,68,68,0.28)' : 'rgba(6,182,212,0.10)'"
                  [attr.stroke]="roomAlarm(r) ? '#f87171' : '#22d3ee'" stroke-width="2"
                  [class.animate-pulse]="roomAlarm(r)" />
                <text [attr.x]="cx(r)" [attr.y]="cy(r)" text-anchor="middle" [attr.fill]="roomAlarm(r) ? '#fecaca' : '#64748b'" font-size="16" font-weight="bold" font-family="sans-serif" class="pointer-events-none select-none">{{ r.room }}</text>
              }
            </svg>

            <!-- Ikony urządzeń i kamer (procentowo nad planem) -->
            @for (m of markers(); track m.key) {
              <button type="button"
                class="absolute -translate-x-1/2 -translate-y-1/2 flex flex-col items-center gap-0.5 cursor-pointer group"
                [style.left.%]="m.x * 100" [style.top.%]="m.y * 100"
                [title]="m.label" (click)="onMarker(m)">
                <span class="w-9 h-9 rounded-full flex items-center justify-center border-2 shadow-lg transition-transform group-hover:scale-110"
                  [class.animate-pulse]="m.alarm"
                  [class.bg-rose-600]="m.alarm" [class.border-rose-300]="m.alarm"
                  [class.bg-amber-500]="!m.alarm && m.kind === 'camera'" [class.border-amber-300]="!m.alarm && m.kind === 'camera'"
                  [class.bg-emerald-600]="!m.alarm && m.kind === 'device' && m.switchable && m.on" [class.border-emerald-300]="!m.alarm && m.kind === 'device' && m.switchable && m.on"
                  [class.bg-slate-700]="!m.alarm && m.kind === 'device' && m.switchable && !m.on" [class.border-slate-500]="!m.alarm && m.kind === 'device' && m.switchable && !m.on"
                  [class.bg-cyan-900]="!m.alarm && m.kind === 'device' && !m.switchable" [class.border-cyan-500]="!m.alarm && m.kind === 'device' && !m.switchable">
                  <mat-icon class="text-white text-lg !w-5 !h-5">{{ m.icon }}</mat-icon>
                </span>
              </button>
            }
          </div>

          @if (armed()) {
            <div class="flex items-center gap-2 text-xs text-rose-300"><span class="w-2 h-2 rounded-full bg-rose-500 animate-pulse"></span>Dom uzbrojony — alarm podświetla całe pomieszczenie</div>
          }
        }

        <!-- Status urządzenia -->
        @if (selectedDevice(); as d) {
          <div class="absolute top-4 right-4 z-20 w-72 p-4 rounded-2xl bg-slate-900/95 border border-slate-700 shadow-2xl backdrop-blur-md space-y-2">
            <div class="flex items-start justify-between gap-2 border-b border-slate-800 pb-2">
              <div>
                <h4 class="text-sm font-bold text-white">{{ d.friendly_name || d.model }}</h4>
                @if (d.room) { <span class="text-[11px] text-slate-400">{{ d.room }}</span> }
              </div>
              <button (click)="selectedDevice.set(null)" class="text-slate-400 hover:text-white cursor-pointer"><mat-icon class="text-sm !w-4 !h-4">close</mat-icon></button>
            </div>
            <div class="space-y-1 font-mono text-xs">
              @if (d.state) { <div class="flex justify-between"><span class="text-slate-500">Stan</span><span class="text-emerald-400 font-bold">{{ d.state }}</span></div> }
              @if (d.last_temperature != null) { <div class="flex justify-between"><span class="text-slate-500">Temperatura</span><span class="text-amber-400 font-bold">{{ d.last_temperature }}°C</span></div> }
              @if (d.last_humidity != null) { <div class="flex justify-between"><span class="text-slate-500">Wilgotność</span><span class="text-cyan-400 font-bold">{{ d.last_humidity }}%</span></div> }
              @if (d.battery != null) { <div class="flex justify-between"><span class="text-slate-500">Bateria</span><span [class.text-rose-400]="d.battery <= 15" [class.text-emerald-400]="d.battery > 15">{{ d.battery }}%</span></div> }
              @if (d.linkquality != null) { <div class="flex justify-between"><span class="text-slate-500">LQI</span><span class="text-slate-300">{{ d.linkquality }}</span></div> }
            </div>
            <div class="pt-1 flex justify-end">
              <button (click)="inspect(d)" class="px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-bold cursor-pointer">Konfiguruj →</button>
            </div>
          </div>
        }

        <!-- Podgląd z kamery (żółty prostokąt) -->
        @if (snapshot(); as s) {
          <div class="absolute top-4 right-4 z-30 w-80 max-w-[90%] rounded-2xl bg-amber-950/95 border-2 border-amber-500 shadow-2xl backdrop-blur-md overflow-hidden">
            <div class="flex items-center justify-between gap-2 px-3 py-2 bg-amber-500/20 border-b border-amber-500/40">
              <span class="text-sm font-bold text-amber-100 flex items-center gap-1.5"><mat-icon class="text-amber-300 text-base !w-4 !h-4">videocam</mat-icon>{{ s.name }}</span>
              <div class="flex items-center gap-1">
                <button (click)="refreshSnapshot()" class="text-amber-200 hover:text-white cursor-pointer" title="Odśwież"><mat-icon class="text-base !w-4 !h-4">refresh</mat-icon></button>
                <button (click)="snapshot.set(null)" class="text-amber-200 hover:text-white cursor-pointer"><mat-icon class="text-base !w-4 !h-4">close</mat-icon></button>
              </div>
            </div>
            <div class="relative bg-black" style="aspect-ratio: 16 / 9;">
              @if (s.error) {
                <div class="absolute inset-0 flex items-center justify-center text-amber-300 text-sm">Brak obrazu z kamery</div>
              } @else {
                <img [src]="s.url" [alt]="s.name" class="w-full h-full object-contain" (error)="onSnapshotError()" />
              }
            </div>
          </div>
        }
      }
    </div>
  `,
})
export class HouseView implements OnInit {
  private readonly telemetry = inject(Telemetry);
  private readonly roomsSvc = inject(Rooms);
  private readonly planSvc = inject(FloorPlan);
  private readonly cctv = inject(CctvCameras);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));

  readonly selectDevice = output<Device>();

  readonly W = 1000;
  readonly H = 640;

  readonly collapsed = signal(false);
  readonly activeFloor = signal<string>('');
  readonly selectedDevice = signal<Device | null>(null);
  readonly snapshot = signal<{ id: string; name: string; url: string; error: boolean } | null>(null);

  readonly armed = computed(() => this.telemetry.armState()?.armed ?? false);

  /** Urządzenia, które wywołały alarm (po IEEE). */
  private readonly alarmDeviceIds = computed(() => new Set(this.telemetry.activeAlarms().map((a) => a.device_ieee)));

  /** Pomieszczenia z aktywnym alarmem (po pomieszczeniu urządzenia). */
  private readonly alarmRooms = computed(() => {
    const devs = this.telemetry.devices();
    const set = new Set<string>();
    for (const a of this.telemetry.activeAlarms()) {
      const d = devs.find((x) => x.ieee_address === a.device_ieee);
      if (d?.room) set.add(d.room);
    }
    return set;
  });

  /** Piętra, które mają narysowane pomieszczenia (w kolejności z Pomieszczeń). */
  readonly planFloors = computed(() => {
    const drawn = new Set(this.planSvc.rooms().map((r) => r.floor));
    const ordered = this.roomsSvc.floors().map((f) => f.name).filter((n) => drawn.has(n));
    for (const n of drawn) if (!ordered.includes(n)) ordered.push(n);
    return ordered;
  });

  readonly activePolys = computed(() => this.planSvc.rooms().filter((r) => r.floor === this.currentFloor()));

  private currentFloor(): string {
    const floors = this.planFloors();
    const cur = this.activeFloor();
    return cur && floors.includes(cur) ? cur : floors[0] ?? '';
  }

  readonly markers = computed<Marker[]>(() => {
    const out: Marker[] = [];
    const devs = this.telemetry.devices().filter((d) => !d.is_deleted);
    const cams = this.cctv.cameras();
    const armed = this.armed();
    const alarmIds = this.alarmDeviceIds();
    for (const r of this.activePolys()) {
      const cx = this.centroidX(r);
      const cy = this.centroidY(r);
      const roomDevs = devs.filter((d) => d.room === r.room);
      const perRow = 4;
      const rows = Math.max(1, Math.ceil(roomDevs.length / perRow));
      roomDevs.forEach((d, i) => {
        const row = Math.floor(i / perRow);
        const col = i % perRow;
        const inRow = Math.min(perRow, roomDevs.length - row * perRow);
        const x = clamp01(cx + (col - (inRow - 1) / 2) * 0.055);
        const y = clamp01(cy + (row - (rows - 1) / 2) * 0.09 + 0.03);
        const sensor = SENSOR_CATS.has(d.category ?? '');
        const switchable = (d.state === 'ON' || d.state === 'OFF') && !sensor;
        out.push({
          key: 'd:' + d.ieee_address,
          x,
          y,
          kind: 'device',
          device: d,
          icon: ICON[d.category ?? ''] ?? 'memory',
          on: d.state === 'ON',
          sensor,
          switchable,
          alarm: !armed && alarmIds.has(d.ieee_address),
          label: `${d.friendly_name || d.model}${d.state ? ' — ' + d.state : ''}`,
        });
      });
      const roomCams = r.cameras ?? [];
      roomCams.forEach((cid, i) => {
        const cam = cams.find((c) => c.id === cid);
        const x = clamp01(cx + (i - (roomCams.length - 1) / 2) * 0.06);
        const y = clamp01(cy - 0.13);
        out.push({
          key: 'c:' + r.room + ':' + cid,
          x,
          y,
          kind: 'camera',
          cameraId: cid,
          cameraName: cam?.name ?? 'Kamera',
          icon: 'videocam',
          on: false,
          sensor: false,
          switchable: false,
          alarm: false,
          label: cam?.name ?? 'Kamera',
        });
      });
    }
    return out;
  });

  ngOnInit(): void {
    if (this.browser) this.collapsed.set(localStorage.getItem(COLLAPSE_KEY) === '1');
    void this.roomsSvc.load();
    void this.planSvc.load();
    void this.cctv.load();
  }

  toggle(): void {
    const next = !this.collapsed();
    this.collapsed.set(next);
    if (this.browser) localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0');
    if (next) {
      this.selectedDevice.set(null);
      this.snapshot.set(null);
    }
  }

  roomAlarm(r: FloorPlanRoom): boolean {
    return this.armed() && this.alarmRooms().has(r.room);
  }

  svgPoints(r: FloorPlanRoom): string {
    return r.points.map((p) => `${(p.x * this.W).toFixed(1)},${(p.y * this.H).toFixed(1)}`).join(' ');
  }

  cx(r: FloorPlanRoom): number {
    return this.centroidX(r) * this.W;
  }

  cy(r: FloorPlanRoom): number {
    return this.centroidY(r) * this.H;
  }

  private centroidX(r: FloorPlanRoom): number {
    return r.points.reduce((s, p) => s + p.x, 0) / r.points.length;
  }

  private centroidY(r: FloorPlanRoom): number {
    return r.points.reduce((s, p) => s + p.y, 0) / r.points.length;
  }

  onMarker(m: Marker): void {
    if (m.kind === 'camera' && m.cameraId) {
      this.selectedDevice.set(null);
      this.openSnapshot(m.cameraId, m.cameraName ?? 'Kamera');
      return;
    }
    const d = m.device;
    if (!d) return;
    this.snapshot.set(null);
    if (m.switchable) {
      void this.telemetry.sendDeviceCommand(d.ieee_address, { state: d.state === 'ON' ? 'OFF' : 'ON' });
    } else {
      this.selectedDevice.set(d);
    }
  }

  inspect(d: Device): void {
    this.selectedDevice.set(null);
    this.selectDevice.emit(d);
  }

  openSnapshot(id: string, name: string): void {
    this.snapshot.set({ id, name, url: `/api/cctv/cameras/${encodeURIComponent(id)}/snapshot?t=${Date.now()}`, error: false });
  }

  refreshSnapshot(): void {
    const s = this.snapshot();
    if (s) this.openSnapshot(s.id, s.name);
  }

  onSnapshotError(): void {
    this.snapshot.update((s) => (s ? { ...s, error: true } : s));
  }
}
