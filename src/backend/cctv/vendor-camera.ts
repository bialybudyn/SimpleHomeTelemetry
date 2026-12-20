/**
 * Ustawienia i zdarzenia kamer przez ich własne API, logowanie danymi z adresu RTSP:
 * - Hikvision ISAPI (XML, `/ISAPI/...`): wykrywanie ruchu, wtargnięcie w strefę (FieldDetection),
 *   przekroczenie linii, twarze, zasłonięcie, dzień/noc (filtr podczerwieni), obraz, zegar, restart;
 *   zdarzenia na żywo ze strumienia `/ISAPI/Event/notification/alertStream`.
 * - Hanwha Wisenet SUNAPI (`/stw-cgi/...`): wykrywanie ruchu i analityka (linia, strefa) z
 *   videoanalysis2, twarze, sabotaż, dzień/noc, obraz, zegar, restart; zdarzenia ze strumienia
 *   `eventstatus.cgi?action=monitordiff`.
 *
 * Do kamery trafiają tylko wartości sprawdzone przez sanitizeVendorPatch. Zapytania do jednej
 * kamery idą po kolei (strumień zdarzeń ma osobne połączenie).
 */
import type { DayNightMode, LineDirection, VPoint, VendorAction, VendorApi, VendorCamState, VendorDetection, VendorPatch } from '../../app/models/cctv-vendor.models';
import { DigestHttp, DigestHttpError, type DigestRequest } from './digest-http';
import { CctvValidationError } from './errors';

type Fetch = typeof fetch;

export interface VendorCamera {
  readonly vendor: VendorApi;
  state(): Promise<VendorCamState>;
  apply(patch: VendorPatch): Promise<void>;
  action(action: VendorAction, now?: Date): Promise<void>;
  /** Wyjście alarmowe (przekaźnik, np. podłączona syrena); brak = kamera go nie ma. */
  alarmOutput?(on: boolean): Promise<void>;
  /** Strumień zdarzeń: działa do przerwania (signal) albo zerwania połączenia (wtedy kończy się błędem). */
  events(signal: AbortSignal, onDetect: (kind: VendorDetection) => void): Promise<void>;
}

export interface VendorCameraOptions {
  fetch?: Fetch;
  timeoutMs?: number;
  /** Cisza w strumieniu zdarzeń dłuższa niż tyle = połączenie uznane za zerwane. */
  idleMs?: number;
}

export function createVendorCamera(vendor: VendorApi, host: string, user: string, pass: string, opts: VendorCameraOptions = {}): VendorCamera {
  return vendor === 'hikvision' ? new HikvisionCamera(host, user, pass, opts) : new HanwhaCamera(host, user, pass, opts);
}

// --- wspólne ---

abstract class BaseCamera {
  protected readonly http: DigestHttp;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly host: string,
    protected readonly user: string,
    protected readonly pass: string,
    protected readonly opts: VendorCameraOptions,
  ) {
    this.http = new DigestHttp(host, user, pass, opts);
  }

  /** Zapytania jedno po drugim — kamery źle znoszą równoległe logowania. */
  protected text(path: string, req: DigestRequest = {}): Promise<string> {
    const run = this.queue.then(() => this.http.text(path, req));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Czyta strumień zdarzeń kawałkami; osobny klient, żeby nie blokować kolejki ustawień. */
  protected async stream(path: string, signal: AbortSignal, onChunk: (text: string, contentType: string) => void): Promise<void> {
    const http = new DigestHttp(this.host, this.user, this.pass, { ...this.opts });
    const ctl = new AbortController();
    const abort = () => ctl.abort();
    signal.addEventListener('abort', abort, { once: true });
    const idleMs = this.opts.idleMs ?? 90_000;
    let idle: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;
    const kick = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => {
        timedOut = true;
        ctl.abort();
      }, idleMs);
      idle.unref?.();
    };
    try {
      kick();
      const res = await http.request(path, { signal: ctl.signal });
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => undefined);
        throw new DigestHttpError(`Strumień zdarzeń: HTTP ${res.status}.`);
      }
      const type = res.headers.get('content-type') ?? '';
      const decoder = new TextDecoder();
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        kick();
        onChunk(decoder.decode(value, { stream: true }), type);
      }
      if (!signal.aborted) throw new DigestHttpError('Kamera zamknęła strumień zdarzeń.');
    } catch (err) {
      if (signal.aborted) return;
      if (timedOut) throw new DigestHttpError('Strumień zdarzeń ucichł.');
      throw err;
    } finally {
      if (idle) clearTimeout(idle);
      signal.removeEventListener('abort', abort);
    }
  }
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const round3 = (v: number) => Math.round(v * 1000) / 1000;

// --- Hikvision ISAPI ---

