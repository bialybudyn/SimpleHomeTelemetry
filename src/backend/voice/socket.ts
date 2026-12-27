import { WebSocket } from 'ws';
import type { BrowserListen, BrowserResult, CameraListener } from './camera-listener';
import type { AccountAccess } from '../../app/models/access.models';

/** Nic z mikrofonu przez tyle czasu = karta uśpiona albo zerwane połączenie. */
const IDLE_MS = 30_000;

export interface VoiceSocketDeps {
  listener: CameraListener;
  /** Odpowiedź głosem (MP3) — null, gdy syntezy mowy nie ma. */
  synth: (text: string) => Promise<Buffer | null>;
  /** Dostęp konta łączącego się (null = pełny/admin): polecenia tylko do jego pomieszczeń/sekcji. */
  access?: AccountAccess | null;
}

/**
 * Nasłuch „hej dom” z mikrofonu przeglądarki lub aplikacji (/ws/voice).
 *
 * Klient → serwer:
 *  - JSON {"type":"start","name":"Telefon","speak":true,"mode":"command"?} — otwiera nasłuch;
 *    mode:"command" („naciśnij i mów" z telefonu) pomija „hej dom" i od razu nagrywa polecenie
 *  - binarnie: PCM s16le 16 kHz mono (kawałki do 64 KB)
 * Serwer → klient (JSON):
 *  - {"type":"ready"} — słucham
 *  - {"type":"wake"} — usłyszałem „hej dom”
 *  - {"type":"result","heard","reply","ok","audio"?} — polecenie wykonane (audio: MP3 base64)
 *  - {"type":"error","message"} — nasłuch nie działa (gniazdo zostaje zamknięte)
 *
 * Dźwięk nie jest zapisywany — idzie prosto do procesu rozpoznawania.
 */
export function handleVoiceSocket(ws: WebSocket, deps: VoiceSocketDeps): void {
  let listen: BrowserListen | null = null;
  let speak = false;
  let lastAudio = Date.now();
  let name = 'Przeglądarka';
  let bytes = 0;
  const opened = Date.now();
  const log = (m: string) => console.log(`[GŁOS/PRZEGLĄDARKA] ${name}: ${m}`);

  const send = (o: Record<string, unknown>) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o));
  };
  const fail = (message: string) => {
    log(`błąd — ${message}`);
    send({ type: 'error', message });
    ws.close(1011, 'voice');
  };
  const result = async (r: BrowserResult) => {
    const audio = speak && r.reply && !r.duplicate ? await deps.synth(r.reply).catch(() => null) : null;
    send({ type: 'result', heard: r.heard, reply: r.reply, ok: r.ok, ...(audio ? { audio: audio.toString('base64') } : {}) });
  };

  const idle = setInterval(() => {
    if (Date.now() - lastAudio > IDLE_MS) ws.close(1000, 'idle');
  }, 5_000);
  idle.unref?.();

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      lastAudio = Date.now();
      bytes += Buffer.isBuffer(data) ? data.length : 0;
      listen?.push(Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]));
      return;
    }
    let msg: { type?: unknown; name?: unknown; speak?: unknown; mode?: unknown };
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (msg.type === 'speak') speak = msg.speak === true;
    if (msg.type !== 'start' || listen) return;
    speak = msg.speak === true;
    const command = msg.mode === 'command';
    name = typeof msg.name === 'string' && msg.name.trim() ? msg.name.trim().slice(0, 30).replace(/[^\p{L}\p{N} ._-]/gu, '') : 'Przeglądarka';
    log(command ? 'start nasłuchu (naciśnij i mów)' : 'start nasłuchu');
    try {
      listen = deps.listener.openBrowser(name, deps.access ?? null, {
        ready: () => send({ type: 'ready' }),
        wake: () => {
          log('„hej dom”');
          send({ type: 'wake' });
        },
        result: (r) => void result(r),
        error: (m) => fail(m),
      }, { command });
      lastAudio = Date.now();
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    }
  });

  ws.on('close', (code) => {
    clearInterval(idle);
    if (listen) log(`koniec (kod ${code}, ${Math.round((Date.now() - opened) / 1000)} s, dźwięku ${Math.round(bytes / 32000)} s)`);
    listen?.close();
    listen = null;
  });
}
