import type { Notifier } from '../notifications';
import type { Device } from '../../app/models/telemetry.models';
import { OnvifPtz, targetFromRtsp, type OnvifEvent } from './onvif';
import { alarmSchedule, type CameraConfig, type CctvService } from './service';
import { scheduleActive } from './schedule';
import { DEFAULT_AUTOMATION_LOCATION, type AutomationLocation } from '../../app/models/automation.models';
import type { VendorDetection } from '../../app/models/cctv-vendor.models';
import type { VendorCamera } from './vendor-camera';

/**
 * Alarm „kamera wykryła osobę”. Wykrywa sama kamera (Sonoff CAM-PT2: zdarzenie ONVIF
 * tns1:RuleEngine/MyRuleDetector/PeopleDetect) — serwer tylko słucha jej zdarzeń przez
 * subskrypcję PullPoint i na przejściu „brak osoby → osoba” podnosi zwykły alarm panelu
 * (czerwony baner, dźwięk, e-mail/Telegram/push) i zapamiętuje klatkę z tej chwili.
 */

/** Tematy wykrycia osoby u różnych producentów (Sonoff/Reolink PeopleDetect, Tapo People, Hikvision Human…). */
export const PERSON_TOPIC = /people|person|human/i;
/** Ruch wykryty przez kamerę (ONVIF CellMotionDetector, MotionAlarm…). */
export const MOTION_TOPIC = /motion/i;

const SUBSCRIPTION_TTL_SEC = 120;
const RENEW_EVERY_MS = 60_000;
const PULL_WAIT_SEC = 10;
const RETRY_MS = 30_000;
const CONFIG_CHECK_MS = 30_000;
/** Kolejne wykrycia tej samej kamery częściej niż co tyle nie robią nowego zdjęcia. */
const SNAPSHOT_EVERY_MS = 30_000;

export const PERSON_ALARM_TYPE = 'person_detected';

/** Co wykryła kamera: osoba/ruch (ONVIF) albo zdarzenia z API producenta (linia, strefa, twarz, zasłonięcie). */
export type DetectKind = 'person' | VendorDetection;

/** Wykrycia, które podnoszą alarm „kamera wykryła osobę” (ruch i zasłonięcie tylko na oś czasu). */
export const ALARM_KINDS: DetectKind[] = ['person', 'line', 'zone', 'face'];

export const DETECT_LABELS: Record<DetectKind, string> = {
  person: 'Kamera wykryła osobę',
  motion: 'Kamera wykryła ruch',
  line: 'Przekroczenie linii',
  zone: 'Wtargnięcie w strefę',
  face: 'Kamera wykryła twarz',
  tamper: 'Kamera zasłonięta lub poruszona',
};

/** Urządzenie-pseudonim kamery w alarmach i powiadomieniach. */
export const cameraAlarmId = (cameraId: string) => `cctv:${cameraId}`;

export interface PersonSnapshot {
  camera_id: string;
  detected_at: string;
  jpeg: Buffer;
}

/** Czy chwila mieści się w godzinach czuwania (puste = całą dobę; obsługa przejścia przez północ). */
export function inAlarmHours(from: string | undefined, to: string | undefined, now: Date): boolean {
  if (!from || !to) return true;
  const min = (t: string) => {
    const [h, m] = t.split(':').map(Number);
    return h * 60 + m;
  };
  const cur = now.getHours() * 60 + now.getMinutes();
  const f = min(from);
  const t = min(to);
  return f <= t ? cur >= f && cur < t : cur >= f || cur < t;
}

type EventSource = Pick<OnvifPtz, 'subscribeEvents' | 'pullEvents' | 'renewEvents' | 'unsubscribeEvents'>;

