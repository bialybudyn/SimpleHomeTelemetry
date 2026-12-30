import { spawn, type ChildProcess } from 'node:child_process';
import { JpegSplitter } from './mjpeg';
import { nearestFrame, TsRing, type TsClip } from './ts-ring';
import { CALIBRATION_RANGE_MS } from '../../app/models/snapshot-calibration.models';

/** Tyle obrazu wstecz trzyma bufor (plus do jednej grupy klatek kamery). */
const KEEP_MS = CALIBRATION_RANGE_MS + 3000;
/** Kalibracja potrzebuje naraz obrazu sprzed wyzwolenia i po nim. */
const KEEP_CALIBRATION_MS = 2 * CALIBRATION_RANGE_MS + 4000;
/** Zdjęcie później niż tyle po wyzwoleniu nie potrzebuje stałego połączenia — kamera zdąży się podłączyć. */
export const WARM_START_MS = 4000;
const SYNC_MS = 5000;
/** Tyle bez danych = zawieszony strumień. */
const STALL_MS = 15_000;
/** Znacznik czasu w MPEG-TS przewija się po 26,5 h — połączenie odnawiamy wcześniej. */
const MAX_RUN_MS = 12 * 3600_000;
const RETRY_MIN_MS = 3000;
const RETRY_MAX_MS = 60_000;
/** Klatka dalsza niż tyle od żądanej chwili to brak tej chwili w buforze. */
const MAX_MISS_MS = 1000;
/** Ile czekamy na klatkę po jej chwili (opóźnienie sieci, start połączenia). */
const LATE_MS = 5000;

export function bufferArgs(url: string): string[] {
  return [
    '-hide_banner',
    '-loglevel', 'error',
    '-nostdin',
    ...(url.toLowerCase().startsWith('rtsp://') ? ['-rtsp_transport', 'tcp'] : []),
    '-timeout', '10000000',
    '-i', url,
    '-map', '0:v:0',
    '-c:v', 'copy',
    // nagłówki obrazu przy każdej klatce kluczowej: wycinek ze środka da się zdekodować
    '-bsf:v', 'dump_extra=freq=keyframe',
    '-an', '-sn', '-dn',
    '-muxdelay', '0', '-muxpreload', '0',
    '-flush_packets', '1',
    '-f', 'mpegts',
    'pipe:1',
  ];
}

export function pickArgs(pts: number[], width: number | null, q: number): string[] {
  const pick = pts.map((p) => `lt(abs(t-${p.toFixed(5)}),0.002)`).join('+');
  return [
    '-hide_banner',
    '-nostats',
    '-loglevel', 'info', // showinfo podaje czas każdej wybranej klatki
    '-copyts',
    '-f', 'mpegts',
    '-i', 'pipe:0',
    '-an',
    '-vf', `select='${pick}'${width ? `,scale='min(${width},iw)':-2` : ''},showinfo`,
    '-fps_mode', 'passthrough',
    '-c:v', 'mjpeg',
    '-q:v', String(q),
    '-f', 'image2pipe',
    'pipe:1',
  ];
}

export interface FrameBuffersDeps {
  /** Adres strumienia głównego; null = kamera nieznana, wyłączona albo poza harmonogramem. */
  url: (cameraId: string) => string | null;
  /** Kamery, których obraz ma być w buforze stale. */
  wanted: () => Iterable<string>;
  ffmpegPath?: string;
  spawn?: (args: string[]) => ChildProcess;
  now?: () => number;
}

/** Po co bufor jest potrzebny na czas. */
export type LeaseOwner = 'shot' | 'calibration';

interface Source {
  url: string;
  proc: ChildProcess;
  ring: TsRing;
  startedAt: number;
  lastData: number;
}

/**
 * Bufory obrazu kamer: stałe (zdjęcie ustawione przed wyzwoleniem albo tuż po nim) i na czas
 * (kalibracja, zdjęcie kilka sekund po wyzwoleniu). Obraz jest tylko w pamięci serwera.
 */
