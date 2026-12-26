import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnInit,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { Icon } from '../../utils/icon';
import { Rooms } from '../../services/rooms';
import { FloorPlan } from '../../services/floorplan';
import { CctvCameras } from '../../services/cctv-cameras';
import { Heating } from '../../services/heating';
import { MIN_PLAN_POINTS, type FloorPlanFeature, type FloorPlanFeatureType, type FloorPlanPoint, type FloorPlanRoom } from '../../models/floorplan.models';

const clampC = (n: number) => (n < -9 ? -9 : n > 10 ? 10 : n);
const clamp = (n: number, lo: number, hi: number) => (n < lo ? lo : n > hi ? hi : n);
const W = 1000;
const H = 640;
const GRID = 50;
const HALF = 25;

type Tool = 'room' | FloorPlanFeatureType;
type DragTarget = { kind: 'label'; room: string } | { kind: 'feature'; index: number };

const FEATURE_LABEL: Record<FloorPlanFeatureType, string> = { window: 'Okno', door: 'Wyjście', stairs: 'Schody' };

/** Edytor planu domu: wielokąty pomieszczeń, kamery i elementy (okna/wyjścia/schody); zoom, przeciąganie, siatka. */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-floorplan-editor',
  imports: [Icon],
  template: `
    <section class="rounded-2xl bg-slate-900/80 border border-slate-800 p-5 md:p-6 space-y-4 mt-6">
      <div class="space-y-1">
        <h3 class="text-lg font-bold text-white flex items-center gap-2"><mat-icon class="text-cyan-400">architecture</mat-icon> Plan domu</h3>
        <p class="text-xs text-slate-400">
          Rysuj pomieszczenia i dostaw okna, wyjścia, schody oraz kamery. Kółko myszy przybliża/oddala (plan może rosnąć poza widoczny obszar),
          a nazwy, kamery i elementy możesz przeciągać. Na Pulpicie zamiast grafu pojawią się ikony urządzeń w tych pomieszczeniach.
        </p>
      </div>

      @if (!floors().length) {
        <div class="p-4 rounded-xl bg-amber-950/30 border border-amber-800/40 text-amber-200 text-sm">
          Najpierw dodaj przynajmniej jedno piętro i przypisz do niego pomieszczenia (sekcja „Pomieszczenia” powyżej).
        </div>
      } @else {
        <div class="flex flex-wrap items-center gap-2">
          @for (f of floors(); track f.name) {
            <button type="button" (click)="selectFloor(f.name)"
              class="px-3 py-1.5 rounded-lg text-sm font-semibold border transition-colors cursor-pointer"
              [class.bg-cyan-600]="selectedFloor() === f.name" [class.text-white]="selectedFloor() === f.name" [class.border-cyan-500]="selectedFloor() === f.name"
              [class.bg-slate-950]="selectedFloor() !== f.name" [class.text-slate-300]="selectedFloor() !== f.name" [class.border-slate-800]="selectedFloor() !== f.name">
              {{ f.name }} <span class="text-[11px] opacity-70">({{ drawnCount(f.name) }}/{{ f.rooms.length }})</span>
            </button>
          }
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <div class="flex items-center p-1 rounded-xl bg-slate-950 border border-slate-800 text-xs font-semibold">
            <button type="button" (click)="selectTool('room')" class="px-2.5 py-1 rounded-lg cursor-pointer inline-flex items-center gap-1" [class.bg-cyan-600]="tool() === 'room'" [class.text-white]="tool() === 'room'" [class.text-slate-400]="tool() !== 'room'"><mat-icon class="text-sm !w-4 !h-4">crop_square</mat-icon>Pomieszczenie</button>
            <button type="button" (click)="selectTool('window')" class="px-2.5 py-1 rounded-lg cursor-pointer inline-flex items-center gap-1" [class.bg-cyan-600]="tool() === 'window'" [class.text-white]="tool() === 'window'" [class.text-slate-400]="tool() !== 'window'"><mat-icon class="text-sm !w-4 !h-4">window</mat-icon>Okno</button>
            <button type="button" (click)="selectTool('door')" class="px-2.5 py-1 rounded-lg cursor-pointer inline-flex items-center gap-1" [class.bg-cyan-600]="tool() === 'door'" [class.text-white]="tool() === 'door'" [class.text-slate-400]="tool() !== 'door'"><mat-icon class="text-sm !w-4 !h-4">door_front</mat-icon>Wyjście</button>
            <button type="button" (click)="selectTool('stairs')" class="px-2.5 py-1 rounded-lg cursor-pointer inline-flex items-center gap-1" [class.bg-cyan-600]="tool() === 'stairs'" [class.text-white]="tool() === 'stairs'" [class.text-slate-400]="tool() !== 'stairs'"><mat-icon class="text-sm !w-4 !h-4">stairs</mat-icon>Schody</button>
          </div>
          <span class="flex-1"></span>
          <label class="flex items-center gap-1.5 text-xs font-semibold text-slate-300 cursor-pointer select-none" title="Przyciągaj do siatki">
            <input type="checkbox" [checked]="snap()" (change)="snap.set($any($event.target).checked)" class="accent-cyan-500 cursor-pointer" /> Siatka
          </label>
          <div class="flex items-center gap-1">
            <button type="button" (click)="zoomBy(1.25)" class="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer" title="Przybliż"><mat-icon class="text-sm !w-4 !h-4">zoom_in</mat-icon></button>
            <button type="button" (click)="zoomBy(0.8)" class="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer" title="Oddal"><mat-icon class="text-sm !w-4 !h-4">zoom_out</mat-icon></button>
            <button type="button" (click)="fitView()" class="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer" title="Dopasuj"><mat-icon class="text-sm !w-4 !h-4">center_focus_strong</mat-icon></button>
          </div>
        </div>

        <div class="relative w-full rounded-2xl border border-slate-800 overflow-hidden bg-slate-950" style="aspect-ratio: 1000 / 640;">
          <svg #canvas [attr.viewBox]="viewBox()" class="w-full h-full select-none" style="touch-action: none;"
            [class.cursor-crosshair]="tool() !== 'room' || !!drawing()" [class.cursor-grab]="tool() === 'room' && !drawing()"
            (pointerdown)="onPointerDown($event)" (pointermove)="onPointerMove($event)" (pointerup)="onPointerUp($event)" (pointerleave)="onPointerUp($event)" (wheel)="onWheel($event)">
            @for (gx of grid().xs; track gx) { <line [attr.x1]="gx" [attr.y1]="grid().y0" [attr.x2]="gx" [attr.y2]="grid().y1" stroke="#1e293b" stroke-width="1" /> }
            @for (gy of grid().ys; track gy) { <line [attr.x1]="grid().x0" [attr.y1]="gy" [attr.x2]="grid().x1" [attr.y2]="gy" stroke="#1e293b" stroke-width="1" /> }

            @for (r of floorPolys(); track r.room) {
              <polygon [attr.points]="svgPoints(r)" fill="rgba(6,182,212,0.12)" stroke="#22d3ee" stroke-width="2" />
              <text [attr.x]="labelX(r)" [attr.y]="labelY(r)" text-anchor="middle" fill="#e2e8f0" font-size="18" font-weight="bold" font-family="sans-serif" style="cursor: move;" (pointerdown)="startDrag({ kind: 'label', room: r.room }, $event)">{{ r.room }}</text>
              @if (r.cameras?.length) { <text [attr.x]="labelX(r)" [attr.y]="labelY(r) + 22" text-anchor="middle" fill="#fbbf24" font-size="13" class="pointer-events-none">📷 {{ r.cameras?.length }}</text> }
            }

            @for (e of floorFeatureEntries(); track e.i) {
              <g [attr.transform]="featTransform(e.f)" style="cursor: move;" (pointerdown)="startDrag({ kind: 'feature', index: e.i }, $event)">
                @switch (e.f.type) {
                  @case ('window') { <rect x="-22" y="-5" width="44" height="10" fill="#1e3a8a" stroke="#60a5fa" stroke-width="2" /><line x1="0" y1="-5" x2="0" y2="5" stroke="#60a5fa" stroke-width="1.5" /> }
                  @case ('door') { <line x1="-22" y1="0" x2="22" y2="0" stroke="#34d399" stroke-width="3" /><path d="M 22 0 A 44 44 0 0 1 -18 30" fill="none" stroke="#34d399" stroke-width="1.5" opacity="0.6" /> }
                  @case ('stairs') { <rect x="-24" y="-18" width="48" height="36" fill="rgba(148,163,184,0.12)" stroke="#94a3b8" stroke-width="1.5" />@for (s of stairLines; track s) { <line x1="-24" [attr.y1]="s" x2="24" [attr.y2]="s" stroke="#94a3b8" stroke-width="1.5" /> } }
                }
              </g>
            }

            @if (drawing(); as d) {
              @if (d.points.length > 1) { <polyline [attr.points]="drawingPoints()" fill="rgba(251,191,36,0.10)" stroke="#fbbf24" stroke-width="2" stroke-dasharray="6,4" class="pointer-events-none" /> }
              @for (p of d.points; track $index) {
                <circle [attr.cx]="p.x * W" [attr.cy]="p.y * H" r="6" fill="#fbbf24" stroke="#0f172a" stroke-width="2" class="pointer-events-none" />
                <text [attr.x]="p.x * W" [attr.y]="p.y * H - 10" text-anchor="middle" fill="#fbbf24" font-size="12" class="pointer-events-none">{{ $index + 1 }}</text>
              }
            }
          </svg>
        </div>

        @if (tool() === 'room') {
          @if (drawing(); as d) {
            <div class="flex flex-wrap items-center gap-2 p-3 rounded-xl bg-amber-950/20 border border-amber-800/40">
              <span class="text-sm text-amber-200 font-semibold">Rysujesz: {{ d.room }}</span>
              <span class="text-xs text-amber-300/70">Kliknij na planie, by dodać punkty ({{ d.points.length }}, min. {{ minPoints }}).</span>
              <span class="flex-1"></span>
              <button type="button" (click)="undoPoint()" [disabled]="!d.points.length" class="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold disabled:opacity-40 cursor-pointer">Cofnij punkt</button>
              <button type="button" (click)="cancelDraw()" class="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold cursor-pointer">Anuluj</button>
              <button type="button" (click)="finishDraw()" [disabled]="d.points.length < minPoints" class="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold disabled:opacity-40 cursor-pointer">Zakończ pomieszczenie</button>
            </div>
          } @else {
            <div class="flex flex-wrap items-center gap-2">
              <select [value]="pendingRoom()" (change)="pendingRoom.set(val($event))" class="px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-200 cursor-pointer" [disabled]="!availableRooms().length" aria-label="Pomieszczenie do narysowania">
                <option value="">{{ availableRooms().length ? '— wybierz pomieszczenie —' : 'Wszystkie pomieszczenia narysowane' }}</option>
                @for (room of availableRooms(); track room) { <option [value]="room">{{ room }}</option> }
              </select>
              <button type="button" (click)="startDraw()" [disabled]="!pendingRoom()" class="px-3 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-sm font-bold disabled:opacity-40 cursor-pointer inline-flex items-center gap-1"><mat-icon class="text-sm !w-4 !h-4">edit</mat-icon> Rysuj</button>
              <span class="text-xs text-slate-500">Wskazówka: nazwy, kamery i elementy przeciągasz myszą.</span>
            </div>
          }
        } @else {
          <div class="p-3 rounded-xl bg-cyan-950/20 border border-cyan-800/40 text-sm text-cyan-200">Kliknij na planie, aby postawić: <span class="font-bold">{{ featureLabel(tool()) }}</span> (potem możesz przeciągnąć). Elementy piętra: {{ floorFeatureEntries().length }}.</div>
        }

        @if (floorPolys().length) {
          <div class="space-y-2">
            @for (r of floorPolys(); track r.room) {
              <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800 space-y-2">
                <div class="flex items-center justify-between gap-2">
                  <span class="text-sm font-semibold text-white flex items-center gap-1.5"><mat-icon class="text-cyan-400 text-base !w-4 !h-4">crop_square</mat-icon> {{ r.room }} <span class="text-[11px] text-slate-500">({{ r.points.length }} pkt.)</span></span>
                  <div class="flex items-center gap-1.5">
                    <button type="button" (click)="redrawRoom(r.room)" class="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold cursor-pointer">Przerysuj</button>
                    <button type="button" (click)="removeRoom(r.room)" class="p-1.5 rounded-lg text-rose-400 hover:bg-rose-950/40 cursor-pointer" aria-label="Usuń z planu"><mat-icon class="text-base !w-4 !h-4">delete</mat-icon></button>
                  </div>
                </div>
                @if (cameras().length) {
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="text-[11px] text-slate-500 mr-1">Kamery:</span>
                    @for (cam of cameras(); track cam.id) {
                      <button type="button" (click)="toggleCamera(r.room, cam.id)" class="px-2 py-1 rounded-lg text-xs font-semibold border transition-colors cursor-pointer inline-flex items-center gap-1"
                        [class.bg-amber-500/20]="hasCamera(r, cam.id)" [class.text-amber-300]="hasCamera(r, cam.id)" [class.border-amber-500/30]="hasCamera(r, cam.id)"
                        [class.bg-slate-900]="!hasCamera(r, cam.id)" [class.text-slate-400]="!hasCamera(r, cam.id)" [class.border-slate-800]="!hasCamera(r, cam.id)">
                        <mat-icon class="text-sm !w-3.5 !h-3.5">videocam</mat-icon>{{ cam.name }}
                      </button>
                    }
                  </div>
                }
                @if (heaters().length) {
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="text-[11px] text-slate-500 mr-1">Piec:</span>
                    @for (h of heaters(); track h.id) {
                      <button type="button" (click)="toggleHeater(r.room, h.id)" class="px-2 py-1 rounded-lg text-xs font-semibold border transition-colors cursor-pointer inline-flex items-center gap-1"
                        [class.bg-orange-500/20]="hasHeater(r, h.id)" [class.text-orange-300]="hasHeater(r, h.id)" [class.border-orange-500/30]="hasHeater(r, h.id)"
                        [class.bg-slate-900]="!hasHeater(r, h.id)" [class.text-slate-400]="!hasHeater(r, h.id)" [class.border-slate-800]="!hasHeater(r, h.id)">
                        <mat-icon class="text-sm !w-3.5 !h-3.5">local_fire_department</mat-icon>{{ h.name }}
                      </button>
                    }
                  </div>
                }
              </div>
            }
          </div>
        }

        @if (floorFeatureEntries().length) {
          <div class="flex flex-wrap items-center gap-1.5">
            <span class="text-[11px] text-slate-500 mr-1">Elementy piętra:</span>
            @for (e of floorFeatureEntries(); track e.i) {
              <span class="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-900 border border-slate-800 text-xs text-slate-300">
                {{ featureLabel(e.f.type) }}
                @if (e.f.type !== 'stairs') { <button type="button" (click)="rotateFeature(e.f)" class="text-cyan-400 hover:text-cyan-300 cursor-pointer" title="Obróć"><mat-icon class="text-sm !w-3.5 !h-3.5">rotate_right</mat-icon></button> }
                <button type="button" (click)="removeFeature(e.f)" class="text-rose-400 hover:text-rose-300 cursor-pointer" aria-label="Usuń element"><mat-icon class="text-sm !w-3.5 !h-3.5">close</mat-icon></button>
              </span>
            }
          </div>
        }

        <div class="flex items-center gap-3 pt-1">
          <button type="button" (click)="save()" [disabled]="!dirty() || saving()" class="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-bold disabled:opacity-40 cursor-pointer">{{ saving() ? 'Zapisywanie…' : 'Zapisz plan' }}</button>
          @if (status()) { <span class="text-sm" [class.text-emerald-400]="savedOk()" [class.text-rose-400]="!savedOk()">{{ status() }}</span> }
          @if (dirty() && !status()) { <span class="text-xs text-amber-300">Niezapisane zmiany</span> }
        </div>
      }
    </section>
  `,
})
export class FloorplanEditor implements OnInit {
  private readonly roomsSvc = inject(Rooms);
  private readonly planSvc = inject(FloorPlan);
  private readonly cctv = inject(CctvCameras);
  private readonly heatingSvc = inject(Heating);

