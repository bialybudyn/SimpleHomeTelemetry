import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { CameraConfig } from '../cctv/service';
import { maskUrl } from '../cctv/service';
import type { VoiceReply } from './service';
import { SAMPLE_RATE } from './stt';

/**
 * Nasłuch przez mikrofon kamery: ffmpeg wyciąga dźwięk ze strumienia RTSP (PCM 16 kHz mono),
 * Vosk na serwerze czeka na „hej dom”, a potem rozpoznaje polecenie słownikiem poleceń
 * (jak przycisk mikrofonu w panelu). Dźwięk nie jest zapisywany ani nie wychodzi z serwera.
 */

export const CAMERA_LISTEN_KEY = 'voice_camera';
export const WAKE_PHRASE = 'hej dom';

export type Sensitivity = 'low' | 'normal' | 'high';

export interface CameraListenSettings {
  enabled: boolean;
  camera_id: string | null;
  /** Odpowiedź głosem na telewizorach z ustawień komunikatów. */
  reply_tv: boolean;
  sensitivity: Sensitivity;
}

export const DEFAULT_CAMERA_LISTEN: CameraListenSettings = { enabled: false, camera_id: null, reply_tv: false, sensitivity: 'normal' };

/** Najmniejsza pewność modelu dla słów „hej” i „dom”. */
export const WAKE_CONF: Record<Sensitivity, number> = { low: 0.9, normal: 0.75, high: 0.55 };

export function sanitizeCameraListen(input: unknown, cur: CameraListenSettings): CameraListenSettings {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const out = { ...cur };
  if ('enabled' in o) out.enabled = o['enabled'] === true;
  if ('camera_id' in o) out.camera_id = typeof o['camera_id'] === 'string' && o['camera_id'].trim() ? o['camera_id'].trim().slice(0, 64) : null;
  if ('reply_tv' in o) out.reply_tv = o['reply_tv'] === true;
  if ('sensitivity' in o) {
    const s = o['sensitivity'];
    if (s === 'low' || s === 'normal' || s === 'high') out.sensitivity = s;
  }
  return out;
}

/** Usuwa „hej dom” (i wszystko przed nim) z początku rozpoznania. */
export function stripWake(text: string): string {
  const t = text.replace(/\[unk\]/g, ' ').replace(/\s+/g, ' ').trim();
  const m = /(^|\s)hej\s+dom(\s|$)/i.exec(t);
  return (m ? t.slice(m.index + m[0].length) : t).trim();
}

export interface HeardEntry {
  at: number;
  heard: string;
  reply: string;
  ok: boolean;
}

export type ListenState = 'off' | 'starting' | 'listening' | 'error';

export interface ListenStatus {
  state: ListenState;
  camera: string | null;
  message: string | null;
  /** Ostatnie „hej dom” (ms), nawet bez polecenia. */
  last_wake: number | null;
  history: HeardEntry[];
}

/**
 * Proces Pythona: na wejściu ramki [typ 1 B][długość 4 B LE][dane]; typ A = PCM, G = słownik (JSON).
 * Na wyjściu linie JSON: ready, wake, command {text, free}.
 *
 * Czuwanie: mały słownik „hej dom” + [unk] i pewność słów. Gdy zdanie zawiera „hej dom”, to samo
 * nagranie przechodzi jeszcze raz przez słownik poleceń — „hej dom zgaś światło” jednym tchem
 * daje od razu polecenie. Samo „hej dom” → słuchamy następnego zdania (do 8 s).
 */
