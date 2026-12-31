import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface, type Interface } from 'node:readline';
import type { CameraConfig } from '../cctv/service';
import { maskUrl } from '../cctv/service';
import type { VoiceReply } from './service';
import type { AccountAccess } from '../../app/models/access.models';
import { SAMPLE_RATE, VERB_FIX_PY } from './stt';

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
  /** Kamery z mikrofonem — każda słucha osobno. */
  camera_ids: string[];
  /** Odpowiedź głosem na telewizorach z ustawień komunikatów. */
  reply_tv: boolean;
  sensitivity: Sensitivity;
  /** Wzmocnienie dźwięku kamery w dB (id kamery → 0–30); cicha kamera słabo słyszy „hej dom”. */
  gain_db: Record<string, number>;
  /** Filtr WebRTC (wyciszanie stałego szumu + wyrównanie głośności) przed rozpoznawaniem. */
  noise_filter: boolean;
}

export const DEFAULT_CAMERA_LISTEN: CameraListenSettings = { enabled: false, camera_ids: [], reply_tv: false, sensitivity: 'normal', gain_db: {}, noise_filter: true };

export const MAX_GAIN_DB = 30;

/** Najwięcej kamer naraz — każda to osobny model mowy w pamięci (~220 MB). */
export const MAX_LISTEN_CAMERAS = 4;

/** Najmniejsza pewność modelu dla słów „hej” i „dom”. */
export const WAKE_CONF: Record<Sensitivity, number> = { low: 0.9, normal: 0.75, high: 0.55 };

/** Filtr WebRTC: docelowy poziom wzmocnienia (dBFS poniżej pełnej skali) i siła wyciszania szumu (0–4). */
const AGC_DBFS = 12;
const NS_LEVEL = 3;

function cameraIds(v: unknown): string[] {
  const list = Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
  const ids = list.filter((x): x is string => typeof x === 'string').map((x) => x.trim().slice(0, 64)).filter(Boolean);
  return [...new Set(ids)].slice(0, MAX_LISTEN_CAMERAS);
}

export function sanitizeCameraListen(input: unknown, cur: CameraListenSettings): CameraListenSettings {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const out = { ...cur, camera_ids: [...cur.camera_ids], gain_db: { ...cur.gain_db } };
  if ('enabled' in o) out.enabled = o['enabled'] === true;
  if ('camera_ids' in o) out.camera_ids = cameraIds(o['camera_ids']);
  else if ('camera_id' in o) out.camera_ids = cameraIds(o['camera_id']); // stary zapis: jedna kamera
  if ('reply_tv' in o) out.reply_tv = o['reply_tv'] === true;
  if ('noise_filter' in o) out.noise_filter = o['noise_filter'] !== false;
  if ('gain_db' in o) {
    const g = o['gain_db'];
    out.gain_db = {};
    if (g && typeof g === 'object' && !Array.isArray(g)) {
      for (const [id, v] of Object.entries(g as Record<string, unknown>).slice(0, 16)) {
        const n = Math.round(Number(v));
        if (id.length <= 64 && Number.isFinite(n) && n > 0) out.gain_db[id] = Math.min(MAX_GAIN_DB, n);
      }
    }
  }
  if ('sensitivity' in o) {
    const s = o['sensitivity'];
    if (s === 'low' || s === 'normal' || s === 'high') out.sensitivity = s;
  }
  return out;
}

/** Ustawienia z bazy, także w starym kształcie `{camera_id}`. */
export function loadCameraListen(stored: unknown): CameraListenSettings {
  return sanitizeCameraListen(stored, DEFAULT_CAMERA_LISTEN);
}

/** Usuwa „hej dom” (i wszystko przed nim) z początku rozpoznania. */
export function stripWake(text: string): string {
  const t = text.replace(/\[unk\]/g, ' ').replace(/\s+/g, ' ').trim();
  const m = /(^|\s)hej\s+dom(\s|$)/i.exec(t);
  // resztka wybudzenia na początku („dom włącz telewizor”) — polecenia nie zaczynają się od „hej” ani „dom”
  // „hbo” na początku to przesłyszane „hej dom” z nagrania sprzed polecenia („hbo obróć kamerę na korytarz”)
  const rest = (m ? t.slice(m.index + m[0].length) : t)
    .trim()
    .replace(/^(hej\s+)?dom(\s+|$)/i, '')
    .replace(/^hej(\s+|$)/i, '')
    .replace(/^hbo\s+(?=\S)/i, '');
  // przypadkowe słowo przed czasownikiem („video wyłącz światła”) — szum albo oddech po „hej dom”
  const VERB = '(?:włącz|wyłącz|zapal|zgaś)(?:\\s|$)';
  return rest.replace(new RegExp(`^(?!${VERB})\\S+\\s+(?=${VERB})`, 'i'), '');
}

export interface HeardEntry {
  at: number;
  /** Kamera, która usłyszała polecenie. */
  camera: string;
  heard: string;
  reply: string;
  ok: boolean;
}

export type ListenState = 'off' | 'starting' | 'listening' | 'error';

export interface CameraListenStatus {
  id: string;
  name: string;
  state: ListenState;
  message: string | null;
  last_wake: number | null;
  /** Wzmocnienie (dB) i poziom dźwięku z ostatnich 10 s, już po wzmocnieniu (dBFS). */
  gain_db: number;
  level: { peak_db: number; rms_db: number } | null;
  /** Czy filtr WebRTC działa w tym nasłuchu (null — jeszcze nie wiadomo). */
  noise_filter?: boolean | null;
}

