import type { Device } from '../../app/models/telemetry.models';
import type { HeatingController, HeatingStatus } from '../../app/models/heating.models';
import type { Automation } from '../../app/models/automation.models';
import type { CommandResult } from '../registry';
import type { Floor } from '../../app/models/floors.models';
import { weatherText, type DayForecast, type HomeForecast } from './forecast';
import { buildGrammar, floorsIn, norm, parseCommand, standinsFor, tokens, TV_APPS, wordMatch, wordsToNumbers, type Intent, type SpokenType } from './parse';
import type { InverterEnergy, InverterLive } from '../../app/models/inverter.models';
import { formatDuration, VoiceTimers, type TimerStore, type VoiceTimer } from './timers';
import { AsyncLocalStorage } from 'node:async_hooks';
import { canUse, type AccessSection, type AccountAccess } from '../../app/models/access.models';
import { restrictedSeesDevice } from '../access';

/**
 * Wykonanie poleceń głosowych: zamiar z parsera → urządzenie / piec / automatyzacja → odpowiedź po polsku.
 * Urządzenie wybierane po słowach z nazwy i pomieszczenia (z odmianą: „w salonie” = „Salon”).
 */

export interface VoiceDeps {
  devices: () => Device[];
  /** Lista pomieszczeń z ustawień (bez niej: pomieszczenia nadane urządzeniom). */
  roomList?: () => string[];
  send: (dev: Device, command: Record<string, unknown>) => Promise<CommandResult>;
  heating: {
    list: () => HeatingController[];
    statuses: () => HeatingStatus[];
    update: (id: string, patch: Partial<HeatingController>) => Promise<unknown>;
    startFireplace: (o: { temp: number; minutes: number }) => Promise<unknown>;
    stopFireplace: () => Promise<unknown>;
    fireplaceActive: () => boolean;
  };
  automations: () => Automation[];
  runAutomation: (id: string) => Promise<{ success: boolean; result: string; skipped?: string }>;
  audit: (text: string) => void;
  /** Prognoza dla domu (bez niej pytania o pogodę dostają odpowiedź „niedostępna”). */
  forecast?: () => Promise<HomeForecast>;
  /** Kamery z obrotem (PTZ). */
  ptz?: VoicePtz;
  /** Falownik: odczyt na żywo i wczorajsze liczniki. */
  inverter?: () => { configured: boolean; connected: boolean; live: InverterLive | null; yesterday: InverterEnergy | null };
  /** Zdarzenia kamer z przedziału czasu. */
  cameraEvents?: (from: number, to: number) => VoiceCameraEvent[];
  /** Nazwy kamer. */
  cameraNames?: () => string[];
  /** Zapis zaplanowanych (przypomnienia, minutniki, odłożone polecenia). */
  timerStore?: TimerStore;
  /** Przypomnienie: komunikat na telewizorze + powiadomienie. */
  remind?: (text: string) => void;
  /** Pamięć drobnych stanów (np. kiedy wyszliśmy z domu). */
  memory?: { get: <T>(key: string, def: T) => T; set: (key: string, value: unknown) => void };
  /** Piętra z pomieszczeniami („wyłącz oświetlenie na górze”). */
  floors?: () => Floor[];
  /** Uzbrojenie domu („uzbrój alarm”). */
  arm?: { get: () => { armed: boolean }; set: (armed: boolean, by: string) => unknown; exitDelaySec?: () => number; pinRequired?: () => boolean };
  /** Do testów: zegar i odstęp między włączeniem telewizora a uruchomieniem aplikacji. */
  now?: () => number;
  tvWakeMs?: number;
}

export interface VoiceCameraEvent {
  camera: string;
  kind: string;
  ts: number;
}

export interface VoicePtzCamera {
  id: string;
  name: string;
  presets: { id: string; name: string; pan?: number; tilt?: number }[];
  tours: { id: string; name: string }[];
  /** Działająca trasa (id). */
  running: string | null;
  /** Bieżąca pozycja (tylko kamery z obrotem na współrzędne). */
  position: { pan: number; tilt: number } | null;
  /** Rozpiętość zakresu obrotu (do oceny, czy kamera stoi na pozycji). */
  span: number | null;
}

export interface VoicePtz {
  cameras: () => Promise<VoicePtzCamera[]>;
  preset: (id: string, presetId: string) => Promise<void>;
  home: (id: string) => Promise<void>;
  startTour: (id: string, tourId: string) => Promise<void>;
  stopTour: (id: string) => void;
  /** Obrót o `steps` kroków w kierunku (pan: + w prawo, tilt: + w górę). */
  nudge: (id: string, pan: number, tilt: number, steps: number) => Promise<void>;
  tracking: (id: string) => Promise<boolean | null>;
  setTracking: (id: string, on: boolean) => Promise<void>;
  /** Białe światło kamery (null = kamera go nie ma). */
  light?: (id: string) => Promise<boolean | null>;
  setLight?: (id: string, on: boolean) => Promise<void>;
}

export interface VoiceReply {
  ok: boolean;
  reply: string;
  intent: Intent['kind'];
  /** Urządzenia, których dotyczyło polecenie (do podświetlenia w panelu). */
  devices: string[];
}

