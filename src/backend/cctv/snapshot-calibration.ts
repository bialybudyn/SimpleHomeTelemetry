import { randomUUID } from 'node:crypto';
import type { EventBus } from '../events';
import type { FrameBuffers } from './frame-buffer';
import { nearestFrame, type TsClip } from './ts-ring';
import { compareOp } from '../rules/engine';
import { cameraSensorActive, isOpenSensor, type Device } from '../../app/models/telemetry.models';
import type { AutomationOp } from '../../app/models/automation.models';
import {
  CALIBRATION_MAX_DELAY_SEC,
  CALIBRATION_RANGE_MS,
  type CalibrationFrame,
  type CalibrationRequest,
  type CalibrationState,
  type CalibrationWatch,
} from '../../app/models/snapshot-calibration.models';

/** Bez zapytań z przeglądarki przez tyle ms sesja znika (zamknięta karta). */
const IDLE_MS = 90_000;
/** Zebrane klatki czekają na wybór najwyżej tyle. */
const MAX_AGE_MS = 20 * 60_000;
const MAX_SESSIONS = 2;
const THUMB_WIDTH = 640;

export class CalibrationError extends Error {}

interface Session {
  id: string;
  req: CalibrationRequest;
  phase: CalibrationState['phase'];
  created: number;
  touched: number;
  by?: string;
  zero?: number;
  clip?: TsClip;
  error?: string;
  /** Poprzedni stan obserwowanych czujników (wyzwala tylko zmiana). */
  last: Map<string, boolean>;
  thumbs: Map<number, string>;
}

export interface CalibrationDeps {
  buffers: Pick<FrameBuffers, 'lease' | 'release' | 'span' | 'clip' | 'decode'>;
  device: (id: string) => Device | undefined;
  /** Dlaczego kamera jest niedostępna (null = działa). */
  offReason: (cameraId: string) => string | null;
  goto: (cameraId: string, presetId: string) => Promise<unknown>;
  home: (cameraId: string) => Promise<unknown>;
}

/**
 * Kalibracja momentu zdjęcia: serwer trzyma w pamięci ostatnie sekundy obrazu kamery, czeka na
 * prawdziwe wyzwolenie (czujnik ruchu, otwarcie) i oddaje klatki sprzed niego i po nim.
 */