export interface ListenStatus {
  /** Podsumowanie: listening, gdy słucha choć jedna kamera. */
  state: ListenState;
  /** Komunikat wspólny (np. brak Vosk, brak wybranej kamery). */
  message: string | null;
  cameras: CameraListenStatus[];
  /** Ostatnie „hej dom” (ms) w dowolnej kamerze, nawet bez polecenia. */
  last_wake: number | null;
  history: HeardEntry[];
}

/** Słowa polecenia bez „hej dom” — do porównania, czy dwie kamery usłyszały to samo. */
function wordsOf(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/\s+/).filter((w) => w.length > 1));
}

/** Podobne polecenia (połowa wspólnych słów) — ta sama wypowiedź usłyszana przez dwie kamery. */
export function samePhrase(a: string, b: string): boolean {
  const x = wordsOf(a);
  const y = wordsOf(b);
  if (!x.size || !y.size) return a.trim() === b.trim();
  let common = 0;
  for (const w of x) if (y.has(w)) common++;
  return common / new Set([...x, ...y]).size >= 0.5;
}

/**
 * Słowa-wabiki w słowniku czuwania: zwykła mowa trafia w nie zamiast w „hej dom”. W teście na 48 zdaniach
 * bez „hej dom” (dwa głosy, jakość kamery) fałszywe wybudzenia spadły z 8 do 2, a wszystkie 12 prawdziwych
 * „hej dom” dalej działa. Bez osobnych „hej”/„dom” i słów podobnych do „hej” („tej”, „jej”) — te podbierały wybudzenie.
 */
export const WAKE_DECOYS =
  'domu domy do tom ton dam nie tak to co jak jest dobrze dzień dobry okej no ale w na że się tam tu teraz już mam ma chodź daj halo cześć hejka dzięki proszę dobra mama tata jeden dwa trzy pięć wiem idę ten ta jaki jaka gdzie kiedy ile raz oj aj ho ha he aha ok domek domowy'.split(
    ' ',
  );

/**
 * Proces Pythona: na wejściu ramki [typ 1 B][długość 4 B LE][dane]; typ A = PCM, G = słownik (JSON),
 * R = porzuć to, co słyszane (np. hałas silnika obracającej się kamery), C = wejdź od razu w tryb
 * polecenia z pominięciem „hej dom” („naciśnij i mów” z telefonu).
 * Na wyjściu linie JSON: ready, wake, command {text, free}.
 *
 * Czuwanie: mały słownik „hej dom” + [unk] i pewność słów. Gdy zdanie zawiera „hej dom”, to samo
 * nagranie przechodzi jeszcze raz przez słownik poleceń — „hej dom zgaś światło” jednym tchem
 * daje od razu polecenie. Samo „hej dom” → słuchamy następnego zdania (do 8 s).
 */
