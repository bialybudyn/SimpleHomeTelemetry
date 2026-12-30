import { ChangeDetectionStrategy, Component, DestroyRef, HostListener, computed, effect, inject, signal, untracked } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Icon } from '../../utils/icon';
import { SnapshotCalibrator } from '../../services/snapshot-calibrator';
import {
  CALIBRATION_RANGE_MS,
  CALIBRATION_STEPS_MS,
  clampCenter,
  frameOffsets,
  offsetLabel,
  type CalibrationFrame,
  type CalibrationState,
} from '../../models/snapshot-calibration.models';

/**
 * Kalibracja momentu zdjęcia: czeka na prawdziwe wyzwolenie czujnika, a potem pokazuje klatki
 * kamery sprzed niego i po nim — wybrana klatka wyznacza moment zdjęcia.
 */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-snapshot-calibrator',
  imports: [Icon],
  template: `
    @if (dialog.current(); as c) {
      <div class="fixed inset-0 z-[60] bg-black/80 backdrop-blur-sm flex items-end sm:items-center justify-center sm:p-4">
        <div role="dialog" aria-modal="true" aria-label="Kalibracja momentu zdjęcia"
          class="w-full max-w-3xl max-h-[100dvh] sm:max-h-[95dvh] overflow-y-auto rounded-t-2xl sm:rounded-2xl bg-slate-900 border border-slate-700 shadow-2xl p-4 sm:p-5 space-y-3">
          <div class="flex items-start justify-between gap-3">
            <div class="min-w-0">
              <h3 class="text-base font-bold text-white">Moment zdjęcia</h3>
              <p class="text-xs text-slate-400 truncate">{{ c.cameraName }} · {{ c.triggerName }}</p>
            </div>
            <button type="button" (click)="dialog.answer(undefined)" aria-label="Zamknij" class="p-2 -m-1 rounded-lg hover:bg-slate-800 text-slate-300 cursor-pointer"><mat-icon>close</mat-icon></button>
          </div>

          @if (error(); as e) {
            <div class="rounded-xl border border-rose-900 bg-rose-950/40 p-4 text-sm text-rose-200" role="alert">{{ e }}</div>
            <button type="button" (click)="restart()" class="w-full py-3 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white text-sm font-bold cursor-pointer">Spróbuj jeszcze raz</button>
          } @else if (state()?.phase === 'ready') {
            <!-- wybrana klatka -->
            <div class="relative rounded-xl overflow-hidden bg-black aspect-video flex items-center justify-center">
              @if (selectedImage(); as img) {
                <img [src]="img" [alt]="'Klatka ' + label(selected())" class="max-w-full max-h-full object-contain" />
              } @else {
                <span class="text-xs text-slate-500">{{ loading() ? 'Wyciągam klatki…' : 'Brak klatki z tej chwili' }}</span>
              }
              <span class="absolute left-2 bottom-2 px-2 py-1 rounded-lg bg-black/70 text-xs font-bold text-amber-300">{{ label(selected()) }}</span>
              @if (selectedImage() && full() !== selected()) {
                <button type="button" (click)="full.set(selected())" title="Pełna rozdzielczość" aria-label="Pełna rozdzielczość"
                  class="absolute right-2 bottom-2 p-1.5 rounded-lg bg-black/70 text-white cursor-pointer"><mat-icon>zoom_in</mat-icon></button>
              }
            </div>

            <!-- 5 klatek przed, środek, 5 po -->
            <div class="grid grid-cols-4 sm:grid-cols-6 gap-1.5" [class.opacity-50]="loading()">
              @for (o of offsets(); track o) {
                <button type="button" (click)="select(o)" [attr.aria-pressed]="o === selected()" [attr.aria-label]="'Klatka ' + label(o)"
                  class="relative rounded-lg overflow-hidden bg-slate-950 border-2 aspect-video cursor-pointer"
                  [class.border-amber-400]="o === selected()" [class.border-slate-800]="o !== selected()">
                  @if (images()[o]; as img) { <img [src]="img" alt="" class="w-full h-full object-cover" /> }
                  <span class="absolute left-0.5 bottom-0.5 px-1 rounded bg-black/75 text-[10px] font-mono" [class.text-amber-300]="o === 0" [class.text-white]="o !== 0">{{ short(o) }}</span>
                </button>
              }
            </div>

            <div class="flex flex-wrap items-center justify-between gap-2">
              <button type="button" (click)="shift(-1)" [disabled]="!canShift(-1) || loading()" class="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-40"><mat-icon class="text-base">chevron_left</mat-icon>Wcześniej</button>
              <label class="flex items-center gap-2 text-xs text-slate-400">
                co
                <select (change)="setStep(+$any($event.target).value)" class="px-2 py-2 rounded-lg bg-slate-950 border border-slate-800 text-white cursor-pointer" aria-label="Odstęp między klatkami">
                  @for (s of steps; track s) { <option [value]="s" [selected]="s === step()">{{ seconds(s) }}</option> }
                </select>
              </label>
              <button type="button" (click)="shift(1)" [disabled]="!canShift(1) || loading()" class="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-40">Później<mat-icon class="text-base">chevron_right</mat-icon></button>
            </div>

            <button type="button" (click)="dialog.answer(selected())" [disabled]="!images()[selected()]" class="w-full py-3 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white text-sm font-bold cursor-pointer disabled:opacity-40">
              Ustaw zdjęcie: {{ label(selected()) }}
            </button>
            <div class="flex flex-wrap gap-2">
              <button type="button" (click)="restart()" class="flex-1 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold cursor-pointer">Zbierz klatki od nowa</button>
              @if (c.current !== null) {
                <button type="button" (click)="dialog.answer(null)" class="flex-1 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold cursor-pointer">Przywróć domyślny moment</button>
              }
            </div>
          } @else if (state()?.phase === 'recording') {
            <div class="py-8 text-center space-y-2" role="status">
              <mat-icon class="text-4xl text-amber-300 animate-pulse">photo_camera</mat-icon>
              <p class="text-sm font-bold text-white">Wyzwolone: {{ state()?.by }}</p>
              <p class="text-xs text-slate-400">Zbieram obraz po wyzwoleniu. Potrwa to około {{ recordSeconds() }} s.</p>
            </div>
          } @else {
            <div class="py-6 text-center space-y-3" role="status">
              <mat-icon class="text-4xl text-cyan-300 animate-pulse">sensors</mat-icon>
              @if (state(); as s) {
                @if (s.bufferedMs < needMs) {
                  <p class="text-sm font-bold text-white">Poczekaj chwilę, zbieram obraz z kamery</p>
                  <p class="text-xs text-slate-400">{{ bufferedSeconds() }} z {{ needMs / 1000 }} s</p>
                  <div class="mx-auto max-w-xs h-1.5 rounded-full bg-slate-800 overflow-hidden"><div class="h-full bg-cyan-500 transition-all" [style.width.%]="(s.bufferedMs / needMs) * 100"></div></div>
                } @else if (manualOnly()) {
                  <p class="text-sm font-bold text-white">Gotowe</p>
                  <p class="text-xs text-slate-400">Ustaw się przed kamerą i naciśnij przycisk.</p>
                } @else {
                  <p class="text-sm font-bold text-white">Teraz wyzwól: {{ c.triggerName }}</p>
                  <p class="text-xs text-slate-400">Zrób to tak jak w prawdziwej sytuacji: przejdź przed czujnikiem albo otwórz drzwi. Jeśli czujnik już pokazuje ruch lub otwarcie, poczekaj, aż wróci do spoczynku.</p>
                }
              } @else {
                <p class="text-sm text-slate-400">Łączę z kamerą…</p>
              }
            </div>
            <button type="button" (click)="triggerNow()" [disabled]="(state()?.bufferedMs ?? 0) < 1000" class="w-full py-3 rounded-xl text-sm font-bold cursor-pointer disabled:opacity-40"
              [class.bg-cyan-600]="manualOnly()" [class.text-white]="manualOnly()" [class.bg-slate-800]="!manualOnly()" [class.text-slate-200]="!manualOnly()">
              {{ manualOnly() ? 'Wyzwól teraz' : 'Wyzwól teraz bez czujnika' }}
            </button>
            @if (c.current !== null) {
              <button type="button" (click)="dialog.answer(null)" class="w-full py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold cursor-pointer">Przywróć domyślny moment</button>
            }
          }
        </div>
      </div>
    }
  `,
})
export class SnapshotCalibratorHost {
  readonly dialog = inject(SnapshotCalibrator);
  private readonly http = inject(HttpClient);