  readonly canvas = viewChild<ElementRef<SVGSVGElement>>('canvas');

  readonly W = W;
  readonly H = H;
  readonly minPoints = MIN_PLAN_POINTS;
  readonly stairLines = [-12, -4, 4, 12];

  readonly floors = this.roomsSvc.floors;
  readonly cameras = this.cctv.cameras;
  readonly heaters = this.heatingSvc.controllers;

  readonly selectedFloor = signal<string>('');
  readonly tool = signal<Tool>('room');
  readonly snap = signal(true);
  readonly plan = signal<FloorPlanRoom[]>([]);
  readonly features = signal<FloorPlanFeature[]>([]);
  readonly pendingRoom = signal<string>('');
  readonly drawing = signal<{ room: string; points: FloorPlanPoint[] } | null>(null);
  readonly status = signal<string>('');
  readonly savedOk = signal(true);
  readonly saving = signal(false);

  readonly view = signal({ x: 0, y: 0, w: W, h: H });
  private dragTarget: DragTarget | null = null;
  private panning = false;
  private lastX = 0;
  private lastY = 0;
  private moved = false;

  readonly viewBox = computed(() => {
    const v = this.view();
    return `${v.x.toFixed(1)} ${v.y.toFixed(1)} ${v.w.toFixed(1)} ${v.h.toFixed(1)}`;
  });