/** Pierwsza wartość znacznika XML (bez przestrzeni nazw). */
export function xmlTag(xml: string, name: string): string | null {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([^<]*)</${name}>`).exec(xml);
  return m ? decodeXml(m[1]) : null;
}

/** Podmienia wartość pierwszego wystąpienia znacznika (musi istnieć). */
export function xmlSet(xml: string, name: string, value: string | number | boolean): string {
  const re = new RegExp(`(<${name}(?:\\s[^>]*)?>)[^<]*(</${name}>)`);
  if (!re.test(xml)) throw new DigestHttpError(`Kamera nie ma ustawienia ${name}.`);
  return xml.replace(re, (_m, a: string, b: string) => `${a}${encodeXml(String(value))}${b}`);
}

/** Zmienia wnętrze pierwszego elementu `name` (np. jednego regionu) funkcją fn. */
export function xmlEdit(xml: string, name: string, fn: (inner: string) => string): string {
  const re = new RegExp(`(<${name}(?:\\s[^>]*)?>)([\\s\\S]*?)(</${name}>)`);
  const m = re.exec(xml);
  if (!m) throw new DigestHttpError(`Kamera nie ma ustawienia ${name}.`);
  return xml.slice(0, m.index) + m[1] + fn(m[2]) + m[3] + xml.slice(m.index + m[0].length);
}

/** Wnętrze pierwszego elementu albo null. */
export function xmlBlock(xml: string, name: string): string | null {
  return new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(xml)?.[1] ?? null;
}

const decodeXml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const encodeXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Punkty Hikvision: siatka 0–size, początek w LEWYM DOLNYM rogu (oś Y w górę). */
export function hikPoints(xml: string, item: string, w: number, h: number): VPoint[] {
  return [...xml.matchAll(new RegExp(`<${item}>([\\s\\S]*?)</${item}>`, 'g'))]
    .map((m) => ({ x: Number(xmlTag(m[1], 'positionX')), y: Number(xmlTag(m[1], 'positionY')) }))
    .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y))
    .map((p) => ({ x: round3(clamp(p.x / w, 0, 1)), y: round3(clamp(1 - p.y / h, 0, 1)) }));
}

export function hikPointsXml(points: VPoint[], item: string, w: number, h: number): string {
  return points.map((p) => `<${item}><positionX>${Math.round(p.x * w)}</positionX><positionY>${Math.round((1 - p.y) * h)}</positionY></${item}>`).join('');
}

const HIK_DIR: Record<LineDirection, string> = { both: 'any', right: 'left-right', left: 'right-left' };
const HIK_DN: Record<DayNightMode, string> = { auto: 'auto', day: 'day', night: 'night' };

/** Typy zdarzeń ze strumienia alertStream → nasze rodzaje wykryć. */
export function hikEventKind(type: string): VendorDetection | null {
  const t = type.toLowerCase();
  if (t === 'vmd') return 'motion';
  if (t === 'linedetection') return 'line';
  if (t === 'fielddetection' || t === 'regionentrance') return 'zone';
  if (t === 'facedetection') return 'face';
  if (t === 'shelteralarm' || t === 'tamperdetection') return 'tamper';
  return null;
}

/** Wyciąga kompletne powiadomienia z bufora strumienia; zwraca resztę (niedokończony fragment). */
export function hikParseAlerts(buf: string): { alerts: { type: string; active: boolean }[]; rest: string } {
  const alerts: { type: string; active: boolean }[] = [];
  const re = /<EventNotificationAlert[\s\S]*?<\/EventNotificationAlert>/g;
  let last = 0;
  for (const m of buf.matchAll(re)) {
    const type = xmlTag(m[0], 'eventType');
    const state = xmlTag(m[0], 'eventState');
    if (type) alerts.push({ type, active: state === 'active' });
    last = (m.index ?? 0) + m[0].length;
  }
  let rest = buf.slice(last);
  if (rest.length > 64_000) rest = rest.slice(-16_000);
  return { alerts, rest };
}

/** Lokalny czas w formacie ISAPI (z przesunięciem strefy serwera). */
export function isoLocal(d: Date): string {
  const p = (n: number) => String(Math.abs(n)).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${off >= 0 ? '+' : '-'}${p(Math.trunc(off / 60))}:${p(off % 60)}`;
}

/** Ponowne wykrycie tego samego rodzaju liczy się jako nowe dopiero po takiej ciszy. */
const HIK_QUIET_MS = 10_000;

export class HikvisionCamera extends BaseCamera implements VendorCamera {
  readonly vendor = 'hikvision' as const;

  private async get(path: string): Promise<string | null> {
    try {
      return await this.text(path);
    } catch (err) {
      if (err instanceof DigestHttpError && /HTTP (403|404)/.test(err.message)) return null; // brak funkcji w tym modelu
      throw err;
    }
  }

