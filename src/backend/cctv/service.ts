import type { RecordMode } from '../../app/models/cctv-recording.models';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Db } from '../db';
import { CctvValidationError } from './errors';
import type { MotionSensitivity } from './motion-detect';
import { JpegSplitter } from './mjpeg';
import { OnvifError, OnvifPtz, detectPtz, targetFromRtsp } from './onvif';
import { PtzControl, type PtzTimings } from './ptz-control';
import { SonoffCamera, sanitizeSonoffPatch, type SonoffAction, type SonoffState } from './sonoff-camera';
import type { PtzState } from '../../app/models/cctv-ptz.models';
import { VENDOR_APIS, type VendorAction, type VendorApi, type VendorCamState } from '../../app/models/cctv-vendor.models';
import { normalizeMac } from './camera-finder';
import { createVendorCamera, sanitizeVendorPatch, type VendorCamera } from './vendor-camera';
import type { CameraSchedule, ScheduleState } from '../../app/models/cctv-schedule.models';
import { sanitizeSchedule, scheduleActive, scheduleLocation, scheduleState } from './schedule';

/**
 * Podgląd kamer RTSP na żywo. Nic nie jest nagrywane: ffmpeg czyta strumień z kamery, przerabia go
 * w pamięci na klatki JPEG i oddaje je przez stdout, a serwis rozsyła je oglądającym.
 * ffmpeg dostaje tylko wyjście na pipe — nie ma żadnego pliku wyjściowego.
 * Strumień działa tylko wtedy, gdy ktoś go ogląda.
 */

export const MAX_CAMERAS = 9;
export type Quality = 'sub' | 'main' | 'full';

export interface CameraConfig {
  id: string;
  name: string;
  /** Strumień główny (pełna rozdzielczość) — powiększony podgląd. */
  url: string;
  /** Strumień pomocniczy (niska rozdzielczość) — kafelek siatki. Pusty = główny, zmniejszony. */
  sub_url: string;
  enabled: boolean;
  /** Sterowanie obrotem przez ONVIF (dane logowania jak w RTSP). undefined = jeszcze nie sprawdzono. */
  ptz?: boolean;
  /** Port usługi ONVIF znaleziony przy wykrywaniu (domyślnie 80). */
  onvif_port?: number;
  /** Kamera obraca się w lewo, gdy każemy w prawo (Sonoff CAM-PT2) — odwracamy oś poziomą. */
  ptz_invert_pan?: boolean;
  /** Kamera jedzie w dół, gdy każemy w górę (obraz obrócony o 180°) — odwracamy oś pionową. */
  ptz_invert_tilt?: boolean;
  /** Najniżej w dół (stopnie, np. −32): niżej kamera zagląda we własną obudowę. Brak = pełny zakres. */
  ptz_tilt_min?: number;
  /**
   * Hasło panelu WWW kamery Sonoff (OpenEdge, np. CAM-PT2) — lokalne API: prawdziwa pozycja,
   * noktowizja, alarm, wbudowane śledzenie. Tajne: nigdy nie wychodzi do przeglądarki.
   */
  sonoff_password?: string;
  /** Tylko w odpowiedzi do przeglądarki: czy hasło API Sonoff jest zapisane. */
  sonoff_api?: boolean;
  /** Adres MAC kamery (zapamiętany, gdy działa) — po nim panel znajduje kamerę pod nowym adresem IP. */
  mac?: string;
  /** false = nie szukaj kamery w sieci, gdy zniknie ze swojego adresu. Brak = szukaj. */
  find_moved?: boolean;
  /** Ustawienia i zdarzenia przez API producenta (Hikvision ISAPI, Hanwha SUNAPI); logowanie jak w RTSP. */
  vendor_api?: VendorApi;
  /** Alarm, gdy kamera sama wykryje osobę (zdarzenia ONVIF, np. PeopleDetect w Sonoff). */
  person_alarm?: boolean;
  /** Dawne godziny czuwania (HH:MM) — przy zapisie zamieniane na alarm_schedule. */
  person_alarm_from?: string;
  person_alarm_to?: string;
  /** Kiedy kamera czuwa (wykrycia i alarm). Brak = całą dobę. */
  alarm_schedule?: CameraSchedule;
  /** Kiedy kamera nagrywa na serwer. Brak = całą dobę. */
  record_schedule?: CameraSchedule;
  /**
   * Kiedy kamera w ogóle działa. Poza tym czasem zostaje w sieci, ale panel nie pokazuje obrazu,
   * nie nagrywa, nie wykrywa i nie śledzi. Brak = całą dobę.
   */
  active_schedule?: CameraSchedule;
  /** Śledzenie ruchu: panel wykrywa ruch w obrazie i obraca kamerę w jego stronę (człowiek, pies…). */
  track_motion?: boolean;
  track_sensitivity?: MotionSensitivity;
  /** Po tylu sekundach bez ruchu kamera wraca (0 = zostaje tam, gdzie skończyła). */
  track_return_sec?: number;
  /** Dokąd wraca: 'home' albo id zapisanej pozycji. */
  track_return_to?: string;
  /** Gdy jedzie trasa: po tylu sekundach bez ruchu trasa rusza dalej (brak = 30 s). */
  track_tour_resume_sec?: number;
  /** Tryb śledzenia przy kamerze z wbudowanym śledzeniem: 'camera' (domyślnie) albo 'panel'. */
  track_mode?: 'camera' | 'panel';
  /** Nagrywanie na dysk serwera: off, ciągłe albo tylko wokół zdarzeń. */
  record?: RecordMode;
  /** Który strumień nagrywać: główny (domyślnie) albo pomocniczy (mniej miejsca). */
  record_quality?: Quality;
}

/** Kamera bez haseł w adresach — tak wychodzi do przeglądarki. Plus stan harmonogramów teraz. */
export type PublicCamera = CameraConfig & { alarm_state?: ScheduleState; record_state?: ScheduleState; active_state?: ScheduleState };

/** Harmonogram czuwania: nowy albo dawne godziny od–do. */
export function alarmSchedule(c: CameraConfig): CameraSchedule | undefined {
  return c.alarm_schedule ?? (c.person_alarm_from && c.person_alarm_to ? { kind: 'hours', from: c.person_alarm_from, to: c.person_alarm_to } : undefined);
}

export interface StreamStatus {
  state: 'idle' | 'starting' | 'live' | 'error';
  error: string | null;
  viewers: number;
  fps: number;
}

export { CctvValidationError };

/**
 * fps to górny limit: wolniejsza kamera idzie ze swoją prędkością (klatki nigdy nie są dublowane).
 * Wartości są dzielnikami 30 — przy 30 kl/s z kamery odstępy między klatkami są równe.
 */
const QUALITY: Record<Quality, { fps: number; width: number; q: number }> = {
  sub: { fps: 15, width: 640, q: 8 },
  main: { fps: 30, width: 1920, q: 6 },
  // Pełna jakość dla pojedynczych zdjęć (Telegram/alarm): natywna rozdzielczość kamery
  // (min(10000,iw) = iw) i mała kompresja JPEG. Nie dla podglądu na żywo — zbyt duże klatki.
  full: { fps: 30, width: 10000, q: 3 },
};

