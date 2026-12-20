import { createHash, randomBytes } from 'node:crypto';

/**
 * Minimalny klient ONVIF do sterowania obrotem kamery (PTZ): wykrycie, ruch ciągły, stop,
 * pozycja domowa i zapamiętane pozycje. Logowanie WS-Security UsernameToken (PasswordDigest)
 * tymi samymi danymi co RTSP — tak działa większość kamer (Sonoff, Hikvision, Dahua, Reolink, Tapo).
 */

export interface OnvifTarget {
  host: string;
  port: number;
  user: string;
  pass: string;
}

export interface PtzPreset {
  token: string;
  name: string;
}

/** Zakres pozycji absolutnej (w jednostkach kamery: stopnie albo −1…1). */
export interface PtzRange {
  panMin: number;
  panMax: number;
  tiltMin: number;
  tiltMax: number;
}

/** Zdarzenie ONVIF: temat (np. tns1:RuleEngine/MyRuleDetector/PeopleDetect) i stan. */
export interface OnvifEvent {
  topic: string;
  state: boolean | null;
}

/** Zdarzenia z odpowiedzi PullMessages: temat i wartość State/IsMotion/IsPeople. */
export function parseEvents(xml: string): OnvifEvent[] {
  const out: OnvifEvent[] = [];
  for (const msg of xmlAll(xml, 'NotificationMessage')) {
    const inner = msg.split('\u0000')[1];
    const topic = (xmlText(inner, 'Topic') ?? '').trim();
    if (!topic) continue;
    const data = xmlAll(inner, 'Data')[0]?.split('\u0000')[1] ?? '';
    const m = /<(?:[\w-]+:)?SimpleItem\b[^>]*\bName="(?:State|IsMotion|IsPeople|IsHuman)"[^>]*\bValue="([^"]*)"/i.exec(data)
      ?? /<(?:[\w-]+:)?SimpleItem\b[^>]*\bValue="([^"]*)"[^>]*\bName="(?:State|IsMotion|IsPeople|IsHuman)"/i.exec(data);
    const v = m?.[1]?.toLowerCase();
    out.push({ topic, state: v === 'true' || v === '1' ? true : v === 'false' || v === '0' ? false : null });
  }
  return out;
}

export class OnvifError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

const NS_DEVICE = 'http://www.onvif.org/ver10/device/wsdl';
const NS_MEDIA = 'http://www.onvif.org/ver10/media/wsdl';
const NS_PTZ = 'http://www.onvif.org/ver20/ptz/wsdl';
const NS_EVENTS = 'http://www.onvif.org/ver10/events/wsdl';

/** Typowe porty usługi ONVIF: 80 (większość), 8000 (Hikvision/Dahua starsze), 2020 (Tapo), 8899. */
export const ONVIF_PORTS = [80, 8000, 2020, 8899, 8080];

/** Adres i dane logowania ONVIF z adresu RTSP kamery. */
export function targetFromRtsp(url: string, port = 80): OnvifTarget | null {
  try {
    const u = new URL(url);
    if (!/^rtsps?:$/.test(u.protocol) || !u.hostname) return null;
    return { host: u.hostname, port, user: decodeURIComponent(u.username), pass: decodeURIComponent(u.password) };
  } catch {
    return null;
  }
}

/** Nagłówek WS-Security: Digest = Base64(SHA1(nonce + created + hasło)). */
export function wsSecurity(user: string, pass: string, created: string, nonce: Buffer): string {
  const digest = createHash('sha1')
    .update(Buffer.concat([nonce, Buffer.from(created, 'utf8'), Buffer.from(pass, 'utf8')]))
    .digest('base64');
  return (
    '<Security s:mustUnderstand="1" xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">' +
    `<UsernameToken><Username>${xmlEscape(user)}</Username>` +
    `<Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${digest}</Password>` +
    `<Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-soap-message-security-1.0#Base64Binary">${nonce.toString('base64')}</Nonce>` +
    `<Created xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">${created}</Created>` +
    '</UsernameToken></Security>'
  );
}

function xmlEscape(s: string): string {
  return s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);
}