  private put(path: string, xml: string): Promise<string> {
    return this.text(path, { method: 'PUT', body: xml, contentType: 'application/xml' });
  }

  /** Wyjście alarmowe 1 (ISAPI IO): high trzyma do low. Kamera bez wyjścia odpowie błędem. */
  async alarmOutput(on: boolean): Promise<void> {
    await this.put('/ISAPI/System/IO/outputs/1/trigger', `<?xml version="1.0" encoding="UTF-8"?><IOPortData><outputState>${on ? 'high' : 'low'}</outputState></IOPortData>`);
  }

  async state(): Promise<VendorCamState> {
    const info = await this.text('/ISAPI/System/deviceInfo'); // błąd tutaj = kamera niedostępna / złe hasło
    const time = await this.get('/ISAPI/System/time');
    const md = await this.get('/ISAPI/System/Video/inputs/channels/1/motionDetection');
    const field = await this.get('/ISAPI/Smart/FieldDetection/1');
    const line = await this.get('/ISAPI/Smart/LineDetection/1');
    const face = await this.get('/ISAPI/Smart/FaceDetect/1');
    const tamper = await this.get('/ISAPI/System/Video/inputs/channels/1/tamperDetection');
    const ircut = await this.get('/ISAPI/Image/channels/1/IrcutFilter');
    const color = await this.get('/ISAPI/Image/channels/1/color');
    const size = (x: string) => ({ w: Number(xmlTag(x, 'normalizedScreenWidth')) || 1000, h: Number(xmlTag(x, 'normalizedScreenHeight')) || 1000 });
    const num = (x: string, t: string, fb = 0) => {
      const v = Number(xmlTag(x, t));
      return Number.isFinite(v) ? v : fb;
    };

    let zone: VendorCamState['zone'] = null;
    if (field) {
      const region = xmlBlock(field, 'FieldDetectionRegion') ?? '';
      const { w, h } = size(field);
      zone = {
        enabled: xmlTag(field, 'enabled') === 'true' && xmlTag(region, 'enabled') === 'true',
        sensitivity: num(region, 'sensitivityLevel', 50),
        points: hikPoints(region, 'RegionCoordinates', w, h),
      };
    }
    let lineState: VendorCamState['line'] = null;
    if (line) {
      const item = xmlBlock(line, 'LineItem') ?? '';
      const { w, h } = size(line);
      const dir = xmlTag(item, 'directionSensitivity');
      const pts = hikPoints(item, 'Coordinates', w, h);
      lineState = {
        enabled: xmlTag(line, 'enabled') === 'true' && xmlTag(item, 'enabled') === 'true',
        sensitivity: num(item, 'sensitivityLevel', 50),
        direction: dir === 'left-right' ? 'right' : dir === 'right-left' ? 'left' : 'both',
        // Linia 0,0–0,0 = nienarysowana
        points: pts.length === 2 && (pts[0].x !== pts[1].x || pts[0].y !== pts[1].y) ? pts : [],
      };
    }
    const ir = ircut ? xmlTag(ircut, 'IrcutFilterType') : null;
    return {
      vendor: 'hikvision',
      info: { model: xmlTag(info, 'model') ?? '', firmware: xmlTag(info, 'firmwareVersion') ?? '', name: xmlTag(info, 'deviceName') ?? '' },
      time: time ? { local: xmlTag(time, 'localTime') ?? '', ntp: (xmlTag(time, 'timeMode') ?? '').toUpperCase() === 'NTP' } : null,
      motion: md ? { enabled: xmlTag(md, 'enabled') === 'true', sensitivity: num(md, 'sensitivityLevel', 60) } : null,
      zone,
      line: lineState,
      face: face ? { enabled: xmlTag(face, 'enabled') === 'true' } : null,
      tamper: tamper ? { enabled: xmlTag(tamper, 'enabled') === 'true' } : null,
      dayNight: ir === 'auto' || ir === 'day' || ir === 'night' ? { mode: ir } : null,
      image: color ? { brightness: num(color, 'brightnessLevel', 50), contrast: num(color, 'contrastLevel', 50), saturation: num(color, 'saturationLevel', 50) } : null,
    };
  }

