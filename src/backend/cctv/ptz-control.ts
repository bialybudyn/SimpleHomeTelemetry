import { randomUUID } from 'node:crypto';
import type { Db } from '../db';
import type {
  PtzActionOp,
  PtzPosition,
  PtzRunning,
  PtzSavedPreset,
  PtzState,
  PtzTour,
  PtzTourStep,
} from '../../app/models/cctv-ptz.models';
import { PTZ_MANUAL_PAUSE_SEC } from '../../app/models/cctv-ptz.models';
import { CctvValidationError } from './errors';
import type { OnvifPtz, PtzRange } from './onvif';

/**
 * Sterowanie obrotem ponad samym ONVIF-em: zapamiętane pozycje, trasy (także w pętli) i polecenia
 * z automatyzacji.
 *
 * Kamera z ruchem absolutnym (np. Sonoff CAM-PT2) nie podaje swojej pozycji i nie zapisuje własnych
 * pozycji, więc serwer śledzi ją sam. Krzyżak przesuwa kamerę małymi krokami ruchu absolutnego, każdy
 * do znanego punktu, więc po puszczeniu przycisku wiadomo, gdzie kamera patrzy. Pozycje i trasy
 * są współrzędnymi zapisanymi w panelu. Kamera bez ruchu absolutnego dostaje ruch ciągły i własne
 * pozycje ONVIF.
 */

type Call = <T>(id: string, fn: (c: OnvifPtz) => Promise<T>) => Promise<T>;

interface Stored {
  presets: PtzSavedPreset[];
  tours: PtzTour[];
  /** Trasa działająca w chwili zapisu — po restarcie serwera rusza dalej. */
  running?: string | null;
  /** Ostatnia znana pozycja; po restarcie serwera nadal ważna, dopóki nikt nie ruszył kamery spoza panelu. */
  position?: PtzPosition | null;
  /** Pozycja domowa ustawiona w panelu; brak = środek zakresu (0, 0). */
  home?: PtzPosition | null;
}

export interface PtzTimings {
  /** Co ile ms krzyżak przesuwa kamerę o krok. */
  stepMs: number;
  /** Krok przy pełnej prędkości jako ułamek zakresu (Sonoff: ~6° obrotu na 400 ms, tyle nadąża silnik). */
  stepFraction: number;
  /** Bez potwierdzenia „wciąż trzymam” ruch staje po tym czasie (zgubione „puść przycisk”). */
  watchdogMs: number;
  /** Ile sekund zajmuje przejazd przez cały zakres (szacunek czasu dojazdu na pozycję trasy). */
  fullRangeSec: number;
  /** Doliczane do każdego dojazdu: rozpędzanie i hamowanie. */
  settleMs: number;
  /** Czas dojazdu, gdy nie da się go policzyć (pozycje zapisane w kamerze). */
  presetTravelMs: number;
  /** Przerwa przed ponowieniem kroku trasy, gdy kamera nie odpowiada. */
  retryMs: number;
  manualPauseMs: number;
}

export const DEFAULT_PTZ_TIMINGS: PtzTimings = {
  stepMs: 400,
  stepFraction: 0.018,
  watchdogMs: 2500,
  fullRangeSec: 20,
  settleMs: 1500,
  presetTravelMs: 8000,
  retryMs: 30_000,
  manualPauseMs: PTZ_MANUAL_PAUSE_SEC * 1000,
};

const MAX_PRESETS = 32;
const MAX_TOURS = 20;
const MAX_STEPS = 30;
const MAX_DWELL_SEC = 3600;

interface Stepper {
  vx: number;
  vy: number;
  timer: ReturnType<typeof setInterval>;
  watchdog: ReturnType<typeof setTimeout>;
  busy: boolean;
}

interface Runner {
  tourId: string;
  step: number;
  pausedUntil: number;
  /** Do tej chwili kamera jedzie między pozycjami trasy (obraz się rusza — to nie jest ruch do śledzenia). */
  travelUntil: number;
  wake: (() => void) | null;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const round2 = (v: number) => Math.round(v * 100) / 100;

export class PtzControl {
  /** Szacowana chwila dojazdu kamery na ostatnio zadaną pozycję (ms od epoki). */
  private readonly arriveAt = new Map<string, number>();
  private readonly t: PtzTimings;
  private readonly ranges = new Map<string, PtzRange | null>();
  private readonly cameraPresets = new Map<string, PtzSavedPreset[]>();
  private readonly steppers = new Map<string, Stepper>();
  private readonly watchdogs = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly runners = new Map<string, Runner>();
  private readonly sleeps = new Set<ReturnType<typeof setTimeout>>();
  /** Ostatnie ręczne sterowanie z panelu (krzyżak, pozycja, dom) — śledzenie ruchu wtedy czeka. */
  private readonly manualAt = new Map<string, number>();

