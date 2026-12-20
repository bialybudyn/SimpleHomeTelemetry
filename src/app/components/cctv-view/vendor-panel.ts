import { ChangeDetectionStrategy, Component, OnInit, computed, inject, input, output, signal } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Icon } from '../../utils/icon';
import type { DayNightMode, LineDirection, VPoint, VendorAction, VendorCamState } from '../../models/cctv-vendor.models';
import { Hint } from '../../utils/hint';

type DrawMode = 'zone' | 'line' | null;

const DAY_NIGHT: { v: DayNightMode; l: string }[] = [
  { v: 'auto', l: 'Automatycznie' },
  { v: 'day', l: 'Zawsze kolor' },
  { v: 'night', l: 'Zawsze noc (cz-b)' },
];
const DIRECTIONS: { v: LineDirection; l: string }[] = [
  { v: 'both', l: 'Obie strony' },
  { v: 'right', l: 'Tylko w stronę strzałki 1' },
  { v: 'left', l: 'Tylko w stronę strzałki 2' },
];
const MAX_ZONE_POINTS = 8;

/**
 * Ustawienia kamery Hikvision (ISAPI) albo Hanwha Wisenet (SUNAPI) przez jej API: wykrywanie ruchu,
 * wtargnięcie w strefę i przekroczenie linii (rysowane na zdjęciu z kamery), twarze, zasłonięcie,
 * dzień/noc, obraz, zegar i restart.
 */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-vendor-panel',
  imports: [Hint, Icon],
  template: `
    <div class="fixed inset-0 z-[70] bg-black/75 flex items-center justify-center p-3" (click)="closed.emit()" (pointerdown)="$event.stopPropagation()">
      <div class="w-full max-w-3xl max-h-[94vh] overflow-hidden flex flex-col rounded-2xl bg-slate-900 border border-slate-700 shadow-2xl text-slate-200" (click)="$event.stopPropagation()">
        <div class="flex items-center justify-between gap-3 px-4 py-3 border-b border-slate-800">
          <div class="min-w-0">
            <div class="font-bold text-white truncate flex items-center gap-2"><mat-icon class="text-cyan-300">tune</mat-icon> {{ cameraName() }}</div>
            @if (st()?.info; as i) {
              <div class="text-[11px] text-slate-400 font-mono truncate">
                {{ st()?.vendor === 'hikvision' ? 'Hikvision' : 'Hanwha Wisenet' }} {{ i.model }} · firmware {{ i.firmware }}{{ i.name ? ' · „' + i.name + '”' : '' }}
              </div>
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
            <!-- Strefa i linia na zdjęciu -->
            @if (s.zone || s.line) {
              <section class="p-3 rounded-xl border border-slate-800 bg-slate-950/40 space-y-2">
                <div class="flex items-center justify-between gap-2 flex-wrap">
                  <div class="font-semibold text-white flex items-center gap-1.5"><mat-icon class="text-rose-300 !w-5 !h-5 text-lg">policy</mat-icon> Strefa i linia</div>
                  <div class="flex items-center gap-1.5">
                    @if (draw()) {
                      <button class="btn" (click)="cancelDraw()">Anuluj</button>
                      <button class="btn" (click)="draft.set([])" [disabled]="!draft().length">Wyczyść</button>
                      <button class="btn primary" (click)="saveDraw()" [disabled]="busy() || !drawReady()">
                        <mat-icon class="!w-4 !h-4 text-base">check</mat-icon> Zapisz {{ draw() === 'zone' ? 'strefę' : 'linię' }}
                      </button>
                    } @else {
                      @if (s.zone) {
                        <button class="btn" (click)="startDraw('zone')" [disabled]="busy()"><mat-icon class="!w-4 !h-4 text-base text-rose-300">pentagon</mat-icon> Rysuj strefę</button>
                      }
                      @if (s.line) {
                        <button class="btn" (click)="startDraw('line')" [disabled]="busy()"><mat-icon class="!w-4 !h-4 text-base text-amber-300">timeline</mat-icon> Rysuj linię</button>
                      }
                      <button class="p-1.5 rounded-lg hover:bg-white/10 cursor-pointer" (click)="reloadShot()" title="Nowe zdjęcie z kamery"><mat-icon class="!w-5 !h-5 text-lg">photo_camera</mat-icon></button>
                    }
                  </div>
                </div>
                @if (draw()) {
                  <div class="text-[11px] text-cyan-200">
                    @if (draw() === 'zone') {
                      Klikaj na zdjęciu narożniki strefy (3–{{ maxZone }} punktów). Kamera zgłosi, gdy ktoś w nią wejdzie.
                    } @else {
                      Kliknij dwa punkty: początek (1) i koniec (2) linii. Kamera zgłosi, gdy ktoś ją przekroczy.
                    }
                  </div>
                }
                <div class="relative w-full rounded-lg overflow-hidden bg-black select-none" [style.aspect-ratio]="ratio()">
                  @if (shotUrl()) {
                    <img [src]="shotUrl()" (load)="onShot($event)" (error)="shotError.set(true)" class="absolute inset-0 w-full h-full object-fill" alt="Zdjęcie z kamery" draggable="false" />
                  }
                  @if (shotError()) {
                    <div class="absolute inset-0 flex items-center justify-center text-xs text-slate-500">Brak zdjęcia z kamery — rysować można i tak.</div>
                  }
                  <svg class="absolute inset-0 w-full h-full" [attr.viewBox]="'0 0 ' + vw() + ' 1000'" preserveAspectRatio="none" [class.cursor-crosshair]="!!draw()" (click)="addPoint($event)">
                    @if (zonePts().length) {
                      <polygon [attr.points]="svgPts(zonePts())" class="zone" [class.off]="draw() !== 'zone' && !s.zone?.enabled" vector-effect="non-scaling-stroke" />
                      @for (p of zonePts(); track $index) {
                        <circle [attr.cx]="p.x * vw()" [attr.cy]="p.y * 1000" r="9" class="dot-z" vector-effect="non-scaling-stroke" />
                      }
                    }
                    @if (linePts().length) {
                      @if (linePts().length === 2) {
                        <line [attr.x1]="linePts()[0].x * vw()" [attr.y1]="linePts()[0].y * 1000" [attr.x2]="linePts()[1].x * vw()" [attr.y2]="linePts()[1].y * 1000"
                          class="ln" [class.off]="draw() !== 'line' && !s.line?.enabled" vector-effect="non-scaling-stroke" />
                        @for (a of arrows(); track a.n) {
                          <line [attr.x1]="a.x1" [attr.y1]="a.y1" [attr.x2]="a.x2" [attr.y2]="a.y2" class="arrow" [class.dim]="!a.on" vector-effect="non-scaling-stroke" />
                          <text [attr.x]="a.tx" [attr.y]="a.ty" class="lbl" [class.dim]="!a.on">{{ a.n }}</text>
                        }
                      }
                      @for (p of linePts(); track $index) {
                        <circle [attr.cx]="p.x * vw()" [attr.cy]="p.y * 1000" r="10" class="dot-l" vector-effect="non-scaling-stroke" />
                      }
                    }
                  </svg>
                </div>
              </section>
            }

            <!-- Wykrywanie -->
            <section class="p-3 rounded-xl border border-slate-800 bg-slate-950/40 space-y-3">
              <div class="font-semibold text-white flex items-center gap-1.5"><mat-icon class="text-cyan-300 !w-5 !h-5 text-lg">radar</mat-icon> Wykrywanie w kamerze</div>
              <div appHint class="text-[11px] text-slate-500">
                Wykrycia trafiają na oś czasu nagrań (gdy kamera nagrywa). Strefa, linia i twarz mogą też podnieść alarm — włącz „Alarm, gdy kamera wykryje osobę” w ustawieniach kamery.
              </div>

              @if (s.motion; as m) {
                <div class="space-y-1.5">
                  <label class="flex items-start gap-2 cursor-pointer">
                    <input type="checkbox" class="accent-cyan-500 mt-0.5" [checked]="m.enabled" [disabled]="busy()" (change)="set('motion', { enabled: chk($event) })" />
                    <span><span class="font-semibold text-white">Ruch</span> <span class="text-[11px] text-slate-500">— każda zmiana w obrazie (też liście, światła aut)</span></span>
                  </label>
                  @if (m.enabled) {
                    <div class="flex items-center gap-2 pl-6">
                      <span class="text-[11px] text-slate-400 w-16">Czułość</span>
                      <input type="range" [min]="s.vendor === 'hikvision' ? 0 : 1" max="100" [step]="s.vendor === 'hikvision' ? 20 : 1" [value]="m.sensitivity" [disabled]="busy()"
                        (change)="set('motion', { sensitivity: num($event) })" class="accent-cyan-500 w-40" />
                      <span class="font-mono text-xs">{{ m.sensitivity }}</span>
                    </div>
                  }
                </div>
              }

              @if (s.zone; as z) {
                <div class="space-y-1.5">
                  <label class="flex items-start gap-2 cursor-pointer">
                    <input type="checkbox" class="accent-rose-500 mt-0.5" [checked]="z.enabled" [disabled]="busy() || (!z.enabled && z.points.length < 3)" (change)="set('zone', { enabled: chk($event) })" />
                    <span>
                      <span class="font-semibold text-white">Wtargnięcie w strefę</span>
                      <span class="text-[11px] text-slate-500"> — ktoś wszedł w narysowany obszar</span>
                      @if (z.points.length < 3) {
                        <span class="block text-[11px] text-amber-300">Najpierw narysuj strefę na zdjęciu.</span>
                      }
                      @if (s.vendor === 'hanwha') {
                        <span class="block text-[11px] text-slate-500">W tej kamerze wyłączenie usuwa strefę — trzeba będzie narysować ją znowu.</span>
                      }
                    </span>
                  </label>
                  @if (z.enabled && z.sensitivity !== null) {
                    <div class="flex items-center gap-2 pl-6">
                      <span class="text-[11px] text-slate-400 w-16">Czułość</span>
                      <input type="range" min="1" max="100" [value]="z.sensitivity" [disabled]="busy()" (change)="set('zone', { sensitivity: num($event) })" class="accent-rose-500 w-40" />
                      <span class="font-mono text-xs">{{ z.sensitivity }}</span>
                    </div>
                  }
                </div>
              }

              @if (s.line; as l) {
                <div class="space-y-1.5">
                  <label class="flex items-start gap-2 cursor-pointer">
                    <input type="checkbox" class="accent-amber-500 mt-0.5" [checked]="l.enabled" [disabled]="busy() || (!l.enabled && l.points.length !== 2)" (change)="set('line', { enabled: chk($event) })" />
                    <span>
                      <span class="font-semibold text-white">Przekroczenie linii</span>
                      <span class="text-[11px] text-slate-500"> — ktoś przeszedł przez narysowaną linię</span>
                      @if (l.points.length !== 2) {
                        <span class="block text-[11px] text-amber-300">Najpierw narysuj linię na zdjęciu.</span>
                      }
                    </span>
                  </label>
                  @if (l.points.length === 2) {
                    <div class="flex flex-wrap items-center gap-1.5 pl-6">
                      <span class="text-[11px] text-slate-400 w-16">Kierunek</span>
                      @for (o of directions; track o.v) {
                        <button class="chip" [class.on]="l.direction === o.v" [disabled]="busy()" (click)="set('line', { direction: o.v })">{{ o.l }}</button>
                      }
                    </div>
                  }
                  @if (l.enabled && l.sensitivity !== null) {
                    <div class="flex items-center gap-2 pl-6">
                      <span class="text-[11px] text-slate-400 w-16">Czułość</span>
                      <input type="range" min="1" max="100" [value]="l.sensitivity" [disabled]="busy()" (change)="set('line', { sensitivity: num($event) })" class="accent-amber-500 w-40" />
                      <span class="font-mono text-xs">{{ l.sensitivity }}</span>
                    </div>
                  }
                </div>
              }

              @if (s.vendor === 'hanwha' && (s.zone || s.line)) {
                <div class="text-[11px] text-slate-500">Strefę i linię zgłaszają jej analityka obrazu; czułość jest wspólna z wykrywaniem ruchu.</div>
              }

              <div class="flex flex-wrap gap-x-5 gap-y-1.5">
                @if (s.face; as f) {
                  <label class="flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" class="accent-cyan-500" [checked]="f.enabled" [disabled]="busy()" (change)="set('face', { enabled: chk($event) })" />
                    <span>Twarze</span>
                  </label>
                }
                @if (s.tamper; as t) {
                  <label class="flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" class="accent-cyan-500" [checked]="t.enabled" [disabled]="busy()" (change)="set('tamper', { enabled: chk($event) })" />
                    <span>Zasłonięcie lub przestawienie kamery</span>
                  </label>
                }
              </div>
            </section>

            <!-- Obraz -->
            @if (s.dayNight || s.image) {
              <section class="p-3 rounded-xl border border-slate-800 bg-slate-950/40 space-y-2">
                <div class="font-semibold text-white flex items-center gap-1.5"><mat-icon class="text-indigo-300 !w-5 !h-5 text-lg">contrast</mat-icon> Obraz</div>
                @if (s.dayNight; as dn) {
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="text-[11px] text-slate-400 w-20">Dzień / noc</span>
                    @for (o of dayNight; track o.v) {
                      <button class="chip" [class.on]="dn.mode === o.v" [disabled]="busy()" (click)="set('dayNight', { mode: o.v })">{{ o.l }}</button>
                    }
                  </div>
                }
                @if (s.image; as im) {
                  @for (k of imageKeys; track k.k) {
                    <div class="flex items-center gap-2">
                      <span class="text-[11px] text-slate-400 w-20">{{ k.l }}</span>
                      <input type="range" min="1" max="100" [value]="im[k.k]" [disabled]="busy()" (change)="setImage(k.k, num($event))" class="accent-indigo-400 w-40" />
                      <span class="font-mono text-xs">{{ im[k.k] }}</span>
                    </div>
                  }
                }
              </section>
            }

            <!-- Konserwacja -->
            <section class="p-3 rounded-xl border border-slate-800 bg-slate-950/40 space-y-2">
              <div class="font-semibold text-white flex items-center gap-1.5"><mat-icon class="text-slate-300 !w-5 !h-5 text-lg">build</mat-icon> Konserwacja</div>
              @if (s.time; as t) {
                <div class="text-xs text-slate-300">
                  Zegar kamery: <span class="font-mono">{{ t.local || '—' }}</span>
                  <span class="text-slate-500">{{ t.ntp ? '(synchronizacja NTP)' : '(ustawiany ręcznie)' }}</span>
                  @if (clockOff()) {
                    <span class="block text-amber-300 text-[11px]">Zegar kamery odbiega od czasu serwera — napis z datą na obrazie jest błędny.</span>
                  }
                </div>
              }
              <div class="flex flex-wrap gap-2 pt-1">
                @if (s.time && (!s.time.ntp || clockOff())) {
                  <button class="btn" [disabled]="busy()" (click)="act('synctime', null)"><mat-icon class="!w-4 !h-4 text-base">schedule</mat-icon> Ustaw zegar z serwera</button>
                }
                <button class="btn" [disabled]="busy()" (click)="act('reboot', 'Uruchomić kamerę ponownie? Obraz wróci po ok. minucie.')">
                  <mat-icon class="!w-4 !h-4 text-base">restart_alt</mat-icon> Restart kamery
                </button>
              </div>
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
    .btn.primary { background: rgb(8 145 178 / 0.35); border-color: rgb(34 211 238); color: white; }
    .zone { fill: rgb(244 63 94 / 0.22); stroke: rgb(251 113 133); stroke-width: 2.5; }
    .zone.off { fill: rgb(148 163 184 / 0.12); stroke: rgb(148 163 184); stroke-dasharray: 6 4; }
    .ln { stroke: rgb(251 191 36); stroke-width: 3; }
    .ln.off { stroke: rgb(148 163 184); stroke-dasharray: 6 4; }
    .arrow { stroke: rgb(34 211 238); stroke-width: 2.5; }
    .arrow.dim, .lbl.dim { opacity: 0.25; }
    .lbl { fill: rgb(34 211 238); font-size: 38px; font-weight: 700; }
    .dot-z { fill: rgb(251 113 133); stroke: white; stroke-width: 1.5; }
    .dot-l { fill: rgb(251 191 36); stroke: white; stroke-width: 1.5; }
  `,
})
export class VendorPanel implements OnInit {
  private readonly http = inject(HttpClient);
  readonly cameraId = input.required<string>();
  readonly cameraName = input<string>('');
  readonly closed = output<void>();