/** Ile procesów ffmpeg może działać naraz (9 kafelków + powiększenia z kilku ekranów). */
const MAX_STREAMS = 14;
/** Po odejściu ostatniego widza strumień trwa jeszcze chwilę (np. przełączenie kafelek ↔ powiększenie). */
const IDLE_STOP_MS = 8000;
/** Kamera nie dała klatki tak długo = zawieszony ffmpeg, restartujemy. */
const STALL_MS = 20_000;

/** Ruch kamery zatrzymuje się sam, jeśli panel nie potwierdzi go w tym czasie (zgubione „puść przycisk”). */
const PTZ_WATCHDOG_MS = 2500;

const PASSWORD_RE = /^(rtsps?:\/\/[^:/@\s]*:)([^@\s]*)(@)/i;
const MASK = '••••••';

/** Ukrywa hasło w adresie RTSP (rtsp://user:hasło@host → rtsp://user:••••••@host). */
export function maskUrl(url: string): string {
  return url.replace(PASSWORD_RE, (_m, a: string, _p: string, c: string) => `${a}${MASK}${c}`);
}

/**
 * Adres z formularza: jeśli zawiera zamaskowane hasło i poza nim nie różni się od zapisanego,
 * zostaje zapisane hasło (przeglądarka nigdy go nie widzi).
 */
export function resolveUrl(input: string, stored: string | undefined): string {
  if (!input.includes(MASK)) return input;
  if (stored && maskUrl(stored) === input) return stored;
  throw new CctvValidationError('Adres zmienił się — wpisz ponownie hasło do kamery.');
}

function validateUrl(url: string, field: string, required: boolean): string {
  const v = url.trim();
  if (!v) {
    if (required) throw new CctvValidationError(`${field}: podaj adres RTSP kamery.`);
    return '';
  }
  if (!/^rtsps?:\/\/[^\s/]+/i.test(v)) throw new CctvValidationError(`${field}: adres musi zaczynać się od rtsp:// lub rtsps://.`);
  if (v.length > 500) throw new CctvValidationError(`${field}: adres jest za długi.`);
  return v;
}

/**
 * Ostrzeżenia dekodera, po których obraz idzie dalej (ffmpeg pisze je na poziomie „error”).
 * Np. kamera z błędnym taktowaniem w nagłówku H.264 zgłasza „time_scale/num_units_in_tick invalid”
 * przy każdej klatce kluczowej — nie mogą przykrywać prawdziwej przyczyny zatrzymania strumienia.
 */
const HARMLESS_FFMPEG = [
  /time_scale\/num_units_in_tick/i,
  /non-existing pps/i,
  /decode_slice_header error/i,
  /no frame!/i,
  /concealing \d+/i,
  /error while decoding mb/i,
  /co located pocs unavailable/i,
  /sei type \d+/i,
  /last message repeated/i,
  /rtp: missed \d+ packets/i,
  /max delay reached/i,
  /could not find ref with poc/i,
  /reference \d+ >= \d+/i,
  /cabac decode of qscale diff failed/i,
  /left block unavailable/i,
];

/** Znacznik: ffmpeg zatrzymany przez panel, bo od kamery nie przychodziły klatki. */
export const STALL_REASON = '__stall__';

/** Usuwa z wyjścia ffmpeg ostrzeżenia dekodera, które nie przerywają strumienia. */
export function meaningfulFfmpegLines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !HARMLESS_FFMPEG.some((re) => re.test(l)));
}

/** Zamienia komunikat ffmpeg na zrozumiały opis problemu. */
export function explainFfmpegError(raw: string): string {
  const stalled = raw.startsWith(STALL_REASON);
  const lines = meaningfulFfmpegLines(stalled ? raw.slice(STALL_REASON.length) : raw);
  const text = lines.join('\n');
  const t = text.toLowerCase();
  if (t.includes('enoent')) return 'Na serwerze nie ma programu ffmpeg (apt install ffmpeg).';
  if (t.includes('401') || t.includes('unauthorized')) return 'Kamera odrzuciła login lub hasło.';
  if (t.includes('404') || t.includes('not found')) return 'Kamera nie ma strumienia pod tą ścieżką.';
  if (t.includes('connection refused')) return 'Kamera odmówiła połączenia (zły port RTSP?).';
  if (t.includes('timed out') || t.includes('timeout')) return 'Kamera nie odpowiada (zły adres albo jest wyłączona).';
  if (t.includes('no route to host') || t.includes('network is unreachable')) return 'Brak trasy do kamery w sieci.';
  if (stalled) return `Kamera przestała przysyłać obraz (brak klatek przez ${STALL_MS / 1000} s) — ponawiam połączenie.`;
  const line = lines.pop() ?? '';
  return line ? `Błąd strumienia: ${line.slice(0, 200)}` : 'Kamera zakończyła strumień — ponawiam połączenie.';
}

export function ffmpegArgs(url: string, quality: Quality, frames?: number): string[] {
  const { fps, width, q } = QUALITY[quality];
  // Filtr fps dorabiałby brakujące klatki (25 kl/s → 30 kl/s); select tylko pomija nadmiarowe.
  // Próg 0,9 odstępu: drobne wahania znaczników czasu z RTSP nie gubią klatek.
  const minGap = (0.9 / fps).toFixed(4);
  return [
    '-hide_banner',
    '-loglevel', 'error',
    '-nostdin',
    ...(url.toLowerCase().startsWith('rtsp://') ? ['-rtsp_transport', 'tcp'] : []),
    '-timeout', '10000000',
    '-i', url,
    '-an', '-sn', '-dn',
    // isnan(t): kamera bez znaczników czasu — przepuszczamy każdą klatkę zamiast żadnej
    '-vf', `select='isnan(prev_selected_t)+isnan(t)+gte(t-prev_selected_t,${minGap})',scale='min(${width},iw)':-2`,
    '-fps_mode', 'passthrough',
    '-c:v', 'mjpeg',
    '-q:v', String(q),
    ...(frames ? ['-frames:v', String(frames)] : []),
    '-f', 'image2pipe',
    'pipe:1',
  ];
}

export type SpawnFfmpeg = (args: string[]) => ChildProcess;
export type FrameListener = (frame: Buffer) => void;

export interface CctvOptions {
  /** Wykrywanie obrotu ONVIF (testy). */
  detectPtz?: typeof detectPtz;
  ptzTimings?: Partial<PtzTimings>;
  ffmpegPath?: string;
  /** Podmiana procesu (testy). */
  spawn?: SpawnFfmpeg;
  /** Klient lokalnego API Sonoff (testy). */
  sonoff?: (host: string, password: string) => SonoffCamera;
  /** Klient API Hikvision/Hanwha (testy). */
  vendor?: (vendor: VendorApi, host: string, user: string, pass: string) => VendorCamera;
}

/** Jeden działający strumień (kamera + jakość) dzielony między wszystkich oglądających. */
class LiveStream {
  readonly listeners = new Set<FrameListener>();
  state: StreamStatus['state'] = 'idle';
  error: string | null = null;
  lastFrame: Buffer | null = null;
  private proc: ChildProcess | null = null;
  private stderr = '';
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;
  private stallTimer: ReturnType<typeof setInterval> | null = null;
  private retryDelay = 2000;
  private lastFrameAt = 0;
  private stalled = false;
  private frameTimes: number[] = [];

  constructor(
    private readonly url: string,
    private readonly quality: Quality,
    private readonly spawnFfmpeg: SpawnFfmpeg,
    private readonly onIdle: () => void,
  ) {}