  /** Siatka pokrywająca aktualny kadr (rośnie przy oddalaniu/przesuwaniu). */
  readonly grid = computed(() => {
    const v = this.view();
    const x0 = Math.floor(v.x / GRID) * GRID;
    const y0 = Math.floor(v.y / GRID) * GRID;
    const x1 = v.x + v.w;
    const y1 = v.y + v.h;
    const xs: number[] = [];
    const ys: number[] = [];
    for (let x = x0; x <= x1 && xs.length < 250; x += GRID) xs.push(x);
    for (let y = y0; y <= y1 && ys.length < 250; y += GRID) ys.push(y);
    return { xs, ys, x0, y0, x1, y1 };
  });

  readonly floorPolys = computed(() => this.plan().filter((r) => r.floor === this.selectedFloor()));
  readonly floorFeatureEntries = computed(() => this.features().map((f, i) => ({ f, i })).filter((e) => e.f.floor === this.selectedFloor()));

  readonly availableRooms = computed(() => {
    const f = this.floors().find((x) => x.name === this.selectedFloor());
    if (!f) return [];
    const drawn = new Set(this.floorPolys().map((r) => r.room));
    return f.rooms.filter((room) => !drawn.has(room));
  });

  readonly dirty = computed(
    () => JSON.stringify(this.plan()) !== JSON.stringify(this.planSvc.rooms()) || JSON.stringify(this.features()) !== JSON.stringify(this.planSvc.features()),
  );