  readonly st = signal<VendorCamState | null>(null);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  readonly note = signal<string | null>(null);

  readonly draw = signal<DrawMode>(null);
  readonly draft = signal<VPoint[]>([]);
  readonly shotUrl = signal<string | null>(null);
  readonly shotError = signal(false);
  /** Proporcje zdjęcia (szer./wys.) — rysunek w tych samych proporcjach, bez zniekształceń. */
  readonly ratio = signal(16 / 9);
  readonly vw = computed(() => Math.round(1000 * this.ratio()));
  /** Różnica zegara kamery i przeglądarki w chwili odczytu (ms); null = nie wiadomo. */
  private readonly clockDiff = signal<number | null>(null);

  readonly dayNight = DAY_NIGHT;
  readonly directions = DIRECTIONS;
  readonly maxZone = MAX_ZONE_POINTS;
  readonly imageKeys: { k: 'brightness' | 'contrast' | 'saturation'; l: string }[] = [
    { k: 'brightness', l: 'Jasność' },
    { k: 'contrast', l: 'Kontrast' },
    { k: 'saturation', l: 'Nasycenie' },
  ];

  readonly zonePts = computed(() => (this.draw() === 'zone' ? this.draft() : (this.st()?.zone?.points ?? [])));
  readonly linePts = computed(() => (this.draw() === 'line' ? this.draft() : (this.st()?.line?.points ?? [])));
  readonly drawReady = computed(() => (this.draw() === 'zone' ? this.draft().length >= 3 : this.draft().length === 2));
  readonly clockOff = computed(() => {
    const d = this.clockDiff();
    return d !== null && Math.abs(d) > 120_000;
  });

