import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnInit,
  PLATFORM_ID,
  computed,
  inject,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { Icon } from '../../utils/icon';
import { deviceDewPoint } from '../../utils/dew-point';
import { Telemetry } from '../../services/telemetry';
import { Rooms } from '../../services/rooms';
import { FloorPlan } from '../../services/floorplan';
import { CctvCameras } from '../../services/cctv-cameras';
import { Heating } from '../../services/heating';
import { ConfirmDialog } from '../../services/confirm-dialog';
import { HeatingModal } from '../heating-modal/heating-modal';
import { Device } from '../../models/telemetry.models';
import type { HeatingController } from '../../models/heating.models';
import type { FloorPlanFeature, FloorPlanRoom } from '../../models/floorplan.models';

const clamp = (n: number, lo: number, hi: number) => (n < lo ? lo : n > hi ? hi : n);
const COLLAPSE_KEY = 'houseViewCollapsed';
const W = 1000;
const H = 640;

const SENSOR_CATS = new Set(['sensor', 'smoke', 'contact', 'occupancy', 'water_leak']);

const ICON: Record<string, string> = {
  plug: 'power',
  switch: 'toggle_on',
  climate: 'thermostat',
  valve: 'thermostat',
  fan: 'air',
  vacuum: 'cleaning_services',
  sensor: 'sensors',
  smoke: 'local_fire_department',
  contact: 'sensor_door',
  occupancy: 'directions_walk',
  water_leak: 'water_drop',
  tv: 'tv',
};

interface RoomHeater {
  id: string;
  name: string;
  state: string;
  on: boolean;
}

interface RoomInfo {
  room: string;
  x: number;
  y: number;
  devices: Device[];
  cameras: { id: string; name: string }[];
  heaters: RoomHeater[];
  alarm: boolean;
  active: boolean;
}

