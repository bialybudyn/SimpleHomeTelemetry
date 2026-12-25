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
import { MIN_PLAN_POINTS, type FloorPlanPoint, type FloorPlanRoom } from '../../models/floorplan.models';

const clamp01 = (n: number) => (n < 0 ? 0 : n > 1 ? 1 : n);

/** Edytor planu domu: rysowanie wielokątów pomieszczeń per piętro i przypisywanie im kamer. */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-floorplan-editor',
  imports: [Icon],
  template: `
    <section class="rounded-2xl bg-slate-900/80 border border-slate-800 p-5 md:p-6 space-y-4 mt-6">
      <div class="space-y-1">
        <h3 class="text-lg font-bold text-white flex items-center gap-2">
          <mat-icon class="text-cyan-400">architecture</mat-icon> Plan domu
        </h3>
        <p class="text-xs text-slate-400">
          Narysuj pomieszczenia jako wielokąty — na Pulpicie (zamiast grafu) pojawią się ikony urządzeń w tych pomieszczeniach.
          Piętra i pomieszczenia dodajesz w sekcji powyżej.
        </p>
      </div>

      @if (!floors().length) {
        <div class="p-4 rounded-xl bg-amber-950/30 border border-amber-800/40 text-amber-200 text-sm">
          Najpierw dodaj przynajmniej jedno piętro i przypisz do niego pomieszczenia (sekcja „Pomieszczenia” powyżej).
        </div>
      } @else {
        <!-- Wybór piętra -->
        <div class="flex flex-wrap items-center gap-2">
          @for (f of floors(); track f.name) {
            <button type="button" (click)="selectFloor(f.name)"
              class="px-3 py-1.5 rounded-lg text-sm font-semibold border transition-colors cursor-pointer"
              [class.bg-cyan-600]="selectedFloor() === f.name" [class.text-white]="selectedFloor() === f.name"
              [class.border-cyan-500]="selectedFloor() === f.name"
              [class.bg-slate-950]="selectedFloor() !== f.name" [class.text-slate-300]="selectedFloor() !== f.name"
              [class.border-slate-800]="selectedFloor() !== f.name">
              {{ f.name }}
              <span class="text-[11px] opacity-70">({{ drawnCount(f.name) }}/{{ f.rooms.length }})</span>
            </button>
          }
        </div>

        <!-- Płótno -->
        <div class="relative w-full rounded-2xl border border-slate-800 overflow-hidden bg-slate-950" style="aspect-ratio: 1000 / 640;">
          <svg #canvas viewBox="0 0 1000 640" class="w-full h-full"
            [class.cursor-crosshair]="!!drawing()" (click)="onCanvasClick($event)">
            <!-- siatka pomocnicza -->
            @for (gx of grid(); track gx) {
              <line [attr.x1]="gx" y1="0" [attr.x2]="gx" y2="640" stroke="#1e293b" stroke-width="1" />
            }
            @for (gy of gridY(); track gy) {
              <line x1="0" [attr.y1]="gy" x2="1000" [attr.y2]="gy" stroke="#1e293b" stroke-width="1" />
            }
            <!-- narysowane pomieszczenia tego piętra -->
            @for (r of floorPolys(); track r.room) {
              <polygon [attr.points]="svgPoints(r)" fill="rgba(6,182,212,0.12)" stroke="#22d3ee" stroke-width="2" />
              <text [attr.x]="cx(r)" [attr.y]="cy(r)" text-anchor="middle" fill="#e2e8f0" font-size="18" font-weight="bold" font-family="sans-serif" class="pointer-events-none">{{ r.room }}</text>
              @if (r.cameras?.length) {
                <text [attr.x]="cx(r)" [attr.y]="cy(r) + 22" text-anchor="middle" fill="#fbbf24" font-size="13" font-family="sans-serif" class="pointer-events-none">📷 {{ r.cameras?.length }}</text>
              }
            }
            <!-- wielokąt w trakcie rysowania -->
            @if (drawing(); as d) {
              @if (d.points.length > 1) {
                <polyline [attr.points]="drawingPoints()" fill="rgba(251,191,36,0.10)" stroke="#fbbf24" stroke-width="2" stroke-dasharray="6,4" />
              }
              @for (p of d.points; track $index) {
                <circle [attr.cx]="p.x * W" [attr.cy]="p.y * H" r="6" fill="#fbbf24" stroke="#0f172a" stroke-width="2" />
                <text [attr.x]="p.x * W" [attr.y]="p.y * H - 10" text-anchor="middle" fill="#fbbf24" font-size="12" class="pointer-events-none">{{ $index + 1 }}</text>
              }
            }
          </svg>

          @if (!drawing() && !floorPolys().length) {
            <div class="absolute inset-0 flex items-center justify-center text-slate-500 text-sm pointer-events-none text-center px-6">
              Wybierz pomieszczenie poniżej i kliknij „Rysuj”, aby obrysować jego kształt.
            </div>
          }
        </div>

        <!-- Sterowanie rysowaniem -->
        @if (drawing(); as d) {
          <div class="flex flex-wrap items-center gap-2 p-3 rounded-xl bg-amber-950/20 border border-amber-800/40">
            <span class="text-sm text-amber-200 font-semibold">Rysujesz: {{ d.room }}</span>
            <span class="text-xs text-amber-300/70">Kliknij na planie, by dodać punkty ({{ d.points.length }}, min. {{ minPoints }}).</span>
            <span class="flex-1"></span>
            <button type="button" (click)="undoPoint()" [disabled]="!d.points.length"
              class="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold disabled:opacity-40 cursor-pointer">Cofnij punkt</button>
            <button type="button" (click)="cancelDraw()"
              class="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold cursor-pointer">Anuluj</button>
            <button type="button" (click)="finishDraw()" [disabled]="d.points.length < minPoints"
              class="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold disabled:opacity-40 cursor-pointer">Zakończ pomieszczenie</button>
          </div>
        } @else {
          <div class="flex flex-wrap items-center gap-2">
            <select [value]="pendingRoom()" (change)="pendingRoom.set(val($event))"
              class="px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-200 cursor-pointer"
              [disabled]="!availableRooms().length" aria-label="Pomieszczenie do narysowania">
              <option value="">{{ availableRooms().length ? '— wybierz pomieszczenie —' : 'Wszystkie pomieszczenia narysowane' }}</option>
              @for (room of availableRooms(); track room) { <option [value]="room">{{ room }}</option> }
            </select>
            <button type="button" (click)="startDraw()" [disabled]="!pendingRoom()"
              class="px-3 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-sm font-bold disabled:opacity-40 cursor-pointer inline-flex items-center gap-1">
              <mat-icon class="text-sm !w-4 !h-4">edit</mat-icon> Rysuj
            </button>
          </div>

          <!-- Lista narysowanych pomieszczeń -->
          @if (floorPolys().length) {
            <div class="space-y-2">
              @for (r of floorPolys(); track r.room) {
                <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800 space-y-2">
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-sm font-semibold text-white flex items-center gap-1.5">
                      <mat-icon class="text-cyan-400 text-base !w-4 !h-4">crop_square</mat-icon> {{ r.room }}
                      <span class="text-[11px] text-slate-500">({{ r.points.length }} pkt.)</span>
                    </span>
                    <div class="flex items-center gap-1.5">
                      <button type="button" (click)="redrawRoom(r.room)" class="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold cursor-pointer">Przerysuj</button>
                      <button type="button" (click)="removeRoom(r.room)" class="p-1.5 rounded-lg text-rose-400 hover:bg-rose-950/40 cursor-pointer" aria-label="Usuń z planu"><mat-icon class="text-base !w-4 !h-4">delete</mat-icon></button>
                    </div>
                  </div>
                  @if (cameras().length) {
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span class="text-[11px] text-slate-500 mr-1">Kamery:</span>
                      @for (cam of cameras(); track cam.id) {
                        <button type="button" (click)="toggleCamera(r.room, cam.id)"
                          class="px-2 py-1 rounded-lg text-xs font-semibold border transition-colors cursor-pointer inline-flex items-center gap-1"
                          [class.bg-amber-500/20]="hasCamera(r, cam.id)" [class.text-amber-300]="hasCamera(r, cam.id)" [class.border-amber-500/30]="hasCamera(r, cam.id)"
                          [class.bg-slate-900]="!hasCamera(r, cam.id)" [class.text-slate-400]="!hasCamera(r, cam.id)" [class.border-slate-800]="!hasCamera(r, cam.id)">
                          <mat-icon class="text-sm !w-3.5 !h-3.5">videocam</mat-icon>{{ cam.name }}
                        </button>
                      }
                    </div>
                  }
                </div>
              }
            </div>
          }
        }

        <!-- Zapis -->
        <div class="flex items-center gap-3 pt-1">
          <button type="button" (click)="save()" [disabled]="!dirty() || saving()"
            class="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-bold disabled:opacity-40 cursor-pointer">
            {{ saving() ? 'Zapisywanie…' : 'Zapisz plan' }}
          </button>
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

  readonly canvas = viewChild<ElementRef<SVGSVGElement>>('canvas');

  readonly W = 1000;
  readonly H = 640;
  readonly minPoints = MIN_PLAN_POINTS;

  readonly floors = this.roomsSvc.floors;
  readonly cameras = this.cctv.cameras;

  readonly selectedFloor = signal<string>('');
  readonly plan = signal<FloorPlanRoom[]>([]);
  readonly pendingRoom = signal<string>('');
  readonly drawing = signal<{ room: string; points: FloorPlanPoint[] } | null>(null);
  readonly status = signal<string>('');
  readonly savedOk = signal(true);
  readonly saving = signal(false);

  readonly grid = computed(() => [100, 200, 300, 400, 500, 600, 700, 800, 900]);
  readonly gridY = computed(() => [80, 160, 240, 320, 400, 480, 560]);

  readonly floorPolys = computed(() => this.plan().filter((r) => r.floor === this.selectedFloor()));

  readonly availableRooms = computed(() => {
    const f = this.floors().find((x) => x.name === this.selectedFloor());
    if (!f) return [];
    const drawn = new Set(this.floorPolys().map((r) => r.room));
    return f.rooms.filter((room) => !drawn.has(room));
  });

  readonly dirty = computed(() => JSON.stringify(this.plan()) !== JSON.stringify(this.planSvc.rooms()));

  async ngOnInit(): Promise<void> {
    await Promise.all([this.roomsSvc.load(), this.planSvc.load(), this.cctv.load()]);
    this.plan.set(this.planSvc.rooms().map((r) => ({ ...r, points: r.points.map((p) => ({ ...p })), cameras: r.cameras ? [...r.cameras] : undefined })));
    const first = this.floors()[0]?.name ?? '';
    this.selectedFloor.set(first);
  }

  val(e: Event): string {
    return (e.target as HTMLSelectElement).value;
  }

  selectFloor(name: string): void {
    this.cancelDraw();
    this.selectedFloor.set(name);
    this.pendingRoom.set('');
  }

  drawnCount(floor: string): number {
    return this.plan().filter((r) => r.floor === floor).length;
  }

  svgPoints(r: FloorPlanRoom): string {
    return r.points.map((p) => `${(p.x * this.W).toFixed(1)},${(p.y * this.H).toFixed(1)}`).join(' ');
  }

  drawingPoints(): string {
    const d = this.drawing();
    if (!d) return '';
    return d.points.map((p) => `${(p.x * this.W).toFixed(1)},${(p.y * this.H).toFixed(1)}`).join(' ');
  }

  cx(r: FloorPlanRoom): number {
    return (r.points.reduce((s, p) => s + p.x, 0) / r.points.length) * this.W;
  }

  cy(r: FloorPlanRoom): number {
    return (r.points.reduce((s, p) => s + p.y, 0) / r.points.length) * this.H;
  }

  onCanvasClick(event: MouseEvent): void {
    const d = this.drawing();
    const svg = this.canvas()?.nativeElement;
    if (!d || !svg) return;
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = clamp01((event.clientX - rect.left) / rect.width);
    const ny = clamp01((event.clientY - rect.top) / rect.height);
    this.drawing.set({ room: d.room, points: [...d.points, { x: nx, y: ny }] });
    this.status.set('');
  }

  startDraw(): void {
    const room = this.pendingRoom();
    if (!room) return;
    this.drawing.set({ room, points: [] });
  }

  undoPoint(): void {
    const d = this.drawing();
    if (!d) return;
    this.drawing.set({ room: d.room, points: d.points.slice(0, -1) });
  }

  cancelDraw(): void {
    this.drawing.set(null);
  }

  finishDraw(): void {
    const d = this.drawing();
    if (!d || d.points.length < this.minPoints) return;
    const existing = this.plan().find((r) => r.floor === this.selectedFloor() && r.room === d.room);
    const entry: FloorPlanRoom = { floor: this.selectedFloor(), room: d.room, points: d.points, cameras: existing?.cameras };
    this.plan.update((list) => [...list.filter((r) => !(r.floor === entry.floor && r.room === entry.room)), entry]);
    this.drawing.set(null);
    this.pendingRoom.set('');
    this.status.set('');
  }

  redrawRoom(room: string): void {
    this.pendingRoom.set(room);
    this.drawing.set({ room, points: [] });
  }

  removeRoom(room: string): void {
    this.plan.update((list) => list.filter((r) => !(r.floor === this.selectedFloor() && r.room === room)));
    this.status.set('');
  }

  hasCamera(r: FloorPlanRoom, camId: string): boolean {
    return !!r.cameras?.includes(camId);
  }

  toggleCamera(room: string, camId: string): void {
    this.plan.update((list) =>
      list.map((r) => {
        if (r.floor !== this.selectedFloor() || r.room !== room) return r;
        const cams = new Set(r.cameras ?? []);
        if (cams.has(camId)) cams.delete(camId);
        else cams.add(camId);
        const arr = [...cams];
        return { ...r, cameras: arr.length ? arr : undefined };
      }),
    );
    this.status.set('');
  }

  async save(): Promise<void> {
    this.saving.set(true);
    const res = await this.planSvc.save(this.plan());
    this.saving.set(false);
    this.savedOk.set(res.ok);
    this.status.set(res.message);
    if (res.ok) {
      this.plan.set(this.planSvc.rooms().map((r) => ({ ...r, points: r.points.map((p) => ({ ...p })), cameras: r.cameras ? [...r.cameras] : undefined })));
    }
  }
}