  /** Zdarzenie trafia do strumienia alertStream tylko z powiadomieniem „centrum” — dopisujemy je. */
  private async ensureCenter(trigger: string): Promise<void> {
    const path = `/ISAPI/Event/triggers/${trigger}`;
    const xml = await this.get(path);
    if (!xml || /<notificationMethod>center<\/notificationMethod>/.test(xml)) return;
    const entry =
      '<EventTriggerNotification><id>center</id><notificationMethod>center</notificationMethod><notificationRecurrence>beginning</notificationRecurrence></EventTriggerNotification>';
    let next: string;
    if (/<\/EventTriggerNotificationList>/.test(xml)) next = xml.replace('</EventTriggerNotificationList>', `${entry}</EventTriggerNotificationList>`);
    else if (/<EventTriggerNotificationList\s*\/>/.test(xml)) next = xml.replace(/<EventTriggerNotificationList\s*\/>/, `<EventTriggerNotificationList>${entry}</EventTriggerNotificationList>`);
    else next = xml.replace('</EventTrigger>', `<EventTriggerNotificationList>${entry}</EventTriggerNotificationList></EventTrigger>`);
    await this.put(path, next);
  }

  async apply(patch: VendorPatch): Promise<void> {
    switch (patch.section) {
      case 'motion': {
        const path = '/ISAPI/System/Video/inputs/channels/1/motionDetection';
        let xml = await this.text(path);
        if (patch.enabled !== undefined) xml = xmlSet(xml, 'enabled', patch.enabled);
        // Hikvision przyjmuje czułość w krokach co 20
        if (patch.sensitivity !== undefined) xml = xmlSet(xml, 'sensitivityLevel', Math.round(patch.sensitivity / 20) * 20);
        await this.put(path, xml);
        if (patch.enabled) await this.ensureCenter('VMD-1');
        return;
      }
      case 'zone': {
        const path = '/ISAPI/Smart/FieldDetection/1';
        let xml = await this.text(path);
        const w = Number(xmlTag(xml, 'normalizedScreenWidth')) || 1000;
        const h = Number(xmlTag(xml, 'normalizedScreenHeight')) || 1000;
        const region = xmlBlock(xml, 'FieldDetectionRegion') ?? '';
        if (patch.enabled && !patch.points && hikPoints(region, 'RegionCoordinates', w, h).length < 3) throw new CctvValidationError('Najpierw narysuj strefę.');
        if (patch.enabled !== undefined) xml = xmlSet(xml, 'enabled', patch.enabled);
        xml = xmlEdit(xml, 'FieldDetectionRegion', (inner) => {
          let r = inner;
          if (patch.enabled !== undefined) r = xmlSet(r, 'enabled', patch.enabled);
          if (patch.sensitivity !== undefined) r = xmlSet(r, 'sensitivityLevel', patch.sensitivity);
          if (patch.points) {
            const list = hikPointsXml(patch.points, 'RegionCoordinates', w, h);
            r = /<RegionCoordinatesList\s*\/>/.test(r)
              ? r.replace(/<RegionCoordinatesList\s*\/>/, `<RegionCoordinatesList>${list}</RegionCoordinatesList>`)
              : xmlEdit(r, 'RegionCoordinatesList', () => list);
          }
          return r;
        });
        await this.put(path, xml);
        if (patch.enabled) await this.ensureCenter('fielddetection-1');
        return;
      }
      case 'line': {
        const path = '/ISAPI/Smart/LineDetection/1';
        let xml = await this.text(path);
        const w = Number(xmlTag(xml, 'normalizedScreenWidth')) || 1000;
        const h = Number(xmlTag(xml, 'normalizedScreenHeight')) || 1000;
        const cur = hikPoints(xmlBlock(xml, 'LineItem') ?? '', 'Coordinates', w, h);
        const drawn = cur.length === 2 && (cur[0].x !== cur[1].x || cur[0].y !== cur[1].y);
        if (patch.enabled && !patch.points && !drawn) throw new CctvValidationError('Najpierw narysuj linię.');
        if (patch.enabled !== undefined) xml = xmlSet(xml, 'enabled', patch.enabled);
        xml = xmlEdit(xml, 'LineItem', (inner) => {
          let r = inner;
          if (patch.enabled !== undefined) r = xmlSet(r, 'enabled', patch.enabled);
          if (patch.sensitivity !== undefined) r = xmlSet(r, 'sensitivityLevel', patch.sensitivity);
          if (patch.direction !== undefined) r = xmlSet(r, 'directionSensitivity', HIK_DIR[patch.direction]);
          if (patch.points) r = xmlEdit(r, 'CoordinatesList', () => hikPointsXml(patch.points!, 'Coordinates', w, h));
          return r;
        });
        await this.put(path, xml);
        if (patch.enabled) await this.ensureCenter('linedetection-1');
        return;
      }
      case 'face': {
        const path = '/ISAPI/Smart/FaceDetect/1';
        await this.put(path, xmlSet(await this.text(path), 'enabled', patch.enabled));
        if (patch.enabled) await this.ensureCenter('facedetection-1');
        return;
      }
      case 'tamper': {
        const path = '/ISAPI/System/Video/inputs/channels/1/tamperDetection';
        await this.put(path, xmlSet(await this.text(path), 'enabled', patch.enabled));
        if (patch.enabled) await this.ensureCenter('tamper-1');
        return;
      }
      case 'dayNight': {
        const path = '/ISAPI/Image/channels/1/IrcutFilter';
        await this.put(path, xmlSet(await this.text(path), 'IrcutFilterType', HIK_DN[patch.mode]));
        return;
      }
      case 'image': {
        const path = '/ISAPI/Image/channels/1/color';
        let xml = await this.text(path);
        if (patch.brightness !== undefined) xml = xmlSet(xml, 'brightnessLevel', patch.brightness);
        if (patch.contrast !== undefined) xml = xmlSet(xml, 'contrastLevel', patch.contrast);
        if (patch.saturation !== undefined) xml = xmlSet(xml, 'saturationLevel', patch.saturation);
        await this.put(path, xml);
        return;
      }
    }
  }