  async ngOnInit(): Promise<void> {
    await Promise.all([this.roomsSvc.load(), this.planSvc.load(), this.cctv.load(), this.heatingSvc.load()]);
    this.syncFromService();
    this.selectedFloor.set(this.floors()[0]?.name ?? '');
    this.fitView();
  }

  private syncFromService(): void {
    this.plan.set(
      this.planSvc.rooms().map((r) => ({
        ...r,
        points: r.points.map((p) => ({ ...p })),
        cameras: r.cameras ? [...r.cameras] : undefined,
        heaters: r.heaters ? [...r.heaters] : undefined,
        label: r.label ? { ...r.label } : undefined,
        camPos: r.camPos ? Object.fromEntries(Object.entries(r.camPos).map(([k, v]) => [k, { ...v }])) : undefined,
      })),
    );
    this.features.set(this.planSvc.features().map((f) => ({ ...f })));
  }

  val(e: Event): string {
    return (e.target as HTMLSelectElement).value;
  }

  featureLabel(t: Tool): string {
    return t === 'room' ? 'Pomieszczenie' : FEATURE_LABEL[t];
  }

  selectFloor(name: string): void {
    this.cancelDraw();
    this.selectedFloor.set(name);
    this.pendingRoom.set('');
    this.fitView();
  }