  get fps(): number {
    const now = Date.now();
    this.frameTimes = this.frameTimes.filter((t) => now - t < 5000);
    if (!this.frameTimes.length) return 0;
    // Świeży strumień: dzielimy przez czas, od kiedy są klatki (min. 1 s), a nie zawsze przez 5 s
    const span = Math.min(5, Math.max(1, (now - this.frameTimes[0]) / 1000));
    return Math.round((this.frameTimes.length / span) * 10) / 10;
  }

  add(fn: FrameListener): void {
    this.listeners.add(fn);
    if (this.stopTimer) clearTimeout(this.stopTimer);
    this.stopTimer = null;
    if (this.lastFrame) fn(this.lastFrame);
    if (!this.proc && !this.retryTimer) this.start();
  }

  remove(fn: FrameListener): void {
    this.listeners.delete(fn);
    if (this.listeners.size === 0 && !this.stopTimer) {
      this.stopTimer = setTimeout(() => {
        this.stopTimer = null;
        if (this.listeners.size === 0) {
          this.stop();
          this.onIdle();
        }
      }, IDLE_STOP_MS);
    }
  }

  private start(): void {
    this.state = this.error ? 'error' : 'starting';
    this.stderr = '';
    const splitter = new JpegSplitter();
    let proc: ChildProcess;
    try {
      proc = this.spawnFfmpeg(ffmpegArgs(this.url, this.quality));
    } catch (err) {
      this.fail(String(err));
      return;
    }
    this.proc = proc;
    this.lastFrameAt = Date.now();
    proc.stdout?.on('data', (chunk: Buffer) => {
      for (const frame of splitter.push(chunk)) this.emit(frame);
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-2000);
    });
    proc.on('error', (err) => {
      if (this.proc === proc) this.fail(String(err));
    });
    proc.on('exit', (code) => {
      if (this.proc !== proc) return;
      this.proc = null;
      const reason = this.stalled ? STALL_REASON + this.stderr : this.stderr;
      // Pełne wyjście ffmpeg do dziennika serwera (journalctl -u simplehome), bez hasła kamery
      const tail = this.stderr.trim().split('\n').slice(-8).join(' | ').split(this.url).join(maskUrl(this.url));
      console.warn(`[CCTV] ${maskUrl(this.url)} (${this.quality}): ffmpeg zakończony (kod ${code ?? 'sygnał'}${this.stalled ? ', brak klatek' : ''})${tail ? `: ${tail}` : ''}`);
      this.fail(reason);
    });
    this.stalled = false;
    this.stallTimer = setInterval(() => {
      if (Date.now() - this.lastFrameAt > STALL_MS) {
        this.stalled = true;
        proc.kill('SIGKILL');
      }
    }, 5000);
  }

  private emit(frame: Buffer): void {
    this.lastFrame = frame;
    this.lastFrameAt = Date.now();
    this.frameTimes.push(this.lastFrameAt);
    // Okno czasowe, nie liczba klatek (dawny limit 100 klatek zaniżał 30 kl/s do 20)
    while (this.frameTimes.length && this.lastFrameAt - this.frameTimes[0] >= 5000) this.frameTimes.shift();
    this.state = 'live';
    this.error = null;
    this.retryDelay = 2000;
    for (const fn of this.listeners) fn(frame);
  }

  private fail(reason: string): void {
    this.clearProc();
    if (this.retryTimer) return;
    this.state = 'error';
    this.error = explainFfmpegError(reason);
    this.lastFrame = null;
    if (this.listeners.size === 0) return;
    // Ponawiamy z rosnącą przerwą (kamera po restarcie, chwilowy brak sieci)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.listeners.size > 0) this.start();
    }, this.retryDelay);
    this.retryDelay = Math.min(30_000, this.retryDelay * 2);
  }

  private clearProc(): void {
    if (this.stallTimer) clearInterval(this.stallTimer);
    this.stallTimer = null;
    const p = this.proc;
    this.proc = null;
    if (p && p.exitCode === null) p.kill('SIGKILL');
  }

  stop(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.stopTimer) clearTimeout(this.stopTimer);
    this.retryTimer = null;
    this.stopTimer = null;
    this.clearProc();
    this.state = 'idle';
    this.lastFrame = null;
  }

  status(): StreamStatus {
    return { state: this.state, error: this.error, viewers: this.listeners.size, fps: this.fps };
  }

  /** Ostatnia klatka, jeśli przyszła przed chwilą (do zrzutu w chwili wykrycia ruchu). */
  freshFrame(maxAgeMs: number): Buffer | null {
    return this.lastFrame && Date.now() - this.lastFrameAt <= maxAgeMs ? this.lastFrame : null;
  }
}

/** Tryby noktowizji Sonoff: 0 inteligentna, 1 podczerwień, 2 białe światło, 3 wyłączona. */
const NIGHT_INFRARED = 1;
const NIGHT_WHITE_LIGHT = 2;
/** Tryb noktowizji sprzed włączenia białego światła (id kamery → tryb). */
const LIGHT_PREV_KEY = 'cctv_sonoff_light_prev';

export class CctvService {
  private readonly streams = new Map<string, LiveStream>();
  private readonly spawnFfmpeg: SpawnFfmpeg;
  private readonly ptzClients = new Map<string, { key: string; client: OnvifPtz }>();
  private readonly detecting = new Map<string, Promise<{ ptz: boolean; message: string }>>();
  /** Wykrywanie ONVIF (podmienialne w testach). */
  private readonly detectFn: typeof detectPtz;
  /** Pozycje, trasy i ruch kamer obrotowych. */
  readonly ptz: PtzControl;
  private readonly motionHooks: ((id: string, kind: 'go' | 'move' | 'stop') => void)[] = [];

  /** Powiadamia o każdym poleceniu obrotu wysłanym do kamery (panel, śledzenie, trasy, automatyzacje). */
  onPtzMotion(fn: (id: string, kind: 'go' | 'move' | 'stop') => void): void {
    this.motionHooks.push(fn);
  }

  constructor(
    private readonly db: Db,
    options: CctvOptions = {},
  ) {
    const path = options.ffmpegPath || 'ffmpeg';
    // stdin zamknięte, wyjście tylko na pipe; ffmpeg nie dostaje ścieżki do żadnego pliku
    this.spawnFfmpeg = options.spawn ?? ((args) => spawn(path, args, { stdio: ['ignore', 'pipe', 'pipe'] }));
    this.detectFn = options.detectPtz ?? detectPtz;
    this.ptz = new PtzControl(db, (id, fn) => this.ptzCall(id, fn), (id) => this.find(id)?.name ?? null, options.ptzTimings);
    this.sonoffFactory = options.sonoff ?? ((host, pass) => new SonoffCamera(host, pass));
    this.vendorFactory = options.vendor ?? ((vendor, host, user, pass) => createVendorCamera(vendor, host, user, pass));
    // Kamera z API Sonoff podaje prawdziwą pozycję — panel nie musi jej zgadywać
    this.ptz.positionSource = async (id) => {
      const cam = this.find(id);
      if (!cam?.sonoff_password) return null;
      const p = await this.sonoffClient(cam).position();
      return { pan: Math.round((cam.ptz_invert_pan ? -p.x : p.x) * 100) / 100, tilt: Math.round((cam.ptz_invert_tilt ? -p.y : p.y) * 100) / 100 };
    };
  }

  // --- lokalne API Sonoff ---

