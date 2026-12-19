import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, statSync, statfsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from '../db';
import type { EventBus } from '../events';
import type { DeviceRegistry } from '../registry';
import { cameraSensorActive, isOpenSensor, type Device } from '../../app/models/telemetry.models';
import type {
  RecordingEvent,
  RecordingEventKind,
  RecordingSegment,
  RecordingSettings,
  RecordingTimeline,
  RecordingUsage,
} from '../../app/models/cctv-recording.models';
import type { CameraConfig, CctvService } from './service';
import { scheduleActive, scheduleLocation } from './schedule';

/**
 * Nagrywanie kamer na dysk serwera. ffmpeg kopiuje obraz H.264 z RTSP bez przekodowania
 * (prawie zero CPU) i tnie go na minutowe pliki MP4 nazwane czasem początku (sekundy epoki).
 * Pliki są fragmentowane (frag_keyframe), więc da się je odtworzyć także w trakcie zapisu
 * i po nagłym zatrzymaniu serwera.
 *
 * Rotacja: najpierw pliki starsze niż maxDays, potem najstarsze aż łączny rozmiar zejdzie poniżej maxGb.
 * Tryb „events”: nagrywa ciągle, ale zostawia tylko minuty, które zahaczają o zdarzenie ± eventPadSec
 * (dzięki temu jest też nagranie sprzed wykrycia).
 */

export const SETTINGS_KEY = 'cctv_recording';
export const DEFAULT_RECORDING: RecordingSettings = { maxGb: 30, maxDays: 7, eventPadSec: 30 };
export const SEGMENT_SEC = 60;
const SYNC_MS = 30_000;
const ROTATE_MS = 5 * 60_000;
/** Plik nie rośnie dłużej niż tyle — strumień zawisł, restart ffmpeg. */
const STALL_MS = 3 * SEGMENT_SEC * 1000;
const RESTART_MIN_MS = 5_000;
const RESTART_MAX_MS = 5 * 60_000;
/** To samo zdarzenie tej samej kamery częściej niż co tyle nie robi nowego wpisu. */
const EVENT_DEDUPE_MS = 20_000;
const FILE_RE = /^(\d{9,11})\.mp4$/;

export function recordArgs(url: string, outPattern: string, segmentSec = SEGMENT_SEC): string[] {
  return [
    '-hide_banner',
    '-loglevel', 'error',
    '-nostdin',
    ...(url.toLowerCase().startsWith('rtsp://') ? ['-rtsp_transport', 'tcp'] : []),
    '-timeout', '10000000',
    '-fflags', '+genpts',
    '-i', url,
    '-map', '0:v:0',
    '-c:v', 'copy',
    '-an', '-sn', '-dn',
    '-f', 'segment',
    '-segment_time', String(segmentSec),
    '-segment_atclocktime', '1',
    '-reset_timestamps', '1',
    '-strftime', '1',
    '-segment_format', 'mp4',
    '-segment_format_options', 'movflags=+frag_keyframe+empty_moov+default_base_moof',
    outPattern,
  ];
}

export function sanitizeRecordingSettings(input: unknown, cur: RecordingSettings): RecordingSettings {
  const b = (input ?? {}) as Record<string, unknown>;
  const num = (v: unknown, min: number, max: number, fb: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fb;
  };
  return {
    maxGb: num(b['maxGb'], 1, 10_000, cur.maxGb),
    maxDays: num(b['maxDays'], 1, 365, cur.maxDays),
    eventPadSec: num(b['eventPadSec'], 0, 600, cur.eventPadSec),
  };
}

interface FileInfo {
  camera: string;
  name: string;
  path: string;
  start: number;
  end: number;
  size: number;
}

type Spawn = (args: string[]) => ChildProcess;

interface Running {
  key: string;
  proc: ChildProcess;
  startedAt: number;
  stopping: boolean;
}

export interface RecorderOptions {
  dir: string;
  ffmpegPath?: string;
  spawn?: Spawn;
  now?: () => number;
}

export class Recorder {
  private readonly dir: string;
  private readonly spawnFfmpeg: Spawn;
  private readonly now: () => number;
  private readonly running = new Map<string, Running>();
  private readonly backoff = new Map<string, { until: number; delay: number }>();
  private readonly lastError = new Map<string, string>();
  private readonly lastEvent = new Map<string, number>();
  private readonly occupancy = new Map<string, boolean>();
  private timers: ReturnType<typeof setInterval>[] = [];
  private unsub: (() => void) | null = null;

