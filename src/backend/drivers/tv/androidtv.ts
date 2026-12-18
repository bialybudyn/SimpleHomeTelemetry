import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as tls from 'node:tls';
import { Framer, decode, fBytes, fInt, frame, getInt, getMsg, getStr, msg, type Fields } from './proto';

/**
 * Android TV Remote v2 — ten sam protokół co aplikacja „Google TV” na telefonie. Działa z każdym
 * Android TV / Google TV (Philips, Sony, TCL, Xiaomi…), także gdy producent nie ma własnego API.
 *  - 6467: parowanie (TLS z certyfikatem klienta, 6-znakowy kod szesnastkowy z ekranu),
 *  - 6466: sterowanie (klawisze, uruchamianie aplikacji) i stan (zasilanie, głośność, aplikacja).
 */

export const ATV_PAIR_PORT = 6467;
export const ATV_REMOTE_PORT = 6466;

/** Funkcje zgłaszane telewizorowi: PING | KEY | IME | POWER | VOLUME | APP_LINK. */
const FEATURES = 1 | 2 | 4 | 32 | 64 | 512;

/** Kody klawiszy Androida (KeyEvent). */
export const ATV_KEYS: Record<string, number> = {
  power: 26,
  wakeup: 224,
  sleep: 223,
  volume_up: 24,
  volume_down: 25,
  mute: 164,
  up: 19,
  down: 20,
  left: 21,
  right: 22,
  ok: 23,
  back: 4,
  home: 3,
  menu: 82,
  info: 165,
  guide: 172,
  settings: 176,
  play: 126,
  pause: 127,
  play_pause: 85,
  stop: 86,
  rewind: 89,
  fastforward: 90,
  channel_up: 166,
  channel_down: 167,
  tv: 170,
  input: 178,
  hdmi1: 243,
  hdmi2: 244,
  hdmi3: 245,
  hdmi4: 246,
  red: 183,
  green: 184,
  yellow: 185,
  blue: 186,
  exit: 4,
  digit_0: 7,
  digit_1: 8,
  digit_2: 9,
  digit_3: 10,
  digit_4: 11,
  digit_5: 12,
  digit_6: 13,
  digit_7: 14,
  digit_8: 15,
  digit_9: 16,
};

export interface AtvCredentials {
  cert: string;
  key: string;
}

/** Certyfikat klienta (RSA 2048, samopodpisany) — tworzony raz na telewizor przy parowaniu. */
export async function generateClientCert(): Promise<AtvCredentials> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'atv-'));
  try {
    const keyFile = path.join(dir, 'key.pem');
    const certFile = path.join(dir, 'cert.pem');
    await new Promise<void>((resolve, reject) =>
      execFile(
        'openssl',
        ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '3650', '-subj', '/CN=atvremote/O=SimpleHome', '-batch'],
        { timeout: 30_000 },
        (err) => (err ? reject(new Error(`Nie udało się utworzyć certyfikatu (openssl): ${err.message}`)) : resolve()),
      ),
    );
    return { cert: await fs.readFile(certFile, 'utf8'), key: await fs.readFile(keyFile, 'utf8') };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function connectTls(ip: string, port: number, creds: AtvCredentials, timeoutMs = 6000): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host: ip, port, cert: creds.cert, key: creds.key, rejectUnauthorized: false, timeout: timeoutMs });
    const fail = (err: Error) => {
      sock.destroy();
      reject(err);
    };
    sock.once('secureConnect', () => {
      sock.setTimeout(0);
      sock.removeListener('error', fail);
      resolve(sock);
    });
    sock.once('timeout', () => fail(new Error('Telewizor nie odpowiada.')));
    sock.once('error', fail);
  });
}

// ---------------------------------------------------------------- parowanie

/** Bajty klucza publicznego RSA (moduł, wykładnik) — tak jak liczy je aplikacja Google TV. */
function rsaParts(pemOrJwk: { n: string; e: string }): { n: Buffer; e: Buffer } {
  return { n: Buffer.from(pemOrJwk.n, 'base64url'), e: Buffer.from(pemOrJwk.e, 'base64url') };
}

function evenHex(hex: string): Buffer {
  const h = hex.replace(/^0x/i, '');
  return Buffer.from(h.length % 2 ? `0${h}` : h, 'hex');
}

/** Sekret parowania: SHA-256(modułK, wykładnikK, modułTV, wykładnikTV, kod[2:]); kod[0:2] = pierwszy bajt skrótu. */
export function pairingSecret(client: { n: Buffer; e: Buffer }, server: { n: Buffer; e: Buffer }, code: string): Buffer {
  const h = crypto.createHash('sha256');
  h.update(client.n);
  h.update(client.e);
  h.update(server.n);
  h.update(server.e);
  h.update(Buffer.from(code.slice(2), 'hex'));
  return h.digest();
}

const STATUS_OK = 200;
const ENC_HEX = 3;
const ROLE_INPUT = 1;

