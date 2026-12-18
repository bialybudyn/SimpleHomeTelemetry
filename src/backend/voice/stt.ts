import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { SPOKEN_STANDINS } from './parse';

/**
 * Rozpoznawanie mowy offline: Vosk (polski model) w długo działającym procesie Pythona.
 * Nagranie nie opuszcza serwera. Przyjmuje surowy PCM 16 kHz, 16 bit, mono.
 *
 * Dwa przebiegi na to samo nagranie:
 * - z gramatyką (słownik poleceń i nazw urządzeń) — dokładny dla znanych słów,
 * - swobodny — tylko gdy słownik nic nie dał (pokazujemy, co usłyszeliśmy).
 */

export interface SttOptions {
  python: string;
  libDir: string;
  modelDir: string;
}

export interface SttResult {
  /** Rozpoznanie ograniczone słownikiem (puste, gdy nic nie pasowało). */
  text: string;
  /** Rozpoznanie swobodne. */
  free: string;
}

export class SttError extends Error {}

export const SAMPLE_RATE = 16_000;
/** Najdłuższe nagranie: 15 s. */
export const MAX_AUDIO_BYTES = SAMPLE_RATE * 2 * 15;

/**
 * Python (wspólny z nasłuchem w kamerze): model czasem słyszy „wyłączenia kominku” zamiast „wyłącz…” —
 * słowa z nazw automatyzacji („Włączenie świateł”). Gdy zdanie zaczyna się od takiej formy, rozpoznajemy
 * je drugi raz słownikiem, w którym na tym miejscu mogą być tylko czasowniki.
 * `rec(audio, słowa)` zwraca tekst bez [unk].
 */
export const VERB_FIX_PY = String.raw`
import re as _re
_VERBS = ["włącz", "wyłącz", "zapal", "zgaś"]
_LACZ = _re.compile(r"^(wy|w)łącz")
_LIGHT = _re.compile(r"^(świat|oświetl|lamp|żarów|żyrandol|kinkiet)")
# słowa zastępcze (np. „kanapa” za „kanciapa”) brzmią jak krótkie „zapal” — na początku polecenia
# bez czasownika to raczej przesłyszany czasownik niż pomieszczenie
_SUSPECT = ${JSON.stringify(SPOKEN_STANDINS.flatMap((s) => Object.keys(s.words)))}
def verb_fix(audio, text, rec):
    ws = text.split()
    i = 0
    while i < len(ws) and ws[i] in ("hej", "dom"):
        i += 1
    if i >= len(ws) or ws[i] in _VERBS:
        return text
    if _LACZ.match(ws[i]):
        rest = [w for w in ws if not _LACZ.match(w)]
    elif i + 1 < len(ws) and not any(w in _VERBS for w in ws) and (ws[i] in _SUSPECT or any(_LIGHT.match(w) for w in ws[i + 1:])):
        # zdanie o świetle bez czasownika („hbo światło jadalnię”) — pierwsze słowo to raczej przesłyszany czasownik
        rest = ws[:i] + ws[i + 1:]
    else:
        return text
    fixed = rec(audio, _VERBS + list(dict.fromkeys(rest)))
    return fixed if any(w in _VERBS for w in fixed.split()) else text
`;

const WORKER = String.raw`
import sys, json, base64
sys.path.insert(0, sys.argv[2])
from vosk import Model, KaldiRecognizer, SetLogLevel
SetLogLevel(-1)
model = Model(sys.argv[1])
def run(audio, grammar):
    rec = KaldiRecognizer(model, ${SAMPLE_RATE}, json.dumps(grammar, ensure_ascii=False)) if grammar else KaldiRecognizer(model, ${SAMPLE_RATE})
    step = 8000
    for i in range(0, len(audio), step):
        rec.AcceptWaveform(audio[i:i+step])
    return json.loads(rec.FinalResult()).get("text", "")
${VERB_FIX_PY}
print(json.dumps({"ready": True}), flush=True)
for line in sys.stdin:
    try:
        req = json.loads(line)
        audio = base64.b64decode(req["audio"])
        g = req.get("grammar") or None
        text = run(audio, g + ["[unk]"]) if g else ""
        text = " ".join(text.replace("[unk]", " ").split())
        if g and text:
            text = verb_fix(audio, text, lambda a, words: " ".join(run(a, words + ["[unk]"]).replace("[unk]", " ").split()))
        free_if = req.get("freeIf") or []
        free = run(audio, None) if (not text or any(w.startswith(p) for w in text.split() for p in free_if)) else ""
        out = {"id": req["id"], "text": text, "free": free}
    except Exception as e:
        out = {"id": req.get("id") if isinstance(req, dict) else None, "error": str(e)}
    print(json.dumps(out, ensure_ascii=False), flush=True)
`;