  async action(action: VendorAction, now = new Date()): Promise<void> {
    if (action === 'reboot') {
      await this.text('/ISAPI/System/reboot', { method: 'PUT' });
      return;
    }
    const path = '/ISAPI/System/time';
    let xml = await this.text(path);
    xml = xmlSet(xml, 'timeMode', 'manual');
    xml = xmlSet(xml, 'localTime', isoLocal(now));
    await this.put(path, xml);
  }

  events(signal: AbortSignal, onDetect: (kind: VendorDetection) => void): Promise<void> {
    let buf = '';
    const last = new Map<VendorDetection, number>();
    return this.stream('/ISAPI/Event/notification/alertStream', signal, (chunk) => {
      const { alerts, rest } = hikParseAlerts(buf + chunk);
      buf = rest;
      const now = Date.now();
      for (const a of alerts) {
        const kind = hikEventKind(a.type);
        if (!kind || !a.active) continue;
        // Kamera powtarza „active” co sekundę, dopóki coś się dzieje — nowe wykrycie dopiero po ciszy
        const prev = last.get(kind) ?? 0;
        last.set(kind, now);
        if (now - prev > HIK_QUIET_MS) onDetect(kind);
      }
    });
  }
}

// --- Hanwha Wisenet SUNAPI ---

/** Odpowiedź `klucz=wartość` w liniach → słownik (bez prefiksu „Channel.0.”). */
export function sunapiKv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i <= 0) continue;
    out[line.slice(0, i).trim().replace(/^Channel\.0\./, '')] = line.slice(i + 1).trim();
  }
  return out;
}

/** SUNAPI zgłasza błąd tekstem „NG” mimo HTTP 200. */
export function sunapiCheck(text: string): string {
  if (/^\s*NG/.test(text)) {
    const detail = /Error Details:\s*([^\n]*)/.exec(text)?.[1]?.trim() || /Error Code:\s*(\d+)/.exec(text)?.[1] || '';
    throw new DigestHttpError(`Kamera odrzuciła zmianę${detail ? ` (${detail})` : ''}.`);
  }
  // Część zapytań odpowiada w JSON: {"Response": "Success"} albo {"Response": "Fail", "Error": {...}}
  const m = /^\s*\{\s*"Response"\s*:\s*"(\w+)"/.exec(text);
  if (m && m[1] !== 'Success') {
    const detail = /"Details"\s*:\s*"([^"]*)"/.exec(text)?.[1] ?? /"Code"\s*:\s*(\d+)/.exec(text)?.[1] ?? '';
    throw new DigestHttpError(`Kamera odrzuciła zmianę${detail ? ` (${detail})` : ''}.`);
  }
  return text;
}

interface HwVa {
  DetectionType?: string;
  SensitivityLevel?: number;
  Lines?: { Line?: number; Index?: number; Mode?: string; Coordinates?: { x: number; y: number }[] }[];
  DefinedAreas?: { DefinedArea?: number; Index?: number; Type?: string; Mode?: string[] | string; Coordinates?: { x: number; y: number }[] }[];
}

/** videoanalysis2 w JSON (tak odpowiada kamera) — linia 1 i strefa 1 tylko z tego, co da się odczytać. */
export function hanwhaVa(text: string): HwVa {
  const json = JSON.parse(text) as { VideoAnalysis?: Record<string, unknown>[] };
  const va = (json.VideoAnalysis ?? [])[0] ?? {};
  const pick = (re: RegExp) => Object.entries(va).find(([k]) => re.test(k))?.[1];
  return {
    DetectionType: typeof va['DetectionType'] === 'string' ? (va['DetectionType'] as string) : undefined,
    SensitivityLevel: typeof va['SensitivityLevel'] === 'number' ? (va['SensitivityLevel'] as number) : undefined,
    Lines: Array.isArray(pick(/^lines?$/i)) ? (pick(/^lines?$/i) as HwVa['Lines']) : [],
    DefinedAreas: Array.isArray(pick(/^definedareas?$/i)) ? (pick(/^definedareas?$/i) as HwVa['DefinedAreas']) : [],
  };
}

