import type { SnapshotStore } from './cctv/snapshot-store';
import { ALARM_PHOTO_BURST, type AlarmPhoto } from '../app/models/arm.models';

export type { AlarmPhoto };

type Capture = (cameraId: string) => Promise<{ frame: Buffer } | { error: string }>;

/** Zdarzenie daje serię tylu zdjęć z kamery (kamera obrotowa w tym czasie jedzie za ruchem). */
export const BURST_FRAMES = ALARM_PHOTO_BURST;
export const BURST_GAP_MS = 2500;
/** Najwięcej zdjęć z jednej kamery w oknie czasu (np. ruch bez końca, burza zdarzeń). */
export const MAX_PER_WINDOW = 30;
export const WINDOW_MS = 10 * 60_000;
/** Powiadomienie ze zdjęciem z jednej kamery najwyżej co tyle (pozostałe zdjęcia tylko w rejestrze i panelu). */
export const PUSH_EVERY_MS = 60_000;
/** Po tylu ms od zdarzenia sprawdzamy, czy kamera ruszyła na pozycję czujnika (obrót startuje z tego samego zdarzenia). */
export const SETTLE_CHECK_MS = 400;

export interface AlarmPhotosDeps {
  capture: Capture;
  /** Ile ms czekać przed pierwszym zdjęciem (kamera obrotowa jeszcze jedzie); sprawdzane po {@link SETTLE_CHECK_MS}. */
  settleMs?: (cameraId: string) => number;
  store: Pick<SnapshotStore, 'add'>;
  cameraName: (cameraId: string) => string;
  /** Powiadomienie ze zdjęciem (pierwsze z serii, potem najwyżej co minutę na kamerę). */
  notify: (photo: AlarmPhoto, jpeg: Buffer) => void;
  /** Zdjęcie na żywo do paneli. */
  broadcast: (photo: AlarmPhoto) => void;
}

interface CamState {
  remaining: number;
  running: boolean;
  label: string;
  critical: boolean;
  shots: number[];
  lastPush: number;
  lastPushCritical: boolean;
}

/**
 * Zdjęcia z kamer przy uzbrojonym domu: każde zdarzenie (czujnik alarmu albo wykrycie przez kamerę)
 * robi serię klatek z kamer, zapisuje je w rejestrze 48 h jako „alarm”, pokazuje w panelach
 * i wysyła powiadomienie z pierwszym zdjęciem.
 */
export class AlarmPhotos {
  private readonly cams = new Map<string, CamState>();

  constructor(
    private readonly deps: AlarmPhotosDeps,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((r) => {
        const t = setTimeout(r, ms);
        t.unref?.();
      }),
  ) {}

  /** Nowe zdarzenie: seria zdjęć z każdej kamery (trwająca seria się wydłuża). */
  event(cameraIds: string[], label: string, critical: boolean): void {
    for (const id of new Set(cameraIds)) {
      let st = this.cams.get(id);
      if (!st) {
        st = { remaining: 0, running: false, label, critical, shots: [], lastPush: -Infinity, lastPushCritical: false };
        this.cams.set(id, st);
      }
      st.label = label;
      st.critical = st.running ? st.critical || critical : critical;
      st.remaining = Math.max(st.remaining, BURST_FRAMES);
      if (!st.running) void this.run(id, st);
    }
  }

  /** Czy z kamery idzie teraz seria (dla testów). */
  busy(cameraId: string): boolean {
    return this.cams.get(cameraId)?.running === true;
  }

  private async run(id: string, st: CamState): Promise<void> {
    st.running = true;
    try {
      if (this.deps.settleMs) {
        await this.sleep(SETTLE_CHECK_MS);
        const wait = Math.min(15_000, this.deps.settleMs(id));
        if (wait > 0) await this.sleep(wait);
      }
      while (st.remaining > 0) {
        const now = this.now();
        st.shots = st.shots.filter((t) => now - t < WINDOW_MS);
        if (st.shots.length >= MAX_PER_WINDOW) {
          st.remaining = 0;
          break;
        }
        st.remaining--;
        st.shots.push(now);
        await this.shoot(id, st);
        if (st.remaining > 0) await this.sleep(BURST_GAP_MS);
      }
    } finally {
      st.running = false;
    }
  }

  private async shoot(id: string, st: CamState): Promise<void> {
    let res: Awaited<ReturnType<Capture>>;
    try {
      res = await this.deps.capture(id);
    } catch (err) {
      console.warn(`[ALARM] Zdjęcie z kamery nieudane: ${err instanceof Error ? err.message : err}`);
      return;
    }
    if ('error' in res) {
      console.warn(`[ALARM] Zdjęcie z kamery ${this.deps.cameraName(id)} nieudane: ${res.error}`);
      return;
    }
    const ts = this.now();
    const critical = st.critical;
    const label = `${critical ? 'ALARM' : 'Uzbrojony dom'} — ${st.label}`;
    const rowId = this.deps.store.add(id, 'alarm', label, res.frame, ts);
    if (rowId === null) return;
    const photo: AlarmPhoto = { id: rowId, camera_id: id, camera_name: this.deps.cameraName(id), label: st.label, ts: new Date(ts).toISOString(), critical };
    this.deps.broadcast(photo);
    // alarm po wcześniejszym „zwykłym” zdjęciu: powiadomienie krytyczne od razu
    if (ts - st.lastPush >= PUSH_EVERY_MS || (critical && !st.lastPushCritical)) {
      st.lastPush = ts;
      st.lastPushCritical = critical;
      this.deps.notify(photo, res.frame);
    }
  }
}