  selectTool(t: Tool): void {
    if (t !== 'room') this.cancelDraw();
    this.tool.set(t);
  }

  drawnCount(floor: string): number {
    return this.plan().filter((r) => r.floor === floor).length;
  }

  // ---- geometria ----
  private centroidX(r: FloorPlanRoom): number {
    return r.points.reduce((s, p) => s + p.x, 0) / r.points.length;
  }

  private centroidY(r: FloorPlanRoom): number {
    return r.points.reduce((s, p) => s + p.y, 0) / r.points.length;
  }

  svgPoints(r: FloorPlanRoom): string {
    return r.points.map((p) => `${(p.x * W).toFixed(1)},${(p.y * H).toFixed(1)}`).join(' ');
  }

  drawingPoints(): string {
    const d = this.drawing();
    return d ? d.points.map((p) => `${(p.x * W).toFixed(1)},${(p.y * H).toFixed(1)}`).join(' ') : '';
  }

  labelX(r: FloorPlanRoom): number {
    return (r.label?.x ?? this.centroidX(r)) * W;
  }

  labelY(r: FloorPlanRoom): number {
    return (r.label?.y ?? this.centroidY(r)) * H;
  }

  featTransform(f: FloorPlanFeature): string {
    return `translate(${(f.x * W).toFixed(1)} ${(f.y * H).toFixed(1)}) rotate(${f.rot ?? 0})`;
  }