const HW_DIR: Record<LineDirection, string> = { both: 'BothDirections', right: 'Right', left: 'Left' };
const HW_DN: Record<DayNightMode, string> = { auto: 'Auto', day: 'Color', night: 'BW' };

/** Klucze monitordiff → rodzaj wykrycia. */
export function hanwhaEventKind(key: string): VendorDetection | null {
  const k = key.replace(/^Channel\.\d+\./, '');
  if (k === 'MotionDetection') return 'motion';
  if (k === 'VideoAnalytics.Passing') return 'line';
  if (/^VideoAnalytics\.(Intrusion|Entering|Exiting|Appearing|Loitering)$/.test(k)) return 'zone';
  if (k === 'FaceDetection') return 'face';
  if (k === 'Tampering') return 'tamper';
  return null;
}

export class HanwhaCamera extends BaseCamera implements VendorCamera {
  readonly vendor = 'hanwha' as const;
  private frame: { w: number; h: number } | null = null;

  private async cgi(path: string): Promise<string> {
    return sunapiCheck(await this.text(`/stw-cgi/${path}`));
  }

  private async kv(path: string): Promise<Record<string, string> | null> {
    try {
      return sunapiKv(await this.cgi(path));
    } catch (err) {
      if (err instanceof DigestHttpError && /odrzuciła zmianę|HTTP 40[34]/.test(err.message)) return null;
      throw err;
    }
  }

