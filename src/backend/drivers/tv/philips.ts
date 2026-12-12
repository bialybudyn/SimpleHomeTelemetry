import * as crypto from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';

/**
 * Klient Philips JointSPACE.
 * - Android TV (2016+): API 6, https://:1926, uwierzytelnianie HTTP Digest po parowaniu PIN-em z ekranu.
 * - Starsze Philips (2014–2015 API 5, 2011–2013 API 1): http://:1925, bez parowania.
 */

/** Wspólny klucz aplikacji JointSPACE do podpisu parowania (ten sam co w integracji Home Assistant). */
const AUTH_SHARED_KEY = Buffer.from(
  'ZmVay1EQVFOaZhwQ4Kv81ypLAZNczV9sG4KkseXWn1NEk6cXmPKO/MCa9sryslvLCFMnNe4Z4CPXzToowvhHvA==',
  'base64',
);

const insecureAgent = new https.Agent({ rejectUnauthorized: false, keepAlive: true, maxSockets: 2 });

export interface PhilipsAuth {
  user: string;
  key: string;
}

export interface PhilipsResponse {
  status: number;
  body: unknown;
}

export interface PhilipsSystemInfo {
  api: '6' | '5' | '1';
  name?: string;
  model?: string;
  serial?: string;
  android: boolean;
  raw: Record<string, unknown>;
}

function md5(s: string): string {
  return crypto.createHash('md5').update(s).digest('hex');
}

export function parseDigest(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of header.replace(/^Digest\s+/i, '').matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g)) {
    out[m[1].toLowerCase()] = m[2] ?? m[3] ?? '';
  }
  return out;
}

/** Odpowiedź Digest wg RFC 2617 (MD5, qop=auth lub bez qop). */
export function digestResponse(
  method: string,
  path: string,
  auth: PhilipsAuth,
  c: { realm: string; nonce: string; qop: string },
  nc: string,
  cnonce: string,
): string {
  const ha1 = md5(`${auth.user}:${c.realm}:${auth.key}`);
  const ha2 = md5(`${method}:${path}`);
  return c.qop ? md5(`${ha1}:${c.nonce}:${nc}:${cnonce}:${c.qop}:${ha2}`) : md5(`${ha1}:${c.nonce}:${ha2}`);
}

function digestHeader(method: string, path: string, auth: PhilipsAuth, challenge: Record<string, string>): string {
  const realm = challenge['realm'] ?? '';
  const nonce = challenge['nonce'] ?? '';
  const qop = (challenge['qop'] ?? '').split(',').map((q) => q.trim()).includes('auth') ? 'auth' : '';
  const nc = '00000001';
  const cnonce = crypto.randomBytes(8).toString('hex');
  const response = digestResponse(method, path, auth, { realm, nonce, qop }, nc, cnonce);
  const parts = [`username="${auth.user}"`, `realm="${realm}"`, `nonce="${nonce}"`, `uri="${path}"`, `response="${response}"`];
  if (challenge['opaque'] !== undefined) parts.push(`opaque="${challenge['opaque']}"`);
  if (challenge['algorithm']) parts.push(`algorithm=${challenge['algorithm']}`);
  if (qop) parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
  return `Digest ${parts.join(', ')}`;
}

function rawRequest(
  url: string,
  method: string,
  body: unknown,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        agent: u.protocol === 'https:' ? insecureAgent : undefined,
        headers: {
          ...headers,
          ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('Telewizor nie odpowiada.')));
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

export class PhilipsClient {
  constructor(
    readonly ip: string,
    readonly api: '6' | '5' | '1',
    private auth: PhilipsAuth | null = null,
  ) {}

  private base(): string {
    return this.api === '6' ? `https://${this.ip}:1926` : `http://${this.ip}:1925`;
  }

  setAuth(auth: PhilipsAuth | null): void {
    this.auth = auth;
  }

  async call(method: 'GET' | 'POST', path: string, body?: unknown, opts: { auth?: PhilipsAuth | null; timeoutMs?: number } = {}): Promise<PhilipsResponse> {
    const full = `/${this.api}/${path.replace(/^\//, '')}`;
    const url = this.base() + full;
    const auth = opts.auth === undefined ? this.auth : opts.auth;
    const timeout = opts.timeoutMs ?? 5000;
    let res = await rawRequest(url, method, body, {}, timeout);
    if (res.status === 401 && auth) {
      const challenge = parseDigest(String(res.headers['www-authenticate'] ?? ''));
      res = await rawRequest(url, method, body, { Authorization: digestHeader(method, full, auth, challenge) }, timeout);
    }
    let parsed: unknown = res.text;
    try {
      parsed = res.text ? JSON.parse(res.text) : {};
    } catch {
      // zwykły tekst
    }
    return { status: res.status, body: parsed };
  }