export interface PersonAlarmOptions {
  /** Klient zdarzeń dla kamery (podmienialny w testach). */
  client?: (cam: CameraConfig) => EventSource | null;
  retryMs?: number;
  now?: () => Date;
  /** Każde wykrycie (osoba/ruch) — np. na oś czasu nagrań; działa też bez włączonego alarmu. */
  onDetect?: (cameraId: string, kind: DetectKind) => void;
  /** Klient API producenta (Hikvision/Hanwha) — zdarzenia z jego strumienia zamiast ONVIF. */
  vendorClient?: (cam: CameraConfig) => Pick<VendorCamera, 'events'> | null;
  /** Lokalizacja do harmonogramów według słońca. */
  location?: () => AutomationLocation;
  /** Nasłuch potrzebny także z innego powodu (np. trasa ze śledzeniem w kamerze). */
  alsoWanted?: (cam: CameraConfig) => boolean;
}

interface Runner {
  readonly key: string;
  stop(): void;
  run(): Promise<void>;
}

/** Nasłuch strumienia zdarzeń z API producenta; po zerwaniu łączy się ponownie. */
class VendorWatcher implements Runner {
  private ctl: AbortController | null = null;
  private stopped = false;
  private wake: (() => void) | null = null;

  constructor(
    readonly key: string,
    private readonly cam: CameraConfig,
    private readonly client: Pick<VendorCamera, 'events'>,
    private readonly onDetect: (cam: CameraConfig, kind: DetectKind) => void,
    private readonly retryMs: number,
  ) {}

  stop(): void {
    this.stopped = true;
    this.ctl?.abort();
    this.wake?.();
  }

  async run(): Promise<void> {
    let failing = false;
    while (!this.stopped) {
      this.ctl = new AbortController();
      const started = Date.now();
      try {
        if (failing) console.log(`[CCTV] ${this.cam.name}: łączę się znów ze zdarzeniami kamery`);
        else console.log(`[CCTV] ${this.cam.name}: odbieram zdarzenia kamery (API ${this.cam.vendor_api})`);
        await this.client.events(this.ctl.signal, (kind) => this.onDetect(this.cam, kind));
      } catch (err) {
        if (this.stopped) break;
        // Krótko działające połączenie, które padło = błąd; długie zerwanie po prostu odnawiamy
        if (!failing && Date.now() - started < 60_000)
          console.warn(`[CCTV] ${this.cam.name}: zdarzenia kamery niedostępne (${err instanceof Error ? err.message : err}); ponawiam co ${Math.round(this.retryMs / 1000)} s`);
        failing = Date.now() - started < 60_000;
      }
      if (this.stopped) break;
      await new Promise<void>((resolve) => {
        const t = setTimeout(done, failing ? this.retryMs : 1000);
        t.unref?.();
        const self = this;
        function done() {
          clearTimeout(t);
          self.wake = null;
          resolve();
        }
        this.wake = done;
      });
    }
  }
}

class Watcher implements Runner {
  stopped = false;
  private prev = new Map<string, boolean | null>();
  private wake: (() => void) | null = null;

  constructor(
    readonly key: string,
    private readonly cam: CameraConfig,
    private readonly client: EventSource,
    private readonly onDetect: (cam: CameraConfig, kind: DetectKind) => void,
    private readonly retryMs: number,
  ) {}

