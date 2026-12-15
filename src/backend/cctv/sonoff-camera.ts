/**
 * Lokalne API kamer Sonoff z panelem OpenEdge (np. CAM-PT2, firmware 1.2+).
 *
 * JSON-RPC 2.0 przez `POST http://<kamera>/rpc`, logowanie HTTP Digest (RFC 7616, SHA-256),
 * użytkownik zawsze `admin`, hasło takie jak w panelu WWW kamery. Daje to, czego ONVIF nie ma:
 * prawdziwą pozycję obrotu, wbudowane śledzenie, noktowizję, alarm (syrena/światło),
 * wykrywanie ruchu w kamerze, głośność, aktualizacje i restart.
 *
 * Kamera ma bardzo mało pamięci (kilka KB wolnego RAM) — zapytania idą po kolei, nigdy równolegle.
 */
import { createHash, randomBytes } from 'node:crypto';
import { CctvValidationError } from './errors';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export class SonoffApiError extends Error {}

type Fetch = typeof fetch;

export class SonoffCamera {
  private challenge: { realm: string; nonce: string; opaque?: string } | null = null;
  private nc = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly host: string,
    private readonly password: string,
    private readonly opts: { timeoutMs?: number; fetch?: Fetch } = {},
  ) {}

  /** Jedno wywołanie metody; zapytania do tej samej kamery są kolejkowane. */
  call<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const run = this.queue.then(() => this.send<T>(method, params));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private authHeader(): string | null {
    const c = this.challenge;
    if (!c) return null;
    const nc = (++this.nc).toString(16).padStart(8, '0');
    const cnonce = randomBytes(8).toString('hex');
    const ha1 = sha256(`admin:${c.realm}:${this.password}`);
    const ha2 = sha256('POST:/rpc');
    const response = sha256(`${ha1}:${c.nonce}:${nc}:${cnonce}:auth:${ha2}`);
    return (
      `Digest username="admin", realm="${c.realm}", nonce="${c.nonce}", uri="/rpc", algorithm=SHA-256, ` +
      `qop=auth, nc=${nc}, cnonce="${cnonce}", response="${response}"${c.opaque ? `, opaque="${c.opaque}"` : ''}`
    );
  }

  private async send<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const doFetch = this.opts.fetch ?? fetch;
    const body = JSON.stringify({ id: Date.now(), src: 'simplehome', method, params });
    // Pierwsza próba z zapamiętanym wyzwaniem; 401 = nowe wyzwanie (nonce wygasa) i druga próba
    for (let attempt = 0; attempt < 2; attempt++) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      const auth = this.authHeader();
      if (auth) headers['Authorization'] = auth;
      let res: Response;
      try {
        res = await doFetch(`http://${this.host}/rpc`, { method: 'POST', headers, body, signal: AbortSignal.timeout(this.opts.timeoutMs ?? 5000) });
      } catch (err) {
        throw new SonoffApiError(`Kamera nie odpowiada (${err instanceof Error ? err.message : String(err)}).`);
      }
      if (res.status === 401) {
        const www = res.headers.get('www-authenticate') ?? '';
        const f = Object.fromEntries([...www.matchAll(/(\w+)="?([^",]*)"?/g)].map((m) => [m[1], m[2]]));
        const fresh = Boolean(this.challenge && f['nonce'] !== this.challenge.nonce);
        if (!f['realm'] || !f['nonce'] || (attempt === 1 && !fresh)) throw new SonoffApiError('Kamera odrzuciła hasło panelu Sonoff.');
        this.challenge = { realm: f['realm'], nonce: f['nonce'], ...(f['opaque'] ? { opaque: f['opaque'] } : {}) };
        this.nc = 0;
        continue;
      }
      if (!res.ok) throw new SonoffApiError(`Kamera zwróciła błąd HTTP ${res.status}.`);
      const json = (await res.json().catch(() => null)) as { result?: T; error?: { code?: number; message?: string } } | null;
      if (!json) throw new SonoffApiError('Niezrozumiała odpowiedź kamery.');
      if (json.error) throw new SonoffApiError(`Kamera: ${json.error.message ?? `błąd ${json.error.code}`}`);
      return (json.result ?? {}) as T;
    }
    throw new SonoffApiError('Kamera odrzuciła hasło panelu Sonoff.');
  }

  /** Wszystko, co pokazuje panel — po kolei (mało RAM w kamerze). Brakujące sekcje = null. */
  async state(): Promise<SonoffState> {
    const get = async <T>(method: string): Promise<T | null> => {
      try {
        return await this.call<T>(method);
      } catch (err) {
        if (method === 'Sonoff.GetDeviceInfo' || (err instanceof SonoffApiError && err.message.includes('hasło'))) throw err;
        return null;
      }
    };
    const info = await get<SonoffInfo>('Sonoff.GetDeviceInfo');
    const ptz = await get<{ config: { x: number; y: number }; smartTraceEnable: number }>('Ptz.GetConfig');
    const motion = await get<SonoffMotion>('Motion.GetConfig');
    const alarm = await get<SonoffAlarm>('Alarm.GetConfig');
    const night = await get<SonoffNight>('NightVision.GetConfig');
    const screen = await get<SonoffScreen>('Screen.GetConfig');
    const speaker = await get<{ speakerVolume: number }>('Speaker.GetConfig');
    const mic = await get<{ microphoneVolume: number }>('Microphone.GetConfig');
    const ota = await get<{ available_update: string | null; changelog_url: string | null; status: string }>('Ota.GetStatus');
    const otaCfg = await get<{ config: { auto: boolean; time: string } }>('Ota.GetConfig');
    const sys = await get<{ uptime: number; ram_free: number; time: string }>('System.GetStatus');
    const wifi = await get<{ ssid: string; rssi: number; status: string }>('WiFi.GetStatus');
    const stream = await get<{ rtspResolution?: string }>('Onvif.GetConfig');
    return {
      info: info ? { name: info.name, model: info.model, firmware: info.ver, mac: info.mac, id: info.id } : null,
      position: ptz ? { x: ptz.config.x, y: ptz.config.y } : null,
      smartTrace: ptz ? ptz.smartTraceEnable === 1 : null,
      motion: motion ? { motion_enable: motion.motion_enable, humanoid: motion.type?.humanoid === true, sensitivity: motion.sensitivity } : null,
      alarm: alarm
        ? {
            enableAlarm: alarm.enableAlarm === 1,
            duration: alarm.alarmSetting?.duration ?? 10,
            soundId: alarm.alarmSetting?.soundId ?? 'alarm1',
            moveAlarmType: alarm.moveAlarmType,
            humanoidAlarmType: alarm.humanoidAlarmType,
          }
        : null,
      night,
      screen,
      speakerVolume: speaker?.speakerVolume ?? null,
      microphoneVolume: mic?.microphoneVolume ?? null,
      update: ota ? { available: ota.available_update || null, changelog: ota.changelog_url || null, running: ota.status === 'start', auto: otaCfg?.config.auto ?? null } : null,
      system: sys ? { uptimeSec: sys.uptime, ramFreeKb: Math.round(sys.ram_free / 1024), time: sys.time } : null,
      wifi: wifi ? { ssid: wifi.ssid, rssi: wifi.rssi, connected: wifi.status === 'Connected' } : null,
      resolution: (stream?.rtspResolution as SonoffState['resolution']) ?? null,
    };
  }

  /** Prawdziwa pozycja obrotu w stopniach (te same jednostki co AbsoluteMove w ONVIF). */
  async position(): Promise<{ x: number; y: number }> {
    const r = await this.call<{ config: { x: number; y: number } }>('Ptz.GetConfig');
    return r.config;
  }

  setSmartTrace(on: boolean): Promise<unknown> {
    return this.call('Ptz.SetConfig', { smartTraceEnable: on ? 1 : 0 });
  }

  /** Zmiana jednej sekcji ustawień (wartości już sprawdzone przez sanitizeSonoffPatch). */
  async apply(patch: SonoffPatch): Promise<void> {
    switch (patch.section) {
      case 'tracking':
        await this.setSmartTrace(patch.smartTrace);
        return;
      case 'motion': {
        const p: Record<string, unknown> = {};
        if (patch.motion_enable !== undefined) p['motion_enable'] = patch.motion_enable;
        if (patch.humanoid !== undefined) p['type'] = { all: !patch.humanoid, humanoid: patch.humanoid };
        if (patch.sensitivity !== undefined) p['sensitivity'] = patch.sensitivity;
        await this.call('Motion.SetConfig', p);
        return;
      }
      case 'alarm': {
        // Kamera nadpisuje całe alarmSetting — uzupełniamy brakujące pole bieżącą wartością
        const cur = await this.call<SonoffAlarm>('Alarm.GetConfig');
        const p: Record<string, unknown> = {};
        if (patch.enableAlarm !== undefined) p['enableAlarm'] = patch.enableAlarm ? 1 : 0;
        if (patch.duration !== undefined || patch.soundId !== undefined)
          p['alarmSetting'] = { duration: patch.duration ?? cur.alarmSetting?.duration ?? 10, soundId: patch.soundId ?? cur.alarmSetting?.soundId ?? 'alarm1' };
        if (patch.moveAlarmType !== undefined) p['moveAlarmType'] = patch.moveAlarmType;
        if (patch.humanoidAlarmType !== undefined) p['humanoidAlarmType'] = patch.humanoidAlarmType;
        await this.call('Alarm.SetConfig', p);
        return;
      }
      case 'night': {
        const { section: _s, ...p } = patch;
        await this.call('NightVision.SetConfig', p);
        return;
      }
      case 'screen': {
        const { section: _s, ...p } = patch;
        // Kamera zapisuje oba pola naraz (jak jej panel WWW) — brakujące bierzemy z bieżących ustawień
        const cur = await this.call<{ watermarkDisplay?: boolean; screenFlip?: boolean }>('Screen.GetConfig').catch(() => ({}) as { watermarkDisplay?: boolean; screenFlip?: boolean });
        await this.call('Screen.SetConfig', { watermarkDisplay: cur.watermarkDisplay ?? true, screenFlip: cur.screenFlip ?? false, ...p });
        return;
      }
      case 'audio':
        if (patch.speakerVolume !== undefined) await this.call('Speaker.SetConfig', { speakerVolume: patch.speakerVolume });
        if (patch.microphoneVolume !== undefined) await this.call('Microphone.SetConfig', { microphoneVolume: patch.microphoneVolume });
        return;
      case 'update':
        await this.call('Ota.SetConfig', { config: { auto: patch.auto } });
        return;
    }
  }

  async action(action: SonoffAction): Promise<void> {
    if (action === 'reboot') await this.call('System.Control', { action: 'reboot' });
    else if (action === 'calibrate') await this.call('Ptz.SetConfig', { ptzReset: 1 });
    else if (action === 'update') await this.call('Ota.SetConfig', { config: { start: true } });
  }
}

