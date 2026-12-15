import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';

/**
 * Mały serwer HTTP, z którego telewizor (Chromecast) pobiera komunikat. Osobny port, bo Chromecast
 * nie przyjmie samopodpisanego certyfikatu panelu. Udostępnia wyłącznie pliki opublikowane na chwilę
 * pod losową nazwą (128 bitów) — nic więcej, żadnych stron ani API.
 */

const TTL_MS = 10 * 60_000;

interface Item {
  body: Buffer;
  type: string;
  until: number;
}

export class MediaServer {
  private server: Server | null = null;
  private starting: Promise<void> | null = null;
  private readonly items = new Map<string, Item>();

  constructor(
    readonly port: number,
    private readonly host = '0.0.0.0',
  ) {}

  /** Publikuje plik na 10 minut; zwraca ścieżkę (/m/<token>.<ext>). */
  async publish(body: Buffer, type: string, ext: string): Promise<string> {
    await this.start();
    const now = Date.now();
    for (const [k, v] of this.items) if (v.until < now) this.items.delete(k);
    const token = `${randomBytes(16).toString('hex')}.${ext}`;
    this.items.set(token, { body, type, until: now + TTL_MS });
    return `/m/${token}`;
  }

  private start(): Promise<void> {
    if (this.server) return Promise.resolve();
    this.starting ??= new Promise<void>((resolve, reject) => {
      const srv = createServer((req, res) => {
        const m = /^\/m\/([a-f0-9]{32}\.[a-z0-9]{2,4})$/.exec(req.url ?? '');
        const item = m ? this.items.get(m[1]) : undefined;
        if ((req.method !== 'GET' && req.method !== 'HEAD') || !item || item.until < Date.now()) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': item.type,
          'Content-Length': item.body.length,
          'Cache-Control': 'no-store',
          // Odbiornik Cast działa w przeglądarce telewizora — CORS dla pewności
          'Access-Control-Allow-Origin': '*',
        });
        res.end(req.method === 'HEAD' ? undefined : item.body);
      });
      srv.once('error', (e) => {
        this.starting = null;
        reject(e);
      });
      srv.listen(this.port, this.host, () => {
        this.server = srv;
        resolve();
      });
    });
    return this.starting;
  }

  stop(): void {
    this.server?.close();
    this.server = null;
    this.starting = null;
    this.items.clear();
  }
}
