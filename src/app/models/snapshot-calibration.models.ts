/** Kalibracja momentu zdjęcia: klatki sprzed i po wyzwoleniu, z których wybiera się tę właściwą. */

/** Ile klatek przed i po środku podglądu. */
export const CALIBRATION_SIDE_FRAMES = 5;
/** Odstępy między klatkami do wyboru (ms). */
export const CALIBRATION_STEPS_MS = [200, 500, 1000, 2000] as const;
/** Tyle obrazu wokół wyzwolenia zostaje do przeglądania (± ms); to też zakres momentu zdjęcia. */
export const CALIBRATION_RANGE_MS = 10_000;
/** Dłuższe opóźnienie akcji nie da się skalibrować (sesja czekałaby zbyt długo). */
export const CALIBRATION_MAX_DELAY_SEC = 120;

/** Co wyzwala kalibrację: czujniki (ruch / otwarcie) albo stan urządzenia, jak w automatyzacji. */
export type CalibrationWatch =
  | { kind: 'sensors'; deviceIds: string[] }
  | { kind: 'state'; deviceId: string; attribute: string; op: string; value?: unknown }
  /** Tylko przycisk „Wyzwól teraz” (np. harmonogram). */
  | { kind: 'manual' };

export interface CalibrationRequest {
  cameraId: string;
  watch: CalibrationWatch;
  /** Pozycja kamery obrotowej, na którą jedzie po wyzwoleniu. */
  preset?: string | null;
  /** Po zebraniu klatek kamera wraca do pozycji domowej. */
  returnHome?: boolean;
  /** Opóźnienie akcji: moment 0 to chwila wykonania akcji, a nie wyzwolenia. */
  delaySec?: number;
}

export type CalibrationPhase = 'waiting' | 'recording' | 'ready' | 'error';

export interface CalibrationState {
  id: string;
  cameraId: string;
  phase: CalibrationPhase;
  /** Ile obrazu wstecz już jest (ms) — poniżej zakresu klatki sprzed wyzwolenia będą niepełne. */
  bufferedMs: number;
  /** Co wyzwoliło (nazwa czujnika albo „ręcznie”). */
  by?: string;
  /** Chwila 0 (ISO). */
  at?: string;
  /** Zakres zebranego obrazu względem chwili 0 (ms). */
  fromMs?: number;
  toMs?: number;
  error?: string;
}

export interface CalibrationFrame {
  offsetMs: number;
  /** Miniatura (data:image/jpeg;base64,…). */
  image: string;
}

/** Środek podglądu tak, żeby wszystkie klatki mieściły się w zebranym zakresie (o ile się da). */
export function clampCenter(center: number, step: number, fromMs: number, toMs: number): number {
  const side = CALIBRATION_SIDE_FRAMES * step;
  const lo = Math.ceil((fromMs + side) / 100) * 100;
  const hi = Math.floor((toMs - side) / 100) * 100;
  if (lo > hi) return Math.round((fromMs + toMs) / 200) * 100;
  return Math.min(hi, Math.max(lo, Math.round(center / 100) * 100));
}

/** Przesunięcia klatek: 5 przed środkiem, środek i 5 po, tylko w zebranym zakresie. */
export function frameOffsets(center: number, step: number, fromMs: number, toMs: number): number[] {
  const out: number[] = [];
  for (let i = -CALIBRATION_SIDE_FRAMES; i <= CALIBRATION_SIDE_FRAMES; i++) {
    const t = center + i * step;
    if (t >= fromMs && t <= toMs) out.push(t);
  }
  return out;
}

/** Poprawne przesunięcie zdjęcia (ms, całe) albo null. */
export function validOffset(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= CALIBRATION_RANGE_MS ? Math.round(v) : null;
}

/** „0,5 s przed wyzwoleniem” / „w chwili wyzwolenia” / „2 s po wyzwoleniu”. */
export function offsetLabel(ms: number, short = false): string {
  const s = `${String(Math.abs(ms) / 1000).replace('.', ',')} s`;
  if (short) return ms === 0 ? '0 s' : `${ms < 0 ? '−' : '+'}${s}`;
  return ms === 0 ? 'w chwili wyzwolenia' : ms < 0 ? `${s} przed wyzwoleniem` : `${s} po wyzwoleniu`;
}