  /** Strzałki kierunku przy środku linii: 1 = „w prawo” od kierunku 1→2, 2 = w lewo. */
  readonly arrows = computed(() => {
    const p = this.linePts();
    if (p.length !== 2) return [];
    const dir = this.draw() === 'line' ? 'both' : (this.st()?.line?.direction ?? 'both');
    const w = this.vw();
    const [ax, ay, bx, by] = [p[0].x * w, p[0].y * 1000, p[1].x * w, p[1].y * 1000];
    const mx = (ax + bx) / 2;
    const my = (ay + by) / 2;
    const len = Math.hypot(bx - ax, by - ay) || 1;
    // Normalna „w prawo” patrząc od 1 do 2 (oś Y w dół)
    const nx = -(by - ay) / len;
    const ny = (bx - ax) / len;
    const L = 70;
    const mk = (n: 1 | 2, s: number) => ({
      n,
      on: dir === 'both' || (n === 1 ? dir === 'right' : dir === 'left'),
      x1: mx,
      y1: my,
      x2: mx + nx * L * s,
      y2: my + ny * L * s,
      tx: mx + nx * (L + 30) * s - 10,
      ty: my + ny * (L + 30) * s + 12,
    });
    return [mk(1, 1), mk(2, -1)];
  });

  private get base(): string {
    return `/api/cctv/cameras/${encodeURIComponent(this.cameraId())}/vendor`;
  }