interface SonoffInfo {
  name: string;
  model: string;
  ver: string;
  mac: string;
  id: string;
}
interface SonoffMotion {
  motion_enable: boolean;
  type?: { all?: boolean; humanoid?: boolean };
  sensitivity: number;
}
interface SonoffAlarm {
  enableAlarm: number;
  alarmSetting?: { duration?: number; soundId?: string };
  moveAlarmType: number;
  humanoidAlarmType: number;
}
interface SonoffNight {
  infraredSetting: number;
  nightVision: number;
  lightStrength: number;
}
interface SonoffScreen {
  watermarkDisplay: boolean;
  screenFlip: boolean;
}

export interface SonoffState {
  info: { name: string; model: string; firmware: string; mac: string; id: string } | null;
  position: { x: number; y: number } | null;
  smartTrace: boolean | null;
  motion: { motion_enable: boolean; humanoid: boolean; sensitivity: number } | null;
  alarm: { enableAlarm: boolean; duration: number; soundId: string; moveAlarmType: number; humanoidAlarmType: number } | null;
  night: SonoffNight | null;
  screen: SonoffScreen | null;
  speakerVolume: number | null;
  microphoneVolume: number | null;
  update: { available: string | null; changelog: string | null; running: boolean; auto: boolean | null } | null;
  system: { uptimeSec: number; ramFreeKb: number; time: string } | null;
  wifi: { ssid: string; rssi: number; connected: boolean } | null;
  resolution: '2K' | '1080P' | '360P' | null;
}