  constructor(
    private readonly db: Db,
    private readonly call: Call,
    private readonly cameraName: (id: string) => string | null,
    timings: Partial<PtzTimings> = {},
  ) {
    this.t = { ...DEFAULT_PTZ_TIMINGS, ...timings };
  }

  // --- zapis ---

  private all(): Record<string, Stored> {
    const v = this.db.getSetting<Record<string, Stored>>('cctv_ptz', {});
    return v && typeof v === 'object' ? v : {};
  }

  private stored(id: string): Stored {
    const s = this.all()[id];
    return { presets: Array.isArray(s?.presets) ? s.presets : [], tours: Array.isArray(s?.tours) ? s.tours : [], running: s?.running ?? null, position: s?.position ?? null, home: s?.home ?? null };
  }

  private write(id: string, patch: Partial<Stored>): void {
    const all = this.all();
    all[id] = { ...this.stored(id), ...patch };
    this.db.setSetting('cctv_ptz', all);
  }

  private position(id: string): PtzPosition | null {
    return this.stored(id).position ?? null;
  }

  private setPosition(id: string, pos: PtzPosition | null): void {
    const cur = this.position(id);
    if (cur?.pan === pos?.pan && cur?.tilt === pos?.tilt) return;
    this.write(id, { position: pos });
  }

  /** Obraz obrócony o 180°: zapisane pozycje mają przeciwny znak w obu osiach (to samo miejsce dla silnika). */
  mirror(id: string, pan = true, tilt = true): void {
    const s = this.stored(id);
    const neg = (v: number | undefined, on: boolean) => (on && typeof v === 'number' ? -v : v);
    if (s.home) this.write(id, { home: { pan: neg(s.home.pan, pan)!, tilt: neg(s.home.tilt, tilt)! } });
    if (!s.presets.some((p) => typeof p.pan === 'number' || typeof p.tilt === 'number')) return;
    this.write(id, { presets: s.presets.map((p) => ({ ...p, pan: neg(p.pan, pan), tilt: neg(p.tilt, tilt) })) });
  }

  /** Kamera zmieniona albo usunięta: zapominamy, co o niej wiadomo (zakres, pozycja, ruch). */
  reset(id: string, removed = false): void {
    this.endStepping(id);
    const w = this.watchdogs.get(id);
    if (w) clearTimeout(w);
    this.watchdogs.delete(id);
    this.ranges.delete(id);
    this.cameraPresets.delete(id);
    if (removed) {
      this.stopTour(id, false);
      const all = this.all();
      delete all[id];
      this.db.setSetting('cctv_ptz', all);
    } else if (this.all()[id]) {
      this.write(id, { position: null });
    }
  }

  /**
   * Odczyt prawdziwej pozycji z kamery (np. API Sonoff). null = kamera jej nie podaje —
   * wtedy panel liczy pozycję sam z wysłanych poleceń.
   */
  positionSource: ((id: string) => Promise<PtzPosition | null>) | null = null;

  /** Pozycja z kamery, jeśli umie ją podać; zapisuje ją jako bieżącą. Nie rzuca. */
  private async readBack(id: string): Promise<void> {
    if (!this.positionSource || this.steppers.has(id)) return;
    try {
      const pos = await this.positionSource(id);
      if (pos) this.setPosition(id, pos);
    } catch {
      // kamera chwilowo nie odpowiada — zostaje pozycja policzona przez panel
    }
  }

  /** Zmiana granic ruchu w ustawieniach kamery: zakres zostanie odczytany od nowa. */
  forgetRange(id: string): void {
    this.ranges.delete(id);
  }

  // --- tryb pracy ---

  private async range(id: string): Promise<PtzRange | null> {
    if (this.ranges.has(id)) return this.ranges.get(id)!;
    const r = await this.call(id, (c) => c.absoluteRange());
    this.ranges.set(id, r);
    return r;
  }