const WORKER = String.raw`
import sys, json, struct
sys.path.insert(0, sys.argv[2])
from vosk import Model, KaldiRecognizer, SetLogLevel
SetLogLevel(-1)
RATE = ${SAMPLE_RATE}
model = Model(sys.argv[1])
conf = float(sys.argv[3])
grammar = None
def wake_rec():
    r = KaldiRecognizer(model, RATE, json.dumps(["hej dom", "[unk]"]))
    r.SetWords(True)
    return r
def recognize(audio, g):
    r = KaldiRecognizer(model, RATE, json.dumps(g + ["[unk]"], ensure_ascii=False)) if g else KaldiRecognizer(model, RATE)
    for i in range(0, len(audio), 8000):
        r.AcceptWaveform(bytes(audio[i:i+8000]))
    return " ".join(json.loads(r.FinalResult()).get("text", "").replace("[unk]", " ").split())
def emit(o):
    print(json.dumps(o, ensure_ascii=False), flush=True)
def finish(audio):
    text = recognize(audio, grammar) if grammar else ""
    free = recognize(audio, None) if (not text or "przypomn" in text or text.strip() in ("hej dom", "hej", "dom")) else ""
    emit({"command": text, "free": free})
def woke(res):
    words = res.get("result") or []
    for i in range(len(words) - 1):
        a, b = words[i], words[i + 1]
        if a.get("word") == "hej" and b.get("word") == "dom" and min(a.get("conf", 0), b.get("conf", 0)) >= conf:
            return True
    return False
inp = sys.stdin.buffer
def read(n):
    data = b""
    while len(data) < n:
        c = inp.read(n - len(data))
        if not c:
            sys.exit(0)
        data += c
    return data
MAX_UTT = RATE * 2 * 15
rec = wake_rec()
utt = bytearray()
fed = 0
utt_start = 0
mode = "wake"
cmd = None
cbuf = bytearray()
emit({"ready": True})
while True:
    t, n = struct.unpack("<cI", read(5))
    payload = read(n)
    if t == b"G":
        grammar = json.loads(payload.decode("utf-8")) or None
        continue
    if mode == "wake":
        utt += payload
        fed += len(payload)
        if len(utt) > MAX_UTT:
            utt_start += len(utt) - MAX_UTT
            del utt[: len(utt) - MAX_UTT]
        if rec.AcceptWaveform(payload):
            res = json.loads(rec.Result())
            if woke(res):
                emit({"wake": True})
                items = res.get("result") or []
                words = [w.get("word") for w in items]
                last = max(i for i in range(len(words) - 1) if words[i] == "hej" and words[i + 1] == "dom")
                if any(w == "[unk]" for w in words[last + 2:]):
                    finish(utt)
                else:
                    # polecenie zaczyna się tuż po „dom” — końcówka tego zdania też do niego należy
                    off = int(float(items[last + 1].get("end", 0)) * RATE) * 2 - utt_start
                    cbuf = bytearray(utt[max(0, off):])
                    mode = "cmd"
                    cmd = KaldiRecognizer(model, RATE)
                    if cbuf:
                        cmd.AcceptWaveform(bytes(cbuf))
            utt = bytearray()
            utt_start = fed
    else:
        cbuf += payload
        dur = len(cbuf) / (RATE * 2)
        ended = cmd.AcceptWaveform(payload)
        spoke = ended and json.loads(cmd.Result()).get("text", "").strip()
        if spoke or dur >= 8:
            if spoke:
                finish(cbuf)
            mode = "wake"
            rec = wake_rec()
            utt = bytearray()
            fed = 0
            utt_start = 0
`;

export interface CameraListenerDeps {
  getSettings: () => CameraListenSettings;
  saveSettings: (s: CameraListenSettings) => void;
  cameras: () => CameraConfig[];
  isActive: (cam: CameraConfig) => boolean;
  sttAvailable: () => boolean;
  grammar: () => Promise<string[]>;
  handle: (text: string) => Promise<VoiceReply>;
  /** `exclude`: urządzenia, których dotyczyło polecenie — „wyłącz telewizor” nie może go budzić komunikatem. */
  say: (text: string, exclude: string[]) => Promise<unknown>;
  python: string;
  libDir: string;
  modelDir: string;
  ffmpegPath?: string;
  spawn?: (cmd: string, args: string[]) => ChildProcess;
  now?: () => number;
}

const HISTORY = 15;
const STALL_MS = 30_000;
const GRAMMAR_REFRESH_MS = 5 * 60_000;

export class CameraListener {
  private ffmpeg: ChildProcess | null = null;
  private worker: ChildProcess | null = null;
  private runningFor: string | null = null;
  private status: ListenStatus = { state: 'off', camera: null, message: null, last_wake: null, history: [] };
  private tick: ReturnType<typeof setInterval> | null = null;
  private lastAudio = 0;
  private lastGrammar = '';
  private grammarAt = 0;
  private retryAt = 0;
  private failures = 0;
  private busy = Promise.resolve();
  private readonly spawnFn: (cmd: string, args: string[]) => ChildProcess;
  private readonly now: () => number;