interface Pending {
  resolve: (r: SttResult) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class SpeechRecognizer {
  private proc: ChildProcess | null = null;
  private ready: Promise<void> | null = null;
  private seq = 0;
  private pending = new Map<number, Pending>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly opts: SttOptions) {}

  available(): boolean {
    return existsSync(this.opts.modelDir) && existsSync(`${this.opts.libDir}/vosk`);
  }

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    const proc = spawn(this.opts.python, ['-I', '-c', WORKER, this.opts.modelDir, this.opts.libDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', PYTHONIOENCODING: 'utf-8' },
    });
    this.proc = proc;
    let stderr = '';
    proc.stderr!.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-800)));
    this.ready = new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new SttError('Model mowy ładuje się za długo.')), 60_000);
      const rl = createInterface({ input: proc.stdout! });
      rl.on('line', (line) => {
        let msg: { ready?: boolean; id?: number; text?: string; free?: string; error?: string };
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg.ready) {
          clearTimeout(t);
          resolve();
          return;
        }
        const p = msg.id != null ? this.pending.get(msg.id) : undefined;
        if (!p) return;
        this.pending.delete(msg.id!);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new SttError(`Błąd rozpoznawania: ${msg.error}`));
        else p.resolve({ text: msg.text ?? '', free: msg.free ?? '' });
      });
      proc.on('error', (e) => {
        clearTimeout(t);
        reject(new SttError(`Nie mogę uruchomić rozpoznawania mowy: ${e.message}`));
      });
      proc.on('close', (code) => {
        clearTimeout(t);
        const err = new SttError(`Rozpoznawanie mowy zakończyło się (kod ${code}). ${stderr.trim().split('\n').pop() ?? ''}`.trim());
        reject(err);
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(err);
        }
        this.pending.clear();
        this.proc = null;
        this.ready = null;
      });
    });
    this.ready.catch(() => {
      this.ready = null;
      this.proc?.kill('SIGKILL');
    });
    return this.ready;
  }

  /** Proces trzyma model w pamięci (~300 MB) — zwalniamy go po 10 min bez poleceń. */
  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.stop(), 10 * 60_000);
    this.idleTimer.unref?.();
  }

  /**
   * `freeIf`: początki słów, przy których rozpoznanie swobodne też jest potrzebne (treść przypomnienia
   * nie mieści się w słowniku poleceń).
   */
  async recognize(pcm: Buffer, grammar: string[], freeIf: string[] = []): Promise<SttResult> {
    if (!this.available()) throw new SttError('Brak rozpoznawania mowy na serwerze (Vosk i polski model w /opt/vosk).');
    if (pcm.length < SAMPLE_RATE / 5) throw new SttError('Nagranie jest za krótkie.');
    if (pcm.length > MAX_AUDIO_BYTES) throw new SttError('Nagranie jest za długie (maks. 15 s).');
    await this.start();
    this.touch();
    const id = ++this.seq;
    return new Promise<SttResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new SttError('Rozpoznawanie trwa za długo.'));
      }, 30_000);
      this.pending.set(id, { resolve, reject, timer });
      this.proc!.stdin!.write(JSON.stringify({ id, audio: pcm.toString('base64'), grammar, freeIf }) + '\n');
    });
  }

  /** Ładuje model z wyprzedzeniem (np. gdy ktoś otworzył panel głosowy). */
  warmUp(): void {
    if (this.available()) void this.start().then(() => this.touch()).catch(() => undefined);
  }

  stop(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.proc?.kill();
    this.proc = null;
    this.ready = null;
  }
}
