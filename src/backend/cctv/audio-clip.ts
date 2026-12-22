import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';

/**
 * Krótkie nagranie dźwięku z mikrofonu kamery (podsłuch na Telegram).
 * ffmpeg wyciąga audio ze strumienia RTSP i koduje do OGG/Opus — formatu wiadomości głosowej Telegrama.
 * To samo podejście co nasłuch „hej dom” (voice/camera-listener), tylko wynik to plik, nie strumień PCM.
 */

export interface AudioClipDeps {
  ffmpegPath?: string;
  spawn?: (cmd: string, args: string[]) => ChildProcess;
  /** Twardy limit na wypadek kamery, która nie kończy strumienia; domyślnie sekundy + 10 s zapasu. */
  killAfterMs?: number;
}

const MIN_SEC = 2;
const MAX_SEC = 30;

/** Maskuje login:hasło w adresie RTSP do komunikatów błędów. */
function maskUrl(url: string): string {
  return url.replace(/rtsp(s?):\/\/[^@/\s]*@/gi, 'rtsp$1://***@');
}

/**
 * Nagrywa `seconds` dźwięku z kamery pod adresem RTSP `url`.
 * Zwraca bufor OGG/Opus albo { error } z czytelnym opisem (np. kamera bez mikrofonu).
 */
export async function captureAudioClip(url: string, seconds: number, deps: AudioClipDeps = {}): Promise<Buffer | { error: string }> {
  const sec = Math.min(MAX_SEC, Math.max(MIN_SEC, Math.round(seconds)));
  const spawn = deps.spawn ?? nodeSpawn;
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    ...(url.toLowerCase().startsWith('rtsp://') ? ['-rtsp_transport', 'tcp'] : []),
    '-timeout', '10000000',
    '-t', String(sec),
    '-i', url,
    '-vn', '-sn', '-dn',
    '-ac', '1', '-ar', '48000',
    '-c:a', 'libopus', '-b:a', '24k',
    '-f', 'ogg', 'pipe:1',
  ];
  const ff = spawn(deps.ffmpegPath || 'ffmpeg', args);
  const chunks: Buffer[] = [];
  let err = '';
  ff.stdout?.on('data', (d: Buffer) => chunks.push(d));
  ff.stderr?.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-500)));
  ff.stdin?.on('error', () => undefined);

  const killer = setTimeout(() => ff.kill('SIGKILL'), deps.killAfterMs ?? (sec + 10) * 1000);
  killer.unref?.();

  return await new Promise<Buffer | { error: string }>((resolve) => {
    ff.on('error', (e) => resolve({ error: `Nie mogę uruchomić ffmpeg: ${e.message}` }));
    ff.on('close', (code) => {
      clearTimeout(killer);
      const ogg = Buffer.concat(chunks);
      if (ogg.length > 0) return resolve(ogg);
      const tail = err.trim().split('\n').pop() ?? '';
      const masked = maskUrl(tail).slice(0, 200);
      if (/does not contain any stream|Output file does not contain|Audio: none|no audio|Stream map/i.test(err)) {
        return resolve({ error: 'Kamera nie udostępnia dźwięku (brak mikrofonu albo audio wyłączone).' });
      }
      resolve({ error: masked || `ffmpeg zakończył się kodem ${code} bez dźwięku.` });
    });
  });
}
