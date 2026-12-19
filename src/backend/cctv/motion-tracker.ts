import { spawn, type ChildProcess } from 'node:child_process';
import type { CameraConfig, CctvService } from './service';
import { maskUrl } from './service';
import { MotionDetector, frameChange, type MotionBlob } from './motion-detect';

/**
 * Śledzenie ruchu kamerą obrotową (np. Sonoff CAM-PT2). Osobny, lekki ffmpeg zmniejsza obraz do
 * 160×90 w odcieniach szarości (kilka klatek na sekundę); detektor szuka ruchu, a panel obraca kamerę
 * tak, żeby ruch był na środku kadru. Pętla zamknięta: po obrocie i uspokojeniu obrazu sprawdza
 * jeszcze raz i poprawia — dokładny kąt widzenia kamery nie jest potrzebny.
 *
 * Nie rusza kamery, gdy ktoś trzyma krzyżak albo niedawno sterował ręcznie.
 * Śledzenie ma pierwszeństwo przed trasą: ruch zauważony na postoju trasy wstrzymuje ją, kamera
 * śledzi, a po chwili bez ruchu trasa jedzie dalej od tej samej pozycji. Bez trasy kamera po chwili
 * bez ruchu wraca do domu albo na wybraną pozycję.
 */

export interface TrackerOptions {
  width: number;
  height: number;
  fps: number;
  /** Przybliżony kąt widzenia kamery (°). */
  hfov: number;
  vfov: number;
  /** Ułamek wyliczonego obrotu (mniej niż 1: bez przestrzelenia, poprawka w następnym kroku). */
  gain: number;
  /** Środek kadru, w którym ruch nie wymaga obrotu (ułamek połowy kadru). */
  deadX: number;
  deadY: number;
  /** Mniejsze obroty pomijamy (°). */
  minStepDeg: number;
  /**
   * Po obrocie obraz jest ignorowany przez settleMs + travelShare × szacowany czas obrotu.
   * Zmierzone na Sonoff CAM-PT2: obraz spóźnia się o ~0,6 s, obrót ~18°/s. Resztę załatwia
   * sprawdzanie, czy obraz już stoi (stillFrames).
   */
  settleMs: number;
  travelShare: number;
  /** Klatki nauki tła po każdym obrocie. */
  warmupFrames: number;
  /** Podczas śledzenia (krótko po obrocie) wystarczy mniej klatek potwierdzenia. */
  followConfirmFrames: number;
  followWindowMs: number;
  /**
   * Potem czekamy, aż obraz naprawdę stanie: tyle kolejnych klatek z małą zmianą względem poprzedniej.
   * Strumień RTSP spóźnia się o 1–3 s — bez tego tracker brał własny obrót kamery za ruch i uciekał.
   */
  stillFrames: number;
  /** „Mała zmiana” = taka część kadru. */
  stillShare: number;
  /** Najdłużej tyle czekamy na uspokojenie obrazu. */
  stillTimeoutMs: number;
  /** Ruch musi być widoczny w tylu kolejnych klatkach (odsiewa pojedyncze zakłócenia). */
  confirmFrames: number;
  /** Ręczne sterowanie wstrzymuje śledzenie na tyle ms. */
  manualPauseMs: number;
  restartMs: number;
  syncMs: number;
  spawn: (args: string[]) => ChildProcess;
}

export const DEFAULT_TRACKER: TrackerOptions = {
  width: 160,
  height: 90,
  fps: 6,
  hfov: 94,
  vfov: 45,
  gain: 0.85,
  deadX: 0.25,
  deadY: 0.2,
  minStepDeg: 3,
  settleMs: 700,
  travelShare: 0.8,
  warmupFrames: 2,
  followConfirmFrames: 2,
  followWindowMs: 10_000,
  stillFrames: 2,
  stillShare: 0.35,
  stillTimeoutMs: 10_000,
  confirmFrames: 3,
  manualPauseMs: 120_000,
  restartMs: 15_000,
  syncMs: 30_000,
  spawn: (args) => spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] }),
};

