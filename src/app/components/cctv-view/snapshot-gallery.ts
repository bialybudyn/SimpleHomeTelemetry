import { ChangeDetectionStrategy, Component, HostListener, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Icon } from '../../utils/icon';
import { Telemetry } from '../../services/telemetry';
import type { SnapshotEntry } from '../../models/cctv-recording.models';
import { format24hTime, formatEuropeanDate } from '../../utils/date-format';
import { Hint } from '../../utils/hint';

const KIND_LABELS: Record<SnapshotEntry['kind'], string> = { motion: 'czujnik', person: 'osoba', automation: 'automatyzacja', alarm: 'alarm' };

/**
 * Rejestr zdjęć z kamer z ostatnich 48 h: zrzuty przy ruchu/otwarciu (czujnik z przypisaną kamerą),
 * przy wykryciu osoby przez kamerę i z automatyzacji (np. po obrocie na drzwi). Pliki leżą na serwerze.
 */
@Component({
  selector: 'app-snapshot-gallery',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Hint, Icon],
  template: `
    <div class="p-4 rounded-2xl bg-slate-900 border border-slate-800 space-y-3">
      <div class="flex flex-wrap items-center gap-2">
        <mat-icon class="text-base !w-5 !h-5 text-amber-300">photo_library</mat-icon>
        <h3 class="font-bold text-white">Zdjęcia z kamer — ostatnie 48 h</h3>
        <span class="text-xs text-slate-500">({{ filtered().length }})</span>
        <div class="flex-1"></div>
        <button (click)="load()" class="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-300 cursor-pointer flex items-center gap-1" title="Odśwież">
          <mat-icon class="text-xs !w-3.5 !h-3.5">refresh</mat-icon>Odśwież
        </button>
        <button (click)="closed.emit()" class="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-300 cursor-pointer" aria-label="Zamknij zdjęcia">
          <mat-icon class="text-xs !w-3.5 !h-3.5">close</mat-icon>
        </button>
      </div>
      <div class="flex flex-wrap gap-1.5 text-xs">
        <button (click)="camera.set('')" class="px-2.5 py-1 rounded-lg cursor-pointer" [class.bg-amber-600]="!camera()" [class.text-white]="!camera()" [class.bg-slate-800]="!!camera()" [class.text-slate-300]="!!camera()">Wszystkie kamery</button>
        @for (c of cameras(); track c.id) {
          <button (click)="camera.set(c.id)" class="px-2.5 py-1 rounded-lg cursor-pointer" [class.bg-amber-600]="camera() === c.id" [class.text-white]="camera() === c.id" [class.bg-slate-800]="camera() !== c.id" [class.text-slate-300]="camera() !== c.id">{{ c.name }}</button>
        }
      </div>
      @if (error(); as e) {
        <div class="text-xs text-rose-300">{{ e }}</div>
      }
      @if (!filtered().length && !loading()) {
        <div appHint class="text-xs text-slate-500 py-6 text-center">
          Brak zdjęć z ostatnich 48 h. Zdjęcia robią się, gdy czujnik ruchu lub otwarcia z przypisaną kamerą zadziała, gdy kamera wykryje osobę albo gdy automatyzacja obróci kamerę ze zdjęciem po dojechaniu.
        </div>
      }
      @for (day of days(); track day.label) {
        <div class="text-[11px] uppercase tracking-wide text-slate-500 pt-1">{{ day.label }}</div>
        <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6 gap-2">
          @for (s of day.items; track s.id) {
            <button (click)="open.set(s)" class="group text-left rounded-xl overflow-hidden bg-slate-950 border border-slate-800 hover:border-amber-500/60 cursor-pointer">
              <img [src]="url(s)" loading="lazy" [alt]="s.label" class="w-full aspect-video object-cover bg-slate-950" />
              <div class="px-2 py-1 text-[11px] leading-tight">
                <div class="text-slate-200 truncate"><span class="text-amber-300 font-mono">{{ time(s) }}</span> · {{ cameraName(s.camera_id) }}</div>
                <div class="text-slate-500 truncate" [title]="s.label">{{ kindLabel(s) }}: {{ s.label }}</div>
              </div>
            </button>
          }
        </div>
      }
    </div>
    @if (open(); as s) {
      <div class="fixed inset-0 z-[90] bg-black/90 flex flex-col items-center justify-center p-3 gap-2" (click)="open.set(null)">
        <img [src]="url(s)" [alt]="s.label" class="max-w-full min-h-0 flex-1 object-contain" />
        <div class="text-sm text-slate-200 text-center">
          <span class="text-amber-300">{{ date(s) }} {{ time(s) }}</span> · {{ cameraName(s.camera_id) }} · {{ kindLabel(s) }}: {{ s.label }}
        </div>
        <div class="flex gap-2" (click)="$event.stopPropagation()">
          <button (click)="step(1)" class="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-200 text-xs cursor-pointer flex items-center gap-1"><mat-icon class="text-xs !w-3.5 !h-3.5">chevron_left</mat-icon>Starsze</button>
          <a [href]="url(s)" [attr.download]="'kamera-' + s.ts + '.jpg'" class="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-200 text-xs flex items-center gap-1"><mat-icon class="text-xs !w-3.5 !h-3.5">download</mat-icon>Pobierz</a>
          <button (click)="step(-1)" class="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-200 text-xs cursor-pointer flex items-center gap-1">Nowsze<mat-icon class="text-xs !w-3.5 !h-3.5">chevron_right</mat-icon></button>
          <button (click)="open.set(null)" class="px-3 py-1.5 rounded-lg bg-slate-700 text-white text-xs cursor-pointer">Zamknij</button>
        </div>
      </div>
    }
  `,
})
export class SnapshotGallery {
  private readonly http = inject(HttpClient);
  private readonly telemetry = inject(Telemetry);