/** Widok domu na Pulpicie: plan pięter; każde pomieszczenie to kafelek rozwijający listę urządzeń i kamer. */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-house-view',
  imports: [Icon, HeatingModal],
  template: `
    <div class="rounded-2xl bg-slate-900/90 border border-slate-800 shadow-2xl relative overflow-hidden"
      [class]="(collapsed() ? 'p-4 md:px-6' : 'p-6 space-y-4') + (fullscreen() ? ' !fixed !inset-0 !z-[60] !rounded-none !overflow-auto flex flex-col' : '')"
      [style.paddingTop]="fullscreen() ? 'calc(env(safe-area-inset-top, 0px) + 0.5rem)' : null">
      <div class="flex flex-col md:flex-row md:items-center justify-between gap-3" [class]="collapsed() ? '' : 'border-b border-slate-800/80 pb-4'">
        <button type="button" (click)="toggle()" [attr.aria-expanded]="!collapsed()" class="space-y-1 text-left cursor-pointer group min-w-0">
          <div class="inline-flex items-center gap-2 px-2.5 py-1 rounded-full text-xs font-semibold bg-gradient-to-r from-cyan-500/10 to-indigo-500/10 text-cyan-300 border border-cyan-500/20">
            <mat-icon class="text-sm !w-4 !h-4">home</mat-icon><span>Dom</span>
          </div>
          <h3 class="text-xl font-bold text-white tracking-tight flex items-center gap-2">Plan domu <mat-icon class="text-slate-400 group-hover:text-white transition-transform" [class.rotate-180]="!collapsed()">expand_more</mat-icon></h3>
        </button>

        @if (!collapsed()) {
          <div class="flex flex-wrap items-center gap-1.5 shrink-0">
            @if (planFloors().length > 1) {
              @for (f of planFloors(); track f) {
                <button type="button" (click)="setFloor(f)" class="px-3 py-1.5 rounded-lg text-sm font-semibold border transition-colors cursor-pointer"
                  [class.bg-cyan-600]="currentFloor() === f" [class.text-white]="currentFloor() === f" [class.border-cyan-500]="currentFloor() === f"
                  [class.bg-slate-950]="currentFloor() !== f" [class.text-slate-300]="currentFloor() !== f" [class.border-slate-800]="currentFloor() !== f">{{ f }}</button>
              }
            }
            @if (planFloors().length) {
              <button type="button" (click)="zoomBy(1.25)" class="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer" title="Przybliż"><mat-icon class="text-sm !w-4 !h-4">zoom_in</mat-icon></button>
              <button type="button" (click)="zoomBy(0.8)" class="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer" title="Oddal"><mat-icon class="text-sm !w-4 !h-4">zoom_out</mat-icon></button>
              <button type="button" (click)="fitView()" class="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer" title="Dopasuj"><mat-icon class="text-sm !w-4 !h-4">center_focus_strong</mat-icon></button>
              <button type="button" (click)="toggleFullscreen()" class="p-2 rounded-lg cursor-pointer" [class.bg-cyan-600]="fullscreen()" [class.text-white]="fullscreen()" [class.bg-slate-800]="!fullscreen()" [class.hover:bg-slate-700]="!fullscreen()" [class.text-slate-300]="!fullscreen()" [title]="fullscreen() ? 'Zamknij pełny ekran' : 'Pełny ekran'"><mat-icon class="text-sm !w-4 !h-4">{{ fullscreen() ? 'close_fullscreen' : 'open_in_full' }}</mat-icon></button>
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
          <div class="relative w-full rounded-2xl border border-slate-800 overflow-hidden bg-slate-950" [class.flex-1]="fullscreen()" [class.min-h-0]="fullscreen()" [style.aspectRatio]="fullscreen() ? 'auto' : '1000 / 640'">
            <svg #canvas [attr.viewBox]="viewBox()" class="absolute inset-0 w-full h-full select-none cursor-grab active:cursor-grabbing" style="touch-action: none;"
              (pointerdown)="onPointerDown($event)" (pointermove)="onPointerMove($event)" (pointerup)="onPointerUp($event)" (pointerleave)="onPointerUp($event)" (wheel)="onWheel($event)">
              @for (r of activePolys(); track r.room) {
                <polygon [attr.points]="svgPoints(r)" [attr.fill]="roomAlarm(r) ? 'rgba(239,68,68,0.28)' : 'rgba(6,182,212,0.10)'" [attr.stroke]="roomAlarm(r) ? '#f87171' : '#22d3ee'" stroke-width="2" [class.animate-pulse]="roomAlarm(r)" />
              }
              @for (f of activeFeatures(); track $index) {
                <g [attr.transform]="featTransform(f)" class="pointer-events-none">
                  @switch (f.type) {
                    @case ('window') { <rect x="-22" y="-5" width="44" height="10" fill="#1e3a8a" stroke="#60a5fa" stroke-width="2" /><line x1="0" y1="-5" x2="0" y2="5" stroke="#60a5fa" stroke-width="1.5" /> }
                    @case ('door') { <line x1="-22" y1="0" x2="22" y2="0" stroke="#34d399" stroke-width="3" /><path d="M 22 0 A 44 44 0 0 1 -18 30" fill="none" stroke="#34d399" stroke-width="1.5" opacity="0.6" /> }
                    @case ('stairs') { <rect x="-24" y="-18" width="48" height="36" fill="rgba(148,163,184,0.12)" stroke="#94a3b8" stroke-width="1.5" />@for (s of stairLines; track s) { <line x1="-24" [attr.y1]="s" x2="24" [attr.y2]="s" stroke="#94a3b8" stroke-width="1.5" /> } }
                  }
                </g>
              }
            </svg>

            <!-- Kafelki pomieszczeń (rozwijają listę) -->
            @for (ri of roomInfos(); track ri.room) {
              <button type="button" class="absolute -translate-x-1/2 -translate-y-1/2 cursor-pointer" [style.left.%]="px(ri.x)" [style.top.%]="py(ri.y)" (click)="toggleRoom(ri.room)">
                <span class="px-2.5 py-1 rounded-full text-xs font-bold border flex items-center gap-1.5 shadow-lg backdrop-blur-sm whitespace-nowrap transition-transform hover:scale-105"
                  [class.bg-rose-600]="ri.alarm" [class.border-rose-300]="ri.alarm" [class.text-white]="ri.alarm" [class.animate-pulse]="ri.alarm"
                  [class.bg-emerald-600]="!ri.alarm && ri.active" [class.border-emerald-300]="!ri.alarm && ri.active" [class.text-white]="!ri.alarm && ri.active"
                  [class.bg-slate-900]="!ri.alarm && !ri.active" [class.border-slate-600]="!ri.alarm && !ri.active" [class.text-slate-100]="!ri.alarm && !ri.active"
                  [class.ring-2]="expandedRoom() === ri.room" [class.ring-cyan-400]="expandedRoom() === ri.room">
                  {{ ri.room }}
                  @if (ri.devices.length + ri.cameras.length + ri.heaters.length) { <span class="px-1.5 rounded-full bg-cyan-500/30 text-cyan-100">{{ ri.devices.length + ri.cameras.length + ri.heaters.length }}</span> }
                  <mat-icon class="text-sm !w-4 !h-4">{{ expandedRoom() === ri.room ? 'expand_less' : 'expand_more' }}</mat-icon>
                </span>
              </button>
            }

            <!-- Rozwinięta lista pomieszczenia — kotwiczona przy pigułce -->
            @if (expandedInfo(); as ri) {
              <div class="absolute z-30 w-60 max-h-[70%] overflow-auto rounded-2xl bg-slate-900/95 border border-slate-700 shadow-2xl backdrop-blur-md"
                [style.left.%]="panelX(ri)" [style.top.%]="panelY(ri)" [style.transform]="panelTransform(ri)">
                <div class="flex items-center justify-between gap-2 px-3 py-2 border-b border-slate-800 sticky top-0 bg-slate-900/95">
                  <span class="text-sm font-bold text-white">{{ ri.room }}</span>
                  <button (click)="expandedRoom.set(null)" class="text-slate-400 hover:text-white cursor-pointer"><mat-icon class="text-sm !w-4 !h-4">close</mat-icon></button>
                </div>
                <div class="p-1.5 space-y-1">
              @for (d of ri.devices; track d.ieee_address) {
                <button type="button" (click)="onDevice(d)" class="w-full flex items-center gap-2 px-2 py-1.5 rounded-lg hover:bg-slate-800 cursor-pointer text-left">
                  <span class="w-7 h-7 rounded-full flex items-center justify-center border shrink-0"
                    [class.bg-rose-600]="devAlarm(d)" [class.border-rose-300]="devAlarm(d)" [class.animate-pulse]="devAlarm(d)"
                    [class.bg-emerald-600]="!devAlarm(d) && isSwitchable(d) && isOn(d)" [class.border-emerald-300]="!devAlarm(d) && isSwitchable(d) && isOn(d)"
                    [class.bg-slate-700]="!devAlarm(d) && isSwitchable(d) && !isOn(d)" [class.border-slate-500]="!devAlarm(d) && isSwitchable(d) && !isOn(d)"
                    [class.bg-cyan-900]="!devAlarm(d) && !isSwitchable(d)" [class.border-cyan-600]="!devAlarm(d) && !isSwitchable(d)">
                    <mat-icon class="text-white text-base !w-4 !h-4">{{ iconFor(d) }}</mat-icon>
                  </span>
                  <span class="min-w-0 flex-1">
                    <span class="block text-xs font-semibold text-slate-100 truncate">{{ d.friendly_name || d.model }}</span>
                    <span class="block text-[11px] text-slate-400 truncate">{{ devState(d) }}</span>
                  </span>
                  @if (isSwitchable(d)) { <mat-icon class="text-sm !w-4 !h-4 shrink-0" [class.text-emerald-400]="isOn(d)" [class.text-slate-500]="!isOn(d)">{{ isOn(d) ? 'toggle_on' : 'toggle_off' }}</mat-icon> }
                </button>
              }
              @for (h of ri.heaters; track h.id) {
                <button type="button" (click)="openHeater(h.id)" class="w-full flex items-center gap-2 px-2 py-1.5 rounded-lg hover:bg-slate-800 cursor-pointer text-left">
                  <span class="w-7 h-7 rounded-full flex items-center justify-center border shrink-0"
                    [class.bg-orange-600]="h.on" [class.border-orange-300]="h.on" [class.bg-slate-700]="!h.on" [class.border-slate-500]="!h.on">
                    <mat-icon class="text-white text-base !w-4 !h-4">{{ h.on ? 'local_fire_department' : 'thermostat' }}</mat-icon>
                  </span>
                  <span class="min-w-0 flex-1">
                    <span class="block text-xs font-semibold text-slate-100 truncate">{{ h.name }}</span>
                    <span class="block text-[11px] text-slate-400 truncate">{{ h.state }}</span>
                  </span>
                  <mat-icon class="text-sm !w-4 !h-4 text-orange-400 shrink-0">show_chart</mat-icon>
                </button>
              }
              @for (c of ri.cameras; track c.id) {
                <button type="button" (click)="openSnapshot(c.id, c.name)" class="w-full flex items-center gap-2 px-2 py-1.5 rounded-lg hover:bg-slate-800 cursor-pointer text-left">
                  <span class="w-7 h-7 rounded-full flex items-center justify-center border bg-amber-500 border-amber-300 shrink-0"><mat-icon class="text-white text-base !w-4 !h-4">videocam</mat-icon></span>
                  <span class="block text-xs font-semibold text-slate-100 truncate flex-1">{{ c.name }}</span>
                  <mat-icon class="text-sm !w-4 !h-4 text-amber-400 shrink-0">photo_camera</mat-icon>
                </button>
              }
              @if (!ri.devices.length && !ri.cameras.length && !ri.heaters.length) { <p class="px-2 py-3 text-xs text-slate-500 text-center">Brak urządzeń w tym pomieszczeniu.</p> }
                </div>
              </div>
            }
          </div>

          @if (armed()) { <div class="flex items-center gap-2 text-xs text-rose-300"><span class="w-2 h-2 rounded-full bg-rose-500 animate-pulse"></span>Dom uzbrojony — alarm podświetla całe pomieszczenie</div> }
        }

        @if (selectedDevice(); as d) {
          <div class="absolute top-4 right-4 z-30 w-72 p-4 rounded-2xl bg-slate-900/95 border border-slate-700 shadow-2xl backdrop-blur-md space-y-2">
            <div class="flex items-start justify-between gap-2 border-b border-slate-800 pb-2">
              <div><h4 class="text-sm font-bold text-white">{{ d.friendly_name || d.model }}</h4>@if (d.room) { <span class="text-[11px] text-slate-400">{{ d.room }}</span> }</div>
              <button (click)="selectedDevice.set(null)" class="text-slate-400 hover:text-white cursor-pointer"><mat-icon class="text-sm !w-4 !h-4">close</mat-icon></button>
            </div>
            @if (isDinSwitch(d)) { <p class="text-[11px] text-amber-300/90 flex items-center gap-1"><mat-icon class="text-sm !w-3.5 !h-3.5">bolt</mat-icon>Przekaźnik na szynie DIN</p> }
            <div class="space-y-1 font-mono text-xs">
              @if (d.state) { <div class="flex justify-between"><span class="text-slate-500">Stan</span><span class="font-bold" [class.text-emerald-400]="d.state === 'ON'" [class.text-slate-400]="d.state !== 'ON'">{{ d.state }}</span></div> }
              @if (d.voltage != null) { <div class="flex justify-between"><span class="text-slate-500">Napięcie</span><span class="text-slate-200 font-bold">{{ d.voltage }} V</span></div> }
              @if (d.current != null) { <div class="flex justify-between"><span class="text-slate-500">Natężenie</span><span class="text-slate-200 font-bold">{{ d.current }} A</span></div> }
              @if (d.power != null) { <div class="flex justify-between"><span class="text-slate-500">Pobór mocy</span><span class="text-amber-300 font-bold">{{ d.power }} W</span></div> }
              @if (d.energy != null) { <div class="flex justify-between"><span class="text-slate-500">Energia (łącznie)</span><span class="text-slate-200">{{ d.energy }} kWh</span></div> }
              @if (d.energy_today != null) { <div class="flex justify-between"><span class="text-slate-500">Energia dziś</span><span class="text-slate-200">{{ d.energy_today }} kWh</span></div> }
              @if (d.last_temperature != null) { <div class="flex justify-between"><span class="text-slate-500">Temperatura</span><span class="text-amber-400 font-bold">{{ d.last_temperature }}°C</span></div> }
              @if (d.last_humidity != null) { <div class="flex justify-between"><span class="text-slate-500">Wilgotność</span><span class="text-cyan-400 font-bold">{{ d.last_humidity }}%</span></div> }
              @if (dewPointOf(d); as v) { <div class="flex justify-between"><span class="text-slate-500">Punkt rosy</span><span class="text-teal-300 font-bold">{{ v }}°C</span></div> }
              @if (d.battery != null) { <div class="flex justify-between"><span class="text-slate-500">Bateria</span><span [class.text-rose-400]="d.battery <= 15" [class.text-emerald-400]="d.battery > 15">{{ d.battery }}%</span></div> }
              @if (d.linkquality != null) { <div class="flex justify-between"><span class="text-slate-500">LQI</span><span class="text-slate-300">{{ d.linkquality }}</span></div> }
            </div>
            <div class="pt-1 flex justify-between items-center gap-2">
              @if (isSwitchable(d)) {
                <button (click)="toggleFromPopup(d)" class="px-3 py-1.5 rounded-lg text-white text-xs font-bold cursor-pointer"
                  [class.bg-rose-600]="isOn(d)" [class.hover:bg-rose-500]="isOn(d)" [class.bg-emerald-600]="!isOn(d)" [class.hover:bg-emerald-500]="!isOn(d)">{{ isOn(d) ? 'Wyłącz' : 'Włącz' }}</button>
              } @else { <span></span> }
              <button (click)="inspect(d)" class="px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-bold cursor-pointer">Konfiguruj →</button>
            </div>
          </div>
        }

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
              @if (s.error) { <div class="absolute inset-0 flex items-center justify-center text-amber-300 text-sm">Brak obrazu z kamery</div> }
              @else { <img [src]="s.url" [alt]="s.name" class="w-full h-full object-contain" (error)="onSnapshotError()" /> }
            </div>
          </div>
        }
      }

      @if (selectedHeater(); as sh) {
        <app-heating-modal [controller]="sh" [status]="heaterStatus(sh.id)" (closed)="selectedHeater.set(null)" (changed)="onHeaterChanged()" />
      }
    </div>
  `,
})
export class HouseView implements OnInit {
  private readonly telemetry = inject(Telemetry);
  private readonly roomsSvc = inject(Rooms);
  private readonly planSvc = inject(FloorPlan);
  private readonly cctv = inject(CctvCameras);
  private readonly heatingSvc = inject(Heating);
  private readonly confirmDialog = inject(ConfirmDialog);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));

  readonly selectDevice = output<Device>();
  readonly canvas = viewChild<ElementRef<SVGSVGElement>>('canvas');

  readonly W = W;
  readonly H = H;
  readonly stairLines = [-12, -4, 4, 12];

  readonly collapsed = signal(false);
  readonly fullscreen = signal(false);
  readonly activeFloor = signal<string>('');
  readonly expandedRoom = signal<string | null>(null);
  readonly selectedDevice = signal<Device | null>(null);
  readonly selectedHeater = signal<HeatingController | null>(null);
  readonly snapshot = signal<{ id: string; name: string; url: string; error: boolean } | null>(null);

  readonly view = signal({ x: 0, y: 0, w: W, h: H });
  private panning = false;
  private lastX = 0;
  private lastY = 0;
  private readonly pointers = new Map<number, { x: number; y: number }>();
  private pinchDist = 0;

  readonly viewBox = computed(() => {
    const v = this.view();
    return `${v.x.toFixed(1)} ${v.y.toFixed(1)} ${v.w.toFixed(1)} ${v.h.toFixed(1)}`;
  });

  readonly armed = computed(() => this.telemetry.armState()?.armed ?? false);
  private readonly alarmDeviceIds = computed(() => new Set(this.telemetry.activeAlarms().map((a) => a.device_ieee)));
  private readonly alarmRoomSet = computed(() => {
    const devs = this.telemetry.devices();
    const set = new Set<string>();
    for (const a of this.telemetry.activeAlarms()) {
      const d = devs.find((x) => x.ieee_address === a.device_ieee);
      if (d?.room) set.add(d.room);
    }
    return set;
  });

  readonly planFloors = computed(() => {
    const drawn = new Set(this.planSvc.rooms().map((r) => r.floor));
    const ordered = this.roomsSvc.floors().map((f) => f.name).filter((n) => drawn.has(n));
    for (const n of drawn) if (!ordered.includes(n)) ordered.push(n);
    return ordered;
  });

  readonly currentFloor = computed(() => {
    const floors = this.planFloors();
    const cur = this.activeFloor();
    return cur && floors.includes(cur) ? cur : floors[0] ?? '';
  });

  readonly activePolys = computed(() => this.planSvc.rooms().filter((r) => r.floor === this.currentFloor()));
  readonly activeFeatures = computed(() => this.planSvc.features().filter((f) => f.floor === this.currentFloor()));

  readonly roomInfos = computed<RoomInfo[]>(() => {
    const devs = this.telemetry.devices().filter((d) => !d.is_deleted);
    const cams = this.cctv.cameras();
    const armed = this.armed();
    const alarmIds = this.alarmDeviceIds();
    const ctrls = this.heatingSvc.controllers();
    return this.activePolys().map((r) => {
      const roomDevs = devs.filter((d) => d.room === r.room);
      const roomCams = (r.cameras ?? []).map((id) => ({ id, name: cams.find((c) => c.id === id)?.name ?? 'Kamera' }));
      const heaters: RoomHeater[] = (r.heaters ?? []).map((id) => {
        const c = ctrls.find((x) => x.id === id);
        const st = this.heatingSvc.statusOf(id);
        const on = !!(st?.demand || st?.relayOn);
        const parts: string[] = [];
        if (st?.currentTemp != null) parts.push(`${st.currentTemp.toFixed(1)}°`);
        if (st?.targetTemp != null) parts.push(`→ ${st.targetTemp.toFixed(1)}°`);
        return { id, name: c?.name ?? 'Piec', on, state: (parts.join(' ') || '—') + (on ? ' • grzeje' : '') };
      });
      return {
        room: r.room,
        x: r.label?.x ?? this.centroidX(r),
        y: r.label?.y ?? this.centroidY(r),
        devices: roomDevs,
        cameras: roomCams,
        heaters,
        alarm: !armed && roomDevs.some((d) => alarmIds.has(d.ieee_address)),
        // Zielona pigułka, gdy coś jest włączone (gniazdko/przekaźnik/światło) — z pominięciem przekaźników na szynie DIN.
        active: roomDevs.some((d) => this.isSwitchable(d) && this.isOn(d) && !this.isDinSwitch(d)),
      };
    });
  });

  readonly expandedInfo = computed(() => this.roomInfos().find((ri) => ri.room === this.expandedRoom()) ?? null);

  ngOnInit(): void {
    if (this.browser) this.collapsed.set(localStorage.getItem(COLLAPSE_KEY) === '1');
    void Promise.all([this.roomsSvc.load(), this.planSvc.load(), this.cctv.load(), this.heatingSvc.load()]).then(() => this.fitView());
  }

  toggle(): void {
    const next = !this.collapsed();
    this.collapsed.set(next);
    if (this.browser) localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0');
    if (next) {
      this.fullscreen.set(false);
      this.selectedDevice.set(null);
      this.snapshot.set(null);
      this.expandedRoom.set(null);
    }
  }

  /** Pełny ekran: na telefonie plan jest wtedy duży i łatwo trafić w pokoje. */
  toggleFullscreen(): void {
    this.fullscreen.update((v) => !v);
    this.expandedRoom.set(null);
    this.selectedDevice.set(null);
    this.snapshot.set(null);
    setTimeout(() => this.fitView(), 0);
  }

  setFloor(f: string): void {
    this.activeFloor.set(f);
    this.expandedRoom.set(null);
    this.fitView();
  }

  toggleRoom(room: string): void {
    this.expandedRoom.update((r) => (r === room ? null : room));
    this.snapshot.set(null);
    this.selectedDevice.set(null);
  }

  // ---- geometria ----
  roomAlarm(r: FloorPlanRoom): boolean {
    return this.armed() && this.alarmRoomSet().has(r.room);
  }

  svgPoints(r: FloorPlanRoom): string {
    return r.points.map((p) => `${(p.x * W).toFixed(1)},${(p.y * H).toFixed(1)}`).join(' ');
  }

  private centroidX(r: FloorPlanRoom): number {
    return r.points.reduce((s, p) => s + p.x, 0) / r.points.length;
  }

  private centroidY(r: FloorPlanRoom): number {
    return r.points.reduce((s, p) => s + p.y, 0) / r.points.length;
  }

  featTransform(f: FloorPlanFeature): string {
    return `translate(${(f.x * W).toFixed(1)} ${(f.y * H).toFixed(1)}) rotate(${f.rot ?? 0})`;
  }

  px(nx: number): number {
    const v = this.view();
    return ((nx * W - v.x) / v.w) * 100;
  }

  py(ny: number): number {
    const v = this.view();
    return ((ny * H - v.y) / v.h) * 100;
  }

  /** Panel listy kotwiczony przy pigułce: wyśrodkowany, otwiera się w dół lub (nisko) w górę; przycięty do widoku. */
  panelX(ri: RoomInfo): number {
    return clamp(this.px(ri.x), 24, 76);
  }

  panelY(ri: RoomInfo): number {
    return clamp(this.py(ri.y), 4, 96);
  }

  panelTransform(ri: RoomInfo): string {
    const below = this.py(ri.y) < 55;
    return `translate(-50%, ${below ? '18px' : 'calc(-100% - 18px)'})`;
  }

  // ---- urządzenia ----
  iconFor(d: Device): string {
    return ICON[d.category ?? ''] ?? 'memory';
  }

  isSwitchable(d: Device): boolean {
    return (d.state === 'ON' || d.state === 'OFF') && !SENSOR_CATS.has(d.category ?? '');
  }

  dewPointOf(d: Device): string | null {
    return deviceDewPoint(d)?.toFixed(1) ?? null;
  }

  isOn(d: Device): boolean {
    return d.state === 'ON';
  }

  devAlarm(d: Device): boolean {
    return !this.armed() && this.alarmDeviceIds().has(d.ieee_address);
  }

  devState(d: Device): string {
    if (d.state) return d.state;
    const parts: string[] = [];
    if (d.last_temperature != null) parts.push(`${d.last_temperature}°C`);
    if (d.last_humidity != null) parts.push(`${d.last_humidity}%`);
    if (d.battery != null) parts.push(`${d.battery}%`);
    return parts.join(' · ') || '—';
  }

  /** Przekaźnik na szynie DIN (BASIC-ZB1GSP albo przełącznik z pomiarem mocy) — wyłączenie odcina obwód. */
  isDinSwitch(d: Device): boolean {
    const m = (d.model || '').toLowerCase();
    const f = (d.friendly_name || '').toLowerCase();
    if (m.includes('zb1gsp') || m.includes('basic-zb1') || f.includes('zb1gsp') || f.includes('basic-zb1')) return true;
    return d.category === 'switch' && (d.power !== undefined || d.voltage !== undefined || d.current !== undefined || d.energy !== undefined);
  }

  onDevice(d: Device): void {
    this.snapshot.set(null);
    // Zwykły przełącznik (światło, gniazdko) — przełącz od razu. Przekaźnik DIN, odkurzacz i czujniki — pokaż dane w panelu.
    if (this.isSwitchable(d) && !this.isDinSwitch(d) && d.category !== 'vacuum') {
      void this.telemetry.sendDeviceCommand(d.ieee_address, { state: this.isOn(d) ? 'OFF' : 'ON' });
      return;
    }
    this.selectedDevice.set(d);
  }

  /** Przełączenie z panelu danych; wyłączenie przekaźnika DIN wymaga dwóch potwierdzeń. */
  async toggleFromPopup(d: Device): Promise<void> {
    const next = this.isOn(d) ? 'OFF' : 'ON';
    if (next === 'OFF' && this.isDinSwitch(d)) {
      if (!(await this.confirmDialog.confirmDinOff(d.friendly_name || d.model))) return;
    }
    void this.telemetry.sendDeviceCommand(d.ieee_address, { state: next });
    this.selectedDevice.set(null);
  }

  openHeater(id: string): void {
    const c = this.heatingSvc.controllers().find((x) => x.id === id);
    if (!c) return;
    this.selectedDevice.set(null);
    this.snapshot.set(null);
    this.selectedHeater.set(c);
  }

  heaterStatus(id: string) {
    return this.heatingSvc.statusOf(id);
  }

  onHeaterChanged(): void {
    void this.heatingSvc.load(true);
  }

  inspect(d: Device): void {
    this.selectedDevice.set(null);
    this.selectDevice.emit(d);
  }

  openSnapshot(id: string, name: string): void {
    this.selectedDevice.set(null);
    this.snapshot.set({ id, name, url: `/api/cctv/cameras/${encodeURIComponent(id)}/snapshot?t=${Date.now()}`, error: false });
  }

  refreshSnapshot(): void {
    const s = this.snapshot();
    if (s) this.openSnapshot(s.id, s.name);
  }

  onSnapshotError(): void {
    this.snapshot.update((s) => (s ? { ...s, error: true } : s));
  }

  // ---- zoom / panorama / dopasowanie ----
  private baseFromClient(clientX: number, clientY: number): { bx: number; by: number } | null {
    const svg = this.canvas()?.nativeElement;
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const v = this.view();
    return { bx: v.x + ((clientX - rect.left) / rect.width) * v.w, by: v.y + ((clientY - rect.top) / rect.height) * v.h };
  }

  private baseFromEvent(event: MouseEvent): { bx: number; by: number } | null {
    return this.baseFromClient(event.clientX, event.clientY);
  }

  private pinchGap(): number {
    const p = [...this.pointers.values()];
    return p.length < 2 ? 0 : Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
  }

  private pinchMid(): { x: number; y: number } {
    const p = [...this.pointers.values()];
    return p.length < 2 ? { x: 0, y: 0 } : { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 };
  }

  /** Stosunek wys./szer. kontenera planu w px — viewBox musi go trzymać, inaczej SVG się „letterboxuje" i etykiety rozjeżdżają się (np. w pełnym ekranie na pionowym telefonie). */
  private canvasRatio(): number {
    const rect = this.canvas()?.nativeElement.getBoundingClientRect();
    return rect && rect.width ? rect.height / rect.width : H / W;
  }

  zoomBy(factor: number, bx?: number, by?: number): void {
    const v = this.view();
    // factor > 1 = PRZYBLIŻ (mniejszy viewBox). Dzielimy, żeby kierunek był intuicyjny i spójny: przyciski, kółko myszy, szczypanie.
    const w = clamp(v.w / factor, 200, 6000);
    const h = w * this.canvasRatio();
    const px = bx ?? v.x + v.w / 2;
    const py = by ?? v.y + v.h / 2;
    const rx = (px - v.x) / v.w;
    const ry = (py - v.y) / v.h;
    this.view.set({ x: px - rx * w, y: py - ry * h, w, h });
  }

  fitView(): void {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const add = (nx: number, ny: number) => {
      minX = Math.min(minX, nx * W);
      minY = Math.min(minY, ny * H);
      maxX = Math.max(maxX, nx * W);
      maxY = Math.max(maxY, ny * H);
    };
    for (const r of this.activePolys()) for (const p of r.points) add(p.x, p.y);
    for (const f of this.activeFeatures()) add(f.x, f.y);
    const ratio = this.canvasRatio();
    if (!Number.isFinite(minX)) {
      this.view.set({ x: 0, y: 0, w: W, h: W * ratio });
      return;
    }
    const padX = (maxX - minX) * 0.1 + 60;
    const padY = (maxY - minY) * 0.1 + 60;
    minX -= padX;
    minY -= padY;
    maxX += padX;
    maxY += padY;
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    // Dopasuj bbox do proporcji kontenera (w >= bboxW oraz h = w*ratio >= bboxH).
    const w = clamp(Math.max(maxX - minX, (maxY - minY) / ratio), 200, 6000);
    const h = w * ratio;
    this.view.set({ x: cx - w / 2, y: cy - h / 2, w, h });
  }

  onWheel(event: WheelEvent): void {
    event.preventDefault();
    const at = this.baseFromEvent(event);
    this.zoomBy(event.deltaY > 0 ? 0.9 : 1.1111, at?.bx, at?.by);
  }

  onPointerDown(event: PointerEvent): void {
    this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    this.canvas()?.nativeElement.setPointerCapture?.(event.pointerId);
    if (this.pointers.size >= 2) {
      // Dwa palce → gest szczypania (zoom): przerwij panoramowanie.
      this.panning = false;
      this.pinchDist = this.pinchGap();
    } else {
      this.panning = true;
      this.lastX = event.clientX;
      this.lastY = event.clientY;
    }
  }

  onPointerMove(event: PointerEvent): void {
    const p = this.pointers.get(event.pointerId);
    if (p) {
      p.x = event.clientX;
      p.y = event.clientY;
    }
    if (this.pointers.size >= 2) {
      const gap = this.pinchGap();
      if (this.pinchDist > 0 && gap > 0) {
        const mid = this.pinchMid();
        const at = this.baseFromClient(mid.x, mid.y);
        this.zoomBy(gap / this.pinchDist, at?.bx, at?.by);
      }
      this.pinchDist = gap;
      return;
    }
    if (!this.panning) return;
    const svg = this.canvas()?.nativeElement;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const v = this.view();
    const dxPx = event.clientX - this.lastX;
    const dyPx = event.clientY - this.lastY;
    this.view.set({ ...v, x: v.x - (dxPx / rect.width) * v.w, y: v.y - (dyPx / rect.height) * v.h });
    this.lastX = event.clientX;
    this.lastY = event.clientY;
  }

  onPointerUp(event: PointerEvent): void {
    this.pointers.delete(event.pointerId);
    this.canvas()?.nativeElement.releasePointerCapture?.(event.pointerId);
    if (this.pointers.size >= 2) {
      this.pinchDist = this.pinchGap();
    } else if (this.pointers.size === 1) {
      // Po szczypaniu został jeden palec → wznów panoramowanie od jego pozycji.
      const rem = [...this.pointers.values()][0];
      this.panning = true;
      this.lastX = rem.x;
      this.lastY = rem.y;
      this.pinchDist = 0;
    } else {
      this.panning = false;
      this.pinchDist = 0;
    }
  }
}