  private async presetsOf(id: string, range: PtzRange | null): Promise<PtzSavedPreset[]> {
    if (range) return this.stored(id).presets;
    if (!this.cameraPresets.has(id)) {
      const list = await this.call(id, (c) => c.presets());
      this.cameraPresets.set(id, list.map((p) => ({ id: `cam:${p.token}`, name: p.name, token: p.token })));
    }
    return this.cameraPresets.get(id)!;
  }

  async state(id: string): Promise<PtzState> {
    const range = await this.range(id);
    if (range) await this.readBack(id);
    const s = this.stored(id);
    return {
      mode: range ? 'absolute' : 'continuous',
      position: range ? (s.position ?? null) : null,
      presets: await this.presetsOf(id, range),
      tours: s.tours,
      running: this.runningInfo(id),
      home: range ? (s.home ?? null) : null,
    };
  }

  private runningInfo(id: string): PtzRunning | null {
    const r = this.runners.get(id);
    if (!r) return null;
    const tour = this.stored(id).tours.find((x) => x.id === r.tourId);
    return { tourId: r.tourId, name: tour?.name ?? '', step: r.step, pausedUntil: r.pausedUntil > Date.now() ? new Date(r.pausedUntil).toISOString() : null };
  }

  // --- sterowanie ręczne ---

  /** Ręczne sterowanie z panelu wstrzymuje trasę; po chwili bez ruszania trasa jedzie dalej. */
  private manual(id: string): void {
    this.manualAt.set(id, Date.now());
    const r = this.runners.get(id);
    if (!r) return;
    r.pausedUntil = Date.now() + this.t.manualPauseMs;
    r.wake?.();
  }

  /** Ruch krzyżakiem: prędkości −1…1 (pan: + w prawo, tilt: + w górę). Panel ponawia co sekundę. */
  async move(id: string, pan: number, tilt: number, zoom = 0): Promise<void> {
    this.manual(id);
    const range = await this.range(id);
    const pos = this.position(id);
    if (range && pos && !zoom) {
      const cur = this.steppers.get(id);
      if (cur) {
        cur.vx = pan;
        cur.vy = tilt;
        this.armStepWatchdog(id, cur);
        return;
      }
      const st: Stepper = { vx: pan, vy: tilt, busy: false, timer: setInterval(() => void this.step(id).catch(() => undefined), this.t.stepMs), watchdog: setTimeout(() => undefined, 0) };
      this.steppers.set(id, st);
      this.armStepWatchdog(id, st);
      await this.step(id); // pierwszy krok od razu — błąd kamery wraca do panelu
      return;
    }
    // Pozycja nieznana albo kamera bez ruchu absolutnego: ruch ciągły (pozycja przestaje być znana)
    await this.call(id, (c) => c.move(pan, tilt, zoom));
    if (range) this.setPosition(id, null);
    const prev = this.watchdogs.get(id);
    if (prev) clearTimeout(prev);
    this.watchdogs.set(
      id,
      setTimeout(() => {
        this.watchdogs.delete(id);
        void this.call(id, (c) => c.stop()).catch(() => undefined);
      }, this.t.watchdogMs),
    );
  }

  private armStepWatchdog(id: string, st: Stepper): void {
    clearTimeout(st.watchdog);
    st.watchdog = setTimeout(() => this.endStepping(id), this.t.watchdogMs);
  }

  private async step(id: string): Promise<void> {
    const st = this.steppers.get(id);
    const range = this.ranges.get(id);
    const pos = this.position(id);
    if (!st || st.busy || !range || !pos) return;
    const k = this.t.stepFraction;
    const next = {
      pan: round2(clamp(pos.pan + st.vx * k * (range.panMax - range.panMin), range.panMin, range.panMax)),
      tilt: round2(clamp(pos.tilt + st.vy * k * (range.tiltMax - range.tiltMin), range.tiltMin, range.tiltMax)),
    };
    if (next.pan === pos.pan && next.tilt === pos.tilt) return; // na krańcu zakresu
    st.busy = true;
    try {
      await this.call(id, (c) => c.absoluteMove(next.pan, next.tilt));
      this.setPosition(id, next);
    } catch (err) {
      this.endStepping(id);
      this.setPosition(id, null); // nie wiadomo, czy krok doszedł
      throw err;
    } finally {
      st.busy = false;
    }
  }

