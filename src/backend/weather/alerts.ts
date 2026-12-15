import type { Db } from '../db';
import { getImgwWarnings, type ImgwWarning } from '../imgw';
import { POWIATY } from './powiaty-data';
import type { WeatherAlert, WeatherAlertSettings, PowiatInfo } from '../../app/models/weather-alerts.models';
import { DEFAULT_WEATHER_ALERT_SETTINGS } from '../../app/models/weather-alerts.models';

/**
 * Ostrzeżenia meteorologiczne IMGW dla powiatu domu (burze, upał, mróz, silny wiatr, opady…).
 * Co 10 minut pobiera ostrzeżenia, wybiera te z kodem TERYT wybranego powiatu i każde nowe
 * zgłasza słuchaczom (powiadomienie, komunikat na TV, automatyzacje).
 */

const KEY = 'weather_alerts';
const SEEN_KEY = 'weather_alerts_seen';
const POLL_MS = 10 * 60_000;

const VOIVODESHIPS: Record<string, string> = {
  '02': 'dolnośląskie', '04': 'kujawsko-pomorskie', '06': 'lubelskie', '08': 'lubuskie',
  '10': 'łódzkie', '12': 'małopolskie', '14': 'mazowieckie', '16': 'opolskie',
  '18': 'podkarpackie', '20': 'podlaskie', '22': 'pomorskie', '24': 'śląskie',
  '26': 'świętokrzyskie', '28': 'warmińsko-mazurskie', '30': 'wielkopolskie', '32': 'zachodniopomorskie',
};

export class WeatherAlertError extends Error {}

/** Lista powiatów do wyboru (bez granic). */
export function powiatList(): PowiatInfo[] {
  return POWIATY.map(([code, name]) => ({ code, name, voivodeship: VOIVODESHIPS[code.slice(0, 2)] ?? '' }));
}

export function powiatName(code: string | null | undefined): string | null {
  const p = code ? POWIATY.find((x) => x[0] === code) : undefined;
  return p ? `powiat ${p[1]} (${VOIVODESHIPS[p[0].slice(0, 2)] ?? ''})` : null;
}

function inRing(lon: number, lat: number, ring: number[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
    const xi = ring[i], yi = ring[i + 1], xj = ring[j], yj = ring[j + 1];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Powiat, w którym leży punkt (granice uproszczone; przy samej granicy — najbliższy). */
export function powiatAt(lat: number, lon: number): string | null {
  // Powiat grodzki leży wewnątrz ziemskiego: przy kilku trafieniach wygrywa mniejszy
  let best: { code: string; area: number } | null = null;
  for (const [code, , rings] of POWIATY) {
    for (const ring of rings) {
      if (!inRing(lon, lat, ring)) continue;
      let a = 0;
      for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) a += ring[j] * ring[i + 1] - ring[i] * ring[j + 1];
      const area = Math.abs(a / 2);
      if (!best || area < best.area) best = { code, area };
    }
  }
  if (best) return best.code;
  let near: { code: string; d: number } | null = null;
  for (const [code, , rings] of POWIATY) {
    for (const ring of rings) {
      for (let i = 0; i < ring.length; i += 2) {
        const d = (ring[i] - lon) ** 2 + (ring[i + 1] - lat) ** 2;
        if (!near || d < near.d) near = { code, d };
      }
    }
  }
  return near && near.d < 0.25 ? near.code : null;
}

export function sanitizeAlertSettings(v: unknown, prev: WeatherAlertSettings): WeatherAlertSettings {
  const o = (v ?? {}) as Partial<WeatherAlertSettings>;
  const out: WeatherAlertSettings = { ...prev };
  if (o.teryt !== undefined) {
    if (o.teryt === null || o.teryt === '') out.teryt = null;
    else if (typeof o.teryt === 'string' && POWIATY.some((p) => p[0] === o.teryt)) out.teryt = o.teryt;
    else throw new WeatherAlertError('Nieznany powiat.');
  }
  if (o.minLevel !== undefined) {
    const n = Number(o.minLevel);
    if (![1, 2, 3].includes(n)) throw new WeatherAlertError('Stopień ostrzeżenia: 1, 2 albo 3.');
    out.minLevel = n as 1 | 2 | 3;
  }
  if (o.notify !== undefined) out.notify = o.notify === true;
  if (o.announce !== undefined) out.announce = o.announce === true;
  if (o.announceLevel !== undefined) {
    const n = Number(o.announceLevel);
    if (![1, 2, 3].includes(n)) throw new WeatherAlertError('Stopień do komunikatu na TV: 1, 2 albo 3.');
    out.announceLevel = n as 1 | 2 | 3;
  }
  return out;
}

const level = (w: Pick<ImgwWarning, 'stopien'>) => {
  const n = Number(w.stopien);
  return Number.isFinite(n) ? n : 1;
};

/** „15.12 o 22:00” / „o 22:00” (dziś) z daty IMGW „2026-12-15 22:00:00”. */
export function spokenTime(s: string, now = new Date()): string {
  const m = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)/.exec(s);
  if (!m) return s;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  const hm = `${Number(m[4])}:${m[5]}`;
  const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) / 86_400_000);
  if (days === 0) return `dziś o ${hm}`;
  if (days === 1) return `jutro o ${hm}`;
  return `${Number(m[3])}.${m[2]} o ${hm}`;
}