/** Wszystkie wystąpienia elementu (bez względu na prefiks przestrzeni nazw). */
export function xmlAll(xml: string, tag: string): string[] {
  const re = new RegExp(`<(?:[\\w-]+:)?${tag}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}>)`, 'g');
  const out: string[] = [];
  for (const m of xml.matchAll(re)) out.push(`${m[1] ?? ''}\u0000${m[2] ?? ''}`);
  return out;
}

/** Treść pierwszego elementu. */
export function xmlText(xml: string, tag: string): string | null {
  const hit = xmlAll(xml, tag)[0];
  return hit === undefined ? null : hit.split('\u0000')[1].trim();
}

function attr(chunk: string, name: string): string | null {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(chunk.split('\u0000')[0]);
  return m ? m[1] : null;
}

const round = (v: number) => Math.round(v * 100) / 100;

/** Zakres AbsolutePanTiltPositionSpace z odpowiedzi GetNodes. */
export function parseAbsoluteRange(nodesXml: string): PtzRange | null {
  const space = xmlAll(nodesXml, 'AbsolutePanTiltPositionSpace')[0];
  if (!space) return null;
  const inner = space.split('\u0000')[1];
  const x = xmlAll(inner, 'XRange')[0]?.split('\u0000')[1] ?? '';
  const y = xmlAll(inner, 'YRange')[0]?.split('\u0000')[1] ?? '';
  const r = { panMin: Number(xmlText(x, 'Min')), panMax: Number(xmlText(x, 'Max')), tiltMin: Number(xmlText(y, 'Min')), tiltMax: Number(xmlText(y, 'Max')) };
  if (!Object.values(r).every(Number.isFinite) || r.panMax <= r.panMin || r.tiltMax <= r.tiltMin) return null;
  return r;
}

const clampUnit = (v: number) => Math.max(-1, Math.min(1, Number.isFinite(v) ? v : 0));

export class OnvifPtz {
  private ptzUrl: string | null = null;
  private eventsUrl: string | null = null;
  private profile: string | null = null;
  /** Różnica zegara kamery względem serwera — kamery odrzucają token z „przyszłości/przeszłości”. */
  private clockOffsetMs = 0;
  private ready: Promise<void> | null = null;
  private range: Promise<PtzRange | null> | null = null;

  /**
   * Odwrócona oś pozioma: część kamer (np. Sonoff CAM-PT2) przy pan + obraca się w lewo.
   * Odwracamy na styku z kamerą, więc reszta panelu zawsze liczy „+ = w prawo”.
   */
  invertPan = false;
  /** Odwrócona oś pionowa (np. obraz obrócony o 180° w kamerze). */
  invertTilt = false;
  /** Najniżej w dół (stopnie): poniżej kamera widzi już własną obudowę. null = zakres kamery. */
  tiltMin: number | null = null;

  constructor(
    readonly target: OnvifTarget,
    private readonly timeoutMs = 5000,
  ) {}

  private get base(): string {
    return `http://${this.target.host}${this.target.port === 80 ? '' : `:${this.target.port}`}`;
  }