  private endStepping(id: string): void {
    const st = this.steppers.get(id);
    if (!st) return;
    clearInterval(st.timer);
    clearTimeout(st.watchdog);
    this.steppers.delete(id);
  }

  /** Puszczony przycisk. Przy krokach nie wysyłamy Stop: kamera kończy ostatni krok i stoi tam, gdzie liczy serwer. */
  async stop(id: string): Promise<void> {
    if (this.steppers.has(id)) {
      this.endStepping(id);
      return;
    }
    const w = this.watchdogs.get(id);
    if (w) clearTimeout(w);
    this.watchdogs.delete(id);
    await this.call(id, (c) => c.stop());
  }

  async home(id: string, manual = true): Promise<void> {
    if (manual) this.manual(id);
    this.endStepping(id);
    const range = await this.range(id);
    if (range) await this.goAbsolute(id, range, this.homeOf(id));
    else await this.call(id, (c) => c.home());
  }

  /** Punkt domowy kamery z obrotem na współrzędne: ustawiony w panelu albo środek zakresu. */
  private homeOf(id: string): PtzPosition {
    return this.stored(id).home ?? { pan: 0, tilt: 0 };
  }

  /** „Ustaw tu pozycję domową”: bieżący kierunek (panel) albo SetHomePosition w kamerze. */
  async setHome(id: string): Promise<PtzState> {
    const range = await this.range(id);
    if (range) {
      const pos = this.position(id);
      if (!pos) throw new CctvValidationError('Panel nie zna bieżącej pozycji kamery. Kliknij środek krzyżaka (pozycja domowa) i ustaw widok krzyżakiem.');
      this.write(id, { home: { pan: pos.pan, tilt: pos.tilt } });
    } else {
      await this.call(id, (c) => c.setHome());
    }
    return this.state(id);
  }

  /** Pozycja domowa z powrotem na środek zakresu (tylko kamery sterowane przez panel). */
  async clearHome(id: string): Promise<PtzState> {
    this.write(id, { home: null });
    return this.state(id);
  }

  async gotoPreset(id: string, presetId: string, manual = true): Promise<void> {
    if (manual) this.manual(id);
    this.endStepping(id);
    await this.travelTo(id, presetId);
  }

  /** Jedzie na pozycję; zwraca szacowany czas dojazdu (ms). */
  private async travelTo(id: string, presetId: string): Promise<number> {
    const range = await this.range(id);
    const presets = await this.presetsOf(id, range);
    const p = presets.find((x) => x.id === presetId) ?? presets.find((x) => x.token === presetId);
    if (!p) throw new CctvValidationError('Nie ma takiej pozycji — mogła zostać usunięta.');
    if (range && p.pan !== undefined && p.tilt !== undefined) return this.goAbsolute(id, range, { pan: p.pan, tilt: p.tilt });
    if (!p.token) throw new CctvValidationError('Pozycja nie pasuje do tej kamery.');
    await this.call(id, (c) => c.gotoPreset(p.token!));
    this.arriveAt.set(id, Date.now() + this.t.presetTravelMs);
    return this.t.presetTravelMs;
  }

  /** Za ile ms kamera dojedzie tam, dokąd ją ostatnio wysłano (szacunek; 0 = już stoi). */
  arrivalIn(id: string): number {
    return Math.max(0, (this.arriveAt.get(id) ?? 0) - Date.now());
  }

  private async goAbsolute(id: string, range: PtzRange, target: PtzPosition, settle = true): Promise<number> {
    const to = { pan: round2(clamp(target.pan, range.panMin, range.panMax)), tilt: round2(clamp(target.tilt, range.tiltMin, range.tiltMax)) };
    const from = this.position(id);
    await this.call(id, (c) => c.absoluteMove(to.pan, to.tilt));
    this.setPosition(id, to);
    const full = this.t.fullRangeSec * 1000;
    const share = from
      ? Math.max(Math.abs(to.pan - from.pan) / (range.panMax - range.panMin), Math.abs(to.tilt - from.tilt) / (range.tiltMax - range.tiltMin))
      : 1;
    const ms = Math.round(share * full) + (settle ? this.t.settleMs : 0);
    this.arriveAt.set(id, Date.now() + ms);
    return ms;
  }

  // --- dla śledzenia ruchu ---