const WORKER = String.raw`
import sys, json, struct, array, math
sys.path.insert(0, sys.argv[2])
from vosk import Model, KaldiRecognizer, SetLogLevel
SetLogLevel(-1)
RATE = ${SAMPLE_RATE}
model = Model(sys.argv[1])
conf = float(sys.argv[3])
grammar = None
# filtr WebRTC (webrtc-noise-gain): wycisza stały szum (szum, przydźwięk) i wyrównuje głośność;
# głosów nie rozdziela — telewizor czy rozmowa to też mowa. Ramki po 10 ms (320 bajtów).
try:
    from webrtc_noise_gain import AudioProcessor
except Exception:
    AudioProcessor = None
FILTER = len(sys.argv) > 4 and sys.argv[4] == "1" and AudioProcessor is not None
def new_apm():
    return AudioProcessor(${AGC_DBFS}, ${NS_LEVEL}) if FILTER else None
apm = new_apm()
apm_rest = b""
def clean(data):
    global apm_rest
    if apm is None:
        return data
    buf = apm_rest + data
    n = len(buf) // 320 * 320
    apm_rest = buf[n:]
    out = bytearray()
    for i in range(0, n, 320):
        out += apm.Process10ms(buf[i:i + 320]).audio
    return bytes(out)
def wake_rec():
    r = KaldiRecognizer(model, RATE, json.dumps(["hej dom", "[unk]"] + ${JSON.stringify(WAKE_DECOYS)}, ensure_ascii=False))
    r.SetWords(True)
    return r
def recognize(audio, g):
    r = KaldiRecognizer(model, RATE, json.dumps(g + ["[unk]"], ensure_ascii=False)) if g else KaldiRecognizer(model, RATE)
    for i in range(0, len(audio), 8000):
        r.AcceptWaveform(bytes(audio[i:i+8000]))
    return " ".join(json.loads(r.FinalResult()).get("text", "").replace("[unk]", " ").split())
def emit(o):
    print(json.dumps(o, ensure_ascii=False), flush=True)
${VERB_FIX_PY}
def finish(audio, must=False, pause=0):
    # zwraca 0 = polecenie wysłane, inaczej: po jakiej ciszy (bajty) sprawdzić ponownie
    text = recognize(audio, grammar) if grammar else ""
    if must and grammar and not any(len(w) >= 3 for w in text.split()):
        return NEVER # stuk albo sygnał telefonu, nie słowa — czekamy na zmianę tekstu
    if pause < PAUSE_LONG and text and UNFINISHED.match(text.split()[-1]):
        return PAUSE_LONG # słownik słyszy dokładniej: zdanie jednak urwane
    if text:
        text = verb_fix(audio, text, recognize)
    free = recognize(audio, None) if (not text or "przypomn" in text or text.strip() in ("hej dom", "hej", "dom")) else ""
    emit({"command": text, "free": free})
    return 0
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
# Koniec polecenia = rozpoznawany tekst przestał się zmieniać. Sama głośność nie wystarczy: jeden stuk
# po zdaniu wyglądał jak dalsza mowa i polecenie czekało do limitu 12 s. Progi w bajtach:
SEC = RATE * 2
PAUSE_WAKE = int(SEC * 1.2)
PAUSE_DIRECT = int(SEC * 0.7)
# zdanie wyraźnie urwane („włącz…”, „zapal światło…”, „…w”) albo przypomnienie — ktoś jeszcze mówi
PAUSE_LONG = int(SEC * 1.6)
NEVER = 1 << 40
UNFINISHED = _re.compile(r"^(włącz|wyłącz|zapal|zgaś|ustaw|obróć|światł.|oświetlenie|lamp.|w|we|na|i|oraz|u|do|o|od|za|po|z|ze)$")
# głośno, choć bez nowych słów (przeciągnięta sylaba albo hałas) — czekamy najwyżej tyle dłużej
VOICE_EXTRA = int(SEC * 0.8)
FRAME = RATE * 2 // 50
direct = False
done_text = ""
last_text = ""
since_text = 0
since_voice = 0
next_check = 0
levels = []
loud = 0
def voiced(data):
    # mowa = ramka 20 ms o 15 dB głośniejsza od tła (dolne 20% ostatnich 5 s), co najmniej 3 ramki z rzędu
    global loud
    out = False
    for i in range(0, len(data) - FRAME + 1, FRAME):
        a = array.array("h", data[i:i + FRAME])
        db = 10 * math.log10(max(1.0, sum(x * x for x in a) / len(a)))
        levels.append(db)
        if len(levels) > 250:
            del levels[0]
        floor = sorted(levels)[len(levels) // 5]
        loud = loud + 1 if db > floor + 15 else 0
        out = out or loud >= 3
    return out
def cmd_feed(data):
    global cbuf, done_text, last_text, since_text, since_voice, next_check
    cbuf += data
    since_voice = 0 if voiced(data) else since_voice + len(data)
    since_text += len(data)
    if cmd.AcceptWaveform(data):
        done_text = (done_text + " " + json.loads(cmd.Result()).get("text", "")).strip()
        last_text = done_text
        return
    part = json.loads(cmd.PartialResult()).get("partial", "")
    text = (done_text + " " + part).strip()
    if part and text != last_text:
        last_text = text
        since_text = 0
        next_check = 0
def cmd_done():
    if not last_text:
        return False
    if len(cbuf) >= SEC * 12:
        return True
    if UNFINISHED.match(last_text.split()[-1]) or "przypom" in last_text:
        need = PAUSE_LONG
    else:
        need = PAUSE_DIRECT if direct else PAUSE_WAKE
    if since_text < max(need, next_check):
        return False
    return since_voice >= SEC * 3 // 10 or since_text >= need + VOICE_EXTRA
pre = b""
def start_cmd(seed, prefix, now=False):
    global mode, cmd, cbuf, loud, pre, direct, done_text, last_text, since_text, since_voice, next_check
    mode = "cmd"
    pre = prefix
    direct = now
    loud = 0
    cmd = KaldiRecognizer(model, RATE)
    cbuf = bytearray()
    done_text = ""
    last_text = ""
    since_text = 0
    since_voice = 0
    next_check = 0
    for i in range(0, len(seed), 8000):
        cmd_feed(seed[i:i + 8000])
emit({"ready": True, "filter": FILTER})
while True:
    t, n = struct.unpack("<cI", read(5))
    payload = read(n)
    if t == b"G":
        grammar = json.loads(payload.decode("utf-8")) or None
        continue
    if t == b"R":
        mode = "wake"
        rec = wake_rec()
        utt = bytearray()
        fed = 0
        utt_start = 0
        levels.clear()
        apm = new_apm()
        apm_rest = b""
        continue
    if t == b"C":
        # „naciśnij i mów": wejście od razu w tryb polecenia (bez „hej dom"); kolejne ramki A to polecenie
        start_cmd(b"", b"", True)
        continue
    payload = clean(payload)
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
                # polecenie zaczyna się tuż po „dom” (jednym tchem albo po pauzie); nie kończymy go
                # razem z tym zdaniem — pauza w środku polecenia nie może go uciąć
                off = int(float(items[last + 1].get("end", 0)) * RATE) * 2 - utt_start
                # do rozpoznania idzie też „hej dom” przed poleceniem — granica słów bywa nieostra,
                # a resztka „dom” na początku nagrania psuje czasownik
                off = max(0, off)
                start_cmd(bytes(utt[off:]), bytes(utt[max(0, off - RATE * 3):off]))
            utt = bytearray()
            utt_start = fed
    else:
        cmd_feed(payload)
        end = False
        if cmd_done():
            full = len(cbuf) >= SEC * 12
            next_check = finish(pre + bytes(cbuf), direct and not full, PAUSE_LONG if full else since_text)
            end = next_check == 0
        if not end and len(cbuf) >= SEC * 8 and (next_check == NEVER or not last_text):
            # nic zrozumiałego przez 8 s; przy „naciśnij i mów” mówimy o tym od razu
            if direct:
                emit({"command": "", "free": ""})
            end = True
        if end:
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
  /** source: skąd polecenie — mikrofon kamery (słyszy każdy) albo zalogowana przeglądarka/telefon. */
  handle: (text: string, source?: 'camera' | 'browser', access?: AccountAccess | null) => Promise<VoiceReply>;
  /** `exclude`: urządzenia, których dotyczyło polecenie — „wyłącz telewizor” nie może go budzić komunikatem. */
  say: (text: string, exclude: string[]) => Promise<unknown>;
  python: string;
  libDir: string;
  modelDir: string;
  ffmpegPath?: string;
  /** Trzymaj jeden proces z załadowanym modelem (~240 MB) — „naciśnij i mów” słucha wtedy od razu. */
  keepWarm?: boolean;
  spawn?: (cmd: string, args: string[]) => ChildProcess;
  now?: () => number;
}

const HISTORY = 15;

/** Proces rozpoznawania dla telefonu/przeglądarki; `ready` = model już w pamięci. */
interface VoiceWorker {
  proc: ChildProcess;
  lines: Interface;
  ready: boolean;
  stderr: string;
}
/** Polecenie dłuższe niż tyle słów (bez przypomnień) to szum rozmowy, nie polecenie. */
export const MAX_COMMAND_WORDS = 10;
const STALL_MS = 30_000;
/** Wyciszenie nasłuchu przy obrocie kamery (przejazd, ruch ciągły, zapas po zatrzymaniu). */
export const PTZ_QUIET_GO_MS = 8_000;
export const PTZ_QUIET_MOVE_MS = 30_000;
export const PTZ_QUIET_AFTER_MS = 2_500;
/**
 * Hałas silnika, gdy kamera obraca się sama (własne śledzenie): przesterowanie mikrofonu.
 * Ramka 20 ms jest przesterowana, gdy jej szczyt sięga NOISE_CLIP (−1 dBFS); hałas = co najmniej
 * NOISE_MIN_CLIPPED takich ramek wśród ostatnich NOISE_WINDOW (1 s). Silnik hałasuje bez przerwy,
 * a głośna mowa tuż przy kamerze też przesterowuje, ale ma przerwy między sylabami i słowami —
 * stąd wysoki próg (70% ramek przez sekundę).
 */
export const NOISE_CLIP = 29_000;
export const NOISE_WINDOW = 50;
export const NOISE_MIN_CLIPPED = 35;
const NOISE_FRAME = SAMPLE_RATE / 50;
const GRAMMAR_REFRESH_MS = 5 * 60_000;
/** To samo polecenie z innej kamery w tym czasie = ta sama wypowiedź, nie wykonujemy drugi raz. */
export const DUPLICATE_MS = 5_000;

interface ChannelHost {
  deps: CameraListenerDeps;
  spawnFn: (cmd: string, args: string[]) => ChildProcess;
  now: () => number;
  sensitivity: () => Sensitivity;
  noiseFilter: () => boolean;
  gain: (id: string) => number;
  onWake: (ch: Channel) => void;
  onCommand: (ch: Channel, text: string, free: string) => void;
}

/** Wynik polecenia usłyszanego w przeglądarce (do pokazania i odczytania na tym urządzeniu). */
export interface BrowserResult {
  heard: string;
  reply: string;
  ok: boolean;
  /** To samo zdanie usłyszała też kamera i ono już zostało wykonane. */
  duplicate?: boolean;
}

export interface BrowserListen {
  /** PCM s16le 16 kHz mono z mikrofonu przeglądarki. */
  push(pcm: Buffer): void;
  close(): void;
}

/** Ile przeglądarek / telefonów może słuchać naraz (każda to osobny proces rozpoznawania, ~200 MB). */
export const MAX_BROWSER_LISTENERS = 3;

/** Ramka dla procesu Vosk: typ (A = dźwięk, G = słownik, R = porzuć, C = od razu polecenie) + długość + dane. */
function frame(type: 'A' | 'G' | 'R' | 'C', data: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0, 'latin1');
  head.writeUInt32LE(data.length, 1);
  return Buffer.concat([head, data]);
}

/** Słownik poleceń (z „hej dom”) jako JSON — pusty, gdy się nie zmienił od `last`. */
async function grammarFrame(deps: CameraListenerDeps, last: string): Promise<{ json: string; frame: Buffer | null }> {
  const words = await deps.grammar().catch(() => [] as string[]);
  const json = JSON.stringify([...new Set([...words, 'hej', 'dom'])]);
  return { json, frame: json === last ? null : frame('G', Buffer.from(json, 'utf8')) };
}

/** Nasłuch jednej kamery: własny ffmpeg i własny proces Vosk. */
class Channel {
  private ffmpeg: ChildProcess | null = null;
  private worker: ChildProcess | null = null;
  private lastAudio = 0;
  /** Poziom dźwięku: sekundy → największa próbka, suma kwadratów, liczba próbek (ostatnie 10 s). */
  private meter: { sec: number; peak: number; sq: number; n: number }[] = [];
  private lastGrammar = '';
  private grammarAt = 0;
  private retryAt = 0;
  private failures = 0;
  /** Do kiedy nie słuchać: kamera się obraca, a silnik zagłusza i przesterowuje mikrofon. */
  private quietUntil = 0;
  private lastMotion: 'go' | 'move' | 'stop' | null = null;
  /** Wykrywanie przesterowania: bieżąca ramka 20 ms i ostatnie ramki (1 = przesterowana). */
  private clipFrame = { n: 0, peak: 0 };
  private clipHistory: number[] = [];
  /** Bieżący epizod przesterowania (do wpisu w dzienniku: czas trwania). */
  private clipEpisode: { start: number; last: number } | null = null;
  status: CameraListenStatus;

  constructor(
    private readonly host: ChannelHost,
    readonly id: string,
    name: string,
  ) {
    this.status = { id, name, state: 'off', message: null, last_wake: null, gain_db: 0, level: null };
  }

  /** Co 15 s: start, zawieszenie, odświeżenie słownika. */
  check(cam: CameraConfig): void {
    this.status.name = cam.name;
    const now = this.host.now();
    if (this.worker) {
      if (now - this.lastAudio > (this.status.state === 'listening' ? STALL_MS : 3 * STALL_MS)) {
        this.fail('Kamera przestała przysyłać dźwięk — łączę ponownie.');
        return;
      }
      if (now - this.grammarAt > GRAMMAR_REFRESH_MS) void this.pushGrammar();
      return;
    }
    if (now < this.retryAt) return;
    this.launch(cam);
  }

  off(message: string | null, state: ListenState = 'off'): void {
    this.stop();
    this.setState(state, message);
  }

  /** Od zera (np. po zmianie ustawień). */
  reset(): void {
    this.stop();
    this.failures = 0;
    this.retryAt = 0;
  }

  stop(): void {
    const ff = this.ffmpeg;
    const w = this.worker;
    this.ffmpeg = null;
    this.worker = null;
    ff?.kill('SIGKILL');
    w?.kill();
  }

  private setState(state: ListenState, message: string | null): void {
    this.status = { ...this.status, state, message };
  }

  private fail(message: string): void {
    this.stop();
    this.failures++;
    this.retryAt = this.host.now() + Math.min(300_000, 10_000 * 2 ** Math.min(this.failures - 1, 5));
    this.setState('error', message);
  }

  private launch(cam: CameraConfig): void {
    const { deps } = this.host;
    if (!existsSync(deps.modelDir)) {
      this.setState('error', 'Brak modelu mowy na serwerze.');
      return;
    }
    const url = cam.url;
    this.meter = [];
    this.status.level = null;
    this.status.gain_db = this.host.gain(this.id);
    this.lastAudio = this.host.now();
    this.lastGrammar = '';
    this.setState('starting', 'Ładuję model mowy i łączę z kamerą…');

    const worker = this.host.spawnFn(deps.python, ['-I', '-c', WORKER, deps.modelDir, deps.libDir, String(WAKE_CONF[this.host.sensitivity()]), this.host.noiseFilter() ? '1' : '0']);
    this.worker = worker;
    let werr = '';
    worker.stderr?.on('data', (d: Buffer) => (werr = (werr + d.toString()).slice(-500)));
    worker.stdin?.on('error', () => undefined);
    worker.on('error', (e) => this.worker === worker && this.fail(`Nie mogę uruchomić rozpoznawania mowy: ${e.message}`));
    worker.on('close', (code) => {
      if (this.worker !== worker) return;
      this.fail(`Rozpoznawanie mowy zakończyło się (kod ${code}). ${werr.trim().split('\n').pop() ?? ''}`.trim());
    });
    createInterface({ input: worker.stdout! }).on('line', (line) => {
      let msg: { ready?: boolean; filter?: boolean; wake?: boolean; command?: string; free?: string };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (this.worker !== worker) return;
      if (msg.ready) {
        const filter = msg.filter === true;
        if (this.host.noiseFilter() && !filter && this.status.noise_filter !== false) console.warn(`[GŁOS/KAMERA] ${this.status.name}: filtr szumu WebRTC niedostępny na serwerze (brak webrtc_noise_gain) — słucham bez filtra.`);
        this.status.noise_filter = filter;
        void this.pushGrammar().then(() => this.startAudio(url, worker, this.status.gain_db));
      } else if (msg.wake) {
        this.status.last_wake = this.host.now();
        this.host.onWake(this);
      } else if (typeof msg.command === 'string') {
        this.host.onCommand(this, msg.command, msg.free ?? '');
      }
    });
  }

  private startAudio(url: string, worker: ChildProcess, gain: number): void {
    if (this.worker !== worker) return;
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      ...(url.toLowerCase().startsWith('rtsp://') ? ['-rtsp_transport', 'tcp'] : []),
      '-timeout', '10000000',
      '-i', url,
      '-vn', '-sn', '-dn',
      // wzmocnienie cichej kamery; ogranicznik nie pozwala przesterować głośnych dźwięków
      ...(gain > 0 ? ['-af', `volume=${gain}dB,alimiter=limit=0.9:level=0`] : []),
      '-ac', '1', '-ar', String(SAMPLE_RATE),
      '-f', 's16le', 'pipe:1',
    ];
    const ff = this.host.spawnFn(this.host.deps.ffmpegPath || 'ffmpeg', args);
    this.ffmpeg = ff;
    let ferr = '';
    ff.stderr?.on('data', (d: Buffer) => (ferr = (ferr + d.toString()).slice(-500)));
    ff.stdin?.on('error', () => undefined);
    ff.on('error', (e) => this.ffmpeg === ff && this.fail(`Nie mogę uruchomić ffmpeg: ${e.message}`));
    ff.on('close', (code) => {
      if (this.ffmpeg !== ff) return;
      const tail = ferr.trim().split('\n').pop() ?? '';
      const noAudio = /does not contain any stream|matches no streams|output file.*no.*stream/i.test(ferr);
      console.warn(`[GŁOS/KAMERA] ${maskUrl(url)}: ffmpeg zakończony (kod ${code ?? 'sygnał'})${tail ? `: ${maskUrl(tail)}` : ''}`);
      this.fail(noAudio ? 'Kamera nie przysyła dźwięku (włącz mikrofon w ustawieniach kamery).' : 'Połączenie z kamerą przerwane — łączę ponownie.');
    });
    ff.stdout!.on('data', (chunk: Buffer) => {
      if (this.worker !== worker || !worker.stdin?.writable) return;
      this.lastAudio = this.host.now();
      this.measure(chunk);
      if (this.status.state !== 'listening') {
        this.failures = 0;
        this.setState('listening', null);
      }
      // Hałas silnika w czasie obrotu nie trafia do rozpoznawania (ani do progu ciszy)
      const now = this.host.now();
      if (this.clipping(chunk)) {
        if (!this.quiet) worker.stdin.write(frame('R', Buffer.alloc(0)));
        if (!this.clipEpisode) this.clipEpisode = { start: now, last: now };
        this.clipEpisode.last = now;
        this.quietUntil = Math.max(this.quietUntil, now + PTZ_QUIET_AFTER_MS);
      }
      if (this.quiet) return;
      if (this.clipEpisode) {
        const sec = ((this.clipEpisode.last - this.clipEpisode.start) / 1000 + 1).toFixed(1);
        console.warn(`[GŁOS/KAMERA] ${this.status.name}: przesterowany mikrofon przez ok. ${sec} s (pewnie obrót kamery) — w tym czasie nie słuchałem.`);
        this.clipEpisode = null;
      }
      worker.stdin.write(frame('A', chunk));
    });
  }

  /**
   * Polecenie obrotu tej kamery: przejazd do pozycji wycisza nasłuch na PTZ_QUIET_GO_MS,
   * ruch ciągły aż do zatrzymania (najdłużej PTZ_QUIET_MOVE_MS), po zatrzymaniu jeszcze PTZ_QUIET_AFTER_MS
   * (dźwięk z kamery dochodzi z opóźnieniem).
   */
  ptzMotion(kind: 'go' | 'move' | 'stop'): void {
    const now = this.host.now();
    if (kind === 'go') this.quietUntil = Math.max(this.quietUntil, now + PTZ_QUIET_GO_MS);
    else if (kind === 'move') this.quietUntil = Math.max(this.quietUntil, now + PTZ_QUIET_MOVE_MS);
    else this.quietUntil = this.lastMotion === 'move' ? now + PTZ_QUIET_AFTER_MS : Math.max(this.quietUntil, now + PTZ_QUIET_AFTER_MS);
    this.lastMotion = kind;
  }

  /** Czy w tym fragmencie jest długie przesterowanie (hałas silnika, a nie mowa). */
  private clipping(chunk: Buffer): boolean {
    let hit = false;
    const f = this.clipFrame;
    for (let i = 0; i + 1 < chunk.length; i += 2) {
      const v = chunk.readInt16LE(i);
      const a = v < 0 ? -v : v;
      if (a > f.peak) f.peak = a;
      if (++f.n < NOISE_FRAME) continue;
      this.clipHistory.push(f.peak >= NOISE_CLIP ? 1 : 0);
      if (this.clipHistory.length > NOISE_WINDOW) this.clipHistory.shift();
      if (this.clipHistory.reduce((s, x) => s + x, 0) >= NOISE_MIN_CLIPPED) hit = true;
      f.n = 0;
      f.peak = 0;
    }
    return hit;
  }

  /** Czy nasłuch czeka, aż kamera skończy się obracać. */
  get quiet(): boolean {
    return this.host.now() < this.quietUntil;
  }

  /** Poziom dźwięku (do podglądu w panelu i doboru wzmocnienia). */
  private measure(chunk: Buffer): void {
    const sec = Math.floor(this.host.now() / 1000);
    let b = this.meter[this.meter.length - 1];
    if (!b || b.sec !== sec) {
      b = { sec, peak: 0, sq: 0, n: 0 };
      this.meter.push(b);
      this.meter = this.meter.filter((x) => sec - x.sec < 10);
    }
    for (let i = 0; i + 1 < chunk.length; i += 2) {
      const v = chunk.readInt16LE(i);
      const a = v < 0 ? -v : v;
      if (a > b.peak) b.peak = a;
      b.sq += v * v;
    }
    b.n += chunk.length >> 1;
    const n = this.meter.reduce((s, x) => s + x.n, 0);
    const peak = Math.max(...this.meter.map((x) => x.peak));
    const sq = this.meter.reduce((s, x) => s + x.sq, 0);
    const db = (x: number) => Math.max(-90, Math.round(20 * Math.log10(x / 32768)));
    this.status.level = n ? { peak_db: db(peak || 1), rms_db: db(Math.sqrt(sq / n) || 1) } : null;
  }

  private async pushGrammar(): Promise<void> {
    const w = this.worker;
    if (!w?.stdin?.writable) return;
    this.grammarAt = this.host.now();
    const g = await grammarFrame(this.host.deps, this.lastGrammar);
    if (!g.frame || this.worker !== w || !w.stdin?.writable) return;
    this.lastGrammar = g.json;
    w.stdin.write(g.frame);
  }
}

export class CameraListener {
  private readonly channels = new Map<string, Channel>();
  private message: string | null = null;
  private lastWake: number | null = null;
  private history: HeardEntry[] = [];
  /** Ostatnio przyjęte polecenia — do wykrycia tej samej wypowiedzi z drugiej kamery. */
  private recent: { at: number; camera: string; heard: string }[] = [];
  private tick: ReturnType<typeof setInterval> | null = null;
  private busy: Promise<unknown> = Promise.resolve();
  /** Załadowany zapas dla „naciśnij i mów” (patrz keepWarm). */
  private spare: VoiceWorker | null = null;
  /** Otwarte nasłuchy z przeglądarek. */
  private readonly browsers = new Set<string>();
  private browserSeq = 0;
  private readonly host: ChannelHost;
  private readonly now: () => number;

  constructor(private readonly deps: CameraListenerDeps) {
    this.now = deps.now ?? Date.now;
    this.host = {
      deps,
      spawnFn: deps.spawn ?? ((cmd, args) => spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', PYTHONIOENCODING: 'utf-8' } })),
      now: this.now,
      sensitivity: () => this.settings().sensitivity,
      noiseFilter: () => this.settings().noise_filter,
      gain: (id) => this.settings().gain_db[id] ?? 0,
      onWake: () => (this.lastWake = this.now()),
      onCommand: (ch, text, free) => this.queueCommand(ch, text, free),
    };
  }

  settings(): CameraListenSettings {
    return this.deps.getSettings();
  }

  setSettings(input: unknown): CameraListenSettings {
    const s = sanitizeCameraListen(input, this.settings());
    if (s.enabled && !s.camera_ids.length) throw new Error('Wybierz kamerę z mikrofonem.');
    if (s.camera_ids.some((id) => !this.deps.cameras().some((c) => c.id === id))) throw new Error('Nie ma takiej kamery.');
    this.deps.saveSettings(s);
    for (const ch of this.channels.values()) ch.reset();
    this.check();
    return s;
  }

  info(): ListenStatus {
    const cams = [...this.channels.values()].map((c) => ({ ...c.status }));
    const states = cams.map((c) => c.state);
    const state: ListenState = states.includes('listening')
      ? 'listening'
      : states.includes('error') || (this.message && this.settings().enabled)
        ? 'error'
        : states.includes('starting')
          ? 'starting'
          : 'off';
    return { state, message: this.message, cameras: cams, last_wake: this.lastWake, history: [...this.history] };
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
    for (const ch of this.channels.values()) ch.stop();
    this.spare?.proc.kill();
    this.spare = null;
  }

  private spawnVoice(): VoiceWorker {
    const { deps } = this.host;
    // przeglądarka sama wycisza szum i wyrównuje głośność (getUserMedia) — drugi filtr niepotrzebny
    const proc = this.host.spawnFn(deps.python, ['-I', '-c', WORKER, deps.modelDir, deps.libDir, String(WAKE_CONF[this.settings().sensitivity]), '0']);
    const w: VoiceWorker = { proc, lines: createInterface({ input: proc.stdout! }), ready: false, stderr: '' };
    w.lines.once('line', () => (w.ready = true)); // pierwsza linia to zawsze {"ready"}
    proc.stderr?.on('data', (d: Buffer) => (w.stderr = (w.stderr + d.toString()).slice(-500)));
    proc.stdin?.on('error', () => undefined);
    const gone = () => {
      if (this.spare === w) this.spare = null;
    };
    proc.on('error', gone);
    proc.on('close', gone);
    return w;
  }

  /** Uzupełnia zapas; nieudany start ponowi się przy następnym sprawdzeniu (co 15 s). */
  private keepSpare(): void {
    if (!this.deps.keepWarm || !this.tick || this.spare || !this.deps.sttAvailable() || !existsSync(this.deps.modelDir)) return;
    this.spare = this.spawnVoice();
  }

  /** Co 15 s: które kamery mają słuchać (włączone i w harmonogramie), zawieszenia, słownik. */
  check(): void {
    this.keepSpare();
    const s = this.settings();
    const ids = s.enabled ? s.camera_ids : [];
    for (const [id, ch] of this.channels) {
      if (!ids.includes(id)) {
        ch.stop();
        this.channels.delete(id);
      }
    }
    this.message = s.enabled && !ids.length ? 'Nie ma wybranej kamery.' : null;
    const stt = this.deps.sttAvailable();
    if (s.enabled && !stt) this.message = 'Brak rozpoznawania mowy na serwerze (Vosk).';
    const all = this.deps.cameras();
    for (const id of ids) {
      const cam = all.find((c) => c.id === id);
      let ch = this.channels.get(id);
      if (!ch) {
        ch = new Channel(this.host, id, cam?.name ?? 'usunięta kamera');
        this.channels.set(id, ch);
      }
      if (!cam) ch.off('Tej kamery nie ma już w panelu.', 'error');
      else if (cam.enabled === false || !this.deps.isActive(cam)) ch.off('Kamera jest wyłączona albo poza harmonogramem.');
      else if (!stt) ch.off(null);
      else ch.check(cam);
    }
  }

  /** Kamera dostała polecenie obrotu — jej nasłuch przeczeka hałas silnika. */
  ptzMotion(cameraId: string, kind: 'go' | 'move' | 'stop'): void {
    this.channels.get(cameraId)?.ptzMotion(kind);
  }

  private queueCommand(ch: Channel, text: string, free: string): void {
    this.queue(ch.id, ch.status.name, text, free, true);
  }

  /**
   * Polecenie z dowolnego źródła (kamera, przeglądarka). Ta sama wypowiedź z innego źródła
   * w ciągu kilku sekund wykonuje się raz.
   */
  private queue(source: string, name: string, text: string, free: string, tv: boolean, done?: (r: BrowserResult) => void, access: AccountAccess | null = null): void {
    const reminder = /przypomn/.test(free);
    const heard = stripWake((reminder ? free : '') || text || free);
    if (!heard) return done?.({ heard: '', reply: 'Nie dosłyszałem polecenia.', ok: false });
    const now = this.now();
    this.recent = this.recent.filter((r) => now - r.at < DUPLICATE_MS);
    if (this.recent.some((r) => r.camera !== source && samePhrase(r.heard, heard))) {
      return done?.({ heard, reply: 'To polecenie usłyszała też kamera — już je wykonuję.', ok: true, duplicate: true });
    }
    this.recent.push({ at: now, camera: source, heard });
    this.busy = this.busy
      .then(() => this.onCommand(name, heard, tv, source.startsWith('browser:') ? 'browser' : 'camera', access))
      .then((r) => done?.({ heard, reply: r.reply, ok: r.ok }))
      .catch(() => undefined);
  }

  /**
   * Nasłuch „hej dom” z mikrofonu przeglądarki lub aplikacji: osobny proces rozpoznawania na czas
   * otwartej karty. Działa niezależnie od nasłuchu w kamerach.
   */
  openBrowser(name: string, access: AccountAccess | null, on: { ready(): void; wake(): void; result(r: BrowserResult): void; error(message: string): void }, opts?: { command?: boolean }): BrowserListen {
    const { deps } = this.host;
    if (!deps.sttAvailable() || !existsSync(deps.modelDir)) throw new Error('Brak rozpoznawania mowy na serwerze (Vosk).');
    if (this.browsers.size >= MAX_BROWSER_LISTENERS) throw new Error(`Naraz może słuchać najwyżej ${MAX_BROWSER_LISTENERS} przeglądarek lub telefonów.`);
    const id = `browser:${++this.browserSeq}`;
    // zapas tylko dla „naciśnij i mów”: tam liczy się każda chwila, a czułość „hej dom” nie ma znaczenia
    const warm = opts?.command ? this.spare : null;
    if (warm) this.spare = null;
    const vw = warm ?? this.spawnVoice();
    const worker = vw.proc;
    let open = true;
    let ready = false;
    let lastGrammar = '';
    let grammarAt = 0;
    const close = () => {
      if (!open) return;
      open = false;
      this.browsers.delete(id);
      worker.kill();
      if (opts?.command) this.keepSpare();
    };
    const pushGrammar = async () => {
      grammarAt = this.now();
      const g = await grammarFrame(deps, lastGrammar);
      if (!open || !g.frame || !worker.stdin?.writable) return;
      lastGrammar = g.json;
      worker.stdin.write(g.frame);
    };
    this.browsers.add(id);
    worker.on('error', (e) => {
      if (open) on.error(`Nie mogę uruchomić rozpoznawania mowy: ${e.message}`);
      close();
    });
    worker.on('close', (code) => {
      if (open) on.error(`Rozpoznawanie mowy zakończyło się (kod ${code}). ${vw.stderr.trim().split('\n').pop() ?? ''}`.trim());
      close();
    });
    const onReady = () =>
      void pushGrammar().then(() => {
        // „naciśnij i mów": po załadowaniu słownika wchodzimy od razu w polecenie, bez „hej dom"
        if (open && opts?.command && worker.stdin?.writable) worker.stdin.write(frame('C', Buffer.alloc(0)));
        ready = true;
        if (open) on.ready();
      });
    vw.lines.on('line', (line) => {
      let msg: { ready?: boolean; wake?: boolean; command?: string; free?: string };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!open) return;
      if (msg.ready) onReady();
      else if (msg.wake) {
        this.lastWake = this.now();
        on.wake();
      } else if (typeof msg.command === 'string') {
        this.queue(id, name, msg.command, msg.free ?? '', false, (r) => open && on.result(r), access);
      }
    });
    if (vw.ready) onReady();
    return {
      push: (pcm) => {
        if (!open || !ready || !worker.stdin?.writable || !pcm.length) return;
        if (this.now() - grammarAt > GRAMMAR_REFRESH_MS) void pushGrammar();
        worker.stdin.write(frame('A', pcm.length % 2 ? pcm.subarray(0, pcm.length - 1) : pcm));
      },
      close,
    };
  }

  private async onCommand(camera: string, heard: string, tv = true, source: 'camera' | 'browser' = 'camera', access: AccountAccess | null = null): Promise<VoiceReply> {
    // Długi ciąg słów to rozmowa albo telewizor w tle, nie polecenie — nie zgadujemy, co z niego wykonać
    const words = heard.split(/\s+/).filter(Boolean).length;
    const r = words > MAX_COMMAND_WORDS && !/przypomn/.test(heard)
      ? { ok: false, reply: 'Usłyszałem za dużo słów naraz — pewnie rozmowę w tle. Powtórz samo polecenie.', intent: 'unknown' as const, devices: [] }
      : await this.deps.handle(heard.slice(0, 300), source, access).catch(
      (e: unknown): VoiceReply => ({ ok: false, reply: `Nie udało się: ${e instanceof Error ? e.message : String(e)}`, intent: 'unknown', devices: [] }),
    );
    this.history = [{ at: this.now(), camera, heard, reply: r.reply, ok: r.ok }, ...this.history].slice(0, HISTORY);
    // Komunikat na telewizorze trwa kilka sekund — nie czekamy na niego z następnym poleceniem
    if (tv && this.settings().reply_tv && r.reply) {
      void this.deps.say(r.reply, r.devices ?? []).catch((e: unknown) => console.warn(`[GŁOS/KAMERA] Odpowiedź na telewizorze nieudana: ${e instanceof Error ? e.message : String(e)}`));
    }
    return r;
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