const DEG = (v: number) => `${String(Math.round(v * 10) / 10).replace('.', ',')}°`;
const list = (names: string[]) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} i ${names[names.length - 1]}`);

/** Słowa nazw, które mówią o typie, a nie o konkretnym urządzeniu („Czujnik C Salon”). */
const GENERIC = new Set(['czujnik', 'c', 'termostat', 'telewizor', 'gniazdko', 'drzwi', 'ruchu', 'przycisk', 'sterownik', 'w', 'na', 'i', 'swiatla', 'swiatlo', 'lampa', 'lampki', 'zew']);

const CONTROLLABLE = new Set(['plug', 'switch', 'fan', 'tv', 'vacuum']);

function typeFits(d: Device, t: SpokenType): boolean {
  const c = d.category ?? '';
  switch (t) {
    case 'light':
      return d.voice_light !== false && (c === 'switch' || c === 'plug');
    case 'plug':
      // Gniazdko z lampą („To światło: tak”) nadal jest gniazdkiem, gdy tak się nazywa
      return (c === 'plug' && (d.voice_light !== true || /gniazd|wtycz/.test(norm(d.friendly_name)))) || (c === 'switch' && d.voice_light === false);
    case 'tv':
      return c === 'tv';
    case 'fan':
      return c === 'fan';
    case 'vacuum':
      return c === 'vacuum';
    case 'climate':
      return c === 'climate';
    case 'sensor':
      return c === 'sensor' || c === 'climate';
    case 'contact':
      return c === 'contact';
    default:
      return false;
  }
}

const temperatureOf = (d: Device): number | null => {
  const r = (d.raw_state ?? {}) as Record<string, unknown>;
  const v = (d as unknown as Record<string, unknown>)['temperature'] ?? r['temperature'] ?? d.local_temperature;
  return typeof v === 'number' ? v : null;
};
const humidityOf = (d: Device): number | null => {
  const r = (d.raw_state ?? {}) as Record<string, unknown>;
  const v = (d as unknown as Record<string, unknown>)['humidity'] ?? r['humidity'];
  return typeof v === 'number' ? v : null;
};
const HUMAN_KINDS = new Set(['person', 'face', 'line', 'zone']);
const KIND_PL: Record<string, string> = {
  person: 'osoba', face: 'twarz', line: 'przekroczenie linii', zone: 'wejście w strefę', motion: 'ruch', sensor: 'czujnik ruchu', tamper: 'zasłonięcie kamery', alarm: 'alarm',
};
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const plural = (n: number, one: string, few: string, many: string) =>
  n === 1 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many;
const dec = (v: number) => String(v).replace('.', ',');
/** Moc słownie: „650 watów”, „1,2 kilowata”, „3 kilowaty”. */
function watt(w: number): string {
  const v = Math.abs(w);
  if (v < 1000) {
    const n = Math.round(v);
    return `${n} ${plural(n, 'wat', 'waty', 'watów')}`;
  }
  const k = Math.round(v / 100) / 10;
  return Number.isInteger(k) ? `${k} ${plural(k, 'kilowat', 'kilowaty', 'kilowatów')}` : `${dec(k)} kilowata`;
}
/** Energia słownie: „4,3 kilowatogodziny”, „12 kilowatogodzin”. */
function kwh(v: number | null | undefined): string {
  const k = Math.round((v ?? 0) * 10) / 10;
  return Number.isInteger(k) ? `${k} ${plural(k, 'kilowatogodzina', 'kilowatogodziny', 'kilowatogodzin')}` : `${dec(k)} kilowatogodziny`;
}
/** Litry słownie: „1 litr”, „3 litry”, „40 litrów”, „2,5 litra”. */
function liters(v: number): string {
  const k = Math.round(v * 10) / 10;
  return Number.isInteger(k) ? `${k} ${plural(k, 'litr', 'litry', 'litrów')}` : `${dec(k)} litra`;
}
/** Przepływ m³/h → „12 litrów na minutę”. */
const litersPerMin = (m3h: number) => `${liters(Math.round(((m3h * 1000) / 60) * 10) / 10)} na minutę`;

/** Aplikacje bez listy w telewizorze (LG zgłasza listę tylko po połączeniu). */
const LG_APP_IDS: Record<string, string> = { youtube: 'youtube.leanback.v4', netflix: 'netflix', spotify: 'spotify-beehive', disney: 'com.disney.disneyplus-prod', prime: 'amazon' };
const ATV_APP_IDS: Record<string, string> = {
  youtube: 'com.google.android.youtube.tv', netflix: 'com.netflix.ninja', spotify: 'com.spotify.tv.android', disney: 'com.disney.disneyplus',
  prime: 'com.amazon.amazonvideo.livingroom', max: 'com.wbd.stream', plex: 'com.plexapp.android', kodi: 'org.xbmc.kodi', twitch: 'tv.twitch.android.app',
};
/** Co jest na ekranie: aplikacja albo kanał z programem. */
function tvNow(d: Device): string {
  const r = d as unknown as Record<string, unknown>;
  const ch = r['tv_channel_name'] ?? r['tv_channel'];
  if (ch) return `kanał ${String(ch)}${r['tv_program'] ? `, ${String(r['tv_program'])}` : ''}`;
  const app = String(r['tv_app_title'] ?? r['tv_app'] ?? '');
  if (/hdmi/i.test(app)) return `wejście ${app.replace(/^.*hdmi[_ ]?/i, 'HDMI ')}`;
  if (/tvcenter|livetv|mediatek/i.test(app) || app === 'Telewizja') return 'telewizja';
  return app || 'nie wiem, co jest włączone';
}

/** Przekaźnik na szynę DIN (Sonoff BASIC-ZB1GSP): odcina zasilanie obwodu — nie sterujemy nim głosem. */
export const isDinRelay = (d: Pick<Device, 'model' | 'friendly_name'>) => /zb1gsp|basic-zb1/i.test(`${d.model ?? ''} ${d.friendly_name ?? ''}`);

/** Odpowiedź, gdy polecenie dotyczy pieca, a głosem wolno tylko boost. */
export const BOILER_LOCKED = 'Piecem steruję głosem tylko przez boost: powiedz „włącz boost” albo „wyłącz boost”. Tryb i temperaturę ogrzewania zmienisz w panelu.';

const isOn = (d: Device) => String((d as unknown as Record<string, unknown>)['state'] ?? '').toUpperCase() === 'ON';

export class VoiceService {
  readonly timers: VoiceTimers | null;
  /** Dostęp konta wywołującego polecenie (null = pełny/admin). Trzymany per-wywołanie, bezpiecznie przy równoległych żądaniach. */
  private readonly accessCtx = new AsyncLocalStorage<AccountAccess | null>();

  constructor(private readonly deps: VoiceDeps) {
    this.timers = deps.timerStore ? new VoiceTimers(deps.timerStore, (t) => void this.fire(t), () => this.now()) : null;
  }

  start(): void {
    this.timers?.start();
  }

  stop(): void {
    this.timers?.stop();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Zaplanowane nadeszło: przypomnienie, koniec minutnika albo odłożone polecenie. */
  private async fire(t: VoiceTimer): Promise<void> {
    if (t.kind === 'remind') this.deps.remind?.(t.text ? `Przypominam: ${t.text}.` : 'Przypomnienie.');
    else if (t.kind === 'timer') this.deps.remind?.(`Minutnik: minęło ${t.text}.`);
    else {
      const r = await this.handle(t.text);
      if (!r.ok) this.deps.remind?.(`Nie udało się wykonać zaplanowanego polecenia „${t.text}”: ${r.reply}`);
    }
  }

  /**
   * Światła w domu. Najpierw ustawienie z panelu („To światło: tak / nie”), a bez niego:
   * przełączniki (bez przekaźnika pieca i z „gniazdko” w nazwie) oraz gniazdka, które są światłem —
   * z nazwy („Lampki”, „Ledy”) albo użyte w automatyzacji świateł.
   */
  floors(): Floor[] {
    return this.deps.floors?.() ?? [];
  }

  /** Automatyzacja „całe piętro”: światła albo wszystko (bez pieca i styczników DIN) w pomieszczeniach piętra. */
  async floorPower(floorName: string, on: boolean, what: 'lights' | 'all'): Promise<string> {
    const f = this.floors().find((x) => norm(x.name) === norm(floorName));
    if (!f) return `nie ma piętra „${floorName}”`;
    const inFloor = (d: Device) => f.rooms.some((r) => this.inRoom(d, r));
    const boilerIds = new Set(this.deps.heating.list().map((c) => c.boilerId));
    const ds =
      what === 'lights'
        ? this.lights().filter(inFloor)
        : this.devices().filter((d) => inFloor(d) && d.category !== 'vacuum' && CONTROLLABLE.has(d.category ?? '') && !boilerIds.has(d.ieee_address) && !isDinRelay(d) && !this.lockReason(d));
    if (!ds.length) return `piętro ${f.name}: brak ${what === 'lights' ? 'świateł' : 'urządzeń'}`;
    const res = await Promise.all(ds.map((d) => this.send(d, { state: on ? 'ON' : 'OFF' }).then((x) => ({ d, ok: x.success }))));
    const bad = res.filter((x) => !x.ok).map((x) => x.d.friendly_name);
    return `piętro ${f.name}: ${on ? 'włączono' : 'wyłączono'} ${res.length - bad.length}/${res.length}${bad.length ? ` (nie wyszło: ${bad.join(', ')})` : ''}`;
  }

  lights(): Device[] {
    const boilers = new Set(this.deps.heating.list().map((c) => c.boilerId));
    const fromAutomations = new Set<string>();
    for (const a of this.deps.automations()) {
      if (!/swiat|oswietl|lamp/.test(norm(a.name ?? ''))) continue;
      for (const act of (a as { actions?: { kind?: string; deviceId?: string }[] }).actions ?? []) if (act.kind === 'device_command' && act.deviceId) fromAutomations.add(act.deviceId);
    }
    return this.devices().filter((d) => {
      if (boilers.has(d.ieee_address) || isDinRelay(d)) return false;
      if (d.category !== 'switch' && d.category !== 'plug') return false;
      if (typeof d.voice_light === 'boolean') return d.voice_light;
      if (d.category === 'switch') return !/gniazd/.test(norm(d.friendly_name));
      return fromAutomations.has(d.ieee_address) || /(swiat|lamp|led|oswietl|zyrandol|kinkiet)/.test(norm(d.friendly_name));
    });
  }

  /** Słownik dla rozpoznawania mowy: polecenia + nazwy urządzeń, pomieszczeń, automatyzacji i pieców. */
  async grammar(): Promise<string[]> {
    const names = [...this.homeNames(), ...(await this.ptzNames())];
    return [...new Set([...buildGrammar(names), ...standinsFor(names).keys()])];
  }

  /** Nazwy urządzeń, pomieszczeń, automatyzacji i ogrzewania (do słownika i słów zastępczych). */
  private homeNames(): string[] {
    const devs = this.devices();
    return [
      ...devs.map((d) => d.friendly_name),
      ...devs.map((d) => d.room ?? ''),
      ...this.deps.automations().map((a) => a.name),
      ...this.rooms(),
      ...this.floors().map((f) => f.name),
      ...this.deps.heating.list().map((c) => c.name),
    ];
  }

  /** „wyłącz gniazdka w kanapie” → „… w kanciapie”: słowa, które model mowy słyszy zamiast nazw spoza słownika. */
  private restoreNames(text: string): string {
    const map = standinsFor(this.homeNames());
    if (!map.size) return text;
    return text
      .split(/(\s+)/)
      .map((w) => map.get(w.toLowerCase()) ?? w)
      .join('');
  }

  private ptzCache: { at: number; names: string[] } | null = null;

  /** Nazwy kamer, pozycji i tras do słownika (odświeżane co minutę; kamera bez odpowiedzi nie blokuje). */
  private async ptzNames(): Promise<string[]> {
    if (!this.deps.ptz) return [];
    if (this.ptzCache && Date.now() - this.ptzCache.at < 60_000) return this.ptzCache.names;
    const cams = await Promise.race([this.deps.ptz.cameras().catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 1500))]);
    if (!cams) return this.ptzCache?.names ?? [];
    const names = cams.flatMap((c) => [c.name, ...c.presets.map((p) => p.name), ...c.tours.map((t) => t.name)]);
    this.ptzCache = { at: Date.now(), names };
    return names;
  }

  /** Lista pomieszczeń (do podpowiedzi w panelu). */
  rooms(): string[] {
    if (this.deps.roomList) return this.deps.roomList();
    return [...new Set(this.devices().map((d) => d.room?.trim()).filter((r): r is string => !!r))].sort((a, b) => a.localeCompare(b, 'pl'));
  }

  private devices(): Device[] {
    const all = this.deps.devices().filter((d) => !d.is_deleted);
    // Konto ograniczone steruje i pyta głosem tylko o urządzenia z przypisanych pomieszczeń
    // (bez głowic/termostatów — te zostają adminowi). To jedyny punkt styku z listą urządzeń,
    // więc filtruje wszystkie polecenia: światła, gniazdka, zapytania, sceny per pomieszczenie.
    const access = this.accessCtx.getStore();
    return access ? all.filter((d) => restrictedSeesDevice(access, d)) : all;
  }

  /** Dlaczego urządzenia nie wolno przełączać głosem (przekaźnik pieca, przekaźnik DIN); null = wolno. */
  private lockReason(d: Device): string | null {
    if (this.deps.heating.list().some((c) => c.boilerId === d.ieee_address)) return 'przekaźnika pieca nie przełączam głosem (tylko boost)';
    if (isDinRelay(d)) return 'przekaźnika na szynie DIN nie przełączam głosem — zrób to w panelu';
    return null;
  }

  /** Każde polecenie z głosu do urządzenia przechodzi tędy — zablokowane urządzenia odmawiają. */
  private send(d: Device, command: Record<string, unknown>): Promise<CommandResult> {
    const why = this.lockReason(d);
    if (why) return Promise.resolve({ success: false, message: why });
    return this.deps.send(d, command);
  }

  /**
   * Ocena dopasowania urządzenia do słów celu. Słowo z pomieszczenia albo konkretne słowo nazwy = 1,
   * słowo ogólne („czujnik”) = 0,3. Zwraca też, czy padło jakieś słowo, którego urządzenie nie ma.
   */
  private score(d: Device, target: string[]): { score: number; specific: number } {
    const nameTok = tokens(d.friendly_name);
    const roomTok = tokens(d.room ?? '');
    let score = 0;
    let specific = 0;
    for (const w of target) {
      const inRoom = roomTok.some((r) => wordMatch(w, r));
      const inName = nameTok.find((n) => wordMatch(w, n));
      if (inRoom || (inName && !GENERIC.has(inName))) {
        score += 1;
        specific++;
      } else if (inName) score += 0.3;
    }
    // Pełne dopasowanie nazwy wygrywa z częściowym („Gniazdko 1” vs „Gniazdko 2”)
    const nums = nameTok.filter((n) => /^\d/.test(n));
    if (nums.length && nums.every((n) => target.includes(n))) score += 1;
    return { score, specific };
  }

  /**
   * Wybór urządzeń: najlepiej dopasowane spośród `pool`. Gdy padł typ („światło”, „telewizor”) —
   * tylko urządzenia tego typu. Zwraca listę remisów (dwuznaczność) albo nic.
   */
  private resolve(pool: Device[], target: string[], types: SpokenType[], numbers: string[] = []): { best: Device[]; unmatched: boolean } {
    const typed = types.filter((t) => !['heating', 'fireplace', 'automation'].includes(t));
    let cands = typed.length ? pool.filter((d) => typed.some((t) => typeFits(d, t))) : pool;
    if (!cands.length) cands = pool;
    const words = [...target, ...numbers];
    if (!words.length) return { best: cands, unmatched: false };
    const scored = cands.map((d) => ({ d, ...this.score(d, words) })).filter((x) => x.score > 0);
    if (!scored.length) return { best: [], unmatched: true };
    const top = Math.max(...scored.map((x) => x.score));
    return { best: scored.filter((x) => x.score === top).map((x) => x.d), unmatched: false };
  }

  private numbersIn(text: string): string[] {
    return wordsToNumbers(tokens(text)).filter((t) => /^\d+$/.test(t));
  }

  private heatingController(): HeatingController | undefined {
    return this.deps.heating.list().find((c) => c.enabled) ?? this.deps.heating.list()[0];
  }

  /** `spoken`: polecenie z rozpoznawania mowy (mikrofon, kamera) — przywracamy nazwy spoza słownika modelu. */
  async handle(text: string, opts: { spoken?: boolean; source?: 'camera' | 'browser'; access?: AccountAccess | null } = {}): Promise<VoiceReply> {
    return this.accessCtx.run(opts.access ?? null, async () => {
      if (opts.spoken) text = this.restoreNames(text);
      const intent = parseCommand(text, new Date(this.now()));
      const r = await this.run(intent, text, opts).catch((e: unknown): VoiceReply => ({
        ok: false,
        reply: `Nie udało się: ${e instanceof Error ? e.message : String(e)}`,
        intent: intent.kind,
        devices: [],
      }));
      this.deps.audit(`„${text}” → ${r.reply}`);
      return r;
    });
  }

  private async run(intent: Intent, text: string, opts: { spoken?: boolean; source?: 'camera' | 'browser' } = {}): Promise<VoiceReply> {
    const done = (ok: boolean, reply: string, devices: Device[] = []): VoiceReply => ({ ok, reply, intent: intent.kind, devices: devices.map((d) => d.ieee_address) });
    const all = this.devices();
    const boilerIds = new Set(this.deps.heating.list().map((c) => c.boilerId));
    const nums = this.numbersIn(text).filter((n) => !('value' in intent) || Number(n) !== (intent as { value: number | null }).value);
    const notFound = (target: string[]) => done(false, target.length ? `Nie znalazłem urządzenia „${target.join(' ')}”.` : 'Nie wiem, o które urządzenie chodzi.');
    const ambiguous = (ds: Device[]) => done(false, `Pasuje kilka urządzeń: ${list(ds.slice(0, 5).map((d) => d.friendly_name))}. Powiedz dokładniej, o które chodzi.`, ds);

    // Konto ograniczone: polecenia dotyczące sekcji poza jego dostępem (alarm, kamery, energia, pogoda,
    // podgląd pieca) są odmawiane; sterowanie ogrzewaniem oraz sceny/automatyzacje (mogą ruszyć dowolny
    // pokój) zostają kontom z pełnym dostępem i adminowi. Sterowanie urządzeniami per pomieszczenie
    // jest już ograniczone przez filtr listy urządzeń (patrz devices()).
    const access = this.accessCtx.getStore();
    if (access) {
      const SECTION_FOR: Partial<Record<Intent['kind'], AccessSection>> = {
        arm: 'alarm',
        ptz: 'cctv',
        camera_events: 'cctv',
        inverter: 'energy',
        weather: 'weather',
        query_heating: 'heating',
      };
      const sec = SECTION_FOR[intent.kind];
      if (sec && !canUse(access, sec)) return done(false, 'To konto nie ma dostępu do tej części domu.');
      if (intent.kind === 'boost') return done(false, 'Ogrzewaniem domu steruje tylko administrator.');
      if (intent.kind === 'run_automation' || intent.kind === 'scene' || intent.kind === 'list_scenes') {
        return done(false, 'Scen i automatyzacji nie uruchamiam z tego konta.');
      }
    }

    switch (intent.kind) {
      case 'help':
        return done(true, 'Możesz powiedzieć na przykład: włącz światło w salonie, cieplej w sypialni, która godzina, włącz boost, jaka jest temperatura w sypialni, czy drzwi są zamknięte, jaka będzie pogoda jutro, czy będzie padać, co pokazuje termostat w sypialni, obróć kamerę na kuchnię, włącz YouTube, kanał 5, ile produkują panele, czy ktoś był na tarasie, przypomnij mi za 20 minut o piekarniku, wyłącz światło w salonie za godzinę, minutnik na 10 minut, dobranoc, wychodzę, lumos maxima, nox.');

      case 'unknown':
        return done(false, 'Nie zrozumiałem polecenia. Powiedz na przykład: włącz światło w salonie.');

      case 'arm': {
        const arm = this.deps.arm;
        if (!arm) return done(false, 'Uzbrajanie domu jest niedostępne.');
        const cur = arm.get();
        if (intent.armed === null) return done(true, cur.armed ? 'Dom jest uzbrojony.' : 'Alarm jest rozbrojony.');
        if (intent.armed === cur.armed) return done(true, cur.armed ? 'Dom już jest uzbrojony.' : 'Alarm już jest rozbrojony.');
        // Mikrofon kamery słyszy każdego (także przez okno) — rozbroić można tylko z panelu albo telefonu
        if (!intent.armed && opts.source === 'camera') return done(false, 'Ze względów bezpieczeństwa nie rozbrajam alarmu przez mikrofon kamery. Rozbrój go w menu panelu albo w aplikacji na telefonie.');
        // PIN-u nie wypowiada się na głos (słychać go w całym pokoju)
        if (!intent.armed && arm.pinRequired?.()) return done(false, 'Alarm ma PIN. Rozbrój go w menu panelu albo w telefonie, wpisując PIN.');
        arm.set(intent.armed, opts.source === 'camera' ? 'głos (kamera)' : 'głos');
        const exit = intent.armed ? (arm.exitDelaySec?.() ?? 0) : 0;
        return done(true, intent.armed ? (exit ? `Uzbrajam dom. Masz ${exit} sekund na wyjście.` : 'Uzbroiłem dom.') : 'Rozbroiłem alarm.');
      }

      case 'power': {
        const switchAll = async (ds: Device[], skipped: Device[] = []) => {
          const on = intent.on === 'toggle' ? !ds.some(isOn) : intent.on;
          const res = await Promise.all(ds.map((d) => this.send(d, { state: on ? 'ON' : 'OFF' }).then((x) => ({ d, x }))));
          const okN = res.filter((x) => x.x.success).map((x) => x.d.friendly_name);
          const bad = res.filter((x) => !x.x.success).map((x) => x.d.friendly_name);
          const head = okN.length ? `${on ? 'Włączam' : 'Wyłączam'}: ${list(okN)}.` : '';
          // zablokowane (stycznik DIN, piec) pominięte, ale nie przemilczane
          const skip = skipped.length ? `Pomijam ${list(skipped.map((d) => d.friendly_name))} — tego nie przełączam głosem.` : '';
          return done(bad.length === 0, [head, bad.length ? `Nie wykonano: ${list(bad)}.` : '', skip].filter(Boolean).join(' '), ds);
        };
        const powerOne = (d: Device) => this.power(d, intent.on === 'toggle' ? !isOn(d) : intent.on, done);
        // „włącz wszystko na górze” nie ma wysyłać odkurzacza na sprzątanie — trzeba go nazwać wprost
        const skipVacuum = intent.all && !intent.types.includes('vacuum');
        const pool = all.filter((d) => CONTROLLABLE.has(d.category ?? '') && !(skipVacuum && d.category === 'vacuum') && !boilerIds.has(d.ieee_address) && !isDinRelay(d));
        // Zablokowane (piec, DIN) biorą udział w dopasowaniu nazwy, żeby „wyłącz stycznik w kanciapie”
        // odmówiło, a nie wyłączyło innego urządzenia z tego pomieszczenia
        const locked = all.filter((d) => CONTROLLABLE.has(d.category ?? '') && this.lockReason(d));
        const refuse = (ds: Device[]) => done(false, ds.map((d) => `${d.friendly_name}: ${this.lockReason(d)}`).join('. ') + '.', []);
        if (intent.all) {
          if (!intent.target.length) return done(false, 'Powiedz, w którym pomieszczeniu, np. wyłącz wszystko w salonie.');
          // „wyłącz wszystko na górze”: całe piętro (bez pieca i styczników DIN)
          {
            const r1 = this.roomsIn(intent.target);
            const fl = r1.rooms.length ? { floors: [], rest: r1.rest } : floorsIn(r1.rest, this.floors());
            if (fl.floors.length && !fl.rest.length) {
              const typedF = intent.types.filter((t) => !['heating', 'fireplace', 'automation'].includes(t));
              const inFloor = (d: Device) => fl.floors.some((f) => f.rooms.some((r) => this.inRoom(d, r)));
              const ds = pool.filter((d) => inFloor(d) && (!typedF.length || typedF.some((t) => typeFits(d, t))));
              if (!ds.length) return done(false, `Na piętrze ${fl.floors.map((f) => f.name).join(' i ')} nie ma takich urządzeń.`);
              return switchAll(ds, locked.filter(inFloor));
            }
          }
          const r0 = this.resolve(pool, intent.target, intent.types);
          // „wszystkie gniazdka w kanciapie”: tylko gniazdka, nie telewizor z tego pomieszczenia
          const typed = intent.types.filter((t) => !['heating', 'fireplace', 'automation'].includes(t));
          const best = typed.length ? r0.best.filter((d) => typed.some((t) => typeFits(d, t))) : r0.best;
          const unmatched = r0.unmatched;
          if (unmatched || !best.length) {
            const l = this.resolve(locked, intent.target, intent.types);
            return !l.unmatched && l.best.length ? refuse(l.best) : notFound(intent.target);
          }
          return switchAll(best);
        }
        if (!intent.target.length && !intent.types.length) return notFound([]);
        // „wyłącz światło w salonie”, „zgaś w kuchni i w salonie”: wszystkie światła w tych pomieszczeniach
        // (tylko światła — nie każde gniazdko w pomieszczeniu)
        const r1 = this.roomsIn(intent.target);
        // „wyłącz oświetlenie na górze”, „zgaś światło parter”: wszystkie pomieszczenia piętra
        const fl = floorsIn(r1.rest, this.floors());
        const switchLights = () => {
          const rooms = [...r1.rooms, ...fl.floors.flatMap((f) => f.rooms)];
          const lights = this.lights().filter((d) => rooms.some((r) => this.inRoom(d, r)));
          const where = [...r1.rooms, ...fl.floors.map((f) => `piętro ${f.name}`)];
          if (!lights.length) return done(false, `${where.length > 1 ? `W ${list(where)}` : fl.floors.length && !r1.rooms.length ? `Na piętrze ${fl.floors[0].name}` : `W pomieszczeniu ${where[0]}`} nie ma przypisanych świateł. Przypisz pomieszczenia do pięter i światła do pomieszczeń w ustawieniach (Pomieszczenia).`);
          return switchAll(lights);
        };
        const aboutLights = (intent.types.length && intent.types.every((t) => t === 'light')) || (intent.lightVerb && !intent.types.length);
        if (aboutLights && intent.target.length && (r1.rooms.length || fl.floors.length) && !fl.rest.length) return switchLights();
        // „włącz kino w salonie”: słowa poza pomieszczeniem pasują do sceny, a do żadnego urządzenia
        if (intent.on === true && !intent.types.length) {
          const autos = this.deps.automations();
          const { room, rest } = this.splitRoom(intent.target, autos.map((a) => a.room));
          const words = room ? rest : intent.target;
          const pool2 = autos.filter((a) => !room || VoiceService.sameRoom(a.room, room));
          if (words.length && VoiceService.byName(pool2, words).length && this.resolve(pool, words, []).unmatched) return this.runScene(intent.target, done);
        }
        // „włącz parter”: samo piętro znaczy jego światła, tak jak „zgaś parter” — chyba że tak nazywa się urządzenie
        if (!intent.types.length && fl.floors.length && !r1.rooms.length && !fl.rest.length) {
          const said = norm(intent.target.join(' '));
          if (![...pool, ...locked].some((d) => norm(d.friendly_name) === said)) return switchLights();
        }
        const { best: best0, unmatched } = this.resolve([...pool, ...locked], intent.target, intent.types, nums);
        if (unmatched || !best0.length) return notFound(intent.target);
        const lockedHit = best0.filter((d) => this.lockReason(d));
        if (lockedHit.length && lockedHit.length === best0.length) return refuse(lockedHit);
        const best = best0.filter((d) => !this.lockReason(d));
        // liczba mnoga („włącz gniazdka”, „zgaś lampy w kuchni”): wszystkie pasujące
        if (intent.many && best.length > 1) return switchAll(best, lockedHit);
        if (best.length > 1) {
          // „wyłącz światło w salonie” przy kilku światłach w salonie: wszystkie
          if (intent.types.length) {
            const { room, rest } = this.splitRoom(intent.target, best.map((d) => d.room));
            if (room && !rest.length) return switchAll(best, lockedHit);
          }
          // „wyłącz salon”: urządzenie nazwane dokładnie tak wygrywa z „Salon LED” i „Telewizor w salonie”
          const said = norm(intent.target.join(' '));
          const exact = best.filter((d) => norm(d.friendly_name) === said);
          if (exact.length === 1) return powerOne(exact[0]);
          // „wyłącz telewizor” przy dwóch telewizorach: włącz/wyłącz tylko te, które tego potrzebują
          const want = intent.on;
          if (want !== 'toggle') {
            const need = best.filter((d) => isOn(d) !== want);
            if (need.length === 1) return this.power(need[0], want, done);
            if (need.length === 0) return done(true, `${list(best.map((d) => d.friendly_name))} już ${want ? 'działają' : 'są wyłączone'}.`, best);
          }
          return ambiguous(best);
        }
        return powerOne(best[0]);
      }

      case 'set_temp': {
        const v = intent.value;
        if (v < 5 || v > 30) return done(false, `Temperatura ${DEG(v)} jest poza zakresem 5–30°.`);
        const c = this.heatingController();
        const trvs = all.filter((d) => d.category === 'climate' || typeof d.current_heating_setpoint === 'number');
        const roomWords = intent.target;
        if (roomWords.length && !intent.types.includes('heating')) {
          const { best } = this.resolve(trvs, roomWords, ['climate']);
          if (best.length === 1) {
            const d = best[0];
            const managed = c && c.trvIds.includes(d.ieee_address) && (c.syncTrvSetpoints || !!c.trvSchedules?.[d.ieee_address]);
            if (managed) return done(false, `${d.friendly_name} jest sterowany harmonogramem „${c!.name}”. Temperaturę dla całego domu zmienisz w panelu.`, [d]);
            const res = await this.send(d, { current_heating_setpoint: Math.round(v * 2) / 2 });
            return done(res.success, res.success ? `Ustawiam ${d.friendly_name} na ${DEG(v)}.` : `${d.friendly_name}: ${res.message}`, [d]);
          }
          if (best.length > 1) return ambiguous(best);
        }
        // Ogrzewanie całego domu (piec): głosem tylko boost
        return done(false, BOILER_LOCKED);
      }

      case 'adjust_temp': {
        // „cieplej w salonie”: nastawa głowicy w pomieszczeniu ± krok; bez pomieszczenia — ogrzewanie całego domu
        const trvs = all.filter((d) => d.category === 'climate' || typeof d.current_heating_setpoint === 'number');
        let base: number | null = null;
        if (intent.target.length && !intent.types.includes('heating')) {
          const { best } = this.resolve(trvs, intent.target, ['climate']);
          if (best.length > 1) return ambiguous(best);
          if (best.length === 1 && typeof best[0].current_heating_setpoint === 'number') base = best[0].current_heating_setpoint;
          if (!best.length) return notFound(intent.target);
        }
        // Bez pomieszczenia to ogrzewanie całego domu (piec): głosem tylko boost
        if (base === null) return done(false, intent.delta > 0 ? `${BOILER_LOCKED.split(':')[0]}. Powiedz „włącz boost”, żeby na chwilę ogrzać dom.` : BOILER_LOCKED);
        const value = Math.min(30, Math.max(5, Math.round((base + intent.delta) * 2) / 2));
        return this.run({ kind: 'set_temp', value, target: intent.target, types: intent.types }, text, opts);
      }

      case 'clock': {
        const now = new Date(this.now() + intent.offset * 86_400_000);
        const tz = { timeZone: 'Europe/Warsaw' } as const;
        if (intent.what === 'time') {
          const hm = now.toLocaleTimeString('pl-PL', { ...tz, hour: '2-digit', minute: '2-digit' });
          return done(true, `Jest ${hm}.`);
        }
        const day = now.toLocaleDateString('pl-PL', { ...tz, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
        const when = intent.offset === 0 ? 'Dziś jest' : intent.offset === 1 ? 'Jutro będzie' : intent.offset === 2 ? 'Pojutrze będzie' : 'Wczoraj był';
        return done(true, `${when} ${day}.`);
      }

      case 'boost': {
        const c = this.heatingController();
        if (!c) return done(false, 'Nie ma skonfigurowanego sterowania piecem.');
        const until = intent.on ? new Date(Date.now() + c.boostMinutes * 60_000).toISOString() : null;
        await this.deps.heating.update(c.id, { ...c, boostUntil: until });
        return done(true, intent.on ? `Włączam boost: plus ${DEG(c.boostDelta)} na ${c.boostMinutes} minut.` : 'Wyłączam boost.');
      }

      // Piec: głosem tylko boost — tryb ogrzewania i tryb kominka tylko w panelu
      case 'heating_mode':
        return done(false, BOILER_LOCKED);

      case 'fireplace':
        return done(false, 'Tryb kominka włączysz w panelu. ' + BOILER_LOCKED.split('. ')[0] + '.');

      case 'query_heating': {
        const c = this.heatingController();
        const s = c && this.deps.heating.statuses().find((x) => x.id === c.id);
        if (!c || !s) return done(false, 'Nie ma skonfigurowanego sterowania piecem.');
        const now = s.relayOn ? 'Piec grzeje' : 'Piec nie grzeje';
        const temps = s.currentTemp != null ? `, w domu ${DEG(s.currentTemp)}` : '';
        const target = s.targetTemp != null ? `, zadana ${DEG(s.targetTemp)}` : '';
        return done(true, `${now}${temps}${target}.`);
      }

      case 'query_temp': {
        const sensors = all.filter((d) => temperatureOf(d) != null || humidityOf(d) != null);
        if (!intent.target.length) {
          const c = this.heatingController();
          const s = c && this.deps.heating.statuses().find((x) => x.id === c.id);
          const parts: string[] = [];
          if (s?.currentTemp != null) parts.push(`W domu średnio ${DEG(s.currentTemp)}`);
          if (s?.outdoorTemp != null) parts.push(`na zewnątrz ${DEG(s.outdoorTemp)}`);
          if (parts.length) return done(true, `${parts.join(', ')}.`);
          return done(false, 'Powiedz, w którym pomieszczeniu, np. jaka jest temperatura w salonie.');
        }
        const { best, unmatched } = this.resolve(sensors, intent.target, []);
        if (unmatched || !best.length) return notFound(intent.target);
        // Czujnik temperatury ma pierwszeństwo przed głowicą w tym samym pokoju
        const pick = best.find((d) => d.category === 'sensor') ?? best[0];
        const t = temperatureOf(pick);
        const h = humidityOf(pick);
        const where = pick.room || pick.friendly_name;
        if (intent.humidity) return done(h != null, h != null ? `${where}: wilgotność ${Math.round(h)} procent.` : `${pick.friendly_name} nie mierzy wilgotności.`, [pick]);
        return done(t != null, t != null ? `${where}: ${DEG(t)}${h != null ? `, wilgotność ${Math.round(h)} procent` : ''}.` : `Brak odczytu z ${pick.friendly_name}.`, [pick]);
      }

      case 'query_open': {
        const contacts = all.filter((d) => d.category === 'contact');
        if (!contacts.length) return done(false, 'Nie ma czujników otwarcia.');
        const openOf = (d: Device) => (d as unknown as Record<string, unknown>)['contact'] === false;
        if (!intent.target.length) {
          const open = contacts.filter(openOf);
          return done(true, open.length ? `Otwarte: ${list(open.map((d) => d.friendly_name))}.` : 'Wszystkie drzwi i okna są zamknięte.', open);
        }
        const { best, unmatched } = this.resolve(contacts, intent.target, []);
        if (unmatched || !best.length) return notFound(intent.target);
        return done(true, best.map((d) => `${d.friendly_name}: ${openOf(d) ? 'otwarte' : 'zamknięte'}`).join('. ') + '.', best);
      }

      case 'query_motion': {
        const occ = all.filter((d) => d.category === 'occupancy');
        const { best, unmatched } = intent.target.length ? this.resolve(occ, intent.target, []) : { best: occ, unmatched: false };
        if (unmatched || !best.length) return notFound(intent.target);
        const moving = best.filter((d) => (d as unknown as Record<string, unknown>)['occupancy'] === true);
        if (!intent.target.length) return done(true, moving.length ? `Ruch: ${list(moving.map((d) => d.friendly_name))}.` : 'Żaden czujnik nie wykrywa teraz ruchu.', moving);
        return done(true, best.map((d) => `${d.friendly_name}: ${moving.includes(d) ? 'jest ruch' : 'brak ruchu'}`).join('. ') + '.', best);
      }

      case 'query_power': {
        const meters = all.filter((d) => typeof (d as unknown as Record<string, unknown>)['power'] === 'number');
        const { best, unmatched } = this.resolve(meters, intent.target, intent.types, nums);
        if (unmatched || !best.length) return notFound(intent.target);
        return done(true, best.slice(0, 4).map((d) => `${d.friendly_name}: ${Math.round(Number((d as unknown as Record<string, unknown>)['power']))} watów`).join(', ') + '.', best);
      }

      case 'query_state': {
        const pool = all.filter((d) => CONTROLLABLE.has(d.category ?? ''));
        const { best, unmatched } = this.resolve(pool, intent.target, intent.types, nums);
        if (unmatched || !best.length) return notFound(intent.target);
        return done(true, best.slice(0, 5).map((d) => `${d.friendly_name}: ${isOn(d) ? 'włączone' : 'wyłączone'}`).join(', ') + '.', best);
      }

      case 'run_automation':
        return this.runScene(intent.target, done);

      case 'list_scenes':
        return this.listScenes(intent.target, done);

      case 'weather':
        return this.weather(intent, done);

      case 'lights_all': {
        const lights = this.lights();
        const need = lights.filter((d) => isOn(d) !== intent.on);
        const res = await Promise.all(need.map((d) => this.send(d, { state: intent.on ? 'ON' : 'OFF' }).then((x) => ({ d, x }))));
        const bad = res.filter((x) => !x.x.success).map((x) => x.d.friendly_name);
        const magic = intent.magic ? (intent.on ? 'Lumos maxima! ' : 'Nox. ') : '';
        if (!need.length) return done(true, `${magic}Wszystkie światła już są ${intent.on ? 'zapalone' : 'zgaszone'}.`, lights);
        return done(
          bad.length === 0,
          `${magic}${intent.on ? 'Zapalam' : 'Gaszę'}: ${list(res.filter((x) => x.x.success).map((x) => x.d.friendly_name))}.${bad.length ? ` Nie odpowiada: ${list(bad)}.` : ''}`,
          need,
        );
      }

      case 'remind':
      case 'timer':
      case 'delayed': {
        if (!this.timers) return done(false, 'Przypomnienia są niedostępne.');
        if (intent.at === null) return done(false, intent.kind === 'timer' ? 'Na ile ustawić minutnik? Na przykład: minutnik na 10 minut.' : 'Kiedy przypomnieć? Na przykład: przypomnij mi za 20 minut o piekarniku.');
        if (intent.kind === 'remind') {
          this.timers.add('remind', intent.at, intent.text);
          return done(true, `Dobrze, przypomnę ${intent.label}${intent.text ? `: ${intent.text}` : ''}.`);
        }
        if (intent.kind === 'timer') {
          this.timers.add('timer', intent.at, intent.label);
          return done(true, `Minutnik na ${intent.label} ustawiony.`);
        }
        this.timers.add('command', intent.at, intent.command);
        return done(true, `Dobrze, ${intent.label}: ${intent.command}.`);
      }

      case 'timers_list': {
        const items = this.timers?.all() ?? [];
        if (!items.length) return done(true, 'Nie ma nic zaplanowanego.');
        const now = this.now();
        const left = (t: VoiceTimer) => formatDuration(Math.max(1, Math.round((t.at - now) / 1000 / (t.at - now > 3600_000 ? 60 : 1)) * (t.at - now > 3600_000 ? 60 : 1)));
        const desc = (t: VoiceTimer) =>
          t.kind === 'timer' ? `minutnik ${t.text}, zostało ${left(t)}` : t.kind === 'remind' ? `przypomnienie${t.text ? ` „${t.text}”` : ''} za ${left(t)}` : `„${t.text}” za ${left(t)}`;
        return done(true, `Zaplanowane: ${items.slice(0, 6).map(desc).join('; ')}.`);
      }

      case 'timers_cancel': {
        const kinds = intent.which === 'all' ? undefined : [intent.which];
        const gone = this.timers?.cancel(kinds) ?? [];
        const what = intent.which === 'timer' ? 'minutnik' : intent.which === 'remind' ? 'przypomnienia' : 'zaplanowane';
        return done(true, gone.length ? `Odwołane: ${what} (${gone.length}).` : `Nie było nic do odwołania.`);
      }

      case 'inverter':
        return done(...this.inverterReply(intent.aspect));

      case 'camera_events':
        return done(...this.cameraEventsReply(intent));

      case 'scene':
        return this.scene(intent.scene, done, intent.target);

      case 'valve':
        return this.valve(intent, all, done, ambiguous);

      case 'tv_app':
      case 'tv_input':
      case 'tv_channel':
      case 'tv_media':
      case 'tv_query':
        return this.tv(intent, all, done, ambiguous);

      case 'ptz':
        return this.ptz(intent, nums, done);

      case 'query_thermostat': {
        const trvs = all.filter((d) => typeof d.current_heating_setpoint === 'number' || d.category === 'climate');
        if (!trvs.length) return done(false, 'Nie ma termostatów ani głowic.');
        let pick = trvs;
        if (intent.target.length) {
          const { best, unmatched } = this.resolve(trvs, intent.target, ['climate']);
          if (unmatched || !best.length) return notFound(intent.target);
          pick = best;
        }
        const raw = (d: Device) => (d.raw_state ?? {}) as Record<string, unknown>;
        const heatingNow = (d: Device) => String(raw(d)['running_state'] ?? (d as unknown as Record<string, unknown>)['running_state'] ?? '') === 'heat';
        const windowOpen = (d: Device) => String(raw(d)['open_window'] ?? '').toUpperCase() === 'ON';
        const label = (d: Device) => (intent.target.length || !d.room ? d.friendly_name : d.room);
        if (intent.aspect === 'heating') {
          const on = pick.filter(heatingNow);
          if (pick.length === 1) return done(true, `${pick[0].friendly_name} ${on.length ? 'grzeje' : 'teraz nie grzeje'}.`, pick);
          return done(true, on.length ? `Grzeją: ${list(on.map(label))}.` : 'Żadna głowica teraz nie grzeje.', on);
        }
        if (intent.aspect === 'battery') {
          const withBat = pick.filter((d) => typeof d.battery === 'number');
          if (pick.length === 1) return done(true, withBat.length ? `${pick[0].friendly_name}: bateria ${withBat[0].battery} procent.` : `${pick[0].friendly_name} nie podaje stanu baterii.`, pick);
          const low = withBat.filter((d) => (d.battery as number) < 30);
          if (low.length) return done(true, `Słaba bateria: ${list(low.map((d) => `${label(d)} ${d.battery} procent`))}.`, low);
          const min = withBat.length ? Math.min(...withBat.map((d) => d.battery as number)) : null;
          return done(true, min != null ? `Baterie w porządku, najniższa ${min} procent.` : 'Głowice nie podają stanu baterii.');
        }
        if (intent.aspect === 'window') {
          const open = pick.filter(windowOpen);
          if (pick.length === 1) return done(true, `${pick[0].friendly_name}: ${open.length ? 'wykryte otwarte okno, grzanie wstrzymane' : 'otwartego okna nie wykryto'}.`, pick);
          return done(true, open.length ? `Otwarte okno wykryły: ${list(open.map(label))}.` : 'Żadna głowica nie wykryła otwartego okna.', open);
        }
        const describe = (d: Device, short: boolean) => {
          const t = typeof d.local_temperature === 'number' ? d.local_temperature : null;
          const sp = typeof d.current_heating_setpoint === 'number' ? d.current_heating_setpoint : null;
          const parts = [t != null ? DEG(t) : 'brak odczytu', sp != null ? `nastawa ${DEG(sp)}` : ''];
          if (String(d.system_mode ?? '') === 'off') parts.push('wyłączony');
          else if (!short) parts.push(heatingNow(d) ? 'grzeje' : 'nie grzeje');
          if (windowOpen(d)) parts.push('otwarte okno');
          if (typeof d.battery === 'number' && d.battery < 30) parts.push(`bateria ${d.battery} procent`);
          return `${short ? label(d) : d.friendly_name}: ${parts.filter(Boolean).join(', ')}`;
        };
        if (pick.length <= 2) return done(true, pick.map((d) => describe(d, false)).join('. ') + '.', pick);
        const heatingList = pick.filter(heatingNow);
        return done(true, `${pick.map((d) => describe(d, true)).join('. ')}. ${heatingList.length ? `Grzeją: ${list(heatingList.map(label))}.` : 'Żadna nie grzeje.'}`, pick);
      }

      case 'tv_volume': {
        const tvs = all.filter((d) => d.category === 'tv');
        let { best } = this.resolve(tvs, intent.target, ['tv']);
        if (best.length > 1) best = best.filter((d) => isOn(d));
        if (best.length !== 1) return best.length ? ambiguous(best) : done(false, 'Żaden telewizor nie jest włączony.');
        const d = best[0];
        const cmd: Record<string, unknown> =
          intent.op === 'mute' ? { tv_muted: true }
          : intent.op === 'unmute' ? { tv_muted: false }
          : intent.op === 'set' ? { tv_volume: Math.max(0, Math.min(100, intent.value ?? 10)) }
          : { tv_volume_step: (intent.op === 'up' ? 1 : -1) * Math.min(10, intent.value ?? 3) };
        const res = await this.send(d, cmd);
        return done(res.success, res.success ? `${d.friendly_name}: ${res.message}.` : `${d.friendly_name}: ${res.message}`, [d]);
      }
    }
  }

  private async ptz(
    intent: Extract<Intent, { kind: 'ptz' }>,
    nums: string[],
    done: (ok: boolean, reply: string) => VoiceReply,
  ): Promise<VoiceReply> {
    const ptz = this.deps.ptz;
    if (!ptz) return done(false, 'Nie ma kamer z obrotem.');
    const cams = await ptz.cameras();
    if (!cams.length) return done(false, 'Nie ma kamer z obrotem.');
    this.ptzCache = null;

    // Kamera po nazwie; słowa, które pasują do nazwy kamery, nie szukają już pozycji
    const nameWords = (c: VoicePtzCamera) => tokens(c.name).filter((w) => !/^\d/.test(w));
    const named = cams.filter((c) => intent.target.some((w) => nameWords(c).some((n) => wordMatch(w, n))));
    const rest = (c: VoicePtzCamera) => intent.target.filter((w) => !nameWords(c).some((n) => wordMatch(w, n)));
    let pool = named.length ? named : cams;

    // Pozycja: dopasowanie słów i numeru („schody dwa” = „Schody 2”, „salon” = „Salon”, nie „Salon2”)
    const presetScore = (c: VoicePtzCamera, name: string) => {
      const tok = tokens(name);
      const words = rest(c);
      const hit = tok.filter((n) => !/^\d/.test(n) && words.some((w) => wordMatch(w, n))).length;
      if (!hit) return 0;
      const pn = tok.filter((n) => /^\d/.test(n));
      let s = hit;
      if (pn.length && pn.every((n) => nums.includes(n))) s += 1;
      if (pn.some((n) => !nums.includes(n))) s -= 0.5;
      if (!pn.length && nums.length) s -= 0.5;
      return s;
    };
    if ((intent.op === 'light_on' || intent.op === 'light_off') && pool.length > 1) {
      const lit = [];
      for (const c of pool) if (((await ptz.light?.(c.id).catch(() => null)) ?? null) !== null) lit.push(c);
      if (!lit.length) return done(false, 'Żadna kamera nie ma światła, którym mogę sterować.');
      pool = lit;
    }
    if (intent.op === 'goto' && !named.length && cams.length > 1) {
      const withPreset = cams.filter((c) => c.presets.some((p) => presetScore(c, p.name) > 0));
      if (withPreset.length) pool = withPreset;
    }
    if (pool.length > 1) return done(false, `Którą kamerę? ${list(pool.map((c) => c.name))}.`);
    const cam = pool[0];
    const runningTour = cam.tours.find((t) => t.id === cam.running);

    switch (intent.op) {
      case 'goto': {
        if (!rest(cam).length) {
          const names = cam.presets.map((p) => `„${p.name}”`);
          return done(false, names.length ? `Na którą pozycję? ${cam.name} ma: ${list(names)}.` : `${cam.name} nie ma zapisanych pozycji.`);
        }
        const scored = cam.presets.map((p) => ({ p, s: presetScore(cam, p.name) })).filter((x) => x.s > 0);
        if (!scored.length) return done(false, `${cam.name} nie ma pozycji „${rest(cam).join(' ')}”.`);
        const top = Math.max(...scored.map((x) => x.s));
        const best = scored.filter((x) => x.s === top);
        if (best.length > 1) return done(false, `Pasuje kilka pozycji: ${list(best.map((x) => `„${x.p.name}”`))}.`);
        await ptz.preset(cam.id, best[0].p.id);
        return done(true, `${cam.name}: obracam na „${best[0].p.name}”.${runningTour ? ' Trasa stoi przez 2 minuty.' : ''}`);
      }
      case 'home':
        await ptz.home(cam.id);
        return done(true, `${cam.name}: pozycja domowa.${runningTour ? ' Trasa stoi przez 2 minuty.' : ''}`);
      case 'nudge': {
        const dir = intent.pan < 0 ? 'w lewo' : intent.pan > 0 ? 'w prawo' : intent.tilt > 0 ? 'w górę' : 'w dół';
        await ptz.nudge(cam.id, intent.pan, intent.tilt, intent.amount === 1 ? 2 : intent.amount === 3 ? 10 : 5);
        return done(true, `${cam.name}: obracam ${dir}.`);
      }
      case 'tour': {
        if (!cam.tours.length) return done(false, `${cam.name} nie ma zapisanych tras.`);
        let tour = cam.tours.length === 1 ? cam.tours[0] : undefined;
        if (!tour) {
          const words = rest(cam);
          const scored = cam.tours.map((t) => ({ t, s: tokens(t.name).filter((n) => words.some((w) => wordMatch(w, n))).length })).filter((x) => x.s > 0);
          const top = Math.max(0, ...scored.map((x) => x.s));
          const best = scored.filter((x) => x.s === top);
          if (best.length !== 1) return done(false, `Którą trasę? ${list(cam.tours.map((t) => `„${t.name}”`))}.`);
          tour = best[0].t;
        }
        if (cam.running === tour.id) return done(true, `Trasa „${tour.name}” już działa.`);
        await ptz.startTour(cam.id, tour.id);
        return done(true, `${cam.name}: uruchamiam trasę „${tour.name}”.`);
      }
      case 'stop_tour':
        if (!runningTour) return done(true, `${cam.name}: żadna trasa nie działa.`);
        ptz.stopTour(cam.id);
        return done(true, `${cam.name}: trasa „${runningTour.name}” zatrzymana.`);
      case 'track_on':
      case 'track_off': {
        const on = intent.op === 'track_on';
        await ptz.setTracking(cam.id, on);
        return done(true, `${cam.name}: śledzenie ruchu ${on ? 'włączone' : 'wyłączone'}.`);
      }
      case 'light_on':
      case 'light_off': {
        const on = intent.op === 'light_on';
        const cur = (await ptz.light?.(cam.id).catch(() => null)) ?? null;
        if (cur === null || !ptz.setLight) return done(false, `${cam.name} nie ma światła, którym mogę sterować.`);
        if (cur === on) return done(true, `${cam.name}: białe światło już ${on ? 'włączone' : 'wyłączone'}.`);
        await ptz.setLight(cam.id, on);
        return done(true, on ? `${cam.name}: białe światło włączone — kamera zaświeci, gdy będzie ciemno.` : `${cam.name}: białe światło wyłączone.`);
      }
      case 'where': {
        const parts: string[] = [];
        const pos = cam.position;
        const placed = cam.presets.filter((p) => p.pan !== undefined && p.tilt !== undefined);
        if (!pos) parts.push(`${cam.name}: nie znam teraz pozycji kamery.`);
        else if (!placed.length) parts.push(`${cam.name}: brak zapisanych pozycji do porównania.`);
        else {
          const dist = (p: (typeof placed)[number]) => Math.hypot(p.pan! - pos.pan, p.tilt! - pos.tilt);
          const near = placed.reduce((a, b) => (dist(b) < dist(a) ? b : a));
          const close = dist(near) <= (cam.span ?? 360) * 0.03;
          parts.push(close ? `${cam.name} patrzy na „${near.name}”.` : `${cam.name} patrzy między pozycjami, najbliżej „${near.name}”.`);
        }
        if (runningTour) parts.push(`Działa trasa „${runningTour.name}”.`);
        const tr = await ptz.tracking(cam.id).catch(() => null);
        if (tr !== null) parts.push(`Śledzenie ruchu ${tr ? 'włączone' : 'wyłączone'}.`);
        return done(true, parts.join(' '));
      }
    }
  }

  // --- falownik ---

  private inverterReply(aspect: Extract<Intent, { kind: 'inverter' }>['aspect']): [boolean, string] {
    const inv = this.deps.inverter?.();
    if (!inv || !inv.configured) return [false, 'Nie ma skonfigurowanego falownika.'];
    const l = inv.live;
    if (aspect === 'yesterday') {
      const y = inv.yesterday;
      if (!y) return [false, 'Nie mam danych z wczoraj.'];
      return [true, `Wczoraj: produkcja ${kwh(y.pv)}, zużycie ${kwh(y.load)}, z sieci ${kwh(y.grid_import)}, do sieci ${kwh(y.grid_export)}.`];
    }
    if (!l || !inv.connected) return [false, 'Falownik teraz nie odpowiada.'];
    const pv = l.pv_power >= 20 ? `Panele produkują ${watt(l.pv_power)}.` : 'Panele teraz nic nie produkują.';
    const load = `Dom pobiera ${watt(l.load_power)}.`;
    const grid = l.grid_power > 20 ? `Z sieci pobieramy ${watt(l.grid_power)}.` : l.grid_power < -20 ? `Do sieci oddajemy ${watt(-l.grid_power)}.` : 'Z siecią prawie nic nie płynie.';
    const bp = l.battery_power;
    const battery = `Magazyn energii: ${Math.round(l.battery_soc)} procent, ${bp < -30 ? `ładuje się mocą ${watt(-bp)}` : bp > 30 ? `oddaje ${watt(bp)}` : 'nie pracuje'}.`;
    const t = l.today;
    const today = `Dziś: produkcja ${kwh(t.pv)}, zużycie ${kwh(t.load)}, z sieci ${kwh(t.grid_import)}, do sieci ${kwh(t.grid_export)}.`;
    switch (aspect) {
      case 'pv':
        return [true, `${pv} Dziś wyprodukowały ${kwh(t.pv)}.`];
      case 'load':
        return [true, `${load} ${grid}`];
      case 'battery':
        return [true, battery];
      case 'grid':
        return [true, grid];
      case 'today':
        return [true, today];
      default:
        return [true, `${pv} ${load} ${grid} ${battery}`];
    }
  }

  // --- zdarzenia z kamer ---

  private cameraEventsReply(intent: Extract<Intent, { kind: 'camera_events' }>): [boolean, string] {
    if (!this.deps.cameraEvents) return [false, 'Nie ma kamer.'];
    const now = this.now();
    const d0 = new Date(now);
    d0.setHours(0, 0, 0, 0);
    const midnight = d0.getTime();
    const range: Record<typeof intent.period, [number, number, string]> = {
      recent: [now - 3 * 3600_000, now, 'w ciągu ostatnich 3 godzin'],
      today: [midnight, now, 'dziś'],
      yesterday: [midnight - 86400_000, midnight, 'wczoraj'],
      night: [midnight - 2 * 3600_000, Math.min(now, midnight + 7 * 3600_000), 'w nocy'],
      last: [now - 7 * 86400_000, now, 'w ostatnim tygodniu'],
    };
    const [from, to, label] = range[intent.period];
    // Kamera z nazwy („na tarasie”); nieznane słowa („przed domem”) → wszystkie
    const names = this.deps.cameraNames?.() ?? [];
    const named = names.filter((n) => intent.target.some((w) => tokens(n).some((x) => wordMatch(w, x))));
    const events = this.deps.cameraEvents(from, to).filter((e) => !named.length || named.includes(e.camera));
    const where = named.length ? ` (${list(named)})` : '';
    const human = (e: VoiceCameraEvent) => HUMAN_KINDS.has(e.kind);
    const when = (ts: number) => {
      const d = new Date(ts);
      const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
      if (ts >= midnight) return `dziś o ${hm}`;
      if (ts >= midnight - 86400_000) return `wczoraj o ${hm}`;
      return `${d.getDate()}.${String(d.getMonth() + 1).padStart(2, '0')} o ${hm}`;
    };
    const times = (n: number) => (n === 1 ? 'raz' : `${n} razy`);

    if (intent.period === 'last') {
      const pool = intent.human ? events.filter(human) : events;
      if (!pool.length) return [true, intent.human ? `Kamery${where} nie wykryły nikogo w ostatnim tygodniu.` : `Kamery${where} nic nie wykryły w ostatnim tygodniu.`];
      const byCam = new Map<string, VoiceCameraEvent>();
      for (const e of pool) if (!byCam.has(e.camera) || byCam.get(e.camera)!.ts < e.ts) byCam.set(e.camera, e);
      return [true, [...byCam.values()].sort((a, b) => b.ts - a.ts).slice(0, 4).map((e) => `${e.camera}: ${KIND_PL[e.kind] ?? e.kind} ${when(e.ts)}`).join('. ') + '.'];
    }

    const summarize = (pool: VoiceCameraEvent[]) => {
      const byCam = new Map<string, VoiceCameraEvent[]>();
      for (const e of pool) byCam.set(e.camera, [...(byCam.get(e.camera) ?? []), e]);
      return [...byCam.entries()]
        .sort((a, b) => b[1].length - a[1].length)
        .slice(0, 4)
        .map(([cam, es]) => {
          const kinds = new Map<string, number>();
          for (const e of es) kinds.set(e.kind, (kinds.get(e.kind) ?? 0) + 1);
          const last = Math.max(...es.map((e) => e.ts));
          return `${cam}: ${[...kinds.entries()].map(([k, n]) => `${KIND_PL[k] ?? k} ${times(n)}`).join(', ')}, ostatnio ${when(last)}`;
        })
        .join('. ');
    };
    if (intent.human) {
      const hum = events.filter(human);
      if (hum.length) return [true, `Kamery wykryły ${label}: ${summarize(hum)}.`];
      const motion = events.filter((e) => e.kind === 'motion' || e.kind === 'sensor');
      if (motion.length) return [true, `Osoby nie wykryto ${label}${where}, ale był ruch. ${summarize(motion)}.`];
      return [true, `${cap(label)} kamery${where} nikogo nie wykryły.`];
    }
    if (!events.length) return [true, `${cap(label)} kamery${where} nic nie wykryły.`];
    return [true, `${cap(label)}: ${summarize(events)}.`];
  }

  // --- sceny ---

  /**
   * Pomieszczenie wymienione w słowach polecenia („w salonie”, „w pokoju alberta”) i pozostałe słowa.
   * Przy remisie wygrywa pomieszczenie z najmniejszą liczbą niedopasowanych słów („Łazienka” przed „Łazienka Góra”).
   */
  private splitRoom(words: string[], extra: (string | null | undefined)[] = []): { room: string | null; rest: string[] } {
    const rooms = [...new Set([...this.rooms(), ...extra.filter((r): r is string => !!r)])];
    let best: { room: string; hit: Set<string>; miss: number } | null = null;
    for (const room of rooms) {
      const rt = tokens(room).filter((x) => !/^(pokoj|pokoju|pomieszczenie)$/.test(x));
      if (!rt.length) continue;
      const hit = new Set(words.filter((w) => rt.some((r) => wordMatch(w, r))));
      if (!hit.size) continue;
      const miss = rt.filter((r) => !words.some((w) => wordMatch(w, r))).length;
      if (!best || hit.size > best.hit.size || (hit.size === best.hit.size && miss < best.miss)) best = { room, hit, miss };
    }
    if (!best) return { room: null, rest: words };
    return { room: best.room, rest: words.filter((w) => !best!.hit.has(w)) };
  }

  /**
   * Wszystkie pomieszczenia w słowach („kuchni i w salonie” → Kuchnia, Salon) i słowa, które zostały
   * (bez spójników i przyimków).
   */
  private roomsIn(words: string[]): { rooms: string[]; rest: string[] } {
    const found: string[] = [];
    const used = new Set<string>();
    for (const room of this.rooms()) {
      const rt = tokens(room).filter((x) => !/^(pokoj|pokoju|pomieszczenie|pomieszczeniu)$/.test(x));
      if (!rt.length) continue;
      const hit = words.filter((w) => rt.some((r) => wordMatch(w, r)));
      if (!rt.every((r) => words.some((w) => wordMatch(w, r)))) continue;
      found.push(room);
      for (const w of hit) used.add(w);
    }
    const rest = words.filter((w) => !used.has(w) && !/^(i|oraz|a|w|we|na|tez|pokoj|pokoju|pomieszczeniu|pomieszczenie)$/.test(w));
    return { rooms: found, rest };
  }

  /** Urządzenie w pomieszczeniu: przypisane albo (bez przypisania) z pomieszczeniem w nazwie. */
  private inRoom(d: Device, room: string): boolean {
    if (d.room) return VoiceService.sameRoom(d.room, room);
    const rt = tokens(room).filter((x) => !/^(pokoj|pokoju|pomieszczenie)$/.test(x));
    const nt = tokens(d.friendly_name);
    return rt.length > 0 && rt.every((r) => nt.some((n) => wordMatch(n, r)));
  }

  private static sameRoom(a: string | null | undefined, b: string | null | undefined): boolean {
    return !!a && !!b && a.toLocaleLowerCase('pl-PL') === b.toLocaleLowerCase('pl-PL');
  }

  /** Automatyzacje pasujące do słów nazwy (najwyższy wynik). */
  private static byName(autos: Automation[], words: string[]): Automation[] {
    const scored = autos.map((a) => ({ a, s: words.filter((w) => tokens(a.name).some((n) => wordMatch(w, n))).length })).filter((x) => x.s > 0);
    if (!scored.length) return [];
    const top = Math.max(...scored.map((x) => x.s));
    return scored.filter((x) => x.s === top).map((x) => x.a);
  }

  /** „uruchom scenę kino w salonie”, „włącz scenę w kuchni”, „uruchom dobranoc”. */
  private async runScene(words: string[], done: (ok: boolean, reply: string, devices?: Device[]) => VoiceReply): Promise<VoiceReply> {
    const autos = this.deps.automations();
    const label = (a: Automation) => (a.room ? `${a.name} (${a.room})` : a.name);
    const run = async (a: Automation) => {
      const res = await this.deps.runAutomation(a.id);
      if (res.skipped) return done(true, `${a.name}: ${res.skipped}.`);
      return done(res.success, res.success ? `Uruchamiam „${a.name}”${a.room ? ` w pomieszczeniu ${a.room}` : ''}.` : res.result);
    };
    const { room, rest } = this.splitRoom(words, autos.map((a) => a.room));
    if (room) {
      const inRoom = autos.filter((a) => VoiceService.sameRoom(a.room, room));
      if (!rest.length) {
        if (inRoom.length === 1) return run(inRoom[0]);
        if (inRoom.length > 1) return done(false, `${room}: ${list(inRoom.map((a) => a.name))}. Którą scenę uruchomić?`);
        return done(false, `W pomieszczeniu ${room} nie ma scen ani automatyzacji. Przypisz je w edytorze automatyzacji.`);
      }
      const hits = VoiceService.byName(inRoom, rest);
      if (hits.length === 1) return run(hits[0]);
      if (hits.length > 1) return done(false, `Pasuje kilka: ${list(hits.map(label))}.`);
    }
    if (!words.length) {
      if (!autos.length) return done(false, 'Nie ma jeszcze żadnych scen ani automatyzacji.');
      return done(false, `Którą scenę uruchomić? Na przykład: ${list(autos.slice(0, 5).map(label))}.`);
    }
    // Bez pomieszczenia (albo nazwa zawiera słowo pomieszczenia, np. „Salon wieczór”): po nazwie
    const hits = VoiceService.byName(autos, words);
    if (hits.length === 1) return run(hits[0]);
    // „uruchom dobranoc”: scena całego domu przed scenami pomieszczeń o tej samej nazwie
    const whole = hits.filter((a) => !a.room);
    if (hits.length > 1 && whole.length === 1) return run(whole[0]);
    if (hits.length > 1) {
      // „uruchom kino” — kilka scen o tej nazwie w różnych pomieszczeniach
      return done(false, `Pasuje kilka: ${list(hits.map(label))}. Powiedz, w którym pomieszczeniu.`);
    }
    return done(false, room ? `W pomieszczeniu ${room} nie ma sceny „${rest.join(' ')}”.` : `Nie znalazłem automatyzacji „${words.join(' ')}”.`);
  }

  /** „jakie są sceny w salonie”, „jakie mam sceny”. */
  private listScenes(words: string[], done: (ok: boolean, reply: string, devices?: Device[]) => VoiceReply): VoiceReply {
    const autos = this.deps.automations();
    if (!autos.length) return done(true, 'Nie ma jeszcze żadnych scen ani automatyzacji.');
    const name = (a: Automation) => (a.enabled === false ? `${a.name} (wyłączona)` : a.name);
    if (words.length) {
      const { room } = this.splitRoom(words, autos.map((a) => a.room));
      if (!room) return done(false, `Nie znam pomieszczenia „${words.join(' ')}”.`);
      const inRoom = autos.filter((a) => VoiceService.sameRoom(a.room, room));
      return done(true, inRoom.length ? `${room}: ${list(inRoom.map(name))}.` : `W pomieszczeniu ${room} nie ma scen ani automatyzacji.`);
    }
    const groups = new Map<string, Automation[]>();
    for (const a of autos) groups.set(a.room || 'Cały dom', [...(groups.get(a.room || 'Cały dom') ?? []), a]);
    return done(true, [...groups.entries()].map(([r, as]) => `${r}: ${list(as.map(name))}`).join('. ') + '.');
  }

  private async scene(
    scene: Extract<Intent, { kind: 'scene' }>['scene'],
    done: (ok: boolean, reply: string, devices?: Device[]) => VoiceReply,
    words: string[] = [],
  ): Promise<VoiceReply> {
    const all = this.devices();
    const sceneName: Record<typeof scene, RegExp> = { goodnight: /dobranoc|dobra noc/, leaving: /wychodz|wyjscie z domu/, back: /powrot|wrocil/, morning: /dzien dobry|poranek/ };
    const autos = this.deps.automations();
    const { room } = words.length ? this.splitRoom(words, autos.map((a) => a.room)) : { room: null };
    // Automatyzacja użytkownika o tej nazwie ma pierwszeństwo („Dobranoc”); z pomieszczeniem — ta z tego pomieszczenia
    const named = autos.filter((a) => sceneName[scene].test(norm(a.name ?? '')));
    const own = room ? named.find((a) => VoiceService.sameRoom(a.room, room)) : (named.find((a) => !a.room) ?? named[0]);
    if (room && (scene === 'goodnight' || scene === 'leaving')) {
      // „dobranoc w sypialni”: scena pomieszczenia albo wyłączenie świateł i telewizorów tylko tam
      const head = scene === 'goodnight' ? 'Dobranoc.' : 'Do zobaczenia.';
      if (own) {
        const r = await this.deps.runAutomation(own.id);
        return done(r.success, `${head} ${r.success ? `Uruchamiam „${own.name}”.` : `Automatyzacja „${own.name}”: ${r.result}`}`);
      }
      const inRoom = (d: Device) => VoiceService.sameRoom(d.room, room);
      const targets = [...this.lights(), ...all.filter((d) => d.category === 'tv')].filter((d) => inRoom(d) && isOn(d));
      const res = await Promise.all(targets.map((d) => this.send(d, { state: 'OFF' }).then((x) => ({ d, x }))));
      const okN = res.filter((x) => x.x.success).map((x) => x.d.friendly_name);
      const bad = res.filter((x) => !x.x.success).map((x) => x.d.friendly_name);
      const body = okN.length ? `Wyłączam w pomieszczeniu ${room}: ${list(okN)}.` : `W pomieszczeniu ${room} światła i telewizory już są wyłączone.`;
      return done(bad.length === 0, `${head} ${body}${bad.length ? ` Nie odpowiada: ${list(bad)}.` : ''}`, targets);
    }
    const parts: string[] = [];
    if (own) {
      const r = await this.deps.runAutomation(own.id);
      parts.push(r.success ? `Uruchamiam „${own.name}”.` : `Automatyzacja „${own.name}”: ${r.result}`);
    }
    const checks = () => {
      const open = all.filter((d) => d.category === 'contact' && (d as unknown as Record<string, unknown>)['contact'] === false).map((d) => d.friendly_name);
      const windows = all.filter((d) => (d.raw_state as Record<string, unknown> | undefined)?.['open_window'] === 'ON' || (d as unknown as Record<string, unknown>)['open_window'] === 'ON').map((d) => d.room || d.friendly_name);
      const out: string[] = [];
      if (open.length) out.push(`Uwaga, otwarte: ${list(open)}.`);
      if (windows.length) out.push(`Głowice wykryły otwarte okno: ${list(windows)}.`);
      return out;
    };
    const switchOff = async () => {
      const targets = [...this.lights(), ...all.filter((d) => d.category === 'tv')].filter(isOn);
      const res = await Promise.all(targets.map((d) => this.send(d, { state: 'OFF' }).then((x) => ({ d, x }))));
      const okN = res.filter((x) => x.x.success).map((x) => x.d.friendly_name);
      const bad = res.filter((x) => !x.x.success).map((x) => x.d.friendly_name);
      if (okN.length) parts.push(`Wyłączam: ${list(okN)}.`);
      else if (!own) parts.push('Światła i telewizory już są wyłączone.');
      if (bad.length) parts.push(`Nie odpowiada: ${list(bad)}.`);
      return targets;
    };

    switch (scene) {
      case 'goodnight': {
        const touched = own ? [] : await switchOff();
        const pending = this.timers?.all().filter((t) => t.at - this.now() < 12 * 3600_000) ?? [];
        return done(true, ['Dobranoc.', ...parts, ...checks(), ...(pending.length ? [`Zaplanowane: ${pending.length}.`] : [])].join(' '), touched);
      }
      case 'leaving': {
        const touched = own ? [] : await switchOff();
        this.deps.memory?.set('voice_left_at', this.now());
        return done(true, ['Do zobaczenia.', ...parts, ...checks()].join(' '), touched);
      }
      case 'back': {
        const left = this.deps.memory?.get<number | null>('voice_left_at', null) ?? null;
        const since = left && this.now() - left < 3 * 86400_000 ? left : this.now() - 3 * 3600_000;
        this.deps.memory?.set('voice_left_at', null);
        const events = this.deps.cameraEvents?.(since, this.now()) ?? [];
        const counts = new Map<string, number>();
        for (const e of events) counts.set(e.camera, (counts.get(e.camera) ?? 0) + 1);
        const hm = (ts: number) => `${new Date(ts).getHours()}:${String(new Date(ts).getMinutes()).padStart(2, '0')}`;
        const summary = counts.size
          ? `Od ${hm(since)} kamery zgłosiły: ${[...counts.entries()].sort((a, b) => b[1] - a[1]).map(([c, n]) => `${c} ${n} ${n === 1 ? 'zdarzenie' : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? 'zdarzenia' : 'zdarzeń'}`).join(', ')}.`
          : `Od ${hm(since)} kamery nic nie zgłosiły.`;
        return done(true, ['Witaj w domu.', ...parts, summary, ...checks()].join(' '));
      }
      case 'morning': {
        const w = await this.weather({ kind: 'weather', day: 'now', aspect: 'general' }, (ok, reply) => ({ ok, reply, intent: 'weather', devices: [] }));
        const st = this.deps.heating.statuses()[0];
        const inside = st?.currentTemp != null ? `W domu ${DEG(st.currentTemp)}.` : '';
        const pending = this.timers?.all().filter((t) => t.at - this.now() < 18 * 3600_000 && t.kind === 'remind') ?? [];
        return done(true, ['Dzień dobry.', ...parts, w.ok ? w.reply : '', inside, pending.length ? `Przypomnienia na dziś: ${list(pending.map((t) => t.text || 'bez treści'))}.` : ''].filter(Boolean).join(' '));
      }
    }
  }

  // --- elektrozawór wody ---

  private async valve(
    intent: Extract<Intent, { kind: 'valve' }>,
    all: Device[],
    done: (ok: boolean, reply: string, devices?: Device[]) => VoiceReply,
    ambiguous: (ds: Device[]) => VoiceReply,
  ): Promise<VoiceReply> {
    const valves = all.filter((d) => d.category === 'valve');
    if (!valves.length) return done(false, 'Nie ma elektrozaworu wody.');
    let pick = valves;
    if (intent.target.length) {
      const { best } = this.resolve(valves, intent.target, []);
      if (best.length) pick = best;
    }
    const isOpen = (d: Device) => isOn(d);
    const status = (d: Device) => {
      const parts = [`${d.friendly_name}: ${isOpen(d) ? 'otwarty' : 'zamknięty'}`];
      if (isOpen(d) && typeof d.flow === 'number') parts.push(`przepływ ${litersPerMin(d.flow)}`);
      const st = d.current_device_status ?? '';
      if (st.includes('water_leakage')) parts.push('uwaga, wykrył wyciek');
      if (st.includes('water_shortage')) parts.push('brak wody na wejściu');
      return parts.join(', ');
    };
    if (intent.op === 'status') return done(true, pick.map(status).join('. ') + '.', pick);
    if (intent.op === 'usage') {
      return done(
        true,
        pick
          .map((d) => {
            const today = typeof d.daily_irrigation_volume === 'number' ? `dziś ${liters(d.daily_irrigation_volume)}` : 'brak danych o dzisiejszym zużyciu';
            const last = typeof d.real_time_irrigation_volume === 'number' ? `, ostatnio ${liters(d.real_time_irrigation_volume)}` : '';
            return `${d.friendly_name}: ${today}${last}`;
          })
          .join('. ') + '.',
        pick,
      );
    }
    if (pick.length > 1) {
      const want = intent.op === 'open';
      const need = pick.filter((d) => isOpen(d) !== want);
      if (need.length === 1) pick = need;
      else if (!need.length) return done(true, `${list(pick.map((d) => d.friendly_name))} już ${want ? 'są otwarte' : 'są zamknięte'}.`, pick);
      else return ambiguous(pick);
    }
    const d = pick[0];
    const cmd: Record<string, unknown> = intent.op === 'open' ? { state: 'ON', ...(intent.seconds ? { on_time: Math.min(86400, intent.seconds) } : {}) } : { state: 'OFF' };
    const r = await this.send(d, cmd);
    if (!r.success) return done(false, `${d.friendly_name}: ${r.message}`, [d]);
    return done(true, intent.op === 'open' ? `Otwieram ${d.friendly_name}${intent.seconds ? ` na ${formatDuration(intent.seconds)}` : ''}.` : `Zamykam ${d.friendly_name}.`, [d]);
  }

  // --- telewizor ---

  private async tv(
    intent: Extract<Intent, { kind: 'tv_app' | 'tv_input' | 'tv_channel' | 'tv_media' | 'tv_query' }>,
    all: Device[],
    done: (ok: boolean, reply: string, devices?: Device[]) => VoiceReply,
    ambiguous: (ds: Device[]) => VoiceReply,
  ): Promise<VoiceReply> {
    const tvs = all.filter((d) => d.category === 'tv');
    if (!tvs.length) return done(false, 'Nie ma telewizorów.');
    let target = intent.target;

    // Aplikacja: po znanej nazwie albo po słowach („otwórz aplikację Kodi”)
    let appFor: ((d: Device) => { id: string; title: string } | null) | null = null;
    if (intent.kind === 'tv_app') {
      const known = TV_APPS.find((a) => a.key === intent.app);
      if (known) {
        appFor = (d) => {
          // „YouTube” zamiast „YouTube Kids”: z pasujących najkrótsza nazwa
          const listed = (d.tv_apps ?? [])
            .filter((a) => known.re.test(norm(a.title).replace(/[^a-z]/g, '')) || a.id.toLowerCase().includes(known.key))
            .sort((x, y) => x.title.length - y.title.length)[0];
          if (listed) return { id: listed.id, title: listed.title };
          // telewizor podał listę aplikacji, a tej na niej nie ma — nie jest zainstalowana
          if ((d.tv_apps ?? []).length) return null;
          const fallback = d.tv_brand === 'lg' ? LG_APP_IDS[known.key] : d.tv_brand === 'androidtv' ? ATV_APP_IDS[known.key] : undefined;
          // telewizor już raz jej nie otworzył — nie jest zainstalowana
          if (fallback && d.tv_apps_missing?.includes(fallback)) return null;
          return fallback ? { id: fallback, title: known.title } : null;
        };
        if (!tvs.some((d) => appFor!(d))) return done(false, `Żaden telewizor nie ma aplikacji ${known.title}.`);
      } else {
        const words = target;
        const titleHit = (d: Device) => (d.tv_apps ?? []).find((a) => tokens(a.title).some((n) => words.some((w) => wordMatch(w, n))));
        appFor = (d) => {
          const a = titleHit(d);
          return a ? { id: a.id, title: a.title } : null;
        };
        const used = new Set(tvs.flatMap((d) => (d.tv_apps ?? []).flatMap((a) => tokens(a.title))));
        target = target.filter((w) => ![...used].some((n) => wordMatch(w, n)));
        if (!tvs.some((d) => appFor!(d))) return done(false, words.length ? `Nie znalazłem aplikacji „${words.join(' ')}”.` : 'Którą aplikację otworzyć?');
      }
    }

    // Telewizor: z nazwy/pomieszczenia, potem ten, który ma aplikację, potem włączony
    let cands = tvs;
    if (target.length) {
      const { best } = this.resolve(tvs, target, ['tv']);
      if (best.length) cands = best;
    }
    if (appFor && cands.length > 1) {
      const withApp = cands.filter((d) => appFor!(d));
      if (withApp.length) cands = withApp;
    }
    if (cands.length > 1) {
      const on = cands.filter(isOn);
      if (on.length) cands = on;
    }
    if (intent.kind === 'tv_query') {
      const on = cands.filter(isOn);
      if (!on.length) return done(true, 'Żaden telewizor nie jest włączony.');
      return done(true, on.map((d) => `${d.friendly_name}: ${tvNow(d)}`).join('. ') + '.', on);
    }
    if (cands.length > 1) return ambiguous(cands);
    const d = cands[0];

    const send = async (cmd: Record<string, unknown>) => {
      const r = await this.send(d, cmd);
      if (!r.success) throw new Error(`${d.friendly_name}: ${r.message}`);
      return r;
    };
    switch (intent.kind) {
      case 'tv_app': {
        const app = appFor!(d);
        if (!app) return done(false, `${d.friendly_name} nie ma tej aplikacji.`, [d]);
        if (!isOn(d)) {
          await send({ state: 'ON' });
          // Telewizor potrzebuje chwili po włączeniu
          void new Promise((r) => setTimeout(r, this.deps.tvWakeMs ?? 6000))
            .then(() => this.send(d, { tv_app: app.id }))
            .then((r) => (r.success ? undefined : this.deps.audit(`${d.friendly_name}: ${app.title} — ${r.message}`)))
            .catch(() => undefined);
          return done(true, `Włączam ${d.friendly_name} i uruchamiam ${app.title}.`, [d]);
        }
        await send({ tv_app: app.id });
        return done(true, `${d.friendly_name}: uruchamiam ${app.title}.`, [d]);
      }
      case 'tv_input':
        if (!isOn(d)) return done(false, `${d.friendly_name} jest wyłączony.`, [d]);
        await send({ tv_input: intent.input });
        return done(true, `${d.friendly_name}: ${intent.input === 'TV' ? 'telewizja' : intent.input.replace('_', ' ')}.`, [d]);
      case 'tv_channel':
        if (!isOn(d)) return done(false, `${d.friendly_name} jest wyłączony.`, [d]);
        if (intent.step) {
          await send({ tv_channel_step: intent.step });
          return done(true, `${d.friendly_name}: ${intent.step > 0 ? 'następny' : 'poprzedni'} kanał.`, [d]);
        }
        if (intent.value === null) return done(false, 'Który kanał? Na przykład: kanał 5.');
        await send({ tv_channel: String(Math.round(intent.value)) });
        return done(true, `${d.friendly_name}: kanał ${Math.round(intent.value)}.`, [d]);
      case 'tv_media':
        if (!isOn(d)) return done(false, `${d.friendly_name} jest wyłączony.`, [d]);
        await send({ tv_media: intent.op });
        return done(true, `${d.friendly_name}: ${intent.op === 'pause' ? 'pauza' : 'odtwarzam'}.`, [d]);
    }
  }

  private async weather(intent: Extract<Intent, { kind: 'weather' }>, done: (ok: boolean, reply: string) => VoiceReply): Promise<VoiceReply> {
    if (!this.deps.forecast) return done(false, 'Prognoza pogody jest niedostępna.');
    let f: HomeForecast;
    try {
      f = await this.deps.forecast();
    } catch {
      return done(false, 'Nie udało się pobrać prognozy pogody. Spróbuj za chwilę.');
    }
    if (!f.days.length) return done(false, 'Brak prognozy pogody.');
    const today = new Date(`${f.days[0].date}T12:00:00Z`).getUTCDay();
    const r = (v: number | null) => (v == null ? '?' : String(Math.round(v)));
    const dayName = (i: number) => {
      if (i === 0) return 'Dziś';
      if (i === 1) return 'Jutro';
      if (i === 2) return 'Pojutrze';
      const wd = new Date(`${f.days[i].date}T12:00:00Z`).getUTCDay();
      return ['W niedzielę', 'W poniedziałek', 'We wtorek', 'W środę', 'W czwartek', 'W piątek', 'W sobotę'][wd];
    };
    const rainy = (d: DayForecast) => (d.precip ?? 0) >= 0.5 || (d.precipProb ?? 0) >= 50;
    const rainText = (d: DayForecast) => {
      if ((d.snow ?? 0) >= 0.5) return `śnieg${d.snow != null ? `, około ${r(d.snow)} cm` : ''}`;
      if (!rainy(d)) return (d.code ?? 0) >= 51 ? 'bez większych opadów' : 'bez opadów';
      const mm = d.precip != null && d.precip >= 0.5 ? `${String(Math.round(d.precip * 10) / 10).replace('.', ',')} mm` : 'niewielkie';
      return `opady ${mm}${d.precipProb != null ? `, szansa ${Math.round(d.precipProb)} procent` : ''}`;
    };
    const windText = (d: DayForecast) => (d.windMax != null ? `wiatr do ${r(d.windMax)} km/h${d.gustMax != null && d.gustMax >= 50 ? `, w porywach ${r(d.gustMax)}` : ''}` : '');
    const summary = (i: number) => {
      const d = f.days[i];
      const desc = weatherText(d.code);
      const strongWind = (d.gustMax ?? 0) >= 50 ? `, ${windText(d)}` : '';
      return `${dayName(i)} ${desc ? `${desc}, ` : ''}od ${r(d.tMin)} do ${r(d.tMax)} stopni, ${rainText(d)}${strongWind}.`;
    };
    const aspectText = (i: number) => {
      const d = f.days[i];
      switch (intent.aspect) {
        case 'rain':
          return rainy(d) ? `${dayName(i)} może padać: ${rainText(d)}.` : `${dayName(i)} nie zapowiadają opadów${d.precipProb != null ? ` (szansa ${Math.round(d.precipProb)} procent)` : ''}.`;
        case 'snow':
          return (d.snow ?? 0) >= 0.5 ? `${dayName(i)} zapowiadają śnieg, około ${r(d.snow)} cm.` : `${dayName(i)} śniegu nie zapowiadają.`;
        case 'wind':
          return `${dayName(i)} ${windText(d) || 'brak danych o wietrze'}.`;
        case 'temp':
          return `${dayName(i)} od ${r(d.tMin)} do ${r(d.tMax)} stopni.`;
        default:
          return summary(i);
      }
    };

    const day = intent.day;
    if (day === 'now') {
      const n = f.now;
      if (intent.aspect !== 'general' && intent.aspect !== 'temp') return done(true, aspectText(0));
      const now = [`Teraz ${n.temp != null ? DEG(n.temp) : 'brak odczytu'}`];
      if (n.feels != null && n.temp != null && Math.abs(n.feels - n.temp) >= 3) now.push(`odczuwalnie ${DEG(n.feels)}`);
      const desc = weatherText(n.code);
      if (desc) now.push(desc);
      if (intent.aspect === 'temp') return done(true, `${now.join(', ')}.`);
      return done(true, `${now.join(', ')}. ${summary(0)}`);
    }
    if (day === 'weekend') {
      const idx = f.days.map((d, i) => ({ i, wd: new Date(`${d.date}T12:00:00Z`).getUTCDay() })).filter((x) => x.wd === 6 || x.wd === 0).map((x) => x.i).slice(0, 2);
      if (!idx.length) return done(false, 'Prognoza nie sięga jeszcze weekendu.');
      return done(true, idx.map(aspectText).join(' '));
    }
    const offset = 'offset' in day ? day.offset : (day.weekday - today + 7) % 7;
    if (offset >= f.days.length) return done(false, `Prognoza sięga tylko ${f.days.length} dni.`);
    return done(true, aspectText(offset));
  }

  private async power(d: Device, on: boolean, done: (ok: boolean, reply: string, devices?: Device[]) => VoiceReply): Promise<VoiceReply> {
    const res = await this.send(d, { state: on ? 'ON' : 'OFF' });
    return done(res.success, res.success ? `${on ? 'Włączam' : 'Wyłączam'} ${d.friendly_name}.` : `${d.friendly_name}: ${res.message}`, [d]);
  }
}

