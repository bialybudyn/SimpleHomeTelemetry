import type { EventBus } from '../events';
import type { DeviceRegistry } from '../registry';
import type { CctvService } from './service';
import { cameraSensorActive, isOpenSensor, sensorCameraWhen, type Device, type MotionSnapshotInfo } from '../../app/models/telemetry.models';
import type { SnapshotStore } from './snapshot-store';

export type { MotionSnapshotInfo };

/** Ruch zgłoszony częściej niż co tyle ms przez tę samą kamerę nie robi nowego zrzutu. */
const MIN_INTERVAL_MS = 5000;

type Snapshot = MotionSnapshotInfo & { jpeg: Buffer };

type Shot = { frame: Buffer; source: MotionSnapshotInfo['source']; at?: number } | { error: string };
type Capture = (cameraId: string) => ReturnType<CctvService['snapshot']>;
/** Klatka z wybranej chwili (ms epoki; także sprzed teraz albo przyszłej). */
export type CaptureAt = (cameraId: string, at: number) => Promise<Shot>;

/**
 * Klatka z kamery w chwili, gdy przypisany do niej czujnik wykrył ruch (pole motion_camera_id).
 * Trzymana tylko w pamięci serwera: ostatnia dla każdej kamery, znika po restarcie.
 */
export class MotionSnapshots {
  private readonly last = new Map<string, boolean>();
  private readonly shots = new Map<string, Snapshot>();
  private readonly pending = new Set<string>();
  private readonly lastStart = new Map<string, number>();
  private unsub: (() => void) | null = null;
  private seq = 0;
  /** Stan uzbrojenia (czujnik z kamerą „tylko gdy dom uzbrojony”). */
  isArmed: () => boolean = () => false;
  /** Każde udane zdjęcie (z chwili wykrycia albo po obrocie kamery) — np. wysyłka na Telegram. */
  onShot: ((s: { cameraId: string; sensorIeee: string; label: string; kind: 'motion' | 'automation'; jpeg: Buffer; at: number }) => void) | null = null;

  /** Zdjęcie w wybranym momencie (czujnik po kalibracji); ustawia kontekst. */
  captureAt: CaptureAt | null = null;

  constructor(
    private readonly events: EventBus,
    private readonly registry: DeviceRegistry,
    private readonly capture: Capture,
    private readonly now: () => number = Date.now,
    /** Rejestr zdjęć z 48 h (każdy zrzut trafia też tam). */
    private readonly store: SnapshotStore | null = null,
  ) {}

  start(): void {
    if (this.unsub) return;
    // Stan sprzed startu to punkt odniesienia, a nie nowy ruch
    for (const d of this.registry.all()) this.last.set(d.ieee_address, cameraSensorActive(d));
    this.unsub = this.events.subscribe((ev) => {
      if (ev['type'] === 'device_updated' && ev['device']) this.onDevice(ev['device'] as Device);
    });
  }

  stop(): void {
    this.unsub?.();
    this.unsub = null;
  }

  list(): MotionSnapshotInfo[] {
    return [...this.shots.values()].map(({ jpeg: _jpeg, ...info }) => info);
  }

  get(cameraId: string): Snapshot | undefined {
    return this.shots.get(cameraId);
  }

  /** Kamera usunięta — jej zrzut też. */
  forget(cameraId: string): void {
    this.shots.delete(cameraId);
  }

  private onDevice(d: Device): void {
    const motion = cameraSensorActive(d);
    const prev = this.last.get(d.ieee_address);
    this.last.set(d.ieee_address, motion);
    if (!motion || prev === true || !d.motion_camera_id) return;
    // Nowy czujnik bez historii: tylko gdy wiadomość jest świeża (a nie stan zapamiętany przez mostek)
    if (prev === undefined) {
      const seen = d.last_seen ? Date.parse(d.last_seen) : NaN;
      if (!Number.isFinite(seen) || this.now() - seen > 10_000) return;
    }
    if (!sensorCameraWhen(d, this.isArmed(), new Date(this.now()))) return;
    void this.take(d.motion_camera_id, d);
  }