  stop(): void {
    this.stopped = true;
    this.wake?.();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      t.unref?.();
      const self = this;
      function done() {
        clearTimeout(t);
        self.wake = null;
        resolve();
      }
      this.wake = done;
    });
  }

  async run(): Promise<void> {
    let failing = false;
    while (!this.stopped) {
      let sub: string | null = null;
      try {
        sub = await this.client.subscribeEvents(SUBSCRIPTION_TTL_SEC);
        if (failing) console.log(`[CCTV] ${this.cam.name}: znów odbieram zdarzenia kamery`);
        else console.log(`[CCTV] ${this.cam.name}: czuwanie — wykrywanie osób przez kamerę`);
        failing = false;
        let renewed = Date.now();
        let baseline = true; // pierwsza paczka to stan bieżący, nie nowe wykrycie
        while (!this.stopped) {
          if (Date.now() - renewed >= RENEW_EVERY_MS) {
            await this.client.renewEvents(sub, SUBSCRIPTION_TTL_SEC);
            renewed = Date.now();
          }
          const events = await this.client.pullEvents(sub, PULL_WAIT_SEC);
          this.handle(events, baseline);
          baseline = false;
        }
      } catch (err) {
        if (this.stopped) break;
        if (!failing) console.warn(`[CCTV] ${this.cam.name}: zdarzenia kamery niedostępne (${err instanceof Error ? err.message : err}); ponawiam co ${Math.round(this.retryMs / 1000)} s`);
        failing = true;
      } finally {
        if (sub && this.stopped) await this.client.unsubscribeEvents(sub).catch(() => undefined);
      }
      if (!this.stopped) await this.sleep(this.retryMs);
    }
  }

  /** Wykrycie na przejściu w „jest” (stan w każdym temacie osobno). */
  handle(events: OnvifEvent[], baseline: boolean): void {
    for (const e of events) {
      const kind = PERSON_TOPIC.test(e.topic) ? 'person' : MOTION_TOPIC.test(e.topic) ? 'motion' : null;
      if (!kind || e.state === null) continue;
      const was = this.prev.get(e.topic);
      this.prev.set(e.topic, e.state);
      if (e.state && was !== true && !baseline) this.onDetect(this.cam, kind);
    }
  }
}

export class PersonAlarms {
  private readonly watchers = new Map<string, Runner>();
  private readonly snapshots = new Map<string, PersonSnapshot>();
  /** Każde zdjęcie z wykrycia osoby (do rejestru 48 h). */
  onSnapshot: ((cameraId: string, jpeg: Buffer) => void) | null = null;
  private readonly lastSnapshotAt = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly makeClient: (cam: CameraConfig) => EventSource | null;
  private readonly retryMs: number;
  private readonly now: () => Date;
  private readonly onDetect: (cameraId: string, kind: DetectKind) => void;
  private readonly vendorClient: (cam: CameraConfig) => Pick<VendorCamera, 'events'> | null;
  private readonly location: () => AutomationLocation;
  private readonly alsoWanted: (cam: CameraConfig) => boolean;

  constructor(
    private readonly cctv: Pick<CctvService, 'configsWithSecrets' | 'snapshot'> & Partial<Pick<CctvService, 'vendorClient'>>,
    private readonly notifier: Pick<Notifier, 'alarm'>,
    options: PersonAlarmOptions = {},
  ) {
    this.makeClient =
      options.client ??
      ((cam) => {
        const t = targetFromRtsp(cam.url, cam.onvif_port ?? 80);
        return t ? new OnvifPtz(t, 8000) : null;
      });
    this.retryMs = options.retryMs ?? RETRY_MS;
    this.now = options.now ?? (() => new Date());
    this.onDetect = options.onDetect ?? (() => undefined);
    this.vendorClient = options.vendorClient ?? ((cam) => this.cctv.vendorClient?.(cam) ?? null);
    this.location = options.location ?? (() => DEFAULT_AUTOMATION_LOCATION);
    this.alsoWanted = options.alsoWanted ?? (() => false);
  }

  /** Czuwa (alarm) albo nagrywa teraz według harmonogramów — tylko wtedy nasłuch ma sens. */
  private needed(c: CameraConfig, now: Date): boolean {
    if (!c.enabled) return false;
    const loc = this.location();
    // Poza harmonogramem działania kamera „śpi”: bez wykryć i alarmów
    if (!scheduleActive(c.active_schedule, now, loc)) return false;
    if (c.person_alarm && scheduleActive(alarmSchedule(c), now, loc)) return true;
    if (this.alsoWanted(c)) return true;
    return Boolean(c.record && c.record !== 'off' && scheduleActive(c.record_schedule, now, loc));
  }