  private readonly sonoffFactory: (host: string, password: string) => SonoffCamera;
  private readonly sonoffClients = new Map<string, { key: string; client: SonoffCamera }>();

  private sonoffClient(cam: CameraConfig): SonoffCamera {
    if (!cam.sonoff_password) throw new CctvValidationError('Podaj hasło panelu kamery Sonoff w ustawieniach kamery.');
    const host = targetFromRtsp(cam.url)?.host;
    if (!host) throw new CctvValidationError('Z adresu RTSP nie da się odczytać adresu kamery.');
    const key = `${host}|${cam.sonoff_password}`;
    const cached = this.sonoffClients.get(cam.id);
    if (cached?.key === key) return cached.client;
    const client = this.sonoffFactory(host, cam.sonoff_password);
    this.sonoffClients.set(cam.id, { key, client });
    return client;
  }

  private sonoffCam(id: string): CameraConfig {
    const cam = this.find(id);
    if (!cam) throw new CctvValidationError('Nie ma takiej kamery.');
    return cam;
  }

  async sonoffState(id: string): Promise<SonoffState> {
    return this.wrapSonoff(() => this.sonoffClient(this.sonoffCam(id)).state());
  }

  /** Zmiana ustawień kamery; włączenie jej śledzenia wyłącza śledzenie panelu (i odwrotnie). */
  async sonoffSet(id: string, section: string, body: Record<string, unknown>): Promise<SonoffState> {
    const cam = this.sonoffCam(id);
    const patch = sanitizeSonoffPatch(section, body);
    // Obrót obrazu o 180° odwraca obie osie względem silnika — panel odwraca sterowanie razem z nim
    const flipBefore =
      patch.section === 'screen' && patch.screenFlip !== undefined
        ? await this.wrapSonoff(() => this.sonoffClient(cam).call<{ screenFlip?: boolean }>('Screen.GetConfig')).then((c) => c.screenFlip === true)
        : null;
    await this.wrapSonoff(() => this.sonoffClient(cam).apply(patch));
    if (patch.section === 'screen' && flipBefore !== null && patch.screenFlip !== flipBefore) {
      this.update(id, { ptz_invert_pan: !cam.ptz_invert_pan, ptz_invert_tilt: !cam.ptz_invert_tilt });
    }
    // Śledzenie w kamerze włączone z okna ustawień: to samo co tryb „kamera” w karcie śledzenia
    if (patch.section === 'tracking' && patch.smartTrace) this.update(id, { track_motion: false, track_mode: 'camera' });
    return this.sonoffState(id);
  }

  async sonoffAction(id: string, action: SonoffAction): Promise<void> {
    const cam = this.sonoffCam(id);
    await this.wrapSonoff(() => this.sonoffClient(cam).action(action));
    if (action === 'calibrate' || action === 'reboot') this.ptz.reset(id); // pozycja do odczytania od nowa
  }

  /** Stan wbudowanego śledzenia kamery (null = kamera bez API albo nie odpowiada). */
  async sonoffSmartTrace(id: string): Promise<boolean | null> {
    const cam = this.find(id);
    if (!cam?.sonoff_password) return null;
    try {
      const r = await this.sonoffClient(cam).call<{ smartTraceEnable?: number }>('Ptz.GetConfig');
      return r.smartTraceEnable === 1;
    } catch {
      return null;
    }
  }

  async sonoffSetSmartTrace(id: string, on: boolean): Promise<void> {
    const cam = this.sonoffCam(id);
    await this.wrapSonoff(() => this.sonoffClient(cam).setSmartTrace(on));
  }

  /**
   * Białe światło kamery Sonoff. API nie ma zwykłego włącznika — jest tryb noktowizji „białe światło”
   * (kamera świeci, gdy jest ciemno, obraz w kolorze). Wyłączenie wraca do trybu sprzed włączenia.
   * null = kamera bez API albo nie odpowiada.
   */
  async sonoffLight(id: string): Promise<boolean | null> {
    const cam = this.find(id);
    if (!cam?.sonoff_password) return null;
    try {
      const r = await this.sonoffClient(cam).call<{ nightVision?: number }>('NightVision.GetConfig');
      return r.nightVision === NIGHT_WHITE_LIGHT;
    } catch {
      return null;
    }
  }

  async sonoffSetLight(id: string, on: boolean): Promise<void> {
    const cam = this.sonoffCam(id);
    const client = this.sonoffClient(cam);
    const cur = await this.wrapSonoff(() => client.call<{ nightVision?: number }>('NightVision.GetConfig'));
    const prev = this.db.getSetting<Record<string, number>>(LIGHT_PREV_KEY, {});
    if (on) {
      if (cur.nightVision === NIGHT_WHITE_LIGHT) return;
      if (typeof cur.nightVision === 'number') this.db.setSetting(LIGHT_PREV_KEY, { ...prev, [id]: cur.nightVision });
      await this.wrapSonoff(() => client.call('NightVision.SetConfig', { nightVision: NIGHT_WHITE_LIGHT }));
    } else {
      if (cur.nightVision !== NIGHT_WHITE_LIGHT) return;
      const back = prev[id];
      await this.wrapSonoff(() => client.call('NightVision.SetConfig', { nightVision: typeof back === 'number' && back !== NIGHT_WHITE_LIGHT ? back : NIGHT_INFRARED }));
    }
  }

  /** Śledzenie panelu włączone: wbudowane śledzenie kamery musi być wyłączone, inaczej się przepychają. */
  async sonoffDisableSmartTrace(id: string): Promise<void> {
    const cam = this.find(id);
    if (!cam?.sonoff_password) return;
    await this.sonoffClient(cam).setSmartTrace(false);
  }

  /**
   * Dźwięk w obie strony z kamerą Sonoff: sygnalizacja WebRTC przez lokalne API (Webrtc.SetConfig,
   * LiveStream.SetConfig). Sam dźwięk płynie wprost między przeglądarką a kamerą (sieć domowa).
   */
  async sonoffTalk(id: string, body: Record<string, unknown>): Promise<unknown> {
    const cam = this.sonoffCam(id);
    const sessionId = String(body['sessionId'] ?? '');
    if (!/^local_[A-Za-z0-9]{4,40}$/.test(sessionId)) throw new CctvValidationError('Zły identyfikator sesji dźwięku.');
    const kind = String(body['kind'] ?? '');
    const data = (body['data'] ?? {}) as Record<string, unknown>;
    let method: string;
    let params: Record<string, unknown>;
    if (kind === 'sdp') {
      const sdp = String(data['sdp'] ?? '');
      if (data['type'] !== 'offer' || !sdp.startsWith('v=0') || sdp.length > 20_000) throw new CctvValidationError('Zła oferta WebRTC.');
      method = 'Webrtc.SetConfig';
      params = { sessionId, msgType: 'sdp', data: { type: 'offer', sdp } };
    } else if (kind === 'ice') {
      const candidate = String(data['candidate'] ?? '');
      if (!candidate || candidate.length > 500) throw new CctvValidationError('Zły kandydat ICE.');
      method = 'Webrtc.SetConfig';
      params = { sessionId, msgType: 'ice', data: { candidate, sdpMid: String(data['sdpMid'] ?? '0'), sdpMLineIndex: Number(data['sdpMLineIndex'] ?? 0) } };
    } else if (kind === 'action') {
      const action = String(data['action'] ?? '');
      if (!['playMedia', 'pingRTC', 'mute', 'unmute'].includes(action)) throw new CctvValidationError('Nieznane polecenie dźwięku.');
      method = 'LiveStream.SetConfig';
      params = { sessionId, action };
    } else if (kind === 'status') {
      method = 'LiveStream.GetStatus';
      params = {};
    } else throw new CctvValidationError('Nieznane zapytanie dźwięku.');
    return this.wrapSonoff(() => this.sonoffClient(cam).call(method, params));
  }