  readonly cameras = input<{ id: string; name: string }[]>([]);
  readonly closed = output<void>();

  readonly items = signal<SnapshotEntry[]>([]);
  readonly camera = signal('');
  readonly open = signal<SnapshotEntry | null>(null);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);

  readonly filtered = computed(() => {
    const c = this.camera();
    return c ? this.items().filter((s) => s.camera_id === c) : this.items();
  });

  /** Zdjęcia pogrupowane po dniach (od najnowszych). */
  readonly days = computed(() => {
    const out: { label: string; items: SnapshotEntry[] }[] = [];
    const today = new Date().toDateString();
    const yesterday = new Date(Date.now() - 86_400_000).toDateString();
    for (const s of this.filtered()) {
      const d = new Date(s.ts);
      const label = d.toDateString() === today ? 'Dziś' : d.toDateString() === yesterday ? 'Wczoraj' : formatEuropeanDate(d);
      const last = out[out.length - 1];
      if (last?.label === label) last.items.push(s);
      else out.push({ label, items: [s] });
    }
    return out;
  });

  constructor() {
    void this.load();
    // Nowe zdjęcie przy ruchu / z automatyzacji — dociągamy listę
    effect(() => {
      if (this.telemetry.lastMotionSnapshot()) untracked(() => void this.load());
    });
  }

  @HostListener('document:keydown', ['$event'])
  onKey(e: KeyboardEvent): void {
    if (!this.open()) return;
    if (e.key === 'Escape') this.open.set(null);
    else if (e.key === 'ArrowLeft') this.step(1);
    else if (e.key === 'ArrowRight') this.step(-1);
  }

  async load(): Promise<void> {
    this.loading.set(true);
    try {
      const r = await firstValueFrom(this.http.get<{ snapshots: SnapshotEntry[] }>('/api/cctv/snapshots'));
      this.items.set(r.snapshots ?? []);
      this.error.set(null);
    } catch {
      this.error.set('Nie udało się pobrać listy zdjęć.');
    } finally {
      this.loading.set(false);
    }
  }

  /** +1 = starsze, −1 = nowsze (lista jest od najnowszych). */
  step(dir: number): void {
    const list = this.filtered();
    const cur = this.open();
    const i = cur ? list.findIndex((s) => s.id === cur.id) : -1;
    const next = list[i + dir];
    if (next) this.open.set(next);
  }

  url(s: SnapshotEntry): string {
    return `/api/cctv/snapshots/${s.id}`;
  }

  time(s: SnapshotEntry): string {
    return format24hTime(new Date(s.ts), true);
  }

  date(s: SnapshotEntry): string {
    return formatEuropeanDate(new Date(s.ts));
  }

  kindLabel(s: SnapshotEntry): string {
    return KIND_LABELS[s.kind] ?? s.kind;
  }

  cameraName(id: string): string {
    return this.cameras().find((c) => c.id === id)?.name ?? 'usunięta kamera';
  }
}