export class FrameBuffers {
  private readonly sources = new Map<string, Source>();
  /** „kamera|po co” → do kiedy (ms). */
  private readonly leases = new Map<string, { cameraId: string; owner: LeaseOwner; until: number }>();
  private readonly retry = new Map<string, { at: number; delay: number }>();
  private readonly spawnFfmpeg: (args: string[]) => ChildProcess;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: FrameBuffersDeps) {
    const path = deps.ffmpegPath || 'ffmpeg';
    this.spawnFfmpeg = deps.spawn ?? ((args) => spawn(path, args, { stdio: ['pipe', 'pipe', 'pipe'] }));
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.sync();
    this.timer = setInterval(() => this.sync(), SYNC_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.leases.clear();
    for (const id of [...this.sources.keys()]) this.drop(id);
  }

  /** Bufor kamery potrzebny co najmniej przez `ms` od teraz. */
  lease(cameraId: string, ms: number, owner: LeaseOwner = 'shot'): void {
    const key = `${cameraId}|${owner}`;
    this.leases.set(key, { cameraId, owner, until: Math.max(this.leases.get(key)?.until ?? 0, this.now() + ms) });
    this.sync();
  }

  release(cameraId: string, owner: LeaseOwner = 'shot'): void {
    this.leases.delete(`${cameraId}|${owner}`);
    this.sync();
  }

  /** Uruchamia i zatrzymuje połączenia zgodnie z tym, co potrzebne. */
  sync(): void {
    const now = this.now();
    const want = new Set(this.deps.wanted());
    for (const [key, l] of this.leases) {
      if (l.until > now) want.add(l.cameraId);
      else this.leases.delete(key);
    }
    for (const [id, s] of this.sources) {
      if (!want.has(id) || this.deps.url(id) !== s.url || now - s.lastData > STALL_MS || now - s.startedAt > MAX_RUN_MS) this.drop(id);
      else s.ring.keepMs = this.keepMs(id);
    }
    for (const id of want) {
      const url = this.deps.url(id);
      if (!url || this.sources.has(id) || (this.retry.get(id)?.at ?? 0) > now) continue;
      this.launch(id, url);
    }
  }

  private keepMs(id: string): number {
    return this.leases.has(`${id}|calibration`) ? KEEP_CALIBRATION_MS : KEEP_MS;
  }

  private launch(id: string, url: string): void {
    const now = this.now();
    let proc: ChildProcess;
    try {
      proc = this.spawnFfmpeg(bufferArgs(url));
    } catch (err) {
      console.warn(`[CCTV] Bufor klatek: ${err instanceof Error ? err.message : err}`);
      return this.backoff(id);
    }
    const s: Source = { url, proc, ring: new TsRing(this.keepMs(id)), startedAt: now, lastData: now };
    this.sources.set(id, s);
    let stderr = '';
    proc.stdin?.on('error', () => undefined);
    proc.stdout?.on('data', (chunk: Buffer) => {
      s.lastData = this.now();
      s.ring.push(chunk, s.lastData);
      this.retry.delete(id);
    });
    proc.stderr?.on('data', (c: Buffer) => (stderr = (stderr + c.toString()).slice(-1000)));
    const ended = () => {
      if (this.sources.get(id) !== s) return;
      this.sources.delete(id);
      const line = stderr.trim().split('\n').at(-1)?.replace(/\/\/[^@/\s]*@/g, '//***@') ?? '';
      console.warn(`[CCTV] Bufor klatek przerwany, ponawiam${line ? `: ${line.slice(0, 200)}` : ''}`);
      this.backoff(id);
    };
    proc.on('error', ended);
    proc.on('exit', ended);
  }

  private backoff(id: string): void {
    const delay = Math.min(RETRY_MAX_MS, (this.retry.get(id)?.delay ?? RETRY_MIN_MS / 2) * 2);
    this.retry.set(id, { at: this.now() + delay, delay });
  }

  private drop(id: string): void {
    const s = this.sources.get(id);
    if (!s) return;
    this.sources.delete(id);
    s.proc.kill('SIGKILL');
  }

  /** Zakres obrazu w buforze (ms epoki) albo null. */
  span(cameraId: string): { from: number; to: number } | null {
    return this.sources.get(cameraId)?.ring.span() ?? null;
  }

  clip(cameraId: string, from: number, to: number): TsClip | null {
    return this.sources.get(cameraId)?.ring.clip(from, to) ?? null;
  }

  /** Klatka z chwili `at` (także przyszłej) w pełnej rozdzielczości; null = bufor jej nie ma. */
  async frameAt(cameraId: string, at: number): Promise<{ frame: Buffer; at: number } | null> {
    this.lease(cameraId, Math.max(0, at - this.now()) + LATE_MS + 5000);
    const deadline = Math.max(at, this.now()) + LATE_MS;
    for (;;) {
      const span = this.span(cameraId);
      if (span && span.to >= at) break;
      if (this.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const clip = this.clip(cameraId, at, at);
    const hit = clip && nearestFrame(clip.frames, at);
    if (!clip || !hit || Math.abs(hit.at - at) > MAX_MISS_MS) return null;
    const jpeg = (await this.decode(clip, [hit.pts], null, 3)).get(hit.pts);
    return jpeg ? { frame: jpeg, at: Math.round(hit.at) } : null;
  }

  /** Dekoduje wybrane klatki wycinka (czas → JPEG). Brakujące = kamera ich nie dała w całości. */
  decode(clip: TsClip, pts: number[], width: number | null, q: number, timeoutMs = 20_000): Promise<Map<number, Buffer>> {
    return new Promise((resolve) => {
      const out = new Map<number, Buffer>();
      const jpegs: Buffer[] = [];
      let info = '';
      const splitter = new JpegSplitter(32 * 1024 * 1024);
      let proc: ChildProcess;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (proc && proc.exitCode === null) proc.kill('SIGKILL');
        const times = [...info.matchAll(/pts_time:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]));
        jpegs.forEach((j, i) => {
          const t = times[i];
          const p = t === undefined ? undefined : pts.find((x) => Math.abs(x - t) < 0.003);
          if (p !== undefined && !out.has(p)) out.set(p, j);
        });
        resolve(out);
      };
      const timer = setTimeout(finish, timeoutMs);
      try {
        proc = this.spawnFfmpeg(pickArgs(pts, width, q));
      } catch {
        return finish();
      }
      proc.stdin?.on('error', () => undefined);
      proc.stdout?.on('data', (c: Buffer) => jpegs.push(...splitter.push(c)));
      proc.stderr?.on('data', (c: Buffer) => (info += c.toString()));
      proc.on('error', finish);
      proc.on('close', finish);
      proc.stdin?.end(clip.data);
    });
  }
}