  ngOnInit(): void {
    void this.load();
    this.reloadShot();
  }

  reloadShot(): void {
    this.shotError.set(false);
    this.shotUrl.set(`/api/cctv/cameras/${encodeURIComponent(this.cameraId())}/snapshot?t=${Date.now()}`);
  }

  onShot(e: Event): void {
    const img = e.target as HTMLImageElement;
    if (img.naturalWidth && img.naturalHeight) this.ratio.set(img.naturalWidth / img.naturalHeight);
  }

  async load(): Promise<void> {
    await this.run(async () => {
      const r = await firstValueFrom(this.http.get<{ state: VendorCamState }>(this.base));
      this.apply(r.state);
    });
  }

  private apply(s: VendorCamState): void {
    this.st.set(s);
    const t = s.time?.local ? Date.parse(s.time.local.replace(' ', 'T')) : NaN;
    this.clockDiff.set(Number.isFinite(t) ? t - Date.now() : null);
  }

  async set(section: string, values: Record<string, unknown>): Promise<void> {
    this.note.set(null);
    await this.run(async () => {
      const r = await firstValueFrom(this.http.put<{ state: VendorCamState }>(`${this.base}/${section}`, values));
      this.apply(r.state);
    });
  }

  setImage(key: 'brightness' | 'contrast' | 'saturation', value: number): Promise<void> {
    return this.set('image', { [key]: value });
  }

