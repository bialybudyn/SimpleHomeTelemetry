import * as tls from 'node:tls';
import { EventEmitter } from 'node:events';
import { decode, fBytes, fInt, getStr, msg } from '../drivers/tv/proto';

/**
 * Minimalny klient Google Cast (CASTV2) — telewizory z wbudowanym Chromecastem (Philips, Sony, TCL…).
 * TLS na porcie 8009, wiadomości protobuf CastMessage poprzedzone 4-bajtową długością.
 * Uruchamia domyślny odbiornik multimediów i odtwarza w nim plik audio z napisem na ekranie.
 */

export const CAST_PORT = 8009;
const DEFAULT_MEDIA_RECEIVER = 'CC1AD845';
const NS_CONNECTION = 'urn:x-cast:com.google.cast.tp.connection';
const NS_HEARTBEAT = 'urn:x-cast:com.google.cast.tp.heartbeat';
const NS_RECEIVER = 'urn:x-cast:com.google.cast.receiver';
const NS_MEDIA = 'urn:x-cast:com.google.cast.media';
const SENDER = 'sender-simplehome';

export class CastError extends Error {}

export interface CastMessage {
  source: string;
  destination: string;
  namespace: string;
  data: Record<string, unknown>;
}

/** Zakodowana wiadomość CastMessage z ramką długości. */
export function encodeCast(source: string, destination: string, namespace: string, data: unknown): Buffer {
  const body = msg(fInt(1, 0), fBytes(2, source), fBytes(3, destination), fBytes(4, namespace), fInt(5, 0), fBytes(6, JSON.stringify(data)));
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length);
  return Buffer.concat([len, body]);
}

/** Rozbiera strumień na wiadomości (4 bajty długości + protobuf). */
export class CastFramer {
  private buf = Buffer.alloc(0);

  push(chunk: Buffer): CastMessage[] {
    this.buf = Buffer.concat([this.buf, chunk]);
    const out: CastMessage[] = [];
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0);
      if (this.buf.length < 4 + len) break;
      const f = decode(this.buf.subarray(4, 4 + len));
      this.buf = this.buf.subarray(4 + len);
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(getStr(f, 6) ?? '{}') as Record<string, unknown>;
      } catch {
        /* binarne / uszkodzone — pomijamy treść */
      }
      out.push({ source: getStr(f, 2) ?? '', destination: getStr(f, 3) ?? '', namespace: getStr(f, 4) ?? '', data });
    }
    return out;
  }
}

export interface CastMedia {
  url: string;
  contentType: string;
  title: string;
  subtitle?: string;
  imageUrl?: string;
  /** Głośność na czas komunikatu (0–1); potem wraca poprzednia. Brak = bez zmian. */
  volume?: number;
  /** Najdłużej tyle czeka na koniec odtwarzania (ms). */
  maxMs?: number;
}

type Socket = Pick<tls.TLSSocket, 'write' | 'destroy' | 'on' | 'once' | 'localAddress'>;
export type CastConnect = (host: string, port: number) => Promise<Socket>;

const defaultConnect: CastConnect = (host, port) =>
  new Promise((resolve, reject) => {
    const s = tls.connect({ host, port, rejectUnauthorized: false, timeout: 8000 });
    s.once('secureConnect', () => {
      s.setTimeout(0);
      resolve(s);
    });
    s.once('timeout', () => {
      s.destroy();
      reject(new CastError('Telewizor nie odpowiada (Chromecast).'));
    });
    s.once('error', (e) => reject(new CastError(`Nie mogę połączyć się z Chromecastem: ${e.message}`)));
  });

/** Jedno połączenie z urządzeniem Cast. */
export class CastSession extends EventEmitter {
  private socket: Socket | null = null;
  private readonly framer = new CastFramer();
  private requestId = 1;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private readonly waiters = new Map<number, (m: CastMessage) => void>();

  constructor(
    readonly host: string,
    private readonly connectFn: CastConnect = defaultConnect,
    readonly port = CAST_PORT,
  ) {
    super();
  }

  /** Adres serwera widziany przez telewizor (do linku z nagraniem). */
  get localAddress(): string | undefined {
    return this.socket?.localAddress;
  }

  async open(): Promise<void> {
    const s = await this.connectFn(this.host, this.port);
    this.socket = s;
    s.on('data', (chunk: Buffer) => {
      for (const m of this.framer.push(chunk)) this.onMessage(m);
    });
    s.on('error', () => this.close());
    s.on('close', () => this.close());
    this.send('receiver-0', NS_CONNECTION, { type: 'CONNECT' });
    this.heartbeat = setInterval(() => this.send('receiver-0', NS_HEARTBEAT, { type: 'PING' }), 5000);
    this.heartbeat.unref?.();
  }

  close(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    const s = this.socket;
    this.socket = null;
    s?.destroy();
    for (const w of this.waiters.values()) w({ source: '', destination: '', namespace: '', data: { type: 'CLOSED' } });
    this.waiters.clear();
    this.emit('closed');
  }