  private async wrapSonoff<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof CctvValidationError) throw err;
      throw new CctvValidationError(err instanceof Error ? err.message : String(err));
    }
  }

  // --- API Hikvision / Hanwha ---

  private readonly vendorFactory: (vendor: VendorApi, host: string, user: string, pass: string) => VendorCamera;
  private readonly vendorClients = new Map<string, { key: string; client: VendorCamera }>();

  /** Klient API producenta (dane logowania z adresu RTSP); null = kamera bez API. */
  vendorClient(cam: CameraConfig): VendorCamera | null {
    if (!cam.vendor_api) return null;
    const t = targetFromRtsp(cam.url);
    if (!t) return null;
    const key = `${cam.vendor_api}|${t.host}|${t.user}|${t.pass}`;
    const cached = this.vendorClients.get(cam.id);
    if (cached?.key === key) return cached.client;
    const client = this.vendorFactory(cam.vendor_api, t.host, t.user, t.pass);
    this.vendorClients.set(cam.id, { key, client });
    return client;
  }

  private vendorCam(id: string): VendorCamera {
    const cam = this.find(id);
    if (!cam) throw new CctvValidationError('Nie ma takiej kamery.');
    const client = this.vendorClient(cam);
    if (!client) throw new CctvValidationError('Wybierz w ustawieniach kamery jej API (Hikvision albo Hanwha Wisenet).');
    return client;
  }

  /**
   * Alarm dźwiękowy kamery (akcja automatyzacji): Sonoff — odstraszanie (syrena/światło przy wykryciu
   * ruchu albo człowieka) włączone/wyłączone; Hanwha — wyjście alarmowe (przekaźnik syreny).
   */
  async cameraAlarm(id: string, on: boolean): Promise<string> {
    const cam = this.find(id);
    if (!cam) throw new CctvValidationError('Nie ma takiej kamery.');
    if (cam.sonoff_password) {
      await this.wrapSonoff(() => this.sonoffClient(cam).apply({ section: 'alarm', enableAlarm: on }));
      return `${cam.name}: odstraszanie ${on ? 'włączone' : 'wyłączone'}`;
    }
    const client = this.vendorClient(cam);
    if (client?.alarmOutput) {
      await this.wrapSonoff(() => client.alarmOutput!(on));
      return `${cam.name}: wyjście alarmowe ${on ? 'włączone' : 'wyłączone'}`;
    }
    throw new CctvValidationError(`${cam.name}: ta kamera nie ma alarmu dźwiękowego.`);
  }

  async vendorState(id: string): Promise<VendorCamState> {
    return this.wrapSonoff(() => this.vendorCam(id).state());
  }

  async vendorSet(id: string, section: string, body: Record<string, unknown>): Promise<VendorCamState> {
    const client = this.vendorCam(id);
    const patch = sanitizeVendorPatch(section, body);
    await this.wrapSonoff(() => client.apply(patch));
    return this.vendorState(id);
  }

  async vendorAction(id: string, action: VendorAction): Promise<void> {
    const client = this.vendorCam(id);
    await this.wrapSonoff(() => client.action(action));
  }

  // --- konfiguracja kamer ---

  private load(): CameraConfig[] {
    const list = this.db.getSetting<CameraConfig[]>('cctv_cameras', []);
    return Array.isArray(list) ? list : [];
  }

  private save(list: CameraConfig[]): void {
    this.db.setSetting('cctv_cameras', list);
  }

  cameras(): PublicCamera[] {
    const now = new Date();
    const loc = scheduleLocation(this.db);
    return this.load().map(({ sonoff_password, ...c }) => ({
      ...c,
      url: maskUrl(c.url),
      sub_url: maskUrl(c.sub_url),
      sonoff_api: Boolean(sonoff_password),
      alarm_state: scheduleState(alarmSchedule(c), now, loc),
      record_state: scheduleState(c.record_schedule, now, loc),
      active_state: scheduleState(c.active_schedule, now, loc),
    }));
  }

  /** Kamera działa teraz według harmonogramu działania. */
  isActive(c: CameraConfig, now = new Date()): boolean {
    return scheduleActive(c.active_schedule, now, scheduleLocation(this.db));
  }

  /** Dlaczego obraz kamery jest teraz niedostępny (wyłączona, harmonogram) — null = dostępny. */
  offReason(id: string, now = new Date()): string | null {
    const cam = this.find(id);
    if (!cam) return 'Nie ma takiej kamery.';
    if (!cam.enabled) return 'Kamera jest wyłączona.';
    if (!cam.active_schedule) return null;
    const st = scheduleState(cam.active_schedule, now, scheduleLocation(this.db));
    if (st.active) return null;
    if (!st.next) return 'Kamera wyłączona harmonogramem.';
    const d = new Date(st.next);
    const sameDay = d.toDateString() === now.toDateString();
    const hm = d.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
    const day = sameDay ? '' : `${d.toLocaleDateString('pl-PL', { weekday: 'short', day: 'numeric', month: 'numeric' })} `;
    return `Kamera wyłączona harmonogramem — włączy się ${day}o ${hm}.`;
  }

  /** Co 30 s: kamery poza harmonogramem działania tracą podgląd (oglądający dostają powód). */
  enforceSchedules(now = new Date()): void {
    const ids = new Set([...this.streams.keys()].map((k) => k.split(':')[0]));
    for (const id of ids) if (this.offReason(id, now)) this.stopCamera(id);
  }

  /** Konfiguracja z hasłami — tylko do użytku na serwerze (połączenia z kamerami), nigdy do przeglądarki. */
  configsWithSecrets(): CameraConfig[] {
    return this.load();
  }

  private find(id: string): CameraConfig | undefined {
    return this.load().find((c) => c.id === id);
  }

  private normalize(input: Partial<CameraConfig>, stored?: CameraConfig): CameraConfig {
    const name = String(input.name ?? stored?.name ?? '').trim();
    if (!name || name.length > 40) throw new CctvValidationError('Nazwa kamery: od 1 do 40 znaków.');
    const url = validateUrl(resolveUrl(String(input.url ?? stored?.url ?? ''), stored?.url), 'Strumień główny', true);
    const sub = validateUrl(resolveUrl(String(input.sub_url ?? stored?.sub_url ?? ''), stored?.sub_url), 'Strumień pomocniczy', false);
    // Nowy adres = być może inna kamera: obrót trzeba wykryć od nowa (chyba że użytkownik zaznaczył ręcznie)
    const sameUrl = stored?.url === url;
    const ptz = typeof input.ptz === 'boolean' ? input.ptz : sameUrl ? stored?.ptz : undefined;
    const onvif_port = sameUrl ? stored?.onvif_port : undefined;
    const person_alarm = typeof input.person_alarm === 'boolean' ? input.person_alarm : stored?.person_alarm;
    const hhmm = (v: unknown, fb: string | undefined) => {
      if (v === undefined) return fb ?? '';
      const t = String(v ?? '').trim();
      if (!t) return '';
      if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(t)) throw new CctvValidationError('Godziny czuwania w formacie GG:MM.');
      return t.padStart(5, '0');
    };
    const from = hhmm(input.person_alarm_from, stored?.person_alarm_from);
    const to = hhmm(input.person_alarm_to, stored?.person_alarm_to);
    if (Boolean(from) !== Boolean(to)) throw new CctvValidationError('Podaj obie godziny czuwania albo żadnej.');
    // MAC: brak pola = bez zmian, '' = zapomnij; nowy adres kamery nie kasuje MAC (to on ją znajduje)
    const macRaw = (input as { mac?: unknown }).mac;
    const mac = macRaw === undefined ? stored?.mac : macRaw === null || macRaw === '' ? undefined : normalizeMac(macRaw);
    if (macRaw && !mac) throw new CctvValidationError('Adres MAC w postaci aa:bb:cc:dd:ee:ff.');
    const findMoved = typeof input.find_moved === 'boolean' ? input.find_moved : stored?.find_moved;
    const tiltRaw = input.ptz_tilt_min !== undefined ? input.ptz_tilt_min : stored?.ptz_tilt_min;
    const tiltMin = tiltRaw === undefined || tiltRaw === null || String(tiltRaw) === '' ? undefined : Math.round(Number(tiltRaw));
    if (tiltMin !== undefined && (!Number.isFinite(tiltMin) || tiltMin < -90 || tiltMin > 0)) throw new CctvValidationError('Najniżej w dół: od −90 do 0 stopni.');
    // Hasło API Sonoff: brak pola = bez zmian, null/'' = usuń, tekst = nowe hasło
    const sonoffRaw = (input as { sonoff_password?: unknown }).sonoff_password;
    const sonoffPass = sonoffRaw === undefined ? stored?.sonoff_password : sonoffRaw === null || sonoffRaw === '' ? undefined : String(sonoffRaw);
    if (sonoffPass !== undefined && (sonoffPass.length < 8 || sonoffPass.length > 64)) throw new CctvValidationError('Hasło panelu Sonoff: od 8 do 64 znaków.');
    const invert = typeof input.ptz_invert_pan === 'boolean' ? input.ptz_invert_pan : stored?.ptz_invert_pan;
    const invertTilt = typeof input.ptz_invert_tilt === 'boolean' ? input.ptz_invert_tilt : stored?.ptz_invert_tilt;
    const track = typeof input.track_motion === 'boolean' ? input.track_motion : stored?.track_motion;
    const sens = input.track_sensitivity ?? stored?.track_sensitivity;
    if (sens !== undefined && !['low', 'medium', 'high'].includes(sens)) throw new CctvValidationError('Nieznana czułość śledzenia.');
    const retRaw = input.track_return_sec ?? stored?.track_return_sec;
    const ret = retRaw === undefined ? undefined : Math.round(Number(retRaw));
    if (ret !== undefined && (!Number.isFinite(ret) || ret < 0 || ret > 3600)) throw new CctvValidationError('Powrót po: od 0 do 3600 s.');
    const retTo = String(input.track_return_to ?? stored?.track_return_to ?? '').slice(0, 80);
    const tourRaw = input.track_tour_resume_sec ?? stored?.track_tour_resume_sec;
    const tourResume = tourRaw === undefined ? undefined : Math.round(Number(tourRaw));
    if (tourResume !== undefined && (!Number.isFinite(tourResume) || tourResume < 5 || tourResume > 3600)) throw new CctvValidationError('Powrót do trasy: od 5 do 3600 s.');
    const trackMode = input.track_mode ?? stored?.track_mode;
    const record = input.record ?? stored?.record;
    if (record !== undefined && !['off', 'continuous', 'events'].includes(record)) throw new CctvValidationError('Nieznany tryb nagrywania.');
    const recordQuality = input.record_quality ?? stored?.record_quality;
    if (recordQuality !== undefined && recordQuality !== 'main' && recordQuality !== 'sub') throw new CctvValidationError('Nieznana jakość nagrywania.');
    if (trackMode !== undefined && trackMode !== 'camera' && trackMode !== 'panel') throw new CctvValidationError('Nieznany tryb śledzenia.');
    // API producenta: brak pola = bez zmian, null/'' = bez API
    const vendorRaw = (input as { vendor_api?: unknown }).vendor_api;
    const vendor = vendorRaw === undefined ? stored?.vendor_api : vendorRaw === null || vendorRaw === '' ? undefined : (String(vendorRaw) as VendorApi);
    if (vendor !== undefined && !VENDOR_APIS.includes(vendor)) throw new CctvValidationError('Nieznane API kamery.');
    // Harmonogramy: brak pola = bez zmian, null = całą dobę; dawne godziny czuwania przechodzą do alarm_schedule
    const recSched = input.record_schedule !== undefined ? sanitizeSchedule(input.record_schedule) : stored?.record_schedule;
    const activeSched = input.active_schedule !== undefined ? sanitizeSchedule(input.active_schedule) : stored?.active_schedule;
    const alarmSched =
      input.alarm_schedule !== undefined
        ? sanitizeSchedule(input.alarm_schedule)
        : input.person_alarm_from !== undefined || input.person_alarm_to !== undefined || !stored?.alarm_schedule
          ? from && to
            ? { kind: 'hours' as const, from, to }
            : undefined
          : stored.alarm_schedule;
    return {
      id: stored?.id ?? randomUUID(),
      name,
      url,
      sub_url: sub,
      enabled: input.enabled ?? stored?.enabled ?? true,
      ...(ptz !== undefined ? { ptz } : {}),
      ...(onvif_port ? { onvif_port } : {}),
      ...(person_alarm !== undefined ? { person_alarm } : {}),
      ...(invert ? { ptz_invert_pan: true } : {}),
      ...(invertTilt ? { ptz_invert_tilt: true } : {}),
      ...(tiltMin !== undefined ? { ptz_tilt_min: tiltMin } : {}),
      ...(sonoffPass ? { sonoff_password: sonoffPass } : {}),
      ...(vendor ? { vendor_api: vendor } : {}),
      ...(alarmSched ? { alarm_schedule: alarmSched } : {}),
      ...(recSched ? { record_schedule: recSched } : {}),
      ...(activeSched ? { active_schedule: activeSched } : {}),
      ...(track !== undefined ? { track_motion: track } : {}),
      ...(sens ? { track_sensitivity: sens } : {}),
      ...(ret !== undefined ? { track_return_sec: ret } : {}),
      ...(tourResume !== undefined ? { track_tour_resume_sec: tourResume } : {}),
      ...(retTo ? { track_return_to: retTo } : {}),
      ...(trackMode ? { track_mode: trackMode } : {}),
      ...(mac ? { mac } : {}),
      ...(findMoved === false ? { find_moved: false } : {}),
      ...(record && record !== 'off' ? { record } : {}),
      ...(recordQuality === 'sub' ? { record_quality: recordQuality } : {}),
    };
  }

  add(input: Partial<CameraConfig>): PublicCamera {
    const list = this.load();
    if (list.length >= MAX_CAMERAS) throw new CctvValidationError(`Siatka 3×3 mieści ${MAX_CAMERAS} kamer.`);
    const cam = this.normalize(input);
    this.save([...list, cam]);
    if (cam.ptz !== false) void this.detect(cam.id).catch(() => undefined);
    return this.cameras().find((c) => c.id === cam.id)!;
  }

  update(id: string, input: Partial<CameraConfig>): PublicCamera {
    const list = this.load();
    const i = list.findIndex((c) => c.id === id);
    if (i < 0) throw new CctvValidationError('Nie ma takiej kamery.');
    const cam = this.normalize(input, list[i]);
    // Inny adres albo odwrócona oś: zapisana pozycja i zakres liczone były po staremu
    const moved =
      cam.url !== list[i].url ||
      Boolean(cam.ptz_invert_pan) !== Boolean(list[i].ptz_invert_pan) ||
      Boolean(cam.ptz_invert_tilt) !== Boolean(list[i].ptz_invert_tilt);
    // Nowa granica w dół: zakres kamery liczony od nowa (pozycja zostaje)
    if (!moved && cam.ptz_tilt_min !== list[i].ptz_tilt_min) this.ptz.forgetRange(id);
    // Odwrócona oś: zapisane pozycje dostają przeciwny znak, żeby dalej wskazywały te same miejsca
    const flipPan = Boolean(cam.ptz_invert_pan) !== Boolean(list[i].ptz_invert_pan);
    const flipTilt = Boolean(cam.ptz_invert_tilt) !== Boolean(list[i].ptz_invert_tilt);
    if (flipPan || flipTilt) this.ptz.mirror(id, flipPan, flipTilt);
    const prev = list[i];
    list[i] = cam;
    this.save(list);
    // Nowy adres: oglądający połączą się ponownie (inne zmiany, np. nagrywanie, nie przerywają podglądu)
    if (cam.url !== prev.url || cam.sub_url !== prev.sub_url || cam.enabled !== prev.enabled || moved) this.stopCamera(id);
    this.ptzClients.delete(id);
    if (moved) this.ptz.reset(id); // inna kamera pod tym wpisem: pozycja i zakres do ustalenia od nowa
    if (cam.ptz === undefined || (cam.ptz && !cam.onvif_port)) void this.detect(id).catch(() => undefined);
    return this.cameras().find((c) => c.id === id)!;
  }

  /** Zapamiętany MAC kamery (z tablicy ARP, gdy kamera działa). */
  setMac(id: string, mac: string): void {
    const list = this.load();
    const cam = list.find((c) => c.id === id);
    if (!cam || cam.mac === mac) return;
    cam.mac = mac;
    this.save(list);
  }

  /**
   * Ta sama kamera (ten sam MAC) pod nowym adresem IP: przepisuje adres w strumieniach, bez zmiany
   * loginu i hasła i bez kasowania tego, co panel wie o kamerze (obrót, pozycje, wykrycie ONVIF).
   */
  relocate(id: string, oldHost: string, newHost: string): CameraConfig | null {
    const list = this.load();
    const cam = list.find((c) => c.id === id);
    if (!cam) return null;
    const swap = (url: string) => replaceRtspHost(url, oldHost, newHost);
    cam.url = swap(cam.url);
    cam.sub_url = swap(cam.sub_url);
    this.save(list);
    this.stopCamera(id); // oglądający połączą się od nowa, już z nowym adresem
    this.ptzClients.delete(id);
    return cam;
  }

  remove(id: string): void {
    this.save(this.load().filter((c) => c.id !== id));
    this.stopCamera(id);
    this.ptzClients.delete(id);
    this.ptz.reset(id, true);
  }

  reorder(ids: string[]): PublicCamera[] {
    const list = this.load();
    const byId = new Map(list.map((c) => [c.id, c]));
    const ordered = ids.map((id) => byId.get(id)).filter((c): c is CameraConfig => Boolean(c));
    const rest = list.filter((c) => !ids.includes(c.id));
    this.save([...ordered, ...rest]);
    return this.cameras();
  }

  // --- strumienie ---

  private key(id: string, quality: Quality): string {
    return `${id}:${quality}`;
  }

  /** Zapisuje oglądającego; zwraca funkcję wypisania albo opis, dlaczego się nie da. */
  subscribe(id: string, quality: Quality, fn: FrameListener): { unsubscribe: () => void } | { error: string } {
    const cam = this.find(id);
    if (!cam) return { error: 'Nie ma takiej kamery.' };
    const off = this.offReason(id);
    if (off) return { error: off };
    const key = this.key(id, quality);
    let stream = this.streams.get(key);
    if (!stream) {
      if (this.streams.size >= MAX_STREAMS) return { error: 'Za dużo jednoczesnych podglądów na serwerze.' };
      const url = quality === 'sub' && cam.sub_url ? cam.sub_url : cam.url;
      const created: LiveStream = new LiveStream(url, quality, this.spawnFfmpeg, () => {
        if (this.streams.get(key) === created) this.streams.delete(key);
      });
      this.streams.set(key, created);
      stream = created;
    }
    const s = stream;
    s.add(fn);
    return { unsubscribe: () => s.remove(fn) };
  }

  status(): Record<string, Partial<Record<Quality, StreamStatus>>> {
    const out: Record<string, Partial<Record<Quality, StreamStatus>>> = {};
    for (const [key, s] of this.streams) {
      const [id, q] = key.split(':') as [string, Quality];
      (out[id] ??= {})[q] = s.status();
    }
    return out;
  }

  private stopCamera(id: string): void {
    for (const q of ['sub', 'main'] as Quality[]) {
      const s = this.streams.get(this.key(id, q));
      if (!s) continue;
      // Oglądający zostają; stream wystartuje ponownie z nowym adresem przy ich następnym połączeniu
      s.stop();
      this.streams.delete(this.key(id, q));
    }
  }

  /**
   * Klatka z kamery „teraz”: z działającego podglądu, jeśli ktoś go ogląda (natychmiast),
   * inaczej jednorazowe połączenie ze strumieniem głównym (zwykle 1–3 s, czeka na klatkę kluczową).
   * Klatka zostaje tylko w pamięci.
   */
  async snapshot(id: string): Promise<{ frame: Buffer; source: 'live' | 'grab' } | { error: string }> {
    const cam = this.find(id);
    if (!cam) return { error: 'Nie ma takiej kamery.' };
    const off = this.offReason(id);
    if (off) return { error: off };
    // Reużywamy świeżej klatki tylko ze strumienia głównego (1920 px) — nigdy z podglądu „sub”
    // (640 px), żeby zdjęcie nie było rozmyte. Gdy główny nie leci, pobieramy świeżą klatkę
    // w pełnej (natywnej) rozdzielczości kamery.
    const live = this.streams.get(this.key(id, 'main'))?.freshFrame(1500);
    if (live) return { frame: live, source: 'live' };
    const res = await this.grabOne(cam.url, 15_000, 'full');
    return 'frame' in res ? { frame: res.frame, source: 'grab' } : res;
  }

  /** Jedna klatka JPEG z adresu RTSP (ffmpeg pisze tylko na stdout). */
  private grabOne(url: string, timeoutMs = 15_000, quality: Quality = 'main'): Promise<{ frame: Buffer } | { error: string }> {
    return new Promise((resolve) => {
      const splitter = new JpegSplitter();
      let stderr = '';
      let done = false;
      let proc: ChildProcess;
      const finish = (r: { frame: Buffer } | { error: string }) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (proc.exitCode === null) proc.kill('SIGKILL');
        resolve(r);
      };
      try {
        proc = this.spawnFfmpeg(ffmpegArgs(url, quality, 1));
      } catch (err) {
        resolve({ error: explainFfmpegError(String(err)) });
        return;
      }
      const timer = setTimeout(() => finish({ error: explainFfmpegError(meaningfulFfmpegLines(stderr).length ? stderr : 'timeout') }), timeoutMs);
      proc.stdout?.on('data', (chunk: Buffer) => {
        const [frame] = splitter.push(chunk);
        if (frame) finish({ frame });
      });
      proc.stderr?.on('data', (c: Buffer) => (stderr = (stderr + c.toString()).slice(-2000)));
      proc.on('error', (err) => finish({ error: explainFfmpegError(String(err)) }));
      proc.on('exit', () => setTimeout(() => finish({ error: explainFfmpegError(stderr) }), 50));
    });
  }

  /** Pobiera jedną klatkę (sprawdzenie adresu w formularzu). Nic nie trafia na dysk. */
  async test(input: { id?: string; url: string }): Promise<{ success: boolean; message: string; image?: string; ptz?: boolean }> {
    let url: string;
    try {
      const stored = input.id ? this.find(input.id) : undefined;
      const candidates = [stored?.url, stored?.sub_url];
      const match = candidates.find((u) => u && maskUrl(u) === input.url);
      url = validateUrl(match ?? resolveUrl(input.url, undefined), 'Adres', true);
    } catch (err) {
      return { success: false, message: err instanceof Error ? err.message : String(err) };
    }
    const [res, ptz] = await Promise.all([this.grabOne(url), this.detectFn(url).catch(() => null)]);
    const ptzNote = ptz ? ` Kamera obsługuje obrót (ONVIF, port ${ptz.port}).` : '';
    return 'frame' in res
      ? { success: true, message: `Połączono — obraz z kamery poniżej.${ptzNote}`, image: res.frame.toString('base64'), ptz: Boolean(ptz) }
      : { success: false, message: res.error, ptz: Boolean(ptz) };
  }

  // --- obrót kamery (ONVIF PTZ) ---

  /** Sprawdza w tle kamery, dla których nie wiadomo jeszcze, czy się obracają. */
  detectPending(): void {
    for (const c of this.load()) if (c.ptz === undefined) void this.detect(c.id).catch((err) => console.warn('[CCTV] Wykrywanie PTZ:', err));
  }

  /** Wykrywa ONVIF PTZ i zapisuje wynik (port usługi). Zwraca, czy kamera się obraca. */
  detect(id: string): Promise<{ ptz: boolean; message: string }> {
    const running = this.detecting.get(id);
    if (running) return running;
    const job = this.runDetect(id).finally(() => this.detecting.delete(id));
    this.detecting.set(id, job);
    return job;
  }

  private async runDetect(id: string): Promise<{ ptz: boolean; message: string }> {
    const cam = this.find(id);
    if (!cam) return { ptz: false, message: 'Nie ma takiej kamery.' };
    let found: { port: number } | null;
    try {
      found = await this.detectFn(cam.url);
    } catch (err) {
      // Kamera nie odpowiada albo odrzuca login: nie zapisujemy wyniku — spróbujemy przy następnej okazji
      return { ptz: Boolean(cam.ptz), message: err instanceof Error ? err.message : String(err) };
    }
    // Zapis tylko, jeśli w międzyczasie nikt nie zmienił adresu kamery
    const list = this.load();
    const i = list.findIndex((c) => c.id === id && c.url === cam.url);
    if (i >= 0) {
      const next: CameraConfig = { ...list[i], ptz: Boolean(found) };
      if (found) next.onvif_port = found.port;
      else delete next.onvif_port;
      list[i] = next;
      this.save(list);
      this.ptzClients.delete(id);
    }
    if (found) console.log(`[CCTV] ${cam.name}: obrót PTZ przez ONVIF (port ${found.port})`);
    return {
      ptz: Boolean(found),
      message: found ? `Kamera obsługuje obrót (ONVIF, port ${found.port}).` : 'Kamera nie ma sterowania obrotem przez ONVIF.',
    };
  }

  /** Klient ONVIF kamery; rzuca, gdy kamery nie ma albo nie ma włączonego obrotu. */
  ptzClient(id: string): OnvifPtz {
    const cam = this.find(id);
    if (!cam) throw new CctvValidationError('Nie ma takiej kamery.');
    if (!cam.ptz) throw new CctvValidationError('Ta kamera nie ma włączonego sterowania obrotem.');
    const port = cam.onvif_port ?? 80;
    const key = `${cam.url}|${port}|${cam.ptz_invert_pan ? 'inv' : ''}|${cam.ptz_invert_tilt ? 'invt' : ''}|${cam.ptz_tilt_min ?? ''}`;
    const cached = this.ptzClients.get(id);
    if (cached?.key === key) return cached.client;
    const target = targetFromRtsp(cam.url, port);
    if (!target) throw new CctvValidationError('Z adresu RTSP nie da się odczytać adresu kamery.');
    const client = new OnvifPtz(target);
    client.invertPan = cam.ptz_invert_pan === true;
    client.invertTilt = cam.ptz_invert_tilt === true;
    client.tiltMin = cam.ptz_tilt_min ?? null;
    client.onMotion = (kind) => {
      for (const h of this.motionHooks) {
        try {
          h(id, kind);
        } catch {
          /* obserwator nie może zatrzymać ruchu */
        }
      }
    };
    this.ptzClients.set(id, { key, client });
    return client;
  }

  private async ptzCall<T>(id: string, fn: (c: OnvifPtz) => Promise<T>): Promise<T> {
    const client = this.ptzClient(id);
    try {
      return await fn(client);
    } catch (err) {
      // Zerwane połączenie albo zmiana konfiguracji kamery: następne polecenie zbuduje klienta od nowa
      this.ptzClients.delete(id);
      if (err instanceof OnvifError) throw new CctvValidationError(err.message);
      throw err;
    }
  }

  /** Polecenia obrotu z panelu: ruch, pozycje, trasy (szczegóły w PtzControl). */
  async ptzMove(id: string, pan: number, tilt: number, zoom = 0): Promise<void> {
    this.ptzClient(id);
    return this.ptz.move(id, pan, tilt, zoom);
  }

  async ptzStop(id: string): Promise<void> {
    this.ptzClient(id);
    return this.ptz.stop(id);
  }

  async ptzHome(id: string): Promise<void> {
    this.ptzClient(id);
    return this.ptz.home(id);
  }

  async ptzGotoPreset(id: string, presetId: string): Promise<void> {
    this.ptzClient(id);
    return this.ptz.gotoPreset(id, presetId);
  }

  async ptzState(id: string): Promise<PtzState> {
    this.ptzClient(id);
    return this.ptz.state(id);
  }

  stop(): void {
    this.ptz.shutdown();
    for (const s of this.streams.values()) s.stop();
    this.streams.clear();
  }
}

/** Podmienia adres hosta w adresie RTSP (login i hasło zostają). Inny host = adres bez zmian. */
export function replaceRtspHost(url: string, oldHost: string, newHost: string): string {
  if (!url) return url;
  const m = /^(rtsps?:\/\/(?:[^@/]*@)?)([^:/?#]+)(.*)$/i.exec(url);
  if (!m || m[2] !== oldHost) return url;
  return m[1] + newHost + m[3];
}