  private async take(cameraId: string, d: Device): Promise<void> {
    const started = this.now();
    if (this.pending.has(cameraId)) return;
    if (started - (this.lastStart.get(cameraId) ?? 0) < MIN_INTERVAL_MS) return;
    const label = isOpenSensor(d) ? `${d.friendly_name}: otwarcie` : `${d.friendly_name}: ruch`;
    if (typeof d.motion_camera_offset_ms === 'number' && this.captureAt) {
      // Moment z kalibracji: jedno zdjęcie z tej chwili (czekanie nie blokuje innych zdjęć z kamery)
      this.lastStart.set(cameraId, started);
      const res = await this.captureAt(cameraId, started + d.motion_camera_offset_ms).catch((e: unknown): Shot => ({ error: e instanceof Error ? e.message : String(e) }));
      await this.shoot(cameraId, d.ieee_address, d.friendly_name, started, label, 'motion', async () => res);
      return;
    }
    await this.shoot(cameraId, d.ieee_address, d.friendly_name, started, label);
  }

  /**
   * Zrzut zamówiony przez automatyzację (np. po obrocie kamery w stronę drzwi): bez limitu 5 s —
   * zastępuje klatkę z chwili wykrycia, bo pokazuje to, co kamera widzi już po obrocie.
   * Zwraca opis wyniku do „ostatniego wyniku” automatyzacji.
   */
  async takeNow(cameraId: string, label: string, detectedAt: number, offsetMs?: number): Promise<string> {
    if (offsetMs !== undefined && this.captureAt) {
      const res = await this.captureAt(cameraId, detectedAt + offsetMs);
      return this.shoot(cameraId, '', label, detectedAt, label, 'automation', async () => res);
    }
    // trwa zrzut z chwili wykrycia — czekamy na niego, żeby nie nadpisał późniejszej klatki
    for (let i = 0; i < 40 && this.pending.has(cameraId); i++) await new Promise((r) => setTimeout(r, 250));
    return this.shoot(cameraId, '', label, detectedAt, label, 'automation');
  }

  private async shoot(cameraId: string, ieee: string, name: string, started: number, logLabel = name, kind: 'motion' | 'automation' = 'motion', capture: (id: string) => Promise<Shot> = this.capture): Promise<string> {
    this.pending.add(cameraId);
    this.lastStart.set(cameraId, this.now());
    try {
      const res = await capture(cameraId);
      if ('error' in res) {
        console.warn(`[CCTV] Zrzut (${name}) nieudany: ${res.error}`);
        return `zdjęcie nieudane: ${res.error}`;
      }
      const captured = res.at ?? this.now();
      const shot: Snapshot = {
        camera_id: cameraId,
        sensor_ieee: ieee,
        sensor_name: name,
        detected_at: new Date(started).toISOString(),
        captured_at: new Date(captured).toISOString(),
        delay_ms: captured - started,
        source: res.source,
        seq: ++this.seq,
        jpeg: res.frame,
      };
      this.shots.set(cameraId, shot);
      this.store?.add(cameraId, kind, logLabel, res.frame, captured);
      const { jpeg: _jpeg, ...info } = shot;
      this.events.broadcast({ type: 'motion_snapshot', snapshot: info });
      try {
        this.onShot?.({ cameraId, sensorIeee: ieee, label: logLabel, kind, jpeg: res.frame, at: captured });
      } catch (err) {
        console.warn('[CCTV] Obsługa zdjęcia z czujnika:', err);
      }
      return 'zdjęcie zrobione';
    } catch (err) {
      console.warn('[CCTV] Zrzut przy ruchu nieudany:', err);
      return 'zdjęcie nieudane';
    } finally {
      this.pending.delete(cameraId);
    }
  }
}