export const DEFAULT_RETURN_SEC = 60;
/** Domyślnie po tylu sekundach bez ruchu trasa jedzie dalej. */
export const DEFAULT_TOUR_RESUME_SEC = 30;

export interface TrackingStatus {
  active: boolean;
  /** Ostatni wykryty ruch (ISO). */
  lastMotionAt: string | null;
  /** Ostatni obrót za ruchem (ISO). */
  lastAimAt: string | null;
  /** Dlaczego teraz nie śledzi (np. trasa, sterowanie ręczne) — null = czuwa. */
  paused: string | null;
}

interface Watch {
  key: string;
  proc: ChildProcess | null;
  buf: Buffer;
  detector: MotionDetector;
  blindUntil: number;
  moving: boolean;
  streak: number;
  lastMotionAt: number;
  lastAimAt: number;
  away: boolean;
  paused: string | null;
  restart: ReturnType<typeof setTimeout> | null;
  stopped: boolean;
  /** Poprzednia klatka (do sprawdzania, czy obraz stoi). */
  prev: Uint8Array | null;
  /** Po obrocie: czekamy, aż obraz się uspokoi. */
  settling: boolean;
  settleDeadline: number;
  still: number;
  errorLogged: boolean;
}

export function trackerArgs(url: string, o: Pick<TrackerOptions, 'width' | 'height' | 'fps'>): string[] {
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    ...(url.toLowerCase().startsWith('rtsp://') ? ['-rtsp_transport', 'tcp'] : []),
    '-timeout', '10000000',
    '-i', url,
    '-an', '-sn', '-dn',
    '-vf', `fps=${o.fps},scale=${o.width}:${o.height}`,
    '-pix_fmt', 'gray',
    '-f', 'rawvideo',
    'pipe:1',
  ];
}

/** Docelowa pozycja tak, by ruch był na środku kadru; null = ruch już blisko środka albo obrót za mały. */
export function aimTarget(
  blob: MotionBlob,
  pos: { pan: number; tilt: number },
  o: Pick<TrackerOptions, 'hfov' | 'vfov' | 'gain' | 'deadX' | 'deadY' | 'minStepDeg'>,
): { pan: number; tilt: number } | null {
  const dx = Math.abs(blob.x) > o.deadX ? blob.x * (o.hfov / 2) * o.gain : 0;
  const dy = Math.abs(blob.y) > o.deadY ? blob.y * (o.vfov / 2) * o.gain : 0;
  if (Math.abs(dx) < o.minStepDeg && Math.abs(dy) < o.minStepDeg) return null;
  return { pan: pos.pan + (Math.abs(dx) >= o.minStepDeg ? dx : 0), tilt: pos.tilt + (Math.abs(dy) >= o.minStepDeg ? dy : 0) };
}

export class MotionTracker {
  private readonly o: TrackerOptions;
  private readonly watches = new Map<string, Watch>();
  /** Potwierdzony ruch w kadrze (np. zdjęcia przy uzbrojonym domu). */
  onMotion: ((cameraId: string) => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly cctv: CctvService,
    options: Partial<TrackerOptions> = {},
  ) {
    this.o = { ...DEFAULT_TRACKER, ...options };
  }

  start(): void {
    this.sync();
    this.timer = setInterval(() => this.sync(), this.o.syncMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const id of [...this.watches.keys()]) this.unwatch(id);
  }

  status(id: string): TrackingStatus {
    const w = this.watches.get(id);
    const iso = (t: number) => (t ? new Date(t).toISOString() : null);
    return { active: !!w, lastMotionAt: iso(w?.lastMotionAt ?? 0), lastAimAt: iso(w?.lastAimAt ?? 0), paused: w?.paused ?? null };
  }