  constructor(private readonly deps: CameraListenerDeps) {
    this.spawnFn = deps.spawn ?? ((cmd, args) => spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', PYTHONIOENCODING: 'utf-8' } }));
    this.now = deps.now ?? Date.now;
  }

  settings(): CameraListenSettings {
    return this.deps.getSettings();
  }

  setSettings(input: unknown): CameraListenSettings {
    const s = sanitizeCameraListen(input, this.settings());
    if (s.enabled && !s.camera_id) throw new Error('Wybierz kamerę z mikrofonem.');
    if (s.camera_id && !this.deps.cameras().some((c) => c.id === s.camera_id)) throw new Error('Nie ma takiej kamery.');
    this.deps.saveSettings(s);
    this.stopProcesses();
    this.failures = 0;
    this.retryAt = 0;
    this.check();
    return s;
  }

  info(): ListenStatus {
    return { ...this.status, history: [...this.status.history] };
  }

  start(): void {
    if (this.tick) return;
    this.tick = setInterval(() => this.check(), 15_000);
    this.tick.unref?.();
    this.check();
  }

  stop(): void {
    if (this.tick) clearInterval(this.tick);
    this.tick = null;
    this.stopProcesses();
  }

  /** Co 15 s: czy nasłuch ma działać (włączony, kamera włączona i w harmonogramie), zawieszenia, słownik. */
  check(): void {
    const s = this.settings();
    const cam = s.enabled && s.camera_id ? this.deps.cameras().find((c) => c.id === s.camera_id) : undefined;
    const want = !!cam && cam.enabled !== false && this.deps.isActive(cam);
    if (!want) {
      this.stopProcesses();
      this.setState('off', cam?.name ?? null, s.enabled ? (cam ? 'Kamera jest wyłączona albo poza harmonogramem.' : 'Nie ma wybranej kamery.') : null);
      return;
    }
    if (!this.deps.sttAvailable()) {
      this.stopProcesses();
      this.setState('error', cam.name, 'Brak rozpoznawania mowy na serwerze (Vosk).');
      return;
    }
    if (this.worker && this.runningFor === cam.id) {
      if (this.now() - this.lastAudio > (this.status.state === 'listening' ? STALL_MS : 3 * STALL_MS)) {
        this.fail(cam.name, 'Kamera przestała przysyłać dźwięk — łączę ponownie.');
        return;
      }
      if (this.now() - this.grammarAt > GRAMMAR_REFRESH_MS) void this.pushGrammar();
      return;
    }
    if (this.now() < this.retryAt) return;
    this.launch(cam);
  }

  private setState(state: ListenState, camera: string | null, message: string | null): void {
    this.status = { ...this.status, state, camera, message };
  }

  private fail(camera: string, message: string): void {
    this.stopProcesses();
    this.failures++;
    this.retryAt = this.now() + Math.min(300_000, 10_000 * 2 ** Math.min(this.failures - 1, 5));
    this.setState('error', camera, message);
  }

  private launch(cam: CameraConfig): void {
    if (!existsSync(this.deps.modelDir)) {
      this.setState('error', cam.name, 'Brak modelu mowy na serwerze.');
      return;
    }
    const url = cam.url;
    this.runningFor = cam.id;
    this.lastAudio = this.now();
    this.lastGrammar = '';
    this.setState('starting', cam.name, 'Ładuję model mowy i łączę z kamerą…');

    const worker = this.spawnFn(this.deps.python, ['-I', '-c', WORKER, this.deps.modelDir, this.deps.libDir, String(WAKE_CONF[this.settings().sensitivity])]);
    this.worker = worker;
    let werr = '';
    worker.stderr?.on('data', (d: Buffer) => (werr = (werr + d.toString()).slice(-500)));
    worker.stdin?.on('error', () => undefined);
    worker.on('error', (e) => this.worker === worker && this.fail(cam.name, `Nie mogę uruchomić rozpoznawania mowy: ${e.message}`));
    worker.on('close', (code) => {
      if (this.worker !== worker) return;
      this.fail(cam.name, `Rozpoznawanie mowy zakończyło się (kod ${code}). ${werr.trim().split('\n').pop() ?? ''}`.trim());
    });
    createInterface({ input: worker.stdout! }).on('line', (line) => {
      let msg: { ready?: boolean; wake?: boolean; command?: string; free?: string };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (this.worker !== worker) return;
      if (msg.ready) {
        void this.pushGrammar().then(() => this.startAudio(cam, url, worker));
      } else if (msg.wake) {
        this.status.last_wake = this.now();
      } else if (typeof msg.command === 'string') {
        this.busy = this.busy.then(() => this.onCommand(msg.command ?? '', msg.free ?? '')).catch(() => undefined);
      }
    });
  }

  private startAudio(cam: CameraConfig, url: string, worker: ChildProcess): void {
    if (this.worker !== worker) return;
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      ...(url.toLowerCase().startsWith('rtsp://') ? ['-rtsp_transport', 'tcp'] : []),
      '-timeout', '10000000',
      '-i', url,
      '-vn', '-sn', '-dn',
      '-ac', '1', '-ar', String(SAMPLE_RATE),
      '-f', 's16le', 'pipe:1',
    ];
    const ff = this.spawnFn(this.deps.ffmpegPath || 'ffmpeg', args);
    this.ffmpeg = ff;
    let ferr = '';
    ff.stderr?.on('data', (d: Buffer) => (ferr = (ferr + d.toString()).slice(-500)));
    ff.stdin?.on('error', () => undefined);
    ff.on('error', (e) => this.ffmpeg === ff && this.fail(cam.name, `Nie mogę uruchomić ffmpeg: ${e.message}`));
    ff.on('close', (code) => {
      if (this.ffmpeg !== ff) return;
      const tail = ferr.trim().split('\n').pop() ?? '';
      const noAudio = /does not contain any stream|matches no streams|output file.*no.*stream/i.test(ferr);
      console.warn(`[GŁOS/KAMERA] ${maskUrl(url)}: ffmpeg zakończony (kod ${code ?? 'sygnał'})${tail ? `: ${maskUrl(tail)}` : ''}`);
      this.fail(cam.name, noAudio ? 'Kamera nie przysyła dźwięku (włącz mikrofon w ustawieniach kamery).' : 'Połączenie z kamerą przerwane — łączę ponownie.');
    });
    ff.stdout!.on('data', (chunk: Buffer) => {
      if (this.worker !== worker || !worker.stdin?.writable) return;
      this.lastAudio = this.now();
      if (this.status.state !== 'listening') {
        this.failures = 0;
        this.setState('listening', cam.name, null);
      }
      const head = Buffer.alloc(5);
      head.write('A', 0, 'latin1');
      head.writeUInt32LE(chunk.length, 1);
      worker.stdin.write(Buffer.concat([head, chunk]));
    });
  }