export type SonoffAction = 'reboot' | 'calibrate' | 'update';
export const SONOFF_ACTIONS: SonoffAction[] = ['reboot', 'calibrate', 'update'];

export type SonoffPatch =
  | { section: 'tracking'; smartTrace: boolean }
  | { section: 'motion'; motion_enable?: boolean; humanoid?: boolean; sensitivity?: number }
  | { section: 'alarm'; enableAlarm?: boolean; duration?: number; soundId?: string; moveAlarmType?: number; humanoidAlarmType?: number }
  | { section: 'night'; infraredSetting?: number; nightVision?: number; lightStrength?: number }
  | { section: 'screen'; watermarkDisplay?: boolean; screenFlip?: boolean }
  | { section: 'audio'; speakerVolume?: number; microphoneVolume?: number }
  | { section: 'update'; auto: boolean };

/** Sprawdza dane z panelu — do kamery trafiają tylko znane pola i dozwolone wartości. */
export function sanitizeSonoffPatch(section: string, body: Record<string, unknown>): SonoffPatch {
  const bool = (k: string): boolean | undefined => {
    const v = body[k];
    if (v === undefined) return undefined;
    if (typeof v !== 'boolean') throw new CctvValidationError(`Pole ${k}: oczekiwano tak/nie.`);
    return v;
  };
  const int = (k: string, min: number, max: number): number | undefined => {
    const v = body[k];
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new CctvValidationError(`Pole ${k}: od ${min} do ${max}.`);
    return n;
  };
  const clean = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
  let patch: SonoffPatch;
  switch (section) {
    case 'tracking': {
      const v = bool('smartTrace');
      if (v === undefined) throw new CctvValidationError('Podaj, czy włączyć śledzenie kamery.');
      return { section, smartTrace: v };
    }
    case 'motion':
      patch = clean({ section, motion_enable: bool('motion_enable'), humanoid: bool('humanoid'), sensitivity: int('sensitivity', 0, 2) });
      break;
    case 'alarm': {
      const sound = body['soundId'];
      if (sound !== undefined && !['alarm1', 'alarm2', 'alarm3'].includes(String(sound))) throw new CctvValidationError('Nieznany dźwięk alarmu.');
      patch = clean({
        section,
        enableAlarm: bool('enableAlarm'),
        duration: int('duration', 1, 60),
        soundId: sound === undefined ? undefined : String(sound),
        moveAlarmType: int('moveAlarmType', 0, 3),
        humanoidAlarmType: int('humanoidAlarmType', 0, 3),
      });
      break;
    }
    case 'night':
      patch = clean({ section, infraredSetting: int('infraredSetting', 0, 2), nightVision: int('nightVision', 0, 3), lightStrength: int('lightStrength', 0, 2) });
      break;
    case 'screen':
      patch = clean({ section, watermarkDisplay: bool('watermarkDisplay'), screenFlip: bool('screenFlip') });
      break;
    case 'audio':
      patch = clean({ section, speakerVolume: int('speakerVolume', 0, 100), microphoneVolume: int('microphoneVolume', 0, 100) });
      break;
    case 'update': {
      const v = bool('auto');
      if (v === undefined) throw new CctvValidationError('Podaj, czy aktualizować automatycznie.');
      return { section, auto: v };
    }
    default:
      throw new CctvValidationError('Nieznana sekcja ustawień kamery.');
  }
  if (Object.keys(patch).length < 2) throw new CctvValidationError('Brak zmian.');
  return patch;
}
