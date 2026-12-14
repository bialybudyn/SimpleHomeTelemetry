/**
 * Zapytania HTTP z logowaniem Digest (RFC 7616: MD5 albo SHA-256, qop=auth) — kamery Hikvision
 * (ISAPI) i Hanwha (SUNAPI) wymagają go do API. Wyzwanie (nonce) jest zapamiętywane, więc zwykle
 * wystarcza jedno zapytanie; po 401 z nowym nonce jest druga próba.
 *
 * Ostrożnie z błędnym hasłem: obie marki blokują konto po kilku nieudanych logowaniach, więc
 * po odrzuceniu hasła nie ponawiamy w kółko.
 */
import { createHash, randomBytes } from 'node:crypto';

type Fetch = typeof fetch;

export class DigestAuthError extends Error {}
export class DigestHttpError extends Error {}

interface Challenge {
  realm: string;
  nonce: string;
  qop: string | null;
  opaque?: string;
  algorithm: 'MD5' | 'SHA-256';
}

export interface DigestRequest {
  method?: 'GET' | 'PUT' | 'POST';
  body?: string;
  contentType?: string;
  /** Własny sygnał przerwania (strumień zdarzeń); domyślnie limit czasu. */
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class DigestHttp {
  private challenge: Challenge | null = null;
  private nc = 0;

  constructor(
    readonly host: string,
    private readonly user: string,
    private readonly pass: string,
    private readonly opts: { fetch?: Fetch; timeoutMs?: number } = {},
  ) {}

  private header(method: string, uri: string): string | null {
    const c = this.challenge;
    if (!c) return null;
    const hash = (s: string) => createHash(c.algorithm === 'SHA-256' ? 'sha256' : 'md5').update(s).digest('hex');
    const ha1 = hash(`${this.user}:${c.realm}:${this.pass}`);
    const ha2 = hash(`${method}:${uri}`);
    const q = (s: string) => s.replace(/["\\]/g, '\\$&');
    let h = `Digest username="${q(this.user)}", realm="${q(c.realm)}", nonce="${c.nonce}", uri="${uri}"`;
    if (c.qop) {
      const nc = (++this.nc).toString(16).padStart(8, '0');
      const cnonce = randomBytes(8).toString('hex');
      h += `, qop=auth, nc=${nc}, cnonce="${cnonce}", response="${hash(`${ha1}:${c.nonce}:${nc}:${cnonce}:auth:${ha2}`)}"`;
    } else {
      h += `, response="${hash(`${ha1}:${c.nonce}:${ha2}`)}"`;
    }
    if (c.algorithm === 'SHA-256') h += ', algorithm=SHA-256';
    else h += ', algorithm=MD5';
    if (c.opaque) h += `, opaque="${c.opaque}"`;
    return h;
  }

  /** Zapytanie; zwraca odpowiedź (także błędną poza 401) — strumień można czytać dalej. */
  async request(path: string, req: DigestRequest = {}): Promise<Response> {
    const doFetch = this.opts.fetch ?? fetch;
    const method = req.method ?? 'GET';
    for (let attempt = 0; attempt < 2; attempt++) {
      const headers: Record<string, string> = {};
      if (req.contentType) headers['Content-Type'] = req.contentType;
      const auth = this.header(method, path);
      if (auth) headers['Authorization'] = auth;
      let res: Response;
      try {
        res = await doFetch(`http://${this.host}${path}`, {
          method,
          headers,
          ...(req.body !== undefined ? { body: req.body } : {}),
          signal: req.signal ?? AbortSignal.timeout(req.timeoutMs ?? this.opts.timeoutMs ?? 8000),
        });
      } catch (err) {
        throw new DigestHttpError(`Kamera nie odpowiada (${err instanceof Error ? err.message : String(err)}).`);
      }
      if (res.status !== 401) return res;
      await res.body?.cancel().catch(() => undefined);
      const www = res.headers.get('www-authenticate') ?? '';
      const f = parseChallenge(www);
      const hadAuth = Boolean(auth);
      const fresh = Boolean(this.challenge && f.nonce && f.nonce !== this.challenge.nonce) || /stale="?true/i.test(www);
      // Drugi raz 401 bez nowego nonce = złe hasło: nie próbujemy dalej (blokada konta w kamerze)
      if (!/^digest/i.test(www.trim()) || !f.realm || !f.nonce || (hadAuth && !fresh) || attempt === 1) {
        this.challenge = null;
        throw new DigestAuthError('Kamera odrzuciła login i hasło z adresu RTSP.');
      }
      const algo = (f.algorithm ?? 'MD5').toUpperCase();
      this.challenge = {
        realm: f.realm,
        nonce: f.nonce,
        qop: f.qop ? (f.qop.split(',').map((s) => s.trim()).includes('auth') ? 'auth' : null) : null,
        ...(f.opaque ? { opaque: f.opaque } : {}),
        algorithm: algo.startsWith('SHA-256') ? 'SHA-256' : 'MD5',
      };
      this.nc = 0;
    }
    throw new DigestAuthError('Kamera odrzuciła login i hasło z adresu RTSP.');
  }

  /** Zapytanie z odpowiedzią tekstową; błąd HTTP = wyjątek z treścią od kamery. */
  async text(path: string, req: DigestRequest = {}): Promise<string> {
    const res = await this.request(path, req);
    const body = await res.text().catch(() => '');
    if (!res.ok) throw new DigestHttpError(`Kamera zwróciła błąd HTTP ${res.status}${errorDetail(body)}.`);
    return body;
  }
}

export function parseChallenge(www: string): { realm?: string; nonce?: string; qop?: string; opaque?: string; algorithm?: string } {
  return Object.fromEntries([...www.matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g)].map((m) => [m[1].toLowerCase(), m[2] ?? m[3]]));
}

function errorDetail(body: string): string {
  const s = /<subStatusCode>([^<]+)</.exec(body)?.[1] ?? /<statusString>([^<]+)</.exec(body)?.[1] ?? /Error Details:\s*([^\n]+)/.exec(body)?.[1];
  return s ? `: ${s.trim().slice(0, 80)}` : '';
}