  private async pushGrammar(): Promise<void> {
    const w = this.worker;
    if (!w?.stdin?.writable) return;
    this.grammarAt = this.now();
    const words = await this.deps.grammar().catch(() => [] as string[]);
    const g = JSON.stringify([...new Set([...words, 'hej', 'dom'])]);
    if (g === this.lastGrammar || this.worker !== w || !w.stdin?.writable) return;
    this.lastGrammar = g;
    const data = Buffer.from(g, 'utf8');
    const head = Buffer.alloc(5);
    head.write('G', 0, 'latin1');
    head.writeUInt32LE(data.length, 1);
    w.stdin.write(Buffer.concat([head, data]));
  }

  private async onCommand(text: string, free: string): Promise<void> {
    const reminder = /przypomn/.test(free);
    const heard = stripWake((reminder ? free : '') || text || free);
    if (!heard) return;
    const r = await this.deps.handle(heard.slice(0, 300)).catch(
      (e: unknown): VoiceReply => ({ ok: false, reply: `Nie udało się: ${e instanceof Error ? e.message : String(e)}`, intent: 'unknown', devices: [] }),
    );
    this.status.history = [{ at: this.now(), heard, reply: r.reply, ok: r.ok }, ...this.status.history].slice(0, HISTORY);
    // Komunikat na telewizorze trwa kilka sekund — nie czekamy na niego z następnym poleceniem
    if (this.settings().reply_tv && r.reply) {
      void this.deps.say(r.reply, r.devices ?? []).catch((e: unknown) => console.warn(`[GŁOS/KAMERA] Odpowiedź na telewizorze nieudana: ${e instanceof Error ? e.message : String(e)}`));
    }
  }

  private stopProcesses(): void {
    const ff = this.ffmpeg;
    const w = this.worker;
    this.ffmpeg = null;
    this.worker = null;
    this.runningFor = null;
    ff?.kill('SIGKILL');
    w?.kill();
  }
}

/** Czy strumień RTSP ma ścieżkę dźwięku (ffprobe, bez zapisu czegokolwiek). */
export function probeAudio(url: string, ffprobe = 'ffprobe', timeoutMs = 15_000): Promise<boolean | null> {
  return new Promise((resolve) => {
    const args = [
      '-v', 'error',
      ...(url.toLowerCase().startsWith('rtsp://') ? ['-rtsp_transport', 'tcp'] : []),
      '-timeout', '8000000',
      '-show_entries', 'stream=codec_type', '-of', 'json', url,
    ];
    let out = '';
    let done = false;
    const proc = spawn(ffprobe, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    const finish = (v: boolean | null) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      proc.kill('SIGKILL');
      resolve(v);
    };
    const t = setTimeout(() => finish(null), timeoutMs);
    proc.stdout!.on('data', (d: Buffer) => (out += d.toString()));
    proc.on('error', () => finish(null));
    proc.on('close', (code) => {
      try {
        const streams = (JSON.parse(out || '{}') as { streams?: { codec_type?: string }[] }).streams ?? [];
        finish(code === 0 || streams.length ? streams.some((s) => s.codec_type === 'audio') : null);
      } catch {
        finish(null);
      }
    });
  });
}