  startDraw(mode: 'zone' | 'line'): void {
    this.draft.set([]);
    this.draw.set(mode);
  }

  cancelDraw(): void {
    this.draw.set(null);
    this.draft.set([]);
  }

  addPoint(e: MouseEvent): void {
    const mode = this.draw();
    if (!mode) return;
    const box = (e.currentTarget as SVGElement).getBoundingClientRect();
    const p = { x: round3((e.clientX - box.left) / box.width), y: round3((e.clientY - box.top) / box.height) };
    if (p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) return;
    this.draft.update((d) => {
      if (mode === 'line') return d.length >= 2 ? [p] : [...d, p];
      return d.length >= MAX_ZONE_POINTS ? d : [...d, p];
    });
  }

  async saveDraw(): Promise<void> {
    const mode = this.draw();
    if (!mode || !this.drawReady()) return;
    await this.set(mode, { points: this.draft(), enabled: true });
    if (!this.error()) {
      this.cancelDraw();
      this.note.set(mode === 'zone' ? 'Strefa zapisana w kamerze i włączona.' : 'Linia zapisana w kamerze i włączona.');
    }
  }

  async act(action: VendorAction, question: string | null): Promise<void> {
    if (question && !confirm(question)) return;
    this.note.set(null);
    await this.run(async () => {
      await firstValueFrom(this.http.post(`${this.base}/action/${action}`, {}));
      if (action === 'reboot') this.note.set('Kamera uruchamia się ponownie.');
      else {
        this.note.set('Zegar kamery ustawiony.');
        const r = await firstValueFrom(this.http.get<{ state: VendorCamState }>(this.base));
        this.apply(r.state);
      }
    });
  }

  svgPts(pts: VPoint[]): string {
    const w = this.vw();
    return pts.map((p) => `${p.x * w},${p.y * 1000}`).join(' ');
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
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}