export class SnapshotCalibration {
  private readonly sessions = new Map<string, Session>();
  private unsub: (() => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly events: EventBus,
    private readonly deps: CalibrationDeps,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms).unref?.()),
  ) {}

  start(): void {
    this.unsub ??= this.events.subscribe((ev) => {
      if (this.sessions.size && ev['type'] === 'device_updated' && ev['device']) this.onDevice(ev['device'] as Device);
    });
    this.timer ??= setInterval(() => this.sweep(), 15_000);
    this.timer.unref?.();
  }

  stop(): void {
    this.unsub?.();
    this.unsub = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const id of [...this.sessions.keys()]) this.close(id);
  }

  open(body: unknown): CalibrationState {
    const req = parseRequest(body);
    const off = this.deps.offReason(req.cameraId);
    if (off) throw new CalibrationError(off);
    this.sweep();
    // nowa kalibracja tej samej kamery zastępuje poprzednią; nadmiar — najstarsza odpada
    for (const s of [...this.sessions.values()]) if (s.req.cameraId === req.cameraId) this.close(s.id);
    while (this.sessions.size >= MAX_SESSIONS) this.close([...this.sessions.keys()][0]);
    const now = this.now();
    const s: Session = { id: randomUUID(), req, phase: 'waiting', created: now, touched: now, last: new Map(), thumbs: new Map() };
    for (const id of watchedIds(req.watch)) {
      const d = this.deps.device(id);
      if (d) s.last.set(id, watchActive(req.watch, d));
    }
    this.sessions.set(s.id, s);
    this.deps.buffers.lease(req.cameraId, IDLE_MS, 'calibration');
    return this.state(s.id)!;
  }

  /** Stan sesji; zapytanie przedłuża jej życie. */
  state(id: string): CalibrationState | null {
    const s = this.sessions.get(id);
    if (!s) return null;
    s.touched = this.now();
    if (s.phase === 'waiting') this.deps.buffers.lease(s.req.cameraId, IDLE_MS, 'calibration');
    const span = this.deps.buffers.span(s.req.cameraId);
    return {
      id: s.id,
      cameraId: s.req.cameraId,
      phase: s.phase,
      bufferedMs: span ? Math.max(0, Math.round(span.to - span.from)) : 0,
      ...(s.by ? { by: s.by } : {}),
      ...(s.zero ? { at: new Date(s.zero).toISOString() } : {}),
      ...(s.clip && s.zero
        ? {
            fromMs: Math.max(-CALIBRATION_RANGE_MS, Math.ceil(s.clip.frames[0].at - s.zero)),
            toMs: Math.min(CALIBRATION_RANGE_MS, Math.floor(s.clip.frames.at(-1)!.at - s.zero)),
          }
        : {}),
      ...(s.error ? { error: s.error } : {}),
    };
  }

  /** „Wyzwól teraz” z okna kalibracji. */
  trigger(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s || s.phase !== 'waiting') return false;
    void this.run(s, 'ręcznie');
    return true;
  }

  close(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    if (s.phase !== 'ready') this.deps.buffers.release(s.req.cameraId, 'calibration');
  }

  private sweep(): void {
    const now = this.now();
    for (const s of [...this.sessions.values()]) if (now - s.touched > IDLE_MS + CALIBRATION_MAX_DELAY_SEC * 1000 || now - s.created > MAX_AGE_MS) this.close(s.id);
  }

  private onDevice(d: Device): void {
    for (const s of this.sessions.values()) {
      if (s.phase !== 'waiting' || !watchedIds(s.req.watch).includes(d.ieee_address)) continue;
      const active = watchActive(s.req.watch, d);
      const was = s.last.get(d.ieee_address);
      s.last.set(d.ieee_address, active);
      if (!active || was !== false) continue;
      const what = s.req.watch.kind === 'sensors' ? (isOpenSensor(d) ? ': otwarcie' : ': ruch') : '';
      void this.run(s, `${d.friendly_name}${what}`);
    }
  }

  private async run(s: Session, by: string): Promise<void> {
    const cam = s.req.cameraId;
    const delay = (s.req.delaySec ?? 0) * 1000;
    s.phase = 'recording';
    s.by = by;
    s.zero = this.now() + delay;
    this.deps.buffers.lease(cam, delay + CALIBRATION_RANGE_MS + 15_000, 'calibration');
    try {
      if (delay) await this.sleep(delay);
      if (s.req.preset) {
        // Automatyzacja mogła już wysłać kamerę w to samo miejsce — powtórzone polecenie nic nie zmienia
        void this.deps.goto(cam, s.req.preset).catch((e: unknown) => console.warn(`[CCTV] Kalibracja: obrót nieudany: ${e instanceof Error ? e.message : e}`));
      }
      const end = s.zero + CALIBRATION_RANGE_MS;
      const giveUp = end + 5000;
      while (this.now() < giveUp && (this.deps.buffers.span(cam)?.to ?? 0) < end) await this.sleep(200);
      if (!this.sessions.has(s.id)) return;
      const clip = this.deps.buffers.clip(cam, s.zero - CALIBRATION_RANGE_MS, end);
      if (!clip?.frames.some((f) => Math.abs(f.at - s.zero!) <= CALIBRATION_RANGE_MS)) throw new Error('Kamera nie przysłała obrazu. Spróbuj jeszcze raz.');
      s.clip = clip;
      s.phase = 'ready';
    } catch (err) {
      s.error = err instanceof Error ? err.message : String(err);
      s.phase = 'error';
    } finally {
      this.deps.buffers.release(cam, 'calibration');
      if (s.req.preset && s.req.returnHome) void this.deps.home(cam).catch(() => undefined);
    }
  }

  /** Miniatury klatek o podanych przesunięciach względem chwili 0. */
  async frames(id: string, offsets: number[]): Promise<CalibrationFrame[] | null> {
    const s = this.sessions.get(id);
    if (!s?.clip || !s.zero) return null;
    s.touched = this.now();
    const clip = s.clip;
    const want = offsets.map((o) => ({ o, f: nearestFrame(clip.frames, s.zero! + o)! }));
    const missing = [...new Set(want.map((w) => w.f.pts))].filter((p) => !s.thumbs.has(p));
    if (missing.length) {
      const got = await this.deps.buffers.decode(clip, missing, THUMB_WIDTH, 5);
      for (const [p, jpeg] of got) s.thumbs.set(p, `data:image/jpeg;base64,${jpeg.toString('base64')}`);
    }
    return want.flatMap((w) => {
      const image = s.thumbs.get(w.f.pts);
      return image ? [{ offsetMs: w.o, image }] : [];
    });
  }

  /** Jedna klatka w pełnej rozdzielczości. */
  async full(id: string, offset: number): Promise<Buffer | null> {
    const s = this.sessions.get(id);
    if (!s?.clip || !s.zero) return null;
    s.touched = this.now();
    const f = nearestFrame(s.clip.frames, s.zero + offset);
    return f ? ((await this.deps.buffers.decode(s.clip, [f.pts], null, 3)).get(f.pts) ?? null) : null;
  }
}

function watchedIds(w: CalibrationWatch): string[] {
  return w.kind === 'sensors' ? w.deviceIds : w.kind === 'state' ? [w.deviceId] : [];
}

function watchActive(w: CalibrationWatch, d: Device): boolean {
  if (w.kind === 'sensors') return cameraSensorActive(d);
  if (w.kind === 'state') return compareOp((d as unknown as Record<string, unknown>)[w.attribute], w.op as AutomationOp, w.value);
  return false;
}

const OPS = ['==', '!=', '>', '<', '>=', '<='];

export function parseRequest(body: unknown): CalibrationRequest {
  const b = (body ?? {}) as Record<string, unknown>;
  const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 100;
  if (!str(b['cameraId'])) throw new CalibrationError('Wybierz kamerę.');
  const w = (b['watch'] ?? {}) as Record<string, unknown>;
  let watch: CalibrationWatch;
  if (w['kind'] === 'sensors' && Array.isArray(w['deviceIds'])) watch = { kind: 'sensors', deviceIds: w['deviceIds'].filter(str).slice(0, 50) };
  else if (w['kind'] === 'state' && str(w['deviceId']) && str(w['attribute']) && OPS.includes(String(w['op'])))
    watch = { kind: 'state', deviceId: w['deviceId'], attribute: w['attribute'], op: String(w['op']), value: w['value'] };
  else watch = { kind: 'manual' };
  const delay = Number(b['delaySec'] ?? 0);
  if (!Number.isFinite(delay) || delay < 0 || delay > CALIBRATION_MAX_DELAY_SEC) {
    throw new CalibrationError(`Kalibracja działa przy opóźnieniu akcji do ${CALIBRATION_MAX_DELAY_SEC} s.`);
  }
  return {
    cameraId: b['cameraId'],
    watch,
    delaySec: delay,
    ...(str(b['preset']) ? { preset: b['preset'] } : {}),
    returnHome: b['returnHome'] === true,
  };
}