  async get<T = Record<string, unknown>>(path: string): Promise<T> {
    const r = await this.call('GET', path);
    if (r.status === 401) throw new Error('Telewizor wymaga ponownego sparowania (401).');
    if (r.status >= 400) throw new Error(`Telewizor odpowiedział ${r.status} dla ${path}.`);
    return r.body as T;
  }

  async post(path: string, body: unknown): Promise<unknown> {
    const r = await this.call('POST', path, body);
    if (r.status === 401) throw new Error('Telewizor wymaga ponownego sparowania (401).');
    if (r.status >= 400) throw new Error(`Telewizor odpowiedział ${r.status} dla ${path}.`);
    return r.body;
  }

  /** Wykrycie wersji API: najpierw Android TV (6), potem starsze 5 i 1. */
  static async probe(ip: string, timeoutMs = 3000): Promise<PhilipsSystemInfo | null> {
    for (const api of ['6', '5', '1'] as const) {
      try {
        const c = new PhilipsClient(ip, api);
        const r = await c.call('GET', 'system', undefined, { auth: null, timeoutMs });
        if (r.status !== 200 || !r.body || typeof r.body !== 'object') continue;
        const raw = r.body as Record<string, unknown>;
        const featuring = (raw['featuring'] as Record<string, unknown> | undefined) ?? {};
        const systemFeatures = (featuring['systemfeatures'] as Record<string, unknown> | undefined) ?? {};
        const major = String((raw['api_version'] as Record<string, unknown> | undefined)?.['Major'] ?? api);
        return {
          api: major === '6' || api === '6' ? '6' : api,
          name: typeof raw['name'] === 'string' ? raw['name'] : undefined,
          model: typeof raw['model'] === 'string' ? raw['model'] : undefined,
          serial: typeof raw['serialnumber'] === 'string' ? raw['serialnumber'] : undefined,
          android: String(systemFeatures['os_type'] ?? raw['os_type'] ?? '').toLowerCase().includes('android') || api === '6',
          raw,
        };
      } catch {
        // kolejna wersja API
      }
    }
    return null;
  }
}

export interface PhilipsPairing {
  deviceId: string;
  authKey: string;
  timestamp: number;
  device: Record<string, string>;
}

/** Krok 1 parowania Android TV: telewizor wyświetla 4-cyfrowy PIN. */
export async function philipsPairRequest(ip: string): Promise<PhilipsPairing> {
  const deviceId = crypto.randomBytes(8).toString('hex');
  const device = {
    device_name: 'SimpleHome',
    device_os: 'Android',
    app_name: 'SimpleHomeTelemetry',
    type: 'native',
    app_id: 'app.simplehome',
    id: deviceId,
  };
  const c = new PhilipsClient(ip, '6');
  const r = await c.call('POST', 'pair/request', { scope: ['read', 'write', 'control'], device }, { auth: null, timeoutMs: 8000 });
  const body = (r.body ?? {}) as Record<string, unknown>;
  if (r.status !== 200 || body['error_id'] !== 'SUCCESS') {
    throw new Error(`Telewizor odrzucił parowanie: ${String(body['error_text'] ?? body['error_id'] ?? r.status)}`);
  }
  return { deviceId, authKey: String(body['auth_key']), timestamp: Number(body['timestamp']), device };
}

export function philipsSignature(timestamp: number, pin: string): string {
  return crypto.createHmac('sha1', AUTH_SHARED_KEY).update(`${timestamp}${pin}`).digest('base64');
}

/** Krok 2: potwierdzenie PIN-em. Zwraca dane logowania digest. */
export async function philipsPairGrant(ip: string, p: PhilipsPairing, pin: string): Promise<PhilipsAuth> {
  const auth: PhilipsAuth = { user: p.deviceId, key: p.authKey };
  const c = new PhilipsClient(ip, '6', auth);
  const r = await c.call(
    'POST',
    'pair/grant',
    {
      auth: { auth_AppId: '1', pin, auth_timestamp: p.timestamp, auth_signature: philipsSignature(p.timestamp, pin) },
      device: p.device,
    },
    { timeoutMs: 8000 },
  );
  const body = (r.body ?? {}) as Record<string, unknown>;
  if (r.status !== 200 || body['error_id'] !== 'SUCCESS') {
    throw new Error(`Nieprawidłowy PIN albo parowanie wygasło (${String(body['error_text'] ?? body['error_id'] ?? r.status)}).`);
  }
  return auth;
}