  /** Włącza/wyłącza obserwację według konfiguracji kamer (po zmianie ustawień i co 30 s). */
  sync(): void {
    const cams = this.cctv.configsWithSecrets().filter((c) => c.enabled && c.ptz && c.track_motion && this.cctv.isActive(c));
    const wanted = new Map(cams.map((c) => [c.id, c]));
    for (const id of [...this.watches.keys()]) {
      const cam = wanted.get(id);
      if (!cam || this.keyOf(cam) !== this.watches.get(id)!.key) this.unwatch(id);
    }
    for (const cam of cams) if (!this.watches.has(cam.id)) this.watch(cam);
  }

  private keyOf(c: CameraConfig): string {
    return `${c.url}|${c.track_sensitivity ?? 'medium'}`;
  }

  private watch(cam: CameraConfig): void {
    const w: Watch = {
      key: this.keyOf(cam),
      proc: null,
      buf: Buffer.alloc(0),
      detector: new MotionDetector({ width: this.o.width, height: this.o.height, sensitivity: cam.track_sensitivity ?? 'medium', warmup: this.o.warmupFrames }),
      blindUntil: 0,
      moving: false,
      streak: 0,
      lastMotionAt: 0,
      lastAimAt: 0,
      away: false,
      paused: null,
      restart: null,
      stopped: false,
      errorLogged: false,
      prev: null,
      settling: true,
      settleDeadline: 0,
      still: 0,
    };
    this.watches.set(cam.id, w);
    console.log(`[CCTV] ${cam.name}: śledzenie ruchu włączone`);
    this.spawn(cam.id, cam.url, w);
  }