  // ---- zoom / panorama / dopasowanie ----
  private baseFromEvent(event: MouseEvent): { bx: number; by: number } | null {
    const svg = this.canvas()?.nativeElement;
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const v = this.view();
    return { bx: v.x + ((event.clientX - rect.left) / rect.width) * v.w, by: v.y + ((event.clientY - rect.top) / rect.height) * v.h };
  }

  zoomBy(factor: number, bx?: number, by?: number): void {
    const v = this.view();
    const w = clamp(v.w * factor, 200, 6000);
    const h = (w * H) / W;
    const px = bx ?? v.x + v.w / 2;
    const py = by ?? v.y + v.h / 2;
    const rx = (px - v.x) / v.w;
    const ry = (py - v.y) / v.h;
    this.view.set({ x: px - rx * w, y: py - ry * h, w, h });
  }

  /** Dopasowuje kadr do narysowanej zawartości piętra (albo do bazowego obszaru, gdy pusto). */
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
    for (const r of this.floorPolys()) for (const p of r.points) add(p.x, p.y);
    for (const e of this.floorFeatureEntries()) add(e.f.x, e.f.y);
    if (!Number.isFinite(minX)) {
      this.view.set({ x: 0, y: 0, w: W, h: H });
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
    let w = clamp(Math.max(maxX - minX, ((maxY - minY) * W) / H), 200, 6000);
    const h = (w * H) / W;
    this.view.set({ x: cx - w / 2, y: cy - h / 2, w, h });
  }

  onWheel(event: WheelEvent): void {
    event.preventDefault();
    const at = this.baseFromEvent(event);
    this.zoomBy(event.deltaY > 0 ? 0.9 : 1.1111, at?.bx, at?.by);
  }

  startDrag(target: DragTarget, _event: PointerEvent): void {
    this.dragTarget = target;
  }

  onPointerDown(event: PointerEvent): void {
    this.moved = false;
    this.lastX = event.clientX;
    this.lastY = event.clientY;
    this.canvas()?.nativeElement.setPointerCapture?.(event.pointerId);
    this.panning = !this.dragTarget;
  }