  constructor(
    private readonly db: Db,
    private readonly cctv: Pick<CctvService, 'configsWithSecrets'>,
    private readonly events: EventBus | null,
    private readonly registry: Pick<DeviceRegistry, 'all'> | null,
    opts: RecorderOptions,
  ) {
    this.dir = opts.dir;
    const path = opts.ffmpegPath ?? 'ffmpeg';
    this.spawnFfmpeg = opts.spawn ?? ((args) => spawn(path, args, { stdio: ['ignore', 'ignore', 'pipe'] }));
    this.now = opts.now ?? Date.now;
    this.db.sql.exec(`
      CREATE TABLE IF NOT EXISTS cctv_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        camera_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL,
        label TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS cctv_events_cam_ts ON cctv_events (camera_id, ts);
    `);
  }

  // --- cykl życia ---

  start(): void {
    if (this.timers.length) return;
    this.sync();
    this.rotate();
    this.timers.push(setInterval(() => this.sync(), SYNC_MS), setInterval(() => this.rotate(), ROTATE_MS));
    for (const t of this.timers) t.unref?.();
    if (this.registry) for (const d of this.registry.all()) this.occupancy.set(d.ieee_address, cameraSensorActive(d));
    this.unsub =
      this.events?.subscribe((ev) => {
        if (ev['type'] === 'device_updated' && ev['device']) this.onDevice(ev['device'] as Device);
      }) ?? null;
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.unsub?.();
    this.unsub = null;
    for (const id of [...this.running.keys()]) this.kill(id);
  }

  settings(): RecordingSettings {
    return { ...DEFAULT_RECORDING, ...this.db.getSetting<Partial<RecordingSettings>>(SETTINGS_KEY, {}) };
  }

  setSettings(input: unknown): RecordingSettings {
    const s = sanitizeRecordingSettings(input, this.settings());
    this.db.setSetting(SETTINGS_KEY, s);
    this.rotate();
    return s;
  }

  private wanted(): Map<string, { cam: CameraConfig; key: string; url: string }> {
    const out = new Map<string, { cam: CameraConfig; key: string; url: string }>();
    const now = new Date(this.now());
    const loc = scheduleLocation(this.db);
    for (const c of this.cctv.configsWithSecrets()) {
      if (!c.enabled || !c.record || c.record === 'off') continue;
      // Poza harmonogramem nagrywania ffmpeg nie działa — nic nie trafia na dysk
      if (!scheduleActive(c.record_schedule, now, loc) || !scheduleActive(c.active_schedule, now, loc)) continue;
      const url = c.record_quality === 'sub' && c.sub_url ? c.sub_url : c.url;
      out.set(c.id, { cam: c, key: url, url });
    }
    return out;
  }

  /** Uruchamia/zatrzymuje ffmpeg zgodnie z ustawieniami kamer; restartuje zawieszone. */
  sync(): void {
    const wanted = this.wanted();
    const now = this.now();
    for (const [id, r] of this.running) {
      const w = wanted.get(id);
      if (!w || w.key !== r.key) {
        this.kill(id);
        continue;
      }
      // Zawieszony strumień: najnowszy plik dawno nie rósł
      if (now - r.startedAt > STALL_MS) {
        const newest = this.files(id).at(-1);
        if (!newest || now - newest.end > STALL_MS) {
          this.lastError.set(id, 'kamera przestała wysyłać obraz — ponawiam');
          this.kill(id);
        }
      }
    }
    for (const [id, w] of wanted) {
      if (this.running.has(id)) continue;
      const b = this.backoff.get(id);
      if (b && now < b.until) continue;
      this.launch(id, w.url, w.key);
    }
    for (const id of [...this.backoff.keys()]) if (!wanted.has(id)) this.backoff.delete(id);
  }