  send(destination: string, namespace: string, data: Record<string, unknown>): void {
    this.socket?.write(encodeCast(SENDER, destination, namespace, data));
  }

  /** Zapytanie z requestId; odpowiedź z tym samym requestId. */
  request(destination: string, namespace: string, data: Record<string, unknown>, timeoutMs = 10_000): Promise<Record<string, unknown>> {
    const id = this.requestId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.waiters.delete(id);
        reject(new CastError(`Chromecast nie odpowiedział (${String(data['type'])}).`));
      }, timeoutMs);
      this.waiters.set(id, (m) => {
        clearTimeout(t);
        if (m.data['type'] === 'CLOSED') reject(new CastError('Chromecast zamknął połączenie.'));
        else resolve(m.data);
      });
      this.send(destination, namespace, { ...data, requestId: id });
    });
  }

  private onMessage(m: CastMessage): void {
    if (m.namespace === NS_HEARTBEAT && m.data['type'] === 'PING') {
      this.send(m.source, NS_HEARTBEAT, { type: 'PONG' });
      return;
    }
    const id = Number(m.data['requestId'] ?? 0);
    const w = id ? this.waiters.get(id) : undefined;
    if (w) {
      this.waiters.delete(id);
      w(m);
    }
    this.emit('message', m);
  }

  /**
   * Odtwarza plik audio z napisem w domyślnym odbiorniku i czeka na koniec. Po komunikacie zamyka
   * odbiornik (telewizor wraca do poprzedniej aplikacji) i przywraca głośność.
   */
  async play(media: CastMedia): Promise<{ wasStandby: boolean }> {
    const status = await this.request('receiver-0', NS_RECEIVER, { type: 'GET_STATUS' });
    const st0 = (status['status'] as Record<string, unknown> | undefined) ?? {};
    const prevVolume = (st0['volume'] as { level?: number; muted?: boolean } | undefined) ?? {};
    // Telewizor w czuwaniu zgłasza głośność 0 — tej „głośności” nie przywracamy (wyciszyłoby telewizor)
    const wasStandby = st0['isStandBy'] === true;
    const restore = !wasStandby && typeof prevVolume.level === 'number' && prevVolume.level > 0;
    if (media.volume !== undefined) {
      await this.request('receiver-0', NS_RECEIVER, { type: 'SET_VOLUME', volume: { level: Math.max(0, Math.min(1, media.volume)), muted: false } }).catch(() => undefined);
    }
    let sessionId = '';
    try {
      const launched = await this.request('receiver-0', NS_RECEIVER, { type: 'LAUNCH', appId: DEFAULT_MEDIA_RECEIVER }, 20_000);
      const apps = ((launched['status'] as Record<string, unknown> | undefined)?.['applications'] as Record<string, unknown>[] | undefined) ?? [];
      const app = apps.find((a) => a['appId'] === DEFAULT_MEDIA_RECEIVER);
      if (!app) throw new CastError(`Telewizor nie uruchomił odtwarzacza (${String(launched['type'] ?? '')} ${String(launched['reason'] ?? '')}).`.trim());
      const transport = String(app['transportId']);
      sessionId = String(app['sessionId']);
      this.send(transport, NS_CONNECTION, { type: 'CONNECT' });
      const done = new Promise<void>((resolve) => {
        let started = false;
        const finish = () => {
          clearTimeout(t);
          this.off('message', onMsg);
          this.off('closed', finish);
          resolve();
        };
        const onMsg = (m: CastMessage) => {
          if (m.namespace !== NS_MEDIA || m.data['type'] !== 'MEDIA_STATUS') return;
          const st = ((m.data['status'] as Record<string, unknown>[] | undefined) ?? [])[0];
          if (!st) return;
          if (st['playerState'] === 'PLAYING' || st['playerState'] === 'BUFFERING') started = true;
          if (st['playerState'] === 'IDLE' && (started || st['idleReason'])) finish();
        };
        const t = setTimeout(finish, media.maxMs ?? 120_000);
        this.on('message', onMsg);
        this.on('closed', finish);
      });
      const res = await this.request(transport, NS_MEDIA, {
        type: 'LOAD',
        autoplay: true,
        media: {
          contentId: media.url,
          contentType: media.contentType,
          streamType: 'BUFFERED',
          metadata: { metadataType: 0, title: media.title, subtitle: media.subtitle ?? '', images: media.imageUrl ? [{ url: media.imageUrl }] : [] },
        },
      });
      if (res['type'] === 'LOAD_FAILED' || res['type'] === 'INVALID_REQUEST') throw new CastError('Telewizor nie mógł pobrać komunikatu z serwera (port dla telewizora zablokowany?).');
      await done;
      return { wasStandby };
    } finally {
      if (sessionId) await this.request('receiver-0', NS_RECEIVER, { type: 'STOP', sessionId }, 5000).catch(() => undefined);
      if (media.volume !== undefined && restore) {
        await this.request('receiver-0', NS_RECEIVER, { type: 'SET_VOLUME', volume: { level: prevVolume.level, muted: prevVolume.muted ?? false } }, 5000).catch(() => undefined);
      }
    }
  }
}