  onPointerMove(event: PointerEvent): void {
    if (this.dragTarget) {
      this.moveDrag(event);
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
    this.canvas()?.nativeElement.releasePointerCapture?.(event.pointerId);
    if (this.dragTarget) {
      this.dragTarget = null;
      this.panning = false;
      return;
    }
    this.panning = false;
    if (!this.moved) this.handleClick(event);
  }

  private snapped(event: MouseEvent, g: number): { nx: number; ny: number } | null {
    const at = this.baseFromEvent(event);
    if (!at) return null;
    let bx = at.bx;
    let by = at.by;
    if (this.snap()) {
      bx = Math.round(bx / g) * g;
      by = Math.round(by / g) * g;
    }
    return { nx: clampC(bx / W), ny: clampC(by / H) };
  }

  private moveDrag(event: PointerEvent): void {
    const t = this.dragTarget;
    if (!t) return;
    const pos = this.snapped(event, HALF);
    if (!pos) return;
    this.moved = true;
    if (t.kind === 'feature') {
      this.features.update((list) => list.map((f, i) => (i === t.index ? { ...f, x: pos.nx, y: pos.ny } : f)));
    } else {
      this.plan.update((list) => list.map((r) => (r.floor === this.selectedFloor() && r.room === t.room ? { ...r, label: { x: pos.nx, y: pos.ny } } : r)));
    }
    this.status.set('');
  }

  private handleClick(event: MouseEvent): void {
    const t = this.tool();
    const pos = this.snapped(event, t === 'room' ? GRID : HALF);
    if (!pos) return;
    if (t === 'room') {
      const d = this.drawing();
      if (!d) return;
      this.drawing.set({ room: d.room, points: [...d.points, { x: pos.nx, y: pos.ny }] });
    } else {
      this.features.update((list) => [...list, { floor: this.selectedFloor(), type: t, x: pos.nx, y: pos.ny, rot: 0 }]);
    }
    this.status.set('');
  }

  // ---- rysowanie pomieszczeń ----
  startDraw(): void {
    const room = this.pendingRoom();
    if (room) this.drawing.set({ room, points: [] });
  }

  undoPoint(): void {
    const d = this.drawing();
    if (d) this.drawing.set({ room: d.room, points: d.points.slice(0, -1) });
  }

  cancelDraw(): void {
    this.drawing.set(null);
  }

  finishDraw(): void {
    const d = this.drawing();
    if (!d || d.points.length < this.minPoints) return;
    const existing = this.plan().find((r) => r.floor === this.selectedFloor() && r.room === d.room);
    const entry: FloorPlanRoom = { floor: this.selectedFloor(), room: d.room, points: d.points, cameras: existing?.cameras, heaters: existing?.heaters, label: existing?.label, camPos: existing?.camPos };
    this.plan.update((list) => [...list.filter((r) => !(r.floor === entry.floor && r.room === entry.room)), entry]);
    this.drawing.set(null);
    this.pendingRoom.set('');
    this.status.set('');
  }

  redrawRoom(room: string): void {
    this.tool.set('room');
    this.pendingRoom.set(room);
    this.drawing.set({ room, points: [] });
  }

  removeRoom(room: string): void {
    this.plan.update((list) => list.filter((r) => !(r.floor === this.selectedFloor() && r.room === room)));
    this.status.set('');
  }

  // ---- kamery ----
  hasCamera(r: FloorPlanRoom, camId: string): boolean {
    return !!r.cameras?.includes(camId);
  }

  toggleCamera(room: string, camId: string): void {
    this.plan.update((list) =>
      list.map((r) => {
        if (r.floor !== this.selectedFloor() || r.room !== room) return r;
        const cams = new Set(r.cameras ?? []);
        const camPos = { ...(r.camPos ?? {}) };
        if (cams.has(camId)) {
          cams.delete(camId);
          delete camPos[camId];
        } else {
          cams.add(camId);
        }
        const arr = [...cams];
        return { ...r, cameras: arr.length ? arr : undefined, camPos: Object.keys(camPos).length ? camPos : undefined };
      }),
    );
    this.status.set('');
  }

  // ---- piece ----
  hasHeater(r: FloorPlanRoom, id: string): boolean {
    return !!r.heaters?.includes(id);
  }

  toggleHeater(room: string, id: string): void {
    this.plan.update((list) =>
      list.map((r) => {
        if (r.floor !== this.selectedFloor() || r.room !== room) return r;
        const set = new Set(r.heaters ?? []);
        if (set.has(id)) set.delete(id);
        else set.add(id);
        const arr = [...set];
        return { ...r, heaters: arr.length ? arr : undefined };
      }),
    );
    this.status.set('');
  }

  // ---- elementy ----
  rotateFeature(f: FloorPlanFeature): void {
    this.features.update((list) => list.map((x) => (x === f ? { ...x, rot: ((x.rot ?? 0) + 45) % 360 } : x)));
    this.status.set('');
  }

  removeFeature(f: FloorPlanFeature): void {
    this.features.update((list) => list.filter((x) => x !== f));
    this.status.set('');
  }

  async save(): Promise<void> {
    this.saving.set(true);
    const res = await this.planSvc.save(this.plan(), this.features());
    this.saving.set(false);
    this.savedOk.set(res.ok);
    this.status.set(res.message);
    if (res.ok) this.syncFromService();
  }
}
