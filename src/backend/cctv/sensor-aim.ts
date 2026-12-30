import type { EventBus } from '../events';
import type { DeviceRegistry } from '../registry';
import { cameraSensorActive, isOpenSensor, sensorCameraWhen, type Device } from '../../app/models/telemetry.models';

/** Ten sam czujnik częściej niż co tyle nie wysyła kamery ponownie (powrót jest wtedy tylko przesuwany). */
const REPEAT_MS = 5000;
/** Ktoś sterował kamerą ręcznie w ciągu tylu ms — czujnik jej nie obraca. */
export const MANUAL_PAUSE_MS = 60_000;

export interface SensorAimDeps {
  /** Wysyła kamerę obrotową na zapisaną pozycję. */
  goto: (cameraId: string, presetId: string) => Promise<string>;
  /** Powrót do pozycji domowej. */
  home: (cameraId: string) => Promise<unknown>;
  armed: () => boolean;
  /** Ile ms temu ktoś ręcznie sterował kamerą. */
  sinceManual: (cameraId: string) => number;
  /** Zdjęcie po dojechaniu (okienko na Pulpicie i rejestr). */
  snapshot?: (cameraId: string, label: string) => Promise<unknown>;
}

/**
 * Pozycja kamery przypisana do czujnika: ruch / otwarcie obraca kamerę (pole motion_camera_id)
 * na pozycję motion_camera_preset — zawsze albo tylko przy uzbrojonym domu — i robi zdjęcie po dojechaniu.
 * Opcjonalnie po motion_camera_return_sec bez kolejnego wyzwolenia kamera wraca do pozycji domowej.
 */
export class SensorAim {
  private readonly last = new Map<string, boolean>();
  private readonly lastAim = new Map<string, number>();
  private readonly returns = new Map<string, ReturnType<typeof setTimeout>>();
  private unsub: (() => void) | null = null;

  constructor(
    private readonly events: EventBus,
    private readonly registry: Pick<DeviceRegistry, 'all'>,
    private readonly deps: SensorAimDeps,
    private readonly now: () => number = Date.now,
  ) {}

  start(): void {
    if (this.unsub) return;
    for (const d of this.registry.all()) this.last.set(d.ieee_address, cameraSensorActive(d));
    this.unsub = this.events.subscribe((ev) => {
      if (ev['type'] === 'device_updated' && ev['device']) this.onDevice(ev['device'] as Device);
    });
  }

  stop(): void {
    this.unsub?.();
    this.unsub = null;
    for (const t of this.returns.values()) clearTimeout(t);
    this.returns.clear();
  }

  private onDevice(d: Device): void {
    const active = cameraSensorActive(d);
    const prev = this.last.get(d.ieee_address);
    this.last.set(d.ieee_address, active);
    if (!active || prev === true) return;
    if (prev === undefined) {
      const seen = d.last_seen ? Date.parse(d.last_seen) : NaN;
      if (!Number.isFinite(seen) || this.now() - seen > 10_000) return;
    }
    const cam = d.motion_camera_id;
    const preset = d.motion_camera_preset;
    if (!cam || !preset) return;
    // zawsze / tylko przy uzbrojonym domu / w godzinach (np. 21:00–06:00, przez północ)
    if (!sensorCameraWhen(d, this.deps.armed(), new Date(this.now()))) return;
    if (this.deps.sinceManual(cam) < MANUAL_PAUSE_MS) return;
    this.scheduleReturn(cam, d.motion_camera_return_sec ?? 0);
    const key = `${d.ieee_address}|${cam}`;
    const t = this.now();
    if (t - (this.lastAim.get(key) ?? -Infinity) < REPEAT_MS) return;
    this.lastAim.set(key, t);
    const label = `${d.friendly_name}: ${isOpenSensor(d) ? 'otwarcie' : 'ruch'} (po obrocie)`;
    void this.deps
      .goto(cam, preset)
      .then((res) => {
        console.log(`[CCTV] ${d.friendly_name} → ${res}`);
        // moment wybrany w kalibracji: jedyne zdjęcie robi MotionSnapshots, liczone od wyzwolenia
        if (typeof d.motion_camera_offset_ms === 'number') return undefined;
        return this.deps.snapshot?.(cam, label);
      })
      .catch((err: unknown) => console.warn(`[CCTV] Obrót kamery po czujniku ${d.friendly_name} nieudany: ${err instanceof Error ? err.message : err}`));
  }

  /** Powrót do pozycji domowej po `sec` s od ostatniego wyzwolenia (0 = kamera zostaje). */
  private scheduleReturn(cameraId: string, sec: number): void {
    const old = this.returns.get(cameraId);
    if (old) clearTimeout(old);
    this.returns.delete(cameraId);
    if (!(sec > 0)) return;
    const timer = setTimeout(() => {
      this.returns.delete(cameraId);
      if (this.deps.sinceManual(cameraId) < MANUAL_PAUSE_MS) return;
      void Promise.resolve(this.deps.home(cameraId)).catch(() => undefined);
    }, Math.min(sec, 3600) * 1000);
    timer.unref?.();
    this.returns.set(cameraId, timer);
  }
}
