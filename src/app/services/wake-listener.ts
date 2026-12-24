import { Injectable, PLATFORM_ID, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { toPcm16 } from '../utils/pcm';

export type WakeState = 'off' | 'starting' | 'listening' | 'paused' | 'error';

export interface WakeResult {
  at: number;
  heard: string;
  reply: string;
  ok: boolean;
}

const KEY = 'voice.wake';
const RETRY_MS = 5_000;

/**
 * „Hej dom” z mikrofonu tego urządzenia (przeglądarka albo aplikacja): dopóki karta jest otwarta,
 * dźwięk idzie na serwer (/ws/voice), który rozpoznaje go tak samo jak dźwięk z kamer.
 * Nic nie jest nagrywane. Włączenie zapamiętuje to urządzenie.
 */
@Injectable({ providedIn: 'root' })
export class WakeListener {
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));

  readonly enabled = signal(this.browser && localStorage.getItem(KEY) === '1');
  readonly state = signal<WakeState>('off');
  readonly message = signal<string | null>(null);
  /** Kiedy ostatnio usłyszałem „hej dom” (czekam na polecenie). */
  readonly woke = signal<number | null>(null);
  readonly last = signal<WakeResult | null>(null);

  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private proc: ScriptProcessorNode | null = null;
  private ws: WebSocket | null = null;
  private ready = false;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private player: HTMLAudioElement | null = null;
  private resumeOnClick: (() => void) | null = null;

  constructor() {
    if (!this.browser) return;
    if (this.enabled()) void this.start();
    // telefon: po powrocie do aplikacji mikrofon bywa zatrzymany przez system
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.enabled() && (this.state() === 'off' || this.state() === 'error')) void this.start();
    });
  }

  /** Włącz/wyłącz na tym urządzeniu (wywoływane kliknięciem — wtedy przeglądarka da mikrofon). */
  async setEnabled(on: boolean): Promise<void> {
    if (!this.browser) return;
    this.enabled.set(on);
    localStorage.setItem(KEY, on ? '1' : '0');
    if (on) await this.start();
    else this.stop('off', null);
  }

  /** Odpowiedź głosem — zmiana w trakcie nasłuchu. */
  setSpeak(on: boolean): void {
    this.sendJson({ type: 'speak', speak: on });
  }

  private speak(): boolean {
    return localStorage.getItem('voice.speak') !== '0';
  }

  private async start(): Promise<void> {
    this.stop('starting', 'Włączam mikrofon…');
    if (!navigator.mediaDevices?.getUserMedia) {
      this.fail('Przeglądarka nie daje dostępu do mikrofonu (panel musi być otwarty przez HTTPS).', false);
      return;
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    } catch (e) {
      this.fail(e instanceof DOMException && e.name === 'NotAllowedError' ? 'Brak zgody na mikrofon — zezwól w ustawieniach aplikacji lub strony.' : `Nie mogę włączyć mikrofonu: ${e instanceof Error ? e.message : e}`, false);
      return;
    }
    if (!this.enabled()) return this.stop('off', null);
    const ctx = new AudioContext();
    this.ctx = ctx;
    const src = ctx.createMediaStreamSource(this.stream);
    const proc = ctx.createScriptProcessor(4096, 1, 1);
    this.proc = proc;
    proc.onaudioprocess = (ev) => {
      const ws = this.ws;
      if (!this.ready || !ws || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 256 * 1024) return;
      ws.send(toPcm16([new Float32Array(ev.inputBuffer.getChannelData(0))], ctx.sampleRate).buffer);
    };
    src.connect(proc);
    proc.connect(ctx.destination);
    // Po odświeżeniu strony przeglądarka nie pozwala na dźwięk bez kliknięcia
    if (ctx.state !== 'running') await ctx.resume().catch(() => undefined);
    if (ctx.state !== 'running') {
      this.state.set('paused');
      this.message.set('Kliknij gdziekolwiek na stronie, żeby wznowić nasłuch „hej dom”.');
      // dopiero po kliknięciu łączymy z serwerem (proces rozpoznawania startuje na połączenie)
      this.resumeOnClick = () => {
        this.resumeOnClick = null;
        void ctx.resume().then(() => {
          if (this.ctx !== ctx) return;
          this.state.set('starting');
          this.message.set(null);
          this.connect();
        });
      };
      document.addEventListener('pointerdown', this.resumeOnClick, { once: true });
      return;
    }
    this.connect();
  }

  private connect(): void {
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/voice`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.ready = false;
    ws.onopen = () => ws.send(JSON.stringify({ type: 'start', name: deviceName(), speak: this.speak() }));
    ws.onmessage = (ev) => {
      if (this.ws !== ws || typeof ev.data !== 'string') return;
      let msg: { type?: string; message?: string; heard?: string; reply?: string; ok?: boolean; audio?: string };
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type === 'ready') {
        this.ready = true;
        if (this.ctx && this.ctx.state !== 'running') this.report(`dźwięk wstrzymany przez przeglądarkę (${this.ctx.state})`);
        this.state.set('listening');
        this.message.set(null);
      } else if (msg.type === 'wake') {
        this.woke.set(Date.now());
        beep(880);
      } else if (msg.type === 'result') {
        this.woke.set(null);
        this.last.set({ at: Date.now(), heard: msg.heard ?? '', reply: msg.reply ?? '', ok: !!msg.ok });
        if (msg.audio) {
          this.player?.pause();
          this.player = new Audio(`data:audio/mpeg;base64,${msg.audio}`);
          void this.player.play().catch(() => undefined);
        } else beep(msg.ok ? 660 : 440);
      } else if (msg.type === 'error') {
        this.message.set(msg.message ?? 'Nasłuch przerwany.');
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.ready = false;
      if (!this.enabled()) return;
      // serwer zamknął z powodem (np. limit urządzeń) — pokazujemy go i próbujemy później
      this.state.set('error');
      if (!this.message()) this.message.set('Połączenie z serwerem przerwane — łączę ponownie.');
      this.retry = setTimeout(() => {
        this.retry = null;
        if (this.enabled() && this.stream) {
          this.message.set(null);
          this.state.set('starting');
          this.connect();
        }
      }, RETRY_MS);
    };
  }

  /** Błąd po stronie urządzenia do dziennika serwera (żeby dało się sprawdzić, co nie działa na telefonie). */
  private report(message: string): void {
    void fetch('/api/voice/log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: deviceName(), message, agent: navigator.userAgent }) }).catch(() => undefined);
  }

  private sendJson(o: Record<string, unknown>): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(o));
  }

  private fail(message: string, retry: boolean): void {
    this.report(message);
    this.stop('error', message);
    if (retry) this.retry = setTimeout(() => void this.start(), RETRY_MS);
  }

  private stop(state: WakeState, message: string | null): void {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    if (this.resumeOnClick) document.removeEventListener('pointerdown', this.resumeOnClick);
    this.resumeOnClick = null;
    const ws = this.ws;
    this.ws = null;
    this.ready = false;
    ws?.close();
    if (this.proc) this.proc.onaudioprocess = null;
    this.proc?.disconnect();
    this.proc = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    void this.ctx?.close().catch(() => undefined);
    this.ctx = null;
    this.woke.set(null);
    this.state.set(state);
    this.message.set(message);
  }
}

/** Nazwa w historii poleceń: aplikacja (zainstalowana), telefon albo przeglądarka. */
function deviceName(): string {
  if (window.matchMedia?.('(display-mode: standalone)').matches) return 'Aplikacja';
  return /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) ? 'Telefon' : 'Przeglądarka';
}

function beep(freq: number): void {
  try {
    const c = new AudioContext();
    const o = c.createOscillator();
    const g = c.createGain();
    o.frequency.value = freq;
    g.gain.setValueAtTime(0.08, c.currentTime);
    g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + 0.15);
    o.connect(g).connect(c.destination);
    o.start();
    o.stop(c.currentTime + 0.16);
    o.onended = () => void c.close();
  } catch {
    /* brak dźwięku nie przeszkadza */
  }
}