/** Zdanie do przeczytania na głos. */
export function alertSentence(a: WeatherAlert, now = new Date()): string {
  return `Ostrzeżenie IMGW ${a.level} stopnia: ${a.event}. Od ${spokenTime(a.from, now)} do ${spokenTime(a.to, now)}.${a.text ? ` ${a.text}` : ''}`;
}

/** Podsumowanie wszystkich aktualnych ostrzeżeń (dla automatyzacji „przeczytaj ostrzeżenia”). */
export function alertsSummary(list: WeatherAlert[], now = new Date()): string {
  if (!list.length) return 'Brak ostrzeżeń meteorologicznych IMGW dla twojego powiatu.';
  return list.map((a) => alertSentence(a, now)).join(' ');
}

function toAlert(w: ImgwWarning): WeatherAlert {
  return {
    id: w.id ?? `${w.zdarzenie}|${w.data_od}|${w.stopien}`,
    event: w.zdarzenie,
    level: level(w),
    probability: w.prawdopodobienstwo !== undefined ? Number(w.prawdopodobienstwo) : null,
    from: w.data_od,
    to: w.data_do,
    published: w.opublikowano ?? null,
    text: w.przebieg ?? '',
    comment: w.komentarz ?? '',
    office: w.biuro ?? '',
  };
}

const parseLocal = (s: string) => {
  const m = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)/.exec(s);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime() : NaN;
};

export type AlertListener = (a: WeatherAlert, s: WeatherAlertSettings) => void;

export class WeatherAlerts {
  private timer: ReturnType<typeof setInterval> | null = null;
  private current: WeatherAlert[] = [];
  private checkedAt: string | null = null;
  private lastError: string | null = null;
  private readonly listeners: AlertListener[] = [];

  constructor(
    private readonly db: Db,
    private readonly fetchWarnings: () => Promise<{ meteo: ImgwWarning[] }> = getImgwWarnings,
    private readonly now: () => Date = () => new Date(),
  ) {}

  settings(): WeatherAlertSettings {
    return { ...DEFAULT_WEATHER_ALERT_SETTINGS, ...this.db.getSetting<Partial<WeatherAlertSettings>>(KEY, {}) };
  }

  async setSettings(input: unknown): Promise<WeatherAlertSettings> {
    const prev = this.settings();
    const next = sanitizeAlertSettings(input, prev);
    this.db.setSetting(KEY, next);
    // Nowy powiat: obecne ostrzeżenia tylko pokazujemy (bez komunikatów na start)
    if (next.teryt !== prev.teryt) await this.check(true);
    return next;
  }

  onAlert(fn: AlertListener): void {
    this.listeners.push(fn);
  }

  start(): void {
    void this.check();
    this.timer = setInterval(() => void this.check(), POLL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Aktualne ostrzeżenia dla powiatu (od najwyższego stopnia). */
  active(): WeatherAlert[] {
    const t = this.now().getTime();
    return this.current.filter((a) => !(parseLocal(a.to) < t));
  }

  info() {
    const s = this.settings();
    return { settings: s, powiat: powiatName(s.teryt), alerts: this.active(), checkedAt: this.checkedAt, error: this.lastError };
  }

  /** Pobiera ostrzeżenia; nowe (niewidziane) zgłasza słuchaczom. silent = tylko zapamiętaj. */
  async check(silent = false): Promise<void> {
    const s = this.settings();
    if (!s.teryt) {
      this.current = [];
      return;
    }
    let meteo: ImgwWarning[];
    try {
      meteo = (await this.fetchWarnings()).meteo;
      this.lastError = null;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return;
    }
    this.checkedAt = this.now().toISOString();
    const mine = meteo.filter((w) => w.teryt?.includes(s.teryt!)).map(toAlert);
    mine.sort((a, b) => b.level - a.level || a.from.localeCompare(b.from));
    this.current = mine;
    const seen = this.db.getSetting<Record<string, string>>(SEEN_KEY, {});
    const fresh = this.active().filter((a) => !seen[`${s.teryt}|${a.id}`]);
    // Zapamiętane tylko na czas ważności ostrzeżenia (+1 dzień)
    const keep: Record<string, string> = {};
    const t = this.now().getTime();
    for (const [k, to] of Object.entries(seen)) if (!(parseLocal(to) + 86_400_000 < t)) keep[k] = to;
    for (const a of fresh) keep[`${s.teryt}|${a.id}`] = a.to;
    this.db.setSetting(SEEN_KEY, keep);
    if (silent) return;
    for (const a of fresh) {
      if (a.level < s.minLevel) continue;
      for (const fn of this.listeners) {
        try {
          fn(a, s);
        } catch (err) {
          console.warn('[IMGW] Obsługa ostrzeżenia nieudana:', err);
        }
      }
    }
  }
}
