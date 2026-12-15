import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Synteza mowy Piper (offline, polskie głosy) → MP3 przez ffmpeg. Przed mową krótki dwutonowy
 * sygnał, żeby komunikat nie zaczynał się w pół słowa i zwracał uwagę.
 */

export interface TtsOptions {
  piperPath: string;
  voicesDir: string;
  ffmpegPath: string;
  spawn?: (cmd: string, args: string[]) => ChildProcess;
}

export class TtsError extends Error {}

export const MAX_TEXT = 400;

export class Tts {
  private readonly spawnFn: (cmd: string, args: string[]) => ChildProcess;
  private readonly cache = new Map<string, Buffer>();

  constructor(private readonly opts: TtsOptions) {
    this.spawnFn = opts.spawn ?? ((cmd, args) => spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] }));
  }

  available(): boolean {
    return existsSync(this.opts.piperPath) && this.voices().length > 0;
  }

  /** Zainstalowane głosy: nazwa pliku bez .onnx, np. pl_PL-gosia-medium. */
  voices(): string[] {
    try {
      return readdirSync(this.opts.voicesDir)
        .filter((f) => f.endsWith('.onnx') && existsSync(join(this.opts.voicesDir, `${f}.json`)))
        .map((f) => f.slice(0, -5))
        .sort();
    } catch {
      return [];
    }
  }

  private sampleRate(voice: string): number {
    try {
      const j = JSON.parse(readFileSync(join(this.opts.voicesDir, `${voice}.onnx.json`), 'utf8')) as { audio?: { sample_rate?: number } };
      return j.audio?.sample_rate ?? 22050;
    } catch {
      return 22050;
    }
  }

  /** Tekst → MP3 (z sygnałem na początku, gdy `chime`). */
  async synth(text: string, voice?: string, chime = true): Promise<Buffer> {
    const clean = text.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
    if (!clean) throw new TtsError('Pusty komunikat.');
    const voices = this.voices();
    if (!voices.length) throw new TtsError('Brak syntezy mowy na serwerze (Piper i głos w /opt/piper).');
    const v = voice && voices.includes(voice) ? voice : voices.find((x) => x.includes('gosia')) ?? voices[0];
    const key = `${v}|${chime ? 1 : 0}|${clean}`;
    const hit = this.cache.get(key);
    if (hit) return hit;
    const sr = this.sampleRate(v);
    const piper = this.spawnFn(this.opts.piperPath, ['--model', join(this.opts.voicesDir, `${v}.onnx`), '--output_raw', '--sentence_silence', '0.3']);
    const ffArgs = [
      '-hide_banner', '-loglevel', 'error',
      ...(chime ? ['-f', 'lavfi', '-i', 'sine=frequency=880:duration=0.16', '-f', 'lavfi', '-i', 'sine=frequency=660:duration=0.28'] : []),
      '-f', 's16le', '-ar', String(sr), '-ac', '1', '-i', 'pipe:0',
      ...(chime
        ? ['-filter_complex', `[0]aresample=${sr},volume=0.35[a];[1]aresample=${sr},volume=0.35,apad=pad_dur=0.25[b];[2]adelay=150[c];[a][b][c]concat=n=3:v=0:a=1`]
        : ['-af', 'adelay=300']),
      '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '64k', '-f', 'mp3', 'pipe:1',
    ];
    const ff = this.spawnFn(this.opts.ffmpegPath, ffArgs);
    piper.stdout!.pipe(ff.stdin!);
    const chunks: Buffer[] = [];
    let err = '';
    ff.stdout!.on('data', (d: Buffer) => chunks.push(d));
    ff.stderr?.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-500)));
    piper.stderr?.on('data', () => undefined);
    ff.stdin!.on('error', () => undefined);
    piper.stdin!.on('error', () => undefined);
    const out = await new Promise<Buffer>((resolve, reject) => {
      const t = setTimeout(() => {
        piper.kill('SIGKILL');
        ff.kill('SIGKILL');
        reject(new TtsError('Synteza mowy trwa za długo.'));
      }, 30_000);
      piper.on('error', (e) => {
        clearTimeout(t);
        ff.kill('SIGKILL');
        reject(new TtsError(`Nie mogę uruchomić Pipera: ${e.message}`));
      });
      ff.on('error', (e) => {
        clearTimeout(t);
        piper.kill('SIGKILL');
        reject(new TtsError(`Nie mogę uruchomić ffmpeg: ${e.message}`));
      });
      ff.on('close', (code) => {
        clearTimeout(t);
        const buf = Buffer.concat(chunks);
        if (code === 0 && buf.length) resolve(buf);
        else reject(new TtsError(`Synteza mowy nieudana${err ? `: ${err.trim().split('\n').at(-1)}` : ''}.`));
      });
      piper.stdin!.end(`${clean}\n`);
    });
    if (this.cache.size > 30) this.cache.delete(this.cache.keys().next().value as string);
    this.cache.set(key, out);
    return out;
  }
}