  /** Ile ms temu ktoś sterował kamerą ręcznie (Infinity = nigdy od startu serwera). */
  sinceManual(id: string): number {
    const t = this.manualAt.get(id);
    return t === undefined ? Infinity : Date.now() - t;
  }

  /** Kamera jest zajęta czymś innym: jedzie trasa albo trzymany jest krzyżak. */
  busy(id: string): boolean {
    return this.runners.has(id) || this.steppers.has(id);
  }

  /** Trzymany krzyżak (śledzenie wtedy czeka). */
  stepping(id: string): boolean {
    return this.steppers.has(id);
  }

  /** Działa trasa (także wstrzymana przez śledzenie). */
  tourRunning(id: string): boolean {
    return this.runners.has(id);
  }

  /** Trasa właśnie przejeżdża między pozycjami (nie wstrzymana). */
  tourTravelling(id: string, marginMs = 0): boolean {
    const r = this.runners.get(id);
    return !!r && r.pausedUntil <= Date.now() && r.travelUntil + marginMs > Date.now();
  }

  /**
   * Śledzenie ma pierwszeństwo przed trasą: trasa stoi, dopóki co chwilę przychodzi ruch, i rusza
   * dalej (od tej samej pozycji) po `ms` ciszy.
   */
  holdTour(id: string, ms: number): void {
    const r = this.runners.get(id);
    if (!r) return;
    r.pausedUntil = Math.max(r.pausedUntil, Date.now() + ms);
    r.travelUntil = 0;
  }

  /** Trasa wstrzymana przez śledzenie — do kiedy (0 = jedzie). */
  tourHeldUntil(id: string): number {
    const r = this.runners.get(id);
    return r && r.pausedUntil > Date.now() ? r.pausedUntil : 0;
  }

  /** Znana pozycja i zakres (null = kamera bez ruchu absolutnego albo pozycja nieznana). */
  async where(id: string): Promise<{ range: PtzRange; position: PtzPosition | null } | null> {
    const range = await this.range(id);
    if (range) await this.readBack(id);
    return range ? { range, position: this.position(id) } : null;
  }

  /**
   * Obrót na współrzędne bez wstrzymywania tras (śledzenie ruchu).
   * Zwraca sam szacowany czas obrotu (ms), bez zapasu — tracker sam sprawdza w obrazie, kiedy kamera stanęła.
   */
  async aim(id: string, target: PtzPosition): Promise<number> {
    const range = await this.range(id);
    if (!range) throw new CctvValidationError('Ta kamera nie obsługuje obrotu na współrzędne.');
    this.endStepping(id);
    return this.goAbsolute(id, range, target, false);
  }

  /** Powrót po śledzeniu: na zapisaną pozycję albo do domu. Zwraca czas dojazdu (ms). */
  async aimPreset(id: string, presetId: string | 'home'): Promise<number> {
    const range = await this.range(id);
    if (!range) throw new CctvValidationError('Ta kamera nie obsługuje obrotu na współrzędne.');
    if (presetId !== 'home') {
      const p = this.stored(id).presets.find((x) => x.id === presetId);
      if (p && p.pan !== undefined && p.tilt !== undefined) return this.aim(id, { pan: p.pan, tilt: p.tilt });
    }
    return this.aim(id, this.homeOf(id));
  }

  // --- pozycje ---

  async savePreset(id: string, name: string): Promise<PtzState> {
    const clean = name.trim().slice(0, 30);
    if (!clean) throw new CctvValidationError('Podaj nazwę pozycji.');
    this.manual(id);
    const range = await this.range(id);
    if (range) {
      const pos = this.position(id);
      if (!pos)
        throw new CctvValidationError(
          'Kamera nie podaje, gdzie patrzy. Kliknij środek krzyżaka (pozycja domowa), ustaw widok strzałkami i zapisz jeszcze raz.',
        );
      const presets = this.stored(id).presets;
      if (presets.length >= MAX_PRESETS) throw new CctvValidationError(`Najwyżej ${MAX_PRESETS} pozycji na kamerę.`);
      this.write(id, { presets: [...presets, { id: randomUUID(), name: clean, pan: pos.pan, tilt: pos.tilt }] });
    } else {
      await this.call(id, (c) => c.setPreset(clean));
      this.cameraPresets.delete(id);
    }
    return this.state(id);
  }