  private async soap(url: string, body: string, auth = true, opts: { timeoutMs?: number; to?: string } = {}): Promise<string> {
    const created = new Date(Date.now() + this.clockOffsetMs).toISOString().replace(/\.\d+Z$/, 'Z');
    const security = auth && this.target.user ? wsSecurity(this.target.user, this.target.pass, created, randomBytes(16)) : '';
    // Subskrypcja zdarzeń: część kamer rozpoznaje ją po nagłówku WS-Addressing „To”
    const to = opts.to ? `<wsa:To xmlns:wsa="http://www.w3.org/2005/08/addressing">${xmlEscape(opts.to)}</wsa:To>` : '';
    const header = security || to ? `<s:Header>${security}${to}</s:Header>` : '';
    const env =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:tt="http://www.onvif.org/ver10/schema">' +
      `${header}<s:Body>${body}</s:Body></s:Envelope>`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/soap+xml; charset=utf-8' },
        body: env,
        signal: AbortSignal.timeout(opts.timeoutMs ?? this.timeoutMs),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new OnvifError(/abort|timeout/i.test(msg) ? 'Kamera nie odpowiada na ONVIF.' : `Brak połączenia z ONVIF: ${msg}`);
    }
    const text = await res.text();
    if (!res.ok) {
      const reason = xmlText(text, 'Text') ?? xmlText(text, 'Reason') ?? `HTTP ${res.status}`;
      if (res.status === 401 || /not ?authori[sz]ed|sender not authorized/i.test(text)) throw new OnvifError('Kamera odrzuciła login ONVIF (te same dane co RTSP?).', res.status);
      throw new OnvifError(`ONVIF: ${reason.replace(/\s+/g, ' ').slice(0, 160)}`, res.status);
    }
    return text;
  }

  /** Zegar kamery, adres usługi PTZ i profil z konfiguracją PTZ. */
  private init(): Promise<void> {
    this.ready ??= (async () => {
      const device = `${this.base}/onvif/device_service`;
      try {
        const t = await this.soap(device, `<GetSystemDateAndTime xmlns="${NS_DEVICE}"/>`, false);
        const utc = xmlAll(t, 'UTCDateTime')[0]?.split('\u0000')[1] ?? '';
        const n = (tag: string) => Number(xmlText(utc, tag));
        const cam = Date.UTC(n('Year'), n('Month') - 1, n('Day'), n('Hour'), n('Minute'), n('Second'));
        if (Number.isFinite(cam)) this.clockOffsetMs = cam - Date.now();
      } catch (err) {
        if (err instanceof OnvifError && err.status === undefined) throw err; // brak usługi pod tym portem
      }
      let mediaUrl = `${this.base}/onvif/media_service`;
      this.ptzUrl = `${this.base}/onvif/ptz_service`;
      try {
        const s = await this.soap(device, `<GetServices xmlns="${NS_DEVICE}"><IncludeCapability>false</IncludeCapability></GetServices>`);
        for (const svc of xmlAll(s, 'Service')) {
          const inner = svc.split('\u0000')[1];
          const ns = xmlText(inner, 'Namespace');
          const addr = xmlText(inner, 'XAddr');
          if (!ns || !addr) continue;
          if (ns === NS_MEDIA) mediaUrl = addr;
          if (ns === NS_PTZ) this.ptzUrl = addr;
          if (ns === NS_EVENTS) this.eventsUrl = addr;
        }
      } catch (err) {
        if (err instanceof OnvifError && err.status === 401) throw err;
        // starsze kamery: tylko GetCapabilities — zostają domyślne ścieżki
      }
      const p = await this.soap(mediaUrl, `<GetProfiles xmlns="${NS_MEDIA}"/>`);
      const profiles = xmlAll(p, 'Profiles');
      const withPtz = profiles.find((x) => /PTZConfiguration\b/.test(x));
      this.profile = attr(withPtz ?? '', 'token');
      if (!this.profile) {
        this.ptzUrl = null;
      }
    })().catch((err) => {
      this.ready = null;
      throw err;
    });
    return this.ready;
  }

  /** Czy kamera ma obrót (profil z konfiguracją PTZ i działające GetStatus/GetNodes). */
  async probe(): Promise<boolean> {
    await this.init();
    if (!this.ptzUrl || !this.profile) return false;
    try {
      const nodes = await this.soap(this.ptzUrl, `<GetNodes xmlns="${NS_PTZ}"/>`);
      // Kamera bez silników zwykle nie ma żadnej przestrzeni ruchu PanTilt
      return /PanTilt|ContinuousPanTiltVelocitySpace|VelocityGenericSpace/.test(nodes);
    } catch {
      return false;
    }
  }

  // --- zdarzenia (wykrywanie osób/ruchu przez kamerę) ---

  /** Zakłada subskrypcję PullPoint; zwraca adres, z którego odbiera się zdarzenia. */
  async subscribeEvents(ttlSec: number): Promise<string> {
    await this.init();
    const url = this.eventsUrl ?? `${this.base}/onvif/events_service`;
    const x = await this.soap(url, `<CreatePullPointSubscription xmlns="${NS_EVENTS}"><InitialTerminationTime>PT${ttlSec}S</InitialTerminationTime></CreatePullPointSubscription>`);
    const addr = xmlText(xmlAll(x, 'SubscriptionReference')[0]?.split('\u0000')[1] ?? '', 'Address');
    if (!addr) throw new OnvifError('Kamera nie założyła subskrypcji zdarzeń.');
    // Adres bywa podany jako localhost albo inny host — liczy się ścieżka na tej kamerze
    try {
      const u = new URL(addr);
      return `${this.base}${u.pathname}${u.search}`;
    } catch {
      return addr;
    }
  }

  /** Czeka na zdarzenia do waitSec sekund (long polling). */
  async pullEvents(subscription: string, waitSec: number): Promise<OnvifEvent[]> {
    const x = await this.soap(
      subscription,
      `<PullMessages xmlns="${NS_EVENTS}"><Timeout>PT${waitSec}S</Timeout><MessageLimit>32</MessageLimit></PullMessages>`,
      true,
      { timeoutMs: (waitSec + 10) * 1000, to: subscription },
    );
    return parseEvents(x);
  }

  async renewEvents(subscription: string, ttlSec: number): Promise<void> {
    await this.soap(
      subscription,
      `<Renew xmlns="http://docs.oasis-open.org/wsn/b-2"><TerminationTime>PT${ttlSec}S</TerminationTime></Renew>`,
      true,
      { to: subscription },
    );
  }

  async unsubscribeEvents(subscription: string): Promise<void> {
    await this.soap(subscription, `<Unsubscribe xmlns="http://docs.oasis-open.org/wsn/b-2"/>`, true, { to: subscription, timeoutMs: 3000 });
  }

  /**
   * Zakres ruchu absolutnego z GetNodes albo null, gdy kamera go nie ma.
   * Z nim pozycje można trzymać na serwerze — nawet gdy kamera nie zapisuje własnych (Sonoff).
   */
  absoluteRange(): Promise<PtzRange | null> {
    this.range ??= this.ptz(`<GetNodes xmlns="${NS_PTZ}"/>`)
      .then((x) => {
        const r = parseAbsoluteRange(x);
        if (!r) return r;
        // Granica „w dół” dotyczy silnika (tam kamera zagląda w obudowę) — liczona przed odwróceniem osi
        const m = { ...r };
        if (this.tiltMin !== null && this.tiltMin > m.tiltMin && this.tiltMin < m.tiltMax) m.tiltMin = this.tiltMin;
        const out = this.invertPan ? { ...m, panMin: -m.panMax, panMax: -m.panMin } : { ...m };
        return this.invertTilt ? { ...out, tiltMin: -out.tiltMax, tiltMax: -out.tiltMin } : out;
      })
      .catch((err) => {
        this.range = null;
        throw err;
      });
    return this.range;
  }

  /**
   * Wywoływane tuż przed poleceniem ruchu: 'go' = przejazd do pozycji, 'move' = ruch ciągły do zatrzymania,
   * 'stop' = zatrzymanie (np. żeby nasłuch mowy przeczekał hałas silnika).
   */
  onMotion: ((kind: 'go' | 'move' | 'stop') => void) | null = null;

  /** Ruch do pozycji absolutnej (jednostki jak w absoluteRange). */
  async absoluteMove(pan: number, tilt: number): Promise<void> {
    this.onMotion?.('go');
    await this.ptz(
      `<AbsoluteMove xmlns="${NS_PTZ}">{P}<Position><tt:PanTilt x="${round(this.invertPan ? -pan : pan)}" y="${round(this.invertTilt ? -tilt : tilt)}"/></Position></AbsoluteMove>`,
    );
  }

  private async ptz(body: string): Promise<string> {
    await this.init();
    if (!this.ptzUrl || !this.profile) throw new OnvifError('Ta kamera nie ma sterowania obrotem (PTZ).');
    return this.soap(this.ptzUrl, body.replace('{P}', `<ProfileToken>${xmlEscape(this.profile)}</ProfileToken>`));
  }

  /** Ruch ciągły; prędkości od −1 do 1 (pan: + w prawo, tilt: + w górę). */
  async move(pan: number, tilt: number, zoom = 0): Promise<void> {
    const z = clampUnit(zoom) ? `<tt:Zoom x="${clampUnit(zoom)}"/>` : '';
    this.onMotion?.(pan || tilt || zoom ? 'move' : 'stop');
    await this.ptz(
      `<ContinuousMove xmlns="${NS_PTZ}">{P}<Velocity><tt:PanTilt x="${clampUnit(this.invertPan ? -pan : pan)}" y="${clampUnit(this.invertTilt ? -tilt : tilt)}"/>${z}</Velocity></ContinuousMove>`,
    );
  }

  async stop(): Promise<void> {
    this.onMotion?.('stop');
    await this.ptz(`<Stop xmlns="${NS_PTZ}">{P}<PanTilt>true</PanTilt><Zoom>true</Zoom></Stop>`);
  }

  async home(): Promise<void> {
    this.onMotion?.('go');
    await this.ptz(`<GotoHomePosition xmlns="${NS_PTZ}">{P}</GotoHomePosition>`);
  }

  async setHome(): Promise<void> {
    await this.ptz(`<SetHomePosition xmlns="${NS_PTZ}">{P}</SetHomePosition>`);
  }

  async presets(): Promise<PtzPreset[]> {
    const x = await this.ptz(`<GetPresets xmlns="${NS_PTZ}">{P}</GetPresets>`);
    return xmlAll(x, 'Preset')
      .map((chunk) => ({ token: attr(chunk, 'token') ?? '', name: xmlText(chunk.split('\u0000')[1], 'Name') ?? '' }))
      .filter((p) => p.token)
      .map((p) => ({ token: p.token, name: p.name || `Pozycja ${p.token}` }));
  }

  async gotoPreset(token: string): Promise<void> {
    this.onMotion?.('go');
    await this.ptz(`<GotoPreset xmlns="${NS_PTZ}">{P}<PresetToken>${xmlEscape(token)}</PresetToken></GotoPreset>`);
  }

  /** Zapisuje bieżącą pozycję (nowa albo nadpisanie istniejącej o danym tokenie). */
  async setPreset(name: string, token?: string): Promise<string> {
    const x = await this.ptz(
      `<SetPreset xmlns="${NS_PTZ}">{P}<PresetName>${xmlEscape(name)}</PresetName>${token ? `<PresetToken>${xmlEscape(token)}</PresetToken>` : ''}</SetPreset>`,
    );
    return xmlText(x, 'PresetToken') ?? token ?? '';
  }

  async removePreset(token: string): Promise<void> {
    await this.ptz(`<RemovePreset xmlns="${NS_PTZ}">{P}<PresetToken>${xmlEscape(token)}</PresetToken></RemovePreset>`);
  }
}

/**
 * Szuka usługi ONVIF z obrotem na typowych portach. Zwraca port albo null (brak PTZ).
 * Błąd logowania przerywa szukanie — to znaczy, że ONVIF jest, tylko dane są złe.
 */
export async function detectPtz(rtspUrl: string, ports = ONVIF_PORTS): Promise<{ port: number } | null> {
  let answered = false;
  for (const port of ports) {
    const t = targetFromRtsp(rtspUrl, port);
    if (!t) return null;
    try {
      if (await new OnvifPtz(t, 3000).probe()) return { port };
      return null; // ONVIF odpowiada, ale bez obrotu
    } catch (err) {
      if (err instanceof OnvifError && err.status === 401) throw err;
      if (err instanceof OnvifError && err.status !== undefined) answered = true; // serwer HTTP jest, ONVIF nie
    }
  }
  // Nic nie odpowiedziało: kamera jest pewnie wyłączona — to nie znaczy „bez obrotu”
  if (!answered) throw new OnvifError('Kamera nie odpowiada — nie da się sprawdzić obrotu.');
  return null;
}