function outer(payloadField: number, payload: Buffer): Buffer {
  return msg(fInt(1, 2), fInt(2, STATUS_OK), fBytes(payloadField, payload));
}

export class AtvPairing {
  private sock: tls.TLSSocket | null = null;
  private framer = new Framer();
  private waiters: Array<(m: Fields) => void> = [];
  private closedErr: Error | null = null;

  constructor(
    readonly ip: string,
    readonly creds: AtvCredentials,
    /** Port parowania (testy); domyślnie 6467. */
    private readonly port = ATV_PAIR_PORT,
  ) {}

  private send(field: number, payload: Buffer): void {
    this.sock?.write(frame(outer(field, payload)));
  }

  private next(timeoutMs = 10_000): Promise<Fields> {
    if (this.closedErr) return Promise.reject(this.closedErr);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Telewizor nie odpowiedział w trakcie parowania.')), timeoutMs);
      this.waiters.push((m) => {
        clearTimeout(timer);
        const status = getInt(m, 2);
        if (status !== undefined && status !== STATUS_OK) {
          reject(new Error(status === 402 ? 'Nieprawidłowy kod z ekranu.' : `Telewizor odrzucił parowanie (status ${status}).`));
        } else resolve(m);
      });
    });
  }

  /** Krok 1: po nim telewizor wyświetla 6-znakowy kod. */
  async start(clientName = 'SimpleHome'): Promise<void> {
    this.sock = await connectTls(this.ip, this.port, this.creds);
    this.sock.on('data', (chunk: Buffer) => {
      for (const m of this.framer.push(chunk)) this.waiters.shift()?.(decode(m));
    });
    this.sock.on('close', () => {
      this.closedErr = new Error('Telewizor zamknął połączenie parowania.');
      for (const w of this.waiters.splice(0)) w(new Map([[2, [400]]]));
    });
    this.sock.on('error', () => undefined);

    this.send(10, msg(fBytes(1, 'atvremote'), fBytes(2, clientName)));
    await this.next();
    const encoding = msg(fInt(1, ENC_HEX), fInt(2, 6));
    this.send(20, msg(fBytes(1, encoding), fInt(3, ROLE_INPUT)));
    await this.next();
    this.send(30, msg(fBytes(1, encoding), fInt(2, ROLE_INPUT)));
    await this.next();
  }

  /** Krok 2: kod z ekranu (6 znaków 0-9/A-F). */
  async finish(code: string): Promise<void> {
    const c = code.trim().toUpperCase();
    if (!/^[0-9A-F]{6}$/.test(c)) throw new Error('Kod to 6 znaków (cyfry 0–9 i litery A–F) z ekranu telewizora.');
    if (!this.sock) throw new Error('Parowanie nie zostało rozpoczęte.');
    const peer = this.sock.getPeerCertificate();
    if (!peer?.modulus || !peer.exponent) throw new Error('Telewizor nie przedstawił certyfikatu.');
    const jwk = crypto.createPublicKey(this.creds.cert).export({ format: 'jwk' }) as { n: string; e: string };
    const secret = pairingSecret(rsaParts(jwk), { n: evenHex(peer.modulus), e: evenHex(peer.exponent) }, c);
    if (secret[0] !== parseInt(c.slice(0, 2), 16)) throw new Error('Nieprawidłowy kod z ekranu.');
    this.send(40, msg(fBytes(1, secret)));
    await this.next();
  }

  close(): void {
    this.sock?.destroy();
    this.sock = null;
  }
}

// ---------------------------------------------------------------- sterowanie

export interface AtvState {
  power?: boolean;
  volume?: number;
  volumeMax?: number;
  muted?: boolean;
  app?: string;
  appLabel?: string;
  model?: string;
  vendor?: string;
}

/**
 * Stałe połączenie sterujące. Zdarzenia: 'state' (częściowy AtvState), 'close'.
 * Telewizor co kilka sekund wysyła ping — brak odpowiedzi zamyka połączenie.
 */
export class AtvRemote extends EventEmitter {
  private sock: tls.TLSSocket | null = null;
  private framer = new Framer();
  readonly state: AtvState = {};

  constructor(
    readonly ip: string,
    readonly creds: AtvCredentials,
    /** Port sterowania (testy); domyślnie 6466. */
    private readonly port = ATV_REMOTE_PORT,
  ) {
    super();
  }

  get connected(): boolean {
    return Boolean(this.sock && !this.sock.destroyed);
  }