  readonly steps = CALIBRATION_STEPS_MS;
  /** Tyle obrazu wstecz potrzeba, żeby klatki sprzed wyzwolenia były kompletne. */
  readonly needMs = CALIBRATION_RANGE_MS;
  readonly label = offsetLabel;
  readonly short = (ms: number) => offsetLabel(ms, true);

  readonly state = signal<CalibrationState | null>(null);
  readonly error = signal<string | null>(null);
  readonly step = signal<number>(500);
  readonly center = signal(0);
  readonly selected = signal(0);
  readonly images = signal<Record<number, string>>({});
  readonly loading = signal(false);
  /** Klatka oglądana w pełnej rozdzielczości. */
  readonly full = signal<number | null>(null);

  readonly offsets = computed(() => {
    const s = this.state();
    return s?.phase === 'ready' ? frameOffsets(this.center(), this.step(), s.fromMs ?? 0, s.toMs ?? 0) : [];
  });
  readonly selectedImage = computed(() => {
    const s = this.state();
    const o = this.selected();
    return s && this.full() === o ? `/api/cctv/calibration/${s.id}/frame?at=${o}` : (this.images()[o] ?? null);
  });
  readonly manualOnly = computed(() => this.dialog.current()?.request.watch.kind === 'manual');
  readonly bufferedSeconds = computed(() => Math.min(this.needMs / 1000, Math.floor((this.state()?.bufferedMs ?? 0) / 1000)));
  readonly recordSeconds = computed(() => CALIBRATION_RANGE_MS / 1000 + (this.dialog.current()?.request.delaySec ?? 0));