  async renamePreset(id: string, presetId: string, name: string): Promise<PtzState> {
    const clean = name.trim().slice(0, 30);
    if (!clean) throw new CctvValidationError('Podaj nazwę pozycji.');
    const presets = this.stored(id).presets;
    const p = presets.find((x) => x.id === presetId);
    if (!p) throw new CctvValidationError('Nazwę można zmienić tylko pozycji zapisanej w panelu.');
    this.write(id, { presets: presets.map((x) => (x.id === presetId ? { ...x, name: clean } : x)) });
    return this.state(id);
  }

  async removePreset(id: string, presetId: string): Promise<PtzState> {
    const range = await this.range(id);
    if (range) {
      const s = this.stored(id);
      // Kroki tras na tę pozycję znikają razem z nią
      const tours = s.tours.map((t) => ({ ...t, steps: t.steps.filter((st) => st.presetId !== presetId) }));
      this.write(id, { presets: s.presets.filter((p) => p.id !== presetId), tours });
    } else {
      const token = presetId.startsWith('cam:') ? presetId.slice(4) : presetId;
      await this.call(id, (c) => c.removePreset(token));
      this.cameraPresets.delete(id);
      const s = this.stored(id);
      this.write(id, { tours: s.tours.map((t) => ({ ...t, steps: t.steps.filter((st) => st.presetId !== presetId) })) });
    }
    return this.state(id);
  }

  // --- trasy ---

  async saveTour(id: string, input: unknown): Promise<PtzState> {
    const b = (input ?? {}) as Record<string, unknown>;
    const name = typeof b['name'] === 'string' ? b['name'].trim().slice(0, 40) : '';
    if (!name) throw new CctvValidationError('Podaj nazwę trasy.');
    const presets = await this.presetsOf(id, await this.range(id));
    const raw = Array.isArray(b['steps']) ? (b['steps'] as Record<string, unknown>[]) : [];
    if (raw.length === 0) throw new CctvValidationError('Dodaj do trasy co najmniej jedną pozycję.');
    if (raw.length > MAX_STEPS) throw new CctvValidationError(`Najwyżej ${MAX_STEPS} kroków w trasie.`);
    const steps: PtzTourStep[] = raw.map((st) => {
      const presetId = String(st?.['presetId'] ?? '');
      if (!presets.some((p) => p.id === presetId)) throw new CctvValidationError('Trasa wskazuje pozycję, której już nie ma.');
      const dwell = Number(st?.['dwellSec']);
      if (!Number.isFinite(dwell) || dwell < 1 || dwell > MAX_DWELL_SEC) throw new CctvValidationError(`Postój: od 1 do ${MAX_DWELL_SEC} s.`);
      return { presetId, dwellSec: Math.round(dwell) };
    });
    const loop = b['loop'] === true;
    const tours = this.stored(id).tours;
    const existing = typeof b['id'] === 'string' ? tours.find((t) => t.id === b['id']) : undefined;
    if (!existing && tours.length >= MAX_TOURS) throw new CctvValidationError(`Najwyżej ${MAX_TOURS} tras na kamerę.`);
    const tour: PtzTour = { id: existing?.id ?? randomUUID(), name, loop, steps };
    this.write(id, { tours: existing ? tours.map((t) => (t.id === tour.id ? tour : t)) : [...tours, tour] });
    // Zmieniona trasa, która akurat jedzie: następny krok liczony już z nowej listy
    const r = this.runners.get(id);
    if (r?.tourId === tour.id && r.step >= steps.length) r.step = 0;
    return this.state(id);
  }

  async removeTour(id: string, tourId: string): Promise<PtzState> {
    if (this.runners.get(id)?.tourId === tourId) this.stopTour(id);
    this.write(id, { tours: this.stored(id).tours.filter((t) => t.id !== tourId) });
    return this.state(id);
  }

  async startTour(id: string, tourId: string): Promise<PtzState> {
    const tour = this.stored(id).tours.find((t) => t.id === tourId);
    if (!tour) throw new CctvValidationError('Nie ma takiej trasy.');
    if (tour.steps.length === 0) throw new CctvValidationError('Trasa nie ma żadnej pozycji.');
    await this.range(id); // kamera odpowiada — inaczej błąd od razu, a nie w tle
    this.endStepping(id);
    this.launch(id, tourId, true);
    return this.state(id);
  }