  private spawn(id: string, url: string, w: Watch): void {
    if (w.stopped) return;
    let proc: ChildProcess;
    try {
      proc = this.o.spawn(trackerArgs(url, this.o));
    } catch (err) {
      this.scheduleRestart(id, url, w, String(err));
      return;
    }
    w.proc = proc;
    w.buf = Buffer.alloc(0);
    w.detector.reset();
    const size = this.o.width * this.o.height;
    let stderr = '';
    proc.stdout?.on('data', (chunk: Buffer) => {
      w.buf = w.buf.length ? Buffer.concat([w.buf, chunk]) : chunk;
      while (w.buf.length >= size) {
        const frame = w.buf.subarray(0, size);
        w.buf = w.buf.subarray(size);
        this.onFrame(id, w, frame);
      }
    });
    proc.stderr?.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-500)));
    proc.on('error', (err) => (stderr += String(err)));
    proc.on('close', () => {
      if (w.proc !== proc) return;
      w.proc = null;
      this.scheduleRestart(id, url, w, stderr);
    });
  }

  private scheduleRestart(id: string, url: string, w: Watch, why: string): void {
    if (w.stopped) return;
    if (!w.errorLogged) {
      console.warn(`[CCTV] śledzenie ruchu ${maskUrl(url)}: strumień przerwany${why.trim() ? ` (${why.trim().replace(/rtsp:\/\/[^@\s]*@/gi, 'rtsp://***@').slice(0, 200)})` : ''}`);
      w.errorLogged = true;
    }
    w.restart = setTimeout(() => {
      w.restart = null;
      this.spawn(id, url, w);
    }, this.o.restartMs);
    w.restart.unref?.();
  }

  private unwatch(id: string): void {
    const w = this.watches.get(id);
    if (!w) return;
    w.stopped = true;
    if (w.restart) clearTimeout(w.restart);
    const proc = w.proc;
    w.proc = null;
    proc?.kill('SIGTERM');
    this.watches.delete(id);
  }

  /** Jedna klatka (publiczne dla testów). */
  private onFrame(id: string, w: Watch, frame: Uint8Array): void {
    if (w.stopped) return; // klatki z bufora po wyłączeniu
    const now = Date.now();
    w.errorLogged = false;
    const ptz = this.cctv.ptz;
    const prev = w.prev;
    w.prev = Uint8Array.from(frame);
    // Przejazd trasy między pozycjami: obraz się rusza — to nie jest ruch do śledzenia
    if (w.moving || now < w.blindUntil || ptz.tourTravelling(id)) {
      w.detector.reset();
      w.streak = 0;
      if (!w.settling) {
        w.settling = true;
        w.still = 0;
      }
      w.settleDeadline = Math.max(w.blindUntil, now) + this.o.stillTimeoutMs;
      return;
    }
    if (w.settling) {
      // Obraz musi stać przez kilka klatek — dopiero wtedy kamera naprawdę skończyła obrót
      const change = prev ? frameChange(prev, frame, this.o.width, this.o.height) : 1;
      w.still = change < this.o.stillShare ? w.still + 1 : 0;
      if (!w.settleDeadline) w.settleDeadline = now + this.o.stillTimeoutMs; // pierwsza klatka po starcie
      if (w.still < this.o.stillFrames && now < w.settleDeadline) return;
      w.settling = false;
      w.settleDeadline = 0;
      w.detector.reset();
      return;
    }
    const pause = ptz.stepping(id) ? 'sterowanie' : ptz.sinceManual(id) < this.o.manualPauseMs ? 'sterowanie ręczne' : null;
    w.paused = pause;
    if (pause) {
      w.detector.reset();
      w.streak = 0;
      w.away = false; // ktoś ustawił kamerę sam — nie odwracamy jego wyboru
      return;
    }
    const r = w.detector.feed(frame);
    if (r.kind === 'motion') {
      w.lastMotionAt = now;
      // Trasa czeka, dopóki jest ruch; rusza po czasie powrotu bez ruchu
      if (ptz.tourRunning(id)) ptz.holdTour(id, this.returnMs(id));
      w.streak++;
      const following = w.lastAimAt > 0 && now - w.lastAimAt < this.o.followWindowMs;
      if (w.streak >= (following ? this.o.followConfirmFrames : this.o.confirmFrames)) {
        this.onMotion?.(id);
        void this.follow(id, w, r.blob);
      }
      return;
    }
    w.streak = 0;
    this.maybeReturn(id, w, now);
  }

  private async follow(id: string, w: Watch, blob: MotionBlob): Promise<void> {
    if (w.moving) return;
    w.moving = true;
    try {
      const where = await this.cctv.ptz.where(id);
      if (!where || w.stopped) return;
      // Pozycja nieznana (np. kamera ruszana z aplikacji producenta): najpierw do domu
      const target = where.position ? aimTarget(blob, where.position, this.o) : { pan: 0, tilt: 0 };
      if (!target) return;
      const ms = await this.cctv.ptz.aim(id, target);
      const now = Date.now();
      w.blindUntil = now + this.o.settleMs + ms * this.o.travelShare;
      w.lastAimAt = now;
      w.away = true;
    } catch (err) {
      w.blindUntil = Date.now() + 10_000;
      console.warn(`[CCTV] śledzenie ruchu: obrót nie wyszedł (${err instanceof Error ? err.message : String(err)})`);
    } finally {
      w.moving = false;
      w.streak = 0;
    }
  }

  /** Ile ciszy po ruchu, zanim trasa ruszy dalej. */
  private returnMs(id: string): number {
    const cam = this.cctv.configsWithSecrets().find((c) => c.id === id);
    return (cam?.track_tour_resume_sec ?? DEFAULT_TOUR_RESUME_SEC) * 1000;
  }

  private maybeReturn(id: string, w: Watch, now: number): void {
    if (!w.away || w.moving) return;
    // Trasa przejmuje kamerę sama, gdy minie wstrzymanie
    if (this.cctv.ptz.tourRunning(id)) {
      w.away = false;
      return;
    }
    const cam = this.cctv.configsWithSecrets().find((c) => c.id === id);
    const sec = cam?.track_return_sec ?? DEFAULT_RETURN_SEC;
    if (!sec || now - Math.max(w.lastMotionAt, w.lastAimAt) < sec * 1000) return;
    w.away = false;
    w.moving = true;
    void this.cctv.ptz
      .aimPreset(id, cam?.track_return_to || 'home')
      .then((ms) => (w.blindUntil = Date.now() + this.o.settleMs + ms * this.o.travelShare))
      .catch(() => (w.blindUntil = Date.now() + 10_000))
      .finally(() => (w.moving = false));
  }
}