  /** Ponowne sprawdzenie, które kamery słuchać (np. po uzbrojeniu domu) — tylko gdy nasłuch działa. */
  refresh(): void {
    if (this.timer) this.sync();
  }

  start(): void {
    this.sync();
    this.timer = setInterval(() => this.sync(), CONFIG_CHECK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const w of this.watchers.values()) w.stop();
    this.watchers.clear();
  }

  /** Uruchamia nasłuch dla kamer z alarmem albo nagrywaniem, zatrzymuje dla pozostałych (zmiana ustawień). */
  sync(): void {
    const wanted = new Map<string, CameraConfig>();
    const now = this.now();
    for (const c of this.cctv.configsWithSecrets()) if (this.needed(c, now)) wanted.set(c.id, c);
    for (const [id, w] of this.watchers) {
      const c = wanted.get(id);
      if (!c || w.key !== watchKey(c)) {
        w.stop();
        this.watchers.delete(id);
      }
    }
    for (const [id, c] of wanted) {
      if (this.watchers.has(id)) continue;
      const detect = (cam: CameraConfig, kind: DetectKind) => {
        this.onDetect(cam.id, kind);
        if (ALARM_KINDS.includes(kind)) this.onPerson(cam.id, kind);
      };
      // Kamera z API producenta: jego strumień zdarzeń (linia, strefa, twarz…) zamiast ONVIF
      const vendor = c.vendor_api ? this.vendorClient(c) : null;
      let w: Runner;
      if (vendor) w = new VendorWatcher(watchKey(c), c, vendor, detect, this.retryMs);
      else {
        const client = this.makeClient(c);
        if (!client) continue;
        w = new Watcher(watchKey(c), c, client, detect, this.retryMs);
      }
      this.watchers.set(id, w);
      void w.run();
    }
    for (const id of [...this.snapshots.keys()]) if (!this.cctv.configsWithSecrets().some((c) => c.id === id)) this.snapshots.delete(id);
  }

  snapshot(cameraId: string): PersonSnapshot | undefined {
    return this.snapshots.get(cameraId);
  }

  /** Wywoływane przy wykryciu (publiczne dla testów). */
  onPerson(cameraId: string, kind: DetectKind = 'person'): void {
    // Ustawienia czytane na nowo: godziny czuwania mogły się zmienić bez restartu nasłuchu
    const cam = this.cctv.configsWithSecrets().find((c) => c.id === cameraId);
    if (!cam?.person_alarm) return;
    const now = this.now();
    if (!scheduleActive(alarmSchedule(cam), now, this.location()) || !scheduleActive(cam.active_schedule, now, this.location())) return;
    const dev = { ieee_address: cameraAlarmId(cam.id), friendly_name: cam.name } as Device;
    this.notifier.alarm(dev, PERSON_ALARM_TYPE, `${DETECT_LABELS[kind]}.`);
    void this.capture(cam.id, now);
  }

  private async capture(cameraId: string, at: Date): Promise<void> {
    if (at.getTime() - (this.lastSnapshotAt.get(cameraId) ?? 0) < SNAPSHOT_EVERY_MS) return;
    this.lastSnapshotAt.set(cameraId, at.getTime());
    try {
      const res = await this.cctv.snapshot(cameraId);
      if ('frame' in res) {
        this.snapshots.set(cameraId, { camera_id: cameraId, detected_at: at.toISOString(), jpeg: res.frame });
        this.onSnapshot?.(cameraId, res.frame);
      }
      else console.warn(`[CCTV] Zdjęcie przy wykryciu osoby nieudane: ${res.error}`);
    } catch (err) {
      console.warn('[CCTV] Zdjęcie przy wykryciu osoby nieudane:', err);
    }
  }
}

function watchKey(c: CameraConfig): string {
  return `${c.url}|${c.onvif_port ?? 80}|${c.vendor_api ?? ''}`;
}
