import { signal } from '@angular/core';
import type { CctvPlayers } from './cctv-players';

export type CctvQuality = 'sub' | 'main';

export interface CctvStreamRequest {
  id: string;
  quality: CctvQuality;
}

export interface CctvStreamStatus {
  state: 'idle' | 'starting' | 'live' | 'error';
  error: string | null;
  viewers: number;
  fps: number;
}

/**
 * Połączenie /ws/cctv: subskrypcja strumieni, odbiór klatek JPEG do odtwarzaczy i status z serwera.
 * Wspólne dla zakładki CCTV i okienek kamer na Pulpicie (każdy widok ma własne połączenie i odtwarzacze).
 */
export class CctvClient {
  readonly socketState = signal<'connecting' | 'open' | 'closed'>('connecting');
  readonly status = signal<Record<string, Partial<Record<CctvQuality, CctvStreamStatus>>>>({});
  readonly errors = signal<Record<string, string>>({});

  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelay = 1000;
  private closed = false;
  private wanted: CctvStreamRequest[] = [];
  private readonly decoder = new TextDecoder();

  constructor(private readonly players: CctvPlayers) {}

  connect(): void {
    if (this.closed) return;
    this.socketState.set('connecting');
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws/cctv`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      this.socketState.set('open');
      this.reconnectDelay = 1000;
      this.send();
    };
    ws.onmessage = (ev) => (typeof ev.data === 'string' ? this.onStatus(ev.data) : this.onFrame(ev.data as ArrayBuffer));
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.socketState.set('closed');
      if (this.closed) return;
      this.reconnectTimer = setTimeout(() => this.connect(), this.reconnectDelay);
      this.reconnectDelay = Math.min(15_000, this.reconnectDelay * 2);
    };
  }

  /** Ustawia listę oglądanych strumieni (zastępuje poprzednią). */
  subscribe(streams: CctvStreamRequest[]): void {
    this.wanted = streams.map((s) => ({ id: s.id, quality: s.quality }));
    this.send();
  }

  /** Wysyła subskrypcję jeszcze raz (np. po zmianie adresu kamery serwer zamknął stary strumień). */
  resubscribe(): void {
    this.send();
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }

  isLive(id: string, q: CctvQuality): boolean {
    return this.players.live().has(`${id}:${q}`);
  }

  statusOf(id: string, q: CctvQuality): CctvStreamStatus | undefined {
    return this.status()[id]?.[q];
  }

  errorOf(id: string, q: CctvQuality): string | null {
    const st = this.statusOf(id, q);
    return this.errors()[`${id}:${q}`] ?? (st?.state === 'error' ? st.error ?? null : null);
  }

  private send(): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'subscribe', streams: this.wanted }));
    // Odtwarzacze strumieni, których już nie oglądamy, nie są potrzebne
    this.players.keep(new Set(this.wanted.map((s) => `${s.id}:${s.quality}`)));
  }

  private onFrame(buf: ArrayBuffer): void {
    const bytes = new Uint8Array(buf);
    const idLen = bytes[0];
    if (bytes.length < idLen + 3) return;
    const id = this.decoder.decode(bytes.subarray(1, 1 + idLen));
    const q: CctvQuality = bytes[1 + idLen] === 1 ? 'main' : 'sub';
    if (!this.wanted.some((s) => s.id === id && s.quality === q)) return;
    this.players.push(`${id}:${q}`, new Blob([bytes.subarray(2 + idLen)], { type: 'image/jpeg' }));
  }

  private onStatus(text: string): void {
    try {
      const msg = JSON.parse(text) as {
        type?: string;
        streams?: Record<string, Partial<Record<CctvQuality, CctvStreamStatus>>>;
        errors?: Record<string, string>;
      };
      if (msg.type !== 'status') return;
      this.status.set(msg.streams ?? {});
      this.errors.set(msg.errors ?? {});
    } catch {
      // pomijamy
    }
  }
}