  stopTour(id: string, persist = true): void {
    const r = this.runners.get(id);
    if (r) {
      this.runners.delete(id);
      r.wake?.();
    }
    if (persist && this.all()[id]?.running) this.write(id, { running: null });
  }

  private launch(id: string, tourId: string, persist: boolean): void {
    this.stopTour(id, false);
    const r: Runner = { tourId, step: 0, pausedUntil: 0, travelUntil: 0, wake: null };
    this.runners.set(id, r);
    if (persist) this.write(id, { running: tourId });
    void this.runTour(id, r);
  }

  /** Po starcie serwera: trasy, które jeździły przed restartem, ruszają od pierwszego kroku. */
  resumeTours(exists: (id: string) => boolean): void {
    for (const [id, s] of Object.entries(this.all())) {
      if (!s?.running) continue;
      if (!exists(id) || !s.tours?.some((t) => t.id === s.running)) {
        this.write(id, { running: null });
        continue;
      }
      this.launch(id, s.running, false);
    }
  }

  private sleep(r: Runner, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.sleeps.delete(timer);
        r.wake = null;
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      this.sleeps.add(timer);
      r.wake = done;
    });
  }

  private async runTour(id: string, r: Runner): Promise<void> {
    const alive = () => this.runners.get(id) === r;
    let failing = false;
    while (alive()) {
      while (alive() && r.pausedUntil > Date.now()) await this.sleep(r, r.pausedUntil - Date.now());
      if (!alive()) return;
      const tour = this.stored(id).tours.find((t) => t.id === r.tourId);
      if (!tour || tour.steps.length === 0) return this.finish(id, r);
      if (r.step >= tour.steps.length) {
        if (!tour.loop) return this.finish(id, r);
        r.step = 0;
      }
      const step = tour.steps[r.step];
      let travel: number;
      try {
        r.travelUntil = Date.now() + 30_000;
        travel = await this.travelTo(id, step.presetId);
        r.travelUntil = Date.now() + travel;
        if (failing) console.log(`[CCTV] ${this.cameraName(id) ?? id}: trasa „${tour.name}” znów jedzie`);
        failing = false;
      } catch (err) {
        if (!failing) console.warn(`[CCTV] ${this.cameraName(id) ?? id}: trasa „${tour.name}” — ${err instanceof Error ? err.message : err}; ponowię za ${this.t.retryMs / 1000} s`);
        failing = true;
        r.travelUntil = 0;
        await this.sleep(r, this.t.retryMs);
        continue;
      }
      await this.sleep(r, travel + step.dwellSec * 1000);
      if (!alive()) return;
      // Ktoś ruszył kamerę w trakcie postoju: po przerwie wracamy do tego samego kroku
      if (r.pausedUntil > Date.now()) continue;
      r.step++;
    }
  }

  private finish(id: string, r: Runner): void {
    if (this.runners.get(id) !== r) return;
    this.stopTour(id);
  }

  // --- automatyzacje / harmonogram ---

  async runAction(id: string, op: PtzActionOp, target?: string): Promise<string> {
    const name = this.cameraName(id);
    if (!name) throw new CctvValidationError('Kamera nie istnieje.');
    switch (op) {
      case 'tour': {
        const tour = this.stored(id).tours.find((t) => t.id === target);
        await this.startTour(id, target ?? '');
        return `${name}: trasa „${tour?.name}”`;
      }
      case 'stop_tour':
        this.stopTour(id);
        return `${name}: trasa zatrzymana`;
      case 'home':
        this.stopTour(id);
        await this.home(id, false);
        return `${name}: pozycja domowa`;
      case 'preset': {
        this.stopTour(id);
        await this.gotoPreset(id, target ?? '', false);
        const p = (await this.state(id)).presets.find((x) => x.id === target);
        return `${name}: pozycja „${p?.name ?? target}”`;
      }
      default:
        throw new CctvValidationError('Nieznane polecenie obrotu.');
    }
  }

  shutdown(): void {
    for (const id of [...this.steppers.keys()]) this.endStepping(id);
    for (const w of this.watchdogs.values()) clearTimeout(w);
    this.watchdogs.clear();
    for (const r of this.runners.values()) r.wake?.();
    this.runners.clear();
    for (const s of this.sleeps) clearTimeout(s);
    this.sleeps.clear();
  }
}