  /** Łączy i czeka na konfigurację od telewizora (potwierdza, że parowanie jest ważne). */
  async connect(timeoutMs = 8000): Promise<void> {
    const sock = await connectTls(this.ip, this.port, this.creds);
    this.sock = sock;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Telewizor nie przyjął połączenia — sparuj go ponownie.')), timeoutMs);
      const onReady = () => {
        clearTimeout(timer);
        resolve();
      };
      this.once('ready', onReady);
      sock.on('data', (chunk: Buffer) => {
        for (const m of this.framer.push(chunk)) this.onMessage(decode(m));
      });
      sock.on('close', () => {
        clearTimeout(timer);
        this.removeListener('ready', onReady);
        if (this.sock === sock) this.sock = null;
        this.emit('close');
        reject(new Error('Telewizor zamknął połączenie — prawdopodobnie wymaga ponownego sparowania.'));
      });
      sock.on('error', () => undefined);
    });
  }

  private write(m: Buffer): void {
    if (this.sock && !this.sock.destroyed) this.sock.write(frame(m));
  }

  private onMessage(m: Fields): void {
    const configure = getMsg(m, 1);
    if (configure) {
      const info = getMsg(configure, 2);
      if (info) {
        this.state.model = getStr(info, 1);
        this.state.vendor = getStr(info, 2);
      }
      const deviceInfo = msg(fBytes(1, 'SimpleHome'), fBytes(2, 'SimpleHome'), fInt(3, 1), fBytes(4, '1'), fBytes(5, 'atvremote'), fBytes(6, '1.0.0'));
      this.write(fBytes(1, msg(fInt(1, FEATURES), fBytes(2, deviceInfo))));
      return;
    }
    if (m.has(2)) {
      // remote_set_active — od tej chwili telewizor przyjmuje polecenia
      this.write(fBytes(2, msg(fInt(1, FEATURES))));
      this.emit('ready');
      return;
    }
    const ping = getMsg(m, 8);
    if (ping) {
      this.write(fBytes(9, msg(fInt(1, getInt(ping, 1) ?? 0))));
      return;
    }
    const ime = getMsg(m, 20);
    if (ime) {
      const app = getMsg(ime, 1);
      const pkg = app ? getStr(app, 12) : undefined;
      if (pkg) {
        this.state.app = pkg;
        this.state.appLabel = getStr(app!, 10) || undefined;
        this.emit('state', { app: pkg, appLabel: this.state.appLabel });
      }
      return;
    }
    const start = getMsg(m, 40);
    if (start) {
      this.state.power = getInt(start, 1) === 1;
      this.emit('state', { power: this.state.power });
      return;
    }
    const vol = getMsg(m, 50);
    if (vol) {
      const s: AtvState = {
        volumeMax: getInt(vol, 6),
        volume: getInt(vol, 7) ?? 0,
        muted: getInt(vol, 8) === 1,
      };
      Object.assign(this.state, s);
      this.emit('state', s);
    }
  }

  key(code: number, direction: 'short' | 'down' | 'up' = 'short'): void {
    if (!this.connected) throw new Error('Brak połączenia z telewizorem.');
    const dir = direction === 'short' ? 3 : direction === 'down' ? 1 : 2;
    this.write(fBytes(10, msg(fInt(1, code), fInt(2, dir))));
  }

  /** Uruchamia aplikację: link (https://…) albo `market://launch?id=<pakiet>`. */
  launch(link: string): void {
    if (!this.connected) throw new Error('Brak połączenia z telewizorem.');
    this.write(fBytes(90, msg(fBytes(1, link))));
  }

  close(): void {
    const s = this.sock;
    this.sock = null;
    s?.removeAllListeners();
    s?.on('error', () => undefined);
    s?.destroy();
  }
}

/**
 * Linki, które otwierają aplikację przez protokół pilota. Sam pakiet (`market://launch?id=…`) części
 * telewizorów nie działa — Philips zrywa wtedy połączenie i niczego nie uruchamia. Sprawdzone na
 * Philips Android TV; Max, Twitch, Plex i Kodi nie dają się tam otworzyć żadnym linkiem.
 */
export const ATV_APP_LINKS: Record<string, string> = {
  'com.google.android.youtube.tv': 'https://www.youtube.com',
  'com.netflix.ninja': 'https://www.netflix.com/title',
  'com.disney.disneyplus': 'https://www.disneyplus.com',
  'com.amazon.amazonvideo.livingroom': 'https://app.primevideo.com',
  'com.spotify.tv.android': 'spotify://',
};

/** Popularne aplikacje Android TV (lista startowa; kafelek dopisuje też te, które telewizor zgłosi). */
export const ATV_COMMON_APPS: Array<{ id: string; title: string }> = [
  { id: 'com.google.android.youtube.tv', title: 'YouTube' },
  { id: 'com.netflix.ninja', title: 'Netflix' },
  { id: 'com.amazon.amazonvideo.livingroom', title: 'Prime Video' },
  { id: 'com.disney.disneyplus', title: 'Disney+' },
  { id: 'com.wbd.stream', title: 'Max' },
  { id: 'com.spotify.tv.android', title: 'Spotify' },
  { id: 'com.plexapp.android', title: 'Plex' },
  { id: 'org.xbmc.kodi', title: 'Kodi' },
  { id: 'tv.twitch.android.app', title: 'Twitch' },
  { id: 'com.android.vending', title: 'Sklep Google Play' },
];