  private launch(id: string, url: string, key: string): void {
    const camDir = join(this.dir, id);
    try {
      mkdirSync(camDir, { recursive: true });
    } catch (err) {
      this.lastError.set(id, `nie mogę utworzyć katalogu nagrań: ${err instanceof Error ? err.message : err}`);
      return;
    }
    const proc = this.spawnFfmpeg(recordArgs(url, join(camDir, '%s.mp4')));
    const r: Running = { key, proc, startedAt: this.now(), stopping: false };
    this.running.set(id, r);
    let stderr = '';
    proc.stderr?.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-2000);
    });
    proc.on('error', (err) => {
      stderr += String(err);
    });
    proc.on('exit', () => {
      if (this.running.get(id) === r) this.running.delete(id);
      if (r.stopping) return;
      // Nieoczekiwany koniec: ponowienie z rosnącą przerwą (krótko działał = coś nie tak)
      const ranMs = this.now() - r.startedAt;
      const prev = this.backoff.get(id)?.delay ?? 0;
      const delay = ranMs > 10 * 60_000 ? RESTART_MIN_MS : Math.min(RESTART_MAX_MS, Math.max(RESTART_MIN_MS, prev * 2));
      this.backoff.set(id, { until: this.now() + delay, delay });
      const line = stderr.trim().split('\n').filter(Boolean).at(-1);
      this.lastError.set(id, line ? line.replace(/\/\/[^@/\s]*@/g, '//***@').slice(0, 200) : 'ffmpeg zakończył pracę');
      console.warn(`[CCTV] Nagrywanie ${id}: przerwane (${this.lastError.get(id)}), ponowię za ${Math.round(delay / 1000)} s`);
    });
    this.lastError.delete(id);
  }

  private kill(id: string): void {
    const r = this.running.get(id);
    if (!r) return;
    r.stopping = true;
    this.running.delete(id);
    // SIGINT: ffmpeg domyka bieżący plik
    r.proc.kill('SIGINT');
    const t = setTimeout(() => r.proc.kill('SIGKILL'), 5000);
    t.unref?.();
    r.proc.once('exit', () => clearTimeout(t));
  }

  isRecording(id: string): boolean {
    return this.running.has(id);
  }

  // --- zdarzenia na osi czasu ---

  /** Zdarzenie kamery (wykrycie osoby/ruchu, czujnik ruchu przypisany do kamery). */
  addEvent(cameraId: string, kind: RecordingEventKind, label: string, ts = this.now()): void {
    const key = `${cameraId}:${kind}:${label}`;
    if (ts - (this.lastEvent.get(key) ?? 0) < EVENT_DEDUPE_MS) return;
    this.lastEvent.set(key, ts);
    this.db.sql.prepare('INSERT INTO cctv_events (camera_id, ts, kind, label) VALUES (?, ?, ?, ?)').run(cameraId, ts, kind, label.slice(0, 120));
  }

  private onDevice(d: Device): void {
    const was = this.occupancy.get(d.ieee_address);
    const now = cameraSensorActive(d);
    this.occupancy.set(d.ieee_address, now);
    if (now && was === false && d.motion_camera_id) this.addEvent(d.motion_camera_id, 'sensor', isOpenSensor(d) ? `${d.friendly_name}: otwarcie` : d.friendly_name);
  }

  // --- pliki ---

  private files(cameraId: string): FileInfo[] {
    const camDir = join(this.dir, cameraId);
    let names: string[];
    try {
      names = readdirSync(camDir);
    } catch {
      return [];
    }
    const out: FileInfo[] = [];
    for (const name of names) {
      const m = FILE_RE.exec(name);
      if (!m) continue;
      const path = join(camDir, name);
      try {
        const st = statSync(path);
        const start = Number(m[1]) * 1000;
        out.push({ camera: cameraId, name, path, start, end: Math.max(start, st.mtimeMs), size: st.size });
      } catch {
        /* plik usunięty w międzyczasie */
      }
    }
    return out.sort((a, b) => a.start - b.start);
  }

  private cameraDirs(): string[] {
    try {
      return readdirSync(this.dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      return [];
    }
  }

  /** Ścieżka pliku nagrania do odtworzenia (null = nie ma albo zła nazwa). */
  filePath(cameraId: string, name: string): string | null {
    if (!FILE_RE.test(name) || !/^[\w-]+$/.test(cameraId)) return null;
    const path = join(this.dir, cameraId, name);
    try {
      return statSync(path).isFile() ? path : null;
    } catch {
      return null;
    }
  }

  private eventsBetween(cameraId: string | null, from: number, to: number): RecordingEvent[] {
    const rows = (
      cameraId
        ? this.db.sql.prepare('SELECT ts, kind, label FROM cctv_events WHERE camera_id = ? AND ts >= ? AND ts < ? ORDER BY ts').all(cameraId, from, to)
        : this.db.sql.prepare('SELECT ts, kind, label FROM cctv_events WHERE ts >= ? AND ts < ? ORDER BY ts').all(from, to)
    ) as { ts: number; kind: RecordingEventKind; label: string }[];
    return rows.map((r) => ({ at: new Date(r.ts).toISOString(), kind: r.kind, label: r.label }));
  }

  /** Alarmy panelu (krytyczne powiadomienia: drzwi, zalanie, dym, osoba…) — wspólne dla wszystkich kamer. */
  private alarmsBetween(from: number, to: number): RecordingEvent[] {
    const rows = this.db.sql
      .prepare("SELECT ts, message, data FROM notifications WHERE level = 'critical' AND ts >= ? AND ts < ? ORDER BY ts")
      .all(from, to) as { ts: number; message: string; data: string | null }[];
    return rows.map((r) => {
      let name = '';
      try {
        name = String((JSON.parse(r.data ?? '{}') as Record<string, unknown>)['device_name'] ?? '');
      } catch {
        /* brak nazwy */
      }
      return { at: new Date(r.ts).toISOString(), kind: 'alarm' as const, label: name ? `${name}: ${r.message}` : r.message };
    });
  }

  timeline(cameraId: string, from: number, to: number): RecordingTimeline {
    const recording = this.isRecording(cameraId);
    const all = this.files(cameraId);
    const last = all.at(-1);
    const segments: RecordingSegment[] = all
      .filter((f) => f.end > from && f.start < to)
      .map((f) => ({
        file: f.name,
        start: new Date(f.start).toISOString(),
        end: new Date(f === last && recording ? Math.max(f.end, this.now()) : f.end).toISOString(),
        size: f.size,
        live: f === last && recording,
      }));
    const events = [...this.eventsBetween(cameraId, from, to), ...this.alarmsBetween(from, to)].sort((a, b) => a.at.localeCompare(b.at));
    return { segments, events, recording, error: recording ? null : this.lastError.get(cameraId) ?? null };
  }

  usage(): RecordingUsage {
    const cameras: RecordingUsage['cameras'] = [];
    let total = 0;
    for (const id of this.cameraDirs()) {
      const f = this.files(id);
      const bytes = f.reduce((s, x) => s + x.size, 0);
      total += bytes;
      cameras.push({
        id,
        bytes,
        oldest: f[0] ? new Date(f[0].start).toISOString() : null,
        recording: this.isRecording(id),
        error: this.isRecording(id) ? null : this.lastError.get(id) ?? null,
      });
    }
    let freeBytes: number | null = null;
    try {
      mkdirSync(this.dir, { recursive: true });
      const s = statfsSync(this.dir);
      freeBytes = s.bavail * s.bsize;
    } catch {
      /* brak danych o dysku */
    }
    return { totalBytes: total, freeBytes, cameras, settings: this.settings() };
  }

  /** Rotacja: wiek, tryb „tylko zdarzenia”, limit miejsca. */
  rotate(): void {
    const s = this.settings();
    const now = this.now();
    const cutoff = now - s.maxDays * 86_400_000;
    const cams = new Map(this.cctv.configsWithSecrets().map((c) => [c.id, c]));
    const padMs = s.eventPadSec * 1000;
    let kept: FileInfo[] = [];
    for (const id of this.cameraDirs()) {
      const files = this.files(id);
      const live = this.isRecording(id) ? files.at(-1) : undefined;
      const cam = cams.get(id);
      // Usunięta kamera: nagrania zostają do limitu wieku/miejsca (mogą być potrzebne)
      const eventsOnly = cam?.record === 'events';
      const events = eventsOnly && files.length ? this.eventsBetween(id, files[0].start - padMs, now).map((e) => Date.parse(e.at)) : [];
      const alarms = eventsOnly && files.length ? this.alarmsBetween(files[0].start - padMs, now).map((e) => Date.parse(e.at)) : [];
      const marks = [...events, ...alarms];
      for (const f of files) {
        if (f === live) {
          kept.push(f);
          continue;
        }
        let drop = f.end < cutoff;
        // „Tylko zdarzenia”: decyzja dopiero, gdy minął zapas po pliku (zdarzenie może jeszcze przyjść)
        if (!drop && eventsOnly && now - f.end > padMs + 5_000) {
          drop = !marks.some((t) => t + padMs >= f.start && t - padMs <= f.end);
        }
        if (drop) this.remove(f);
        else kept.push(f);
      }
      if (!files.length || files.every((f) => f.end < cutoff)) this.removeEmptyDir(id);
    }
    // Limit miejsca: najpierw najstarsze (bieżący plik zostaje)
    const limit = s.maxGb * 1024 ** 3;
    let total = kept.reduce((sum, f) => sum + f.size, 0);
    if (total > limit) {
      const liveNames = new Set([...this.running.keys()].map((id) => this.files(id).at(-1)?.path));
      kept = kept.filter((f) => !liveNames.has(f.path)).sort((a, b) => a.start - b.start);
      for (const f of kept) {
        if (total <= limit) break;
        this.remove(f);
        total -= f.size;
      }
    }
    this.db.sql.prepare('DELETE FROM cctv_events WHERE ts < ?').run(cutoff);
  }

  private remove(f: FileInfo): void {
    try {
      unlinkSync(f.path);
    } catch {
      /* już nie ma */
    }
  }

  private removeEmptyDir(id: string): void {
    if (this.running.has(id)) return;
    const camDir = join(this.dir, id);
    try {
      if (readdirSync(camDir).length === 0) rmSync(camDir, { recursive: true });
    } catch {
      /* brak katalogu */
    }
  }
}