  /** Rośnie przy każdym otwarciu i ponowieniu — odpowiedzi poprzedniej próby są ignorowane. */
  private run = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    effect(() => {
      const c = this.dialog.current();
      untracked(() => (c ? void this.begin() : this.end()));
    });
    inject(DestroyRef).onDestroy(() => this.end());
  }

  seconds(ms: number): string {
    return `${String(ms / 1000).replace('.', ',')} s`;
  }

  restart(): void {
    void this.begin();
  }

  private async begin(): Promise<void> {
    this.end();
    const c = this.dialog.current();
    if (!c) return;
    const run = ++this.run;
    try {
      const res = await firstValueFrom(this.http.post<{ state: CalibrationState }>('/api/cctv/calibration', c.request));
      if (run !== this.run) return void this.close(res.state.id);
      this.state.set(res.state);
      this.poll(run);
    } catch (err) {
      if (run === this.run) this.fail(err);
    }
  }

  private end(): void {
    this.run++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const s = this.state();
    if (s) this.close(s.id);
    this.state.set(null);
    this.error.set(null);
    this.images.set({});
    this.loading.set(false);
    this.full.set(null);
  }

  private close(id: string): void {
    this.http.delete(`/api/cctv/calibration/${id}`).subscribe({ error: () => undefined });
  }

  private poll(run: number): void {
    // Po zebraniu klatek zapytania tylko podtrzymują sesję na serwerze
    const wait = this.state()?.phase === 'ready' ? 20_000 : 700;
    this.timer = setTimeout(async () => {
      const id = this.state()?.id;
      if (run !== this.run || !id) return;
      try {
        const { state } = await firstValueFrom(this.http.get<{ state: CalibrationState }>(`/api/cctv/calibration/${id}`));
        if (run !== this.run) return;
        const was = this.state()?.phase;
        this.state.set(state);
        if (state.phase === 'error') return this.error.set(state.error ?? 'Kalibracja się nie udała.');
        if (state.phase === 'ready' && was !== 'ready') {
          const from = this.dialog.current()?.current ?? 0;
          this.selected.set(from);
          this.show(from);
        }
      } catch (err) {
        if (run !== this.run) return;
        // chwilowy brak sieci: próbujemy dalej; sesja wygasła: koniec
        if (err instanceof HttpErrorResponse && err.status !== 0) return this.fail(err);
      }
      this.poll(run);
    }, wait);
  }

  private fail(err: unknown): void {
    const msg = err instanceof HttpErrorResponse ? (err.error as { message?: string } | null)?.message : null;
    this.error.set(msg ?? 'Nie udało się połączyć z serwerem.');
  }

  triggerNow(): void {
    const id = this.state()?.id;
    const run = this.run;
    if (!id) return;
    this.http.post<{ state: CalibrationState }>(`/api/cctv/calibration/${id}/trigger`, {}).subscribe({
      next: (r) => run === this.run && this.state.set(r.state),
      // 409: czujnik zdążył wyzwolić wcześniej — stan przyjdzie z odpytywania
      error: () => undefined,
    });
  }

  select(o: number): void {
    this.selected.set(o);
    this.full.set(null);
  }

  setStep(ms: number): void {
    this.step.set(ms);
    this.show(this.selected());
  }

  private clamp(center: number): number {
    const s = this.state();
    return clampCenter(center, this.step(), s?.fromMs ?? 0, s?.toMs ?? 0);
  }

  canShift(dir: number): boolean {
    return this.clamp(this.center() + dir * 5 * this.step()) !== this.center();
  }

  shift(dir: number): void {
    this.show(this.center() + dir * 5 * this.step());
  }

  /** Klatki wokół podanej chwili; zaznaczona zostaje, jeśli nadal ją widać. */
  private show(around: number): void {
    this.center.set(this.clamp(around));
    const list = this.offsets();
    if (!list.includes(this.selected())) this.selected.set(list.includes(around) ? around : (list[Math.floor(list.length / 2)] ?? 0));
    this.full.set(null);
    void this.loadFrames();
  }

  private async loadFrames(): Promise<void> {
    const id = this.state()?.id;
    const run = this.run;
    const want = this.offsets().filter((o) => !this.images()[o]);
    if (!id || !want.length) return;
    this.loading.set(true);
    try {
      const { frames } = await firstValueFrom(this.http.get<{ frames: CalibrationFrame[] }>(`/api/cctv/calibration/${id}/frames`, { params: { at: want.join(',') } }));
      if (run === this.run) this.images.update((m) => ({ ...m, ...Object.fromEntries(frames.map((f) => [f.offsetMs, f.image])) }));
    } catch (err) {
      if (run === this.run) this.fail(err);
    } finally {
      if (run === this.run) this.loading.set(false);
    }
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    this.dialog.answer(undefined);
  }
}