  /** Rozmiar siatki współrzędnych analityki (piksele strumienia, np. 1920×1080). */
  private async frameSize(): Promise<{ w: number; h: number }> {
    if (this.frame) return this.frame;
    let w = 1920;
    let h = 1080;
    try {
      const attrs = await this.text('/stw-cgi/attributes.cgi/attributes/Eventsource/Limit');
      w = Number(/ROICoordinate\.MaxX"[^>]*value="(\d+)"/.exec(attrs)?.[1] ?? 1919) + 1;
      h = Number(/ROICoordinate\.MaxY"[^>]*value="(\d+)"/.exec(attrs)?.[1] ?? 1079) + 1;
    } catch {
      /* domyślnie Full HD */
    }
    this.frame = { w, h };
    return this.frame;
  }

  private toPoints(coords: { x: number; y: number }[] | undefined, f: { w: number; h: number }): VPoint[] {
    return (coords ?? [])
      .filter((c) => Number.isFinite(c.x) && Number.isFinite(c.y))
      .map((c) => ({ x: round3(clamp(c.x / (f.w - 1), 0, 1)), y: round3(clamp(c.y / (f.h - 1), 0, 1)) }));
  }

  private coord(points: VPoint[], f: { w: number; h: number }): string {
    return points.map((p) => `${Math.round(p.x * (f.w - 1))},${Math.round(p.y * (f.h - 1))}`).join(',');
  }

  private async va(): Promise<HwVa | null> {
    try {
      return hanwhaVa(await this.cgi('eventsources.cgi?msubmenu=videoanalysis2&action=view&Channel=0'));
    } catch (err) {
      if (err instanceof SyntaxError) return null;
      if (err instanceof DigestHttpError && /odrzuciła zmianę|HTTP 40[34]/.test(err.message)) return null;
      throw err;
    }
  }

  async state(): Promise<VendorCamState> {
    const info = sunapiKv(await this.cgi('system.cgi?msubmenu=deviceinfo&action=view'));
    const date = await this.kv('system.cgi?msubmenu=date&action=view');
    const va = await this.va();
    const face = await this.kv('eventsources.cgi?msubmenu=facedetection&action=view');
    const tamper = await this.kv('eventsources.cgi?msubmenu=tamperingdetection&action=view');
    const cam = await this.kv('image.cgi?msubmenu=camera&action=view');
    const img = await this.kv('image.cgi?msubmenu=imageenhancements&action=view');
    const f = await this.frameSize();
    const dt = va?.DetectionType ?? 'Off';
    const md = dt === 'MotionDetection' || dt === 'MDAndIV';
    const iv = dt === 'IntelligentVideo' || dt === 'MDAndIV';
    const line = va?.Lines?.find((l) => (l.Line ?? l.Index ?? 1) === 1);
    const area = va?.DefinedAreas?.find((a) => (a.DefinedArea ?? a.Index ?? 1) === 1);
    const linePts = this.toPoints(line?.Coordinates, f).slice(0, 2);
    const dn = cam?.['DayNightMode'];
    const n = (v: string | undefined, fb: number) => (v !== undefined && Number.isFinite(Number(v)) ? Number(v) : fb);
    return {
      vendor: 'hanwha',
      info: { model: info['Model'] ?? '', firmware: info['FirmwareVersion'] ?? '', name: info['DeviceName'] ?? '' },
      time: date ? { local: date['LocalTime'] ?? '', ntp: date['SyncType'] === 'NTP' } : null,
      motion: va ? { enabled: md, sensitivity: va.SensitivityLevel ?? 80 } : null,
      zone: va ? { enabled: iv && Boolean(area), sensitivity: null, points: this.toPoints(area?.Coordinates, f) } : null,
      line: va
        ? {
            enabled: iv && Boolean(line) && line?.Mode !== 'Off',
            sensitivity: null,
            direction: line?.Mode === 'Left' ? 'left' : line?.Mode === 'Right' ? 'right' : 'both',
            points: linePts.length === 2 ? linePts : [],
          }
        : null,
      face: face ? { enabled: face['Enable'] === 'True' } : null,
      tamper: tamper ? { enabled: tamper['Enable'] === 'True' } : null,
      dayNight: dn === 'Auto' ? { mode: 'auto' } : dn === 'Color' ? { mode: 'day' } : dn === 'BW' ? { mode: 'night' } : null,
      image: img ? { brightness: n(img['Brightness'], 50), contrast: n(img['Contrast'], 50), saturation: n(img['Saturation'], 50) } : null,
    };
  }

  async apply(patch: VendorPatch): Promise<void> {
    const q = (params: Record<string, string | number>) =>
      Object.entries(params)
        .map(([k, v]) => `${k}=${encodeURIComponent(String(v)).replace(/%2C/gi, ',')}`)
        .join('&');
    switch (patch.section) {
      case 'motion':
      case 'zone':
      case 'line': {
        const cur = await this.state();
        const f = await this.frameSize();
        const motionOn = patch.section === 'motion' && patch.enabled !== undefined ? patch.enabled : Boolean(cur.motion?.enabled);
        const zoneOn = patch.section === 'zone' && patch.enabled !== undefined ? patch.enabled : Boolean(cur.zone?.enabled);
        const lineOn = patch.section === 'line' && patch.enabled !== undefined ? patch.enabled : Boolean(cur.line?.enabled);
        const params: Record<string, string | number> = { Channel: 0 };
        if (patch.section === 'motion' && patch.sensitivity !== undefined) params['SensitivityLevel'] = clamp(patch.sensitivity, 1, 100);
        if (patch.section === 'zone') {
          const pts = patch.points ?? cur.zone?.points ?? [];
          if (zoneOn && pts.length < 3) throw new CctvValidationError('Najpierw narysuj strefę.');
          if (zoneOn) Object.assign(params, { 'DefinedArea.1.Coordinate': this.coord(pts, f), 'DefinedArea.1.Type': 'Inside', 'DefinedArea.1.Mode': 'Intrusion' });
        }
        if (patch.section === 'line') {
          const pts = patch.points ?? cur.line?.points ?? [];
          if (lineOn && pts.length !== 2) throw new CctvValidationError('Najpierw narysuj linię.');
          if (pts.length === 2) params['Line.1.Coordinate'] = this.coord(pts, f);
          if (pts.length === 2 || cur.line?.points.length) params['Line.1.Mode'] = lineOn ? HW_DIR[patch.direction ?? cur.line?.direction ?? 'both'] : 'Off';
        }
        const iv = zoneOn || lineOn;
        params['DetectionType'] = motionOn && iv ? 'MDAndIV' : motionOn ? 'MotionDetection' : iv ? 'IntelligentVideo' : 'Off';
        await this.cgi(`eventsources.cgi?msubmenu=videoanalysis2&action=set&${q(params)}`);
        // Strefa wyłączona = usunięta (SUNAPI nie ma „wyłączonej” strefy)
        if (patch.section === 'zone' && !zoneOn && cur.zone?.points.length) await this.cgi('eventsources.cgi?msubmenu=videoanalysis2&action=remove&Channel=0&DefinedAreaIndex=1');
        return;
      }
      case 'face':
        await this.cgi(`eventsources.cgi?msubmenu=facedetection&action=set&Channel=0&Enable=${patch.enabled ? 'True' : 'False'}`);
        return;
      case 'tamper':
        await this.cgi(`eventsources.cgi?msubmenu=tamperingdetection&action=set&Channel=0&Enable=${patch.enabled ? 'True' : 'False'}`);
        return;
      case 'dayNight':
        await this.cgi(`image.cgi?msubmenu=camera&action=set&Channel=0&DayNightMode=${HW_DN[patch.mode]}`);
        return;
      case 'image': {
        const params: Record<string, number> = { Channel: 0 };
        if (patch.brightness !== undefined) params['Brightness'] = clamp(patch.brightness, 1, 100);
        if (patch.contrast !== undefined) params['Contrast'] = clamp(patch.contrast, 1, 100);
        if (patch.saturation !== undefined) params['Saturation'] = clamp(patch.saturation, 1, 100);
        await this.cgi(`image.cgi?msubmenu=imageenhancements&action=set&${q(params)}`);
        return;
      }
    }
  }

  /** Przekaźnik wyjścia alarmowego 1 (SUNAPI io.cgi): On trzyma do Off (tryb ręczny „Always”). */
  async alarmOutput(on: boolean): Promise<void> {
    await this.cgi(`io.cgi?msubmenu=alarmoutput&action=control&AlarmOutput.1.State=${on ? 'On' : 'Off'}`);
  }

  async action(action: VendorAction, now = new Date()): Promise<void> {
    if (action === 'reboot') {
      await this.cgi('system.cgi?msubmenu=power&action=control&Type=Restart');
      return;
    }
    // Czas lokalny serwera wpisany ręcznie (kamera bez dostępu do NTP)
    await this.cgi(
      `system.cgi?msubmenu=date&action=set&SyncType=Manual&IsUTCTime=False&Year=${now.getFullYear()}&Month=${now.getMonth() + 1}&Day=${now.getDate()}` +
        `&Hour=${now.getHours()}&Minute=${now.getMinutes()}&Second=${now.getSeconds()}`,
    );
  }

  events(signal: AbortSignal, onDetect: (kind: VendorDetection) => void): Promise<void> {
    const state = new Map<string, boolean>();
    let baseline = true;
    let buf = '';
    let boundary = '';
    return this.stream('/stw-cgi/eventstatus.cgi?msubmenu=eventstatus&action=monitordiff', signal, (chunk, type) => {
      if (!boundary) boundary = /boundary=("?)([^";]+)\1/.exec(type)?.[2] ?? 'SamsungTechwin';
      buf += chunk;
      const parts = buf.split(`--${boundary}`);
      buf = parts.pop() ?? '';
      if (buf.length > 64_000) buf = '';
      for (const part of parts) {
        const kv = [...part.matchAll(/^([\w.]+)=(True|False)\s*$/gm)];
        if (!kv.length) continue;
        for (const [, key, val] of kv) {
          const kind = hanwhaEventKind(key);
          if (!kind || /RegionID|Profile/.test(key)) continue;
          const on = val === 'True';
          const was = state.get(key);
          state.set(key, on);
          if (on && was !== true && !baseline) onDetect(kind);
        }
        baseline = false;
      }
    });
  }
}

// --- sprawdzanie danych z panelu ---

export function sanitizeVendorPatch(section: string, body: Record<string, unknown>): VendorPatch {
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
  const points = (min: number, max: number): VPoint[] | undefined => {
    const v = body['points'];
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.length < min || v.length > max) throw new CctvValidationError(min === max ? `Linia ma ${min} punkty.` : `Strefa: od ${min} do ${max} punktów.`);
    return v.map((p) => {
      const x = Number((p as VPoint)?.x);
      const y = Number((p as VPoint)?.y);
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) throw new CctvValidationError('Punkt poza obrazem.');
      return { x: round3(x), y: round3(y) };
    });
  };
  const clean = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
  const need = <T>(v: T | undefined, msg: string): T => {
    if (v === undefined) throw new CctvValidationError(msg);
    return v;
  };
  let patch: VendorPatch;
  switch (section) {
    case 'motion':
      patch = clean({ section, enabled: bool('enabled'), sensitivity: int('sensitivity', 0, 100) });
      break;
    case 'zone':
      patch = clean({ section, enabled: bool('enabled'), sensitivity: int('sensitivity', 1, 100), points: points(3, 8) });
      break;
    case 'line': {
      const dir = body['direction'];
      if (dir !== undefined && dir !== 'both' && dir !== 'left' && dir !== 'right') throw new CctvValidationError('Nieznany kierunek linii.');
      patch = clean({ section, enabled: bool('enabled'), sensitivity: int('sensitivity', 1, 100), direction: dir as LineDirection | undefined, points: points(2, 2) });
      break;
    }
    case 'face':
    case 'tamper':
      return { section, enabled: need(bool('enabled'), 'Podaj, czy włączyć.') };
    case 'dayNight': {
      const mode = body['mode'];
      if (mode !== 'auto' && mode !== 'day' && mode !== 'night') throw new CctvValidationError('Nieznany tryb dzień/noc.');
      return { section, mode };
    }
    case 'image':
      patch = clean({ section, brightness: int('brightness', 0, 100), contrast: int('contrast', 0, 100), saturation: int('saturation', 0, 100) });
      break;
    default:
      throw new CctvValidationError('Nieznana sekcja ustawień kamery.');
  }
  if (Object.keys(patch).length < 2) throw new CctvValidationError('Brak zmian.');
  return patch;
}
