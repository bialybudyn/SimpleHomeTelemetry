import type { Db } from '../db';
import type { EventBus } from '../events';
import type { AccountStore } from '../accounts';
import {
  DEFAULT_PRESENCE_CONFIG,
  DEFAULT_HOME_RADIUS_M,
  MIN_HOME_RADIUS_M,
  MAX_HOME_RADIUS_M,
  MAX_PRESENCE_TIMEOUT_MIN,
  type PresenceConfig,
  type PersonPresence,
  type PresenceSnapshot,
  type PresenceChangedEvent,
  type PresenceReport,
  type HomeGeofence,
} from '../../app/models/presence.models';
import { ipInCidr } from './cidr';
import { zonePosition, type ZoneFix } from './zones';

const CONFIG_KEY = 'presence.config';
const STATE_KEY = 'presence.state';
const STATE_SAVE_MS = 10 * 60_000;
/** Najstarszy odczyt z zaległych, który jeszcze coś wnosi. */
const MAX_FIX_AGE_SEC = 48 * 3600;
const MAX_BACKLOG = 400;
/** Telefon „stoi”, gdy przez tyle nie oddalił się od punktu odniesienia. */
const STILL_MS = 5 * 60_000;
const STILL_RADIUS_M = 150;
const TICK_MS = 30_000;
/** Jak długo ufać ostatniemu sygnałowi z telefonu (Wi-Fi/GPS), zanim wrócimy do wariantu sieciowego.
 *  Pokrywa luki między zdarzeniami (wejście/wyjście bywają godziny od siebie); apka dosyła stan. */
const DEVICE_TTL_MS = 12 * 3_600_000;

type DevSource = 'wifi' | 'gps';

interface State {
  // wariant sieciowy (klasyfikacja IP po stronie serwera)
  lastHome: number | null;
  lastAway: number | null;
  // sygnał z telefonu (Wi-Fi SSID/BSSID albo GPS/geofence)
  devHome: boolean | null;
  devTs: number | null;
  devSource: DevSource | null;
  lat: number | null;
  lon: number | null;
  accuracyM: number | null;
  // ostatnia ZNANA pozycja — przetrwa wyłączenie udostępniania (czerwona pinezka „ostatnio tu")
  lastLat: number | null;
  lastLon: number | null;
  lastFixTs: number | null;
  sharing: boolean;
  // wynik
  home: boolean;
  source: 'gps' | 'wifi' | 'network' | null;
  since: number | null;
  // punkt odniesienia do rozpoznania, czy telefon jedzie, czy stoi
  anchorLat: number | null;
  anchorLon: number | null;
  anchorTs: number | null;
}

/** Część stanu zapisywana w bazie, żeby restart serwera nie udawał przyjścia. Bez pozycji GPS. */
type SavedState = Pick<State, 'lastHome' | 'lastAway' | 'devHome' | 'devTs' | 'devSource' | 'sharing' | 'home' | 'source' | 'since'>;

/** Odczyty GPS jednej osoby (odległości od domu, od najstarszego) — dla wyzwalacza „podjazd”. */
export interface PresencePosition {
  accountId: number;
  name: string;
  fixes: ZoneFix[];
}

/** Zmiana obecności jednej osoby, przekazywana do silnika reguł. */
export interface PresenceTransition {
  accountId: number;
  name: string;
  home: boolean;
  anyoneHome: boolean;
  /** Czy TA zmiana przełączyła zajętość domu (pusty↔zajęty) — dla wyzwalacza „ktokolwiek”. */
  houseFlipped: boolean;
  /** Przyjście: jak długo osoby nie było (ms); null = nie wiadomo. */
  awayMs: number | null;
}

function normBssid(s: string): string {
  return String(s).trim().toLowerCase().replace(/-/g, ':');
}

/**
 * Obecność domowników (geofencing). Trzy źródła:
 *  - SIEĆ: serwer klasyfikuje IP, z którego konto rozmawia z panelem (LAN = dom, spoza = poza).
 *  - Wi-Fi: aplikacja zgłasza SSID/BSSID bieżącej sieci (zgodny z domowym AP = pewnie w domu).
 *  - GPS: aplikacja zgłasza wejście/wyjście z geofence domowego (+ opcjonalnie pozycję na mapę).
 * Sygnał z telefonu (Wi-Fi/GPS) ma priorytet nad siecią, gdy świeży (ostatnie `DEVICE_TTL_MS`).
 *
 * Zasada bezpieczeństwa wariantu sieciowego: „dom” jest trwały — osoba przestaje być „w domu”
 * dopiero po realnym połączeniu spoza domu albo po `awayTimeoutMin` minutach ciszy.
 */
export class PresenceService {
  private states = new Map<number, State>();
  private timer: ReturnType<typeof setInterval> | null = null;

  /** Wpięcie w silnik reguł (ustawiane w context.ts). */
  onTransition: ((t: PresenceTransition) => void) | null = null;
  /** Odczyty GPS dla wyzwalacza „podjazd pod dom”. */
  onPosition: ((p: PresencePosition) => void) | null = null;
  /** Promień najdalszej strefy podjazdu dotyczącej tej osoby (null = żadna automatyzacja jej nie używa). */
  approachRadius: ((accountId: number) => number | null) | null = null;
  private lastSave = 0;

  constructor(
    private readonly db: Db,
    private readonly events: EventBus,
    private readonly accounts: AccountStore,
    private readonly now: () => number = Date.now,
  ) {
    const saved = this.db.getSetting<Record<string, SavedState>>(STATE_KEY, {});
    for (const [id, s] of Object.entries(saved ?? {})) {
      if (Number.isFinite(Number(id)) && s && typeof s === 'object') this.states.set(Number(id), { ...this.blank(), ...s });
    }
  }

  start(): void {
    this.stop();
    this.timer = setInterval(() => {
      this.recompute(true);
      if (this.now() - this.lastSave >= STATE_SAVE_MS) this.save();
    }, TICK_MS);
    this.timer.unref?.();
  }
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.save();
    }
    this.timer = null;
  }

  private save(): void {
    this.lastSave = this.now();
    const out: Record<string, SavedState> = {};
    for (const [id, s] of this.states) {
      out[id] = { lastHome: s.lastHome, lastAway: s.lastAway, devHome: s.devHome, devTs: s.devTs, devSource: s.devSource, sharing: s.sharing, home: s.home, source: s.source, since: s.since };
    }
    this.db.setSetting(STATE_KEY, out);
  }

  config(): PresenceConfig {
    const c = this.db.getSetting<PresenceConfig>(CONFIG_KEY, DEFAULT_PRESENCE_CONFIG);
    return {
      homeCidrs: Array.isArray(c?.homeCidrs) ? c.homeCidrs.map((s) => String(s)) : [],
      awayTimeoutMin: Number(c?.awayTimeoutMin) || 0,
      homeLat: typeof c?.homeLat === 'number' ? c.homeLat : null,
      homeLon: typeof c?.homeLon === 'number' ? c.homeLon : null,
      homeRadiusM: Number(c?.homeRadiusM) || DEFAULT_HOME_RADIUS_M,
      homeSsids: Array.isArray(c?.homeSsids) ? c.homeSsids.map((s) => String(s)) : [],
      homeBssids: Array.isArray(c?.homeBssids) ? c.homeBssids.map((s) => String(s)) : [],
    };
  }
  setConfig(c: Partial<PresenceConfig>): PresenceConfig {
    const cur = this.config();
    const lat = c.homeLat === null ? null : typeof c.homeLat === 'number' ? c.homeLat : cur.homeLat ?? null;
    const lon = c.homeLon === null ? null : typeof c.homeLon === 'number' ? c.homeLon : cur.homeLon ?? null;
    const uniq = (arr: unknown, map: (s: string) => string) =>
      Array.from(new Set((Array.isArray(arr) ? arr : []).map((s) => map(String(s))).filter(Boolean)));
    const clean: PresenceConfig = {
      homeCidrs: uniq(c.homeCidrs ?? cur.homeCidrs, (s) => s.trim()),
      awayTimeoutMin: Math.max(0, Math.min(MAX_PRESENCE_TIMEOUT_MIN, Math.round(Number(c.awayTimeoutMin ?? cur.awayTimeoutMin) || 0))),
      homeLat: lat !== null && Number.isFinite(lat) && Math.abs(lat) <= 90 ? lat : null,
      homeLon: lon !== null && Number.isFinite(lon) && Math.abs(lon) <= 180 ? lon : null,
      homeRadiusM: Math.max(MIN_HOME_RADIUS_M, Math.min(MAX_HOME_RADIUS_M, Math.round(Number(c.homeRadiusM ?? cur.homeRadiusM) || DEFAULT_HOME_RADIUS_M))),
      homeSsids: uniq(c.homeSsids ?? cur.homeSsids, (s) => s.trim()),
      homeBssids: uniq(c.homeBssids ?? cur.homeBssids, normBssid),
    };
    this.db.setSetting(CONFIG_KEY, clean);
    // Zmiana ustawień może zmienić stany — przelicz, ale bez odpalania automatyzacji.
    this.recompute(false);
    return clean;
  }

  /** Geofence domowy (środek + promień) z konfiguracji; null, gdy nie ustawiono środka. */
  homeGeofence(): HomeGeofence | null {
    const c = this.config();
    if (c.homeLat == null || c.homeLon == null) return null;
    return { lat: c.homeLat, lon: c.homeLon, radiusM: c.homeRadiusM ?? DEFAULT_HOME_RADIUS_M };
  }

  /** Dom / poza domem / null (ignoruj: wariant sieciowy wyłączony, loopback, nie-IPv4). */
  private classify(ip: string): 'home' | 'away' | null {
    const cfg = this.config();
    if (!cfg.homeCidrs.length) return null;
    const bare = String(ip || '').replace(/^::ffff:/i, '');
    if (!bare || bare === 'unknown' || bare === '127.0.0.1' || bare === '::1') return null;
    for (const cidr of cfg.homeCidrs) if (ipInCidr(bare, cidr)) return 'home';
    return 'away';
  }

  /** Klasyfikacja po Wi-Fi: dom = zgodny BSSID/SSID; poza = inny AP przy skonfigurowanej liście;
   *  null = brak Wi-Fi / brak konfiguracji (niech zdecyduje GPS albo sieć). */
  private classifyWifi(r: PresenceReport, cfg: PresenceConfig): 'home' | 'away' | null {
    const bssid = r.bssid ? normBssid(r.bssid) : '';
    const ssid = (r.ssid ?? '').trim();
    const homeB = (cfg.homeBssids ?? []).map(normBssid);
    const homeS = cfg.homeSsids ?? [];
    if (bssid && homeB.length) return homeB.includes(bssid) ? 'home' : 'away';
    if (ssid && homeS.length) return homeS.includes(ssid) ? 'home' : 'away';
    return null; // r.wifi === false (brak Wi-Fi) nie jest dowodem „poza” — telefon bywa w domu bez Wi-Fi
  }

  private blank(): State {
    return { lastHome: null, lastAway: null, devHome: null, devTs: null, devSource: null, lat: null, lon: null, accuracyM: null, lastLat: null, lastLon: null, lastFixTs: null, sharing: false, home: false, source: null, since: null, anchorLat: null, anchorLon: null, anchorTs: null };
  }

  /** Aktywność konta z danego IP (z middleware HTTP / WS) — wariant sieciowy. */
  observe(accountId: number, ip: string): void {
    if (!Number.isFinite(accountId)) return;
    const cls = this.classify(ip);
    if (!cls) return;
    const st = this.states.get(accountId) ?? this.blank();
    if (cls === 'home') st.lastHome = this.now();
    else st.lastAway = this.now();
    this.states.set(accountId, st);
    this.recompute(true);
  }

  /** Raport z aplikacji: Wi-Fi (SSID/BSSID), zdarzenie geofence i/lub pozycja. */
  report(accountId: number, r: PresenceReport): void {
    if (!Number.isFinite(accountId)) return;
    const st = this.states.get(accountId) ?? this.blank();
    const t = this.now();
    const cfg = this.config();
    if (typeof r.sharing === 'boolean') st.sharing = r.sharing;
    if (!st.sharing) {
      st.lat = st.lon = st.accuracyM = null;
    } else if (typeof r.lat === 'number' && typeof r.lon === 'number') {
      st.lat = r.lat;
      st.lon = r.lon;
      st.accuracyM = typeof r.accuracyM === 'number' ? r.accuracyM : null;
      // zapamiętaj ostatnią znaną pozycję (przetrwa wyłączenie udostępniania → czerwona pinezka)
      st.lastLat = r.lat;
      st.lastLon = r.lon;
      st.lastFixTs = t;
    }
    // Ustal dom + źródło z najsilniejszego sygnału w raporcie: Wi-Fi → geofence → pozycja.
    let home: boolean | null = null;
    let src: DevSource | null = null;
    const wifi = this.classifyWifi(r, cfg);
    if (wifi) {
      home = wifi === 'home';
      src = 'wifi';
    } else if (r.event === 'enter') {
      home = true;
      src = 'gps';
    } else if (r.event === 'exit') {
      home = false;
      src = 'gps';
    } else if (typeof r.lat === 'number' && typeof r.lon === 'number') {
      const gf = this.homeGeofence();
      if (gf) {
        // Niedokładny odczyt (np. ±400 m) nie rozstrzyga — zostaje poprzedni stan
        const pos = zonePosition({ distanceM: this.distanceM(r.lat, r.lon, gf.lat, gf.lon), accuracyM: st.accuracyM ?? r.accuracyM ?? null }, gf.radiusM);
        if (pos) {
          home = pos === 'in';
          src = 'gps';
        }
      }
    }
    if (home !== null) {
      st.devHome = home;
      st.devTs = t;
      st.devSource = src;
    }
    this.states.set(accountId, st);
    this.emitPosition(accountId, st, r, t);
    const flips = this.recompute(true);
    // Sama zmiana pozycji (bez przełączenia dom/poza) też odświeża mapę w panelu.
    if (flips === 0) {
      this.events.broadcast({ type: 'presence', accountId, name: this.nameOf(accountId), home: st.home, anyoneHome: this.anyoneHome(), homeCount: this.homeCount() } satisfies PresenceChangedEvent);
    }
  }

  /** Przekazuje odczyty GPS (zaległe i bieżący) jako odległości od domu. */
  private emitPosition(accountId: number, st: State, r: PresenceReport, t: number): void {
    const gf = this.homeGeofence();
    if (!gf) return;
    const fixes: ZoneFix[] = [];
    const add = (f: { lat?: unknown; lon?: unknown; accuracyM?: unknown; ageSec?: unknown } | null) => {
      if (typeof f?.lat !== 'number' || typeof f.lon !== 'number' || !Number.isFinite(f.lat) || !Number.isFinite(f.lon)) return;
      const age = typeof f.ageSec === 'number' && Number.isFinite(f.ageSec) ? Math.max(0, f.ageSec) : 0;
      if (age > MAX_FIX_AGE_SEC) return;
      fixes.push({ distanceM: this.distanceM(f.lat, f.lon, gf.lat, gf.lon), accuracyM: typeof f.accuracyM === 'number' ? f.accuracyM : null, ts: t - age * 1000 });
    };
    for (const f of Array.isArray(r.backlog) ? r.backlog.slice(-MAX_BACKLOG) : []) add(f);
    add(r);
    if (typeof r.lat === 'number' && typeof r.lon === 'number') {
      const moved = st.anchorLat == null || st.anchorLon == null || this.distanceM(r.lat, r.lon, st.anchorLat, st.anchorLon) > STILL_RADIUS_M;
      if (moved) {
        st.anchorLat = r.lat;
        st.anchorLon = r.lon;
        st.anchorTs = t;
      }
    }
    if (!fixes.length) return;
    fixes.sort((a, b) => a.ts - b.ts);
    this.onPosition?.({ accountId, name: this.nameOf(accountId), fixes });
  }

  /**
   * Jak często telefon ma podawać pozycję. Gęściej tylko wtedy, gdy ktoś ustawił automatyzację podjazdu,
   * a telefon jedzie: tak, by do granicy strefy wypadły ze trzy odczyty. W domu i na postoju — rzadko (bateria).
   */
  trackingHint(accountId: number): { intervalSec: number; distanceM: number } {
    const calm = { intervalSec: 90, distanceM: 25 };
    const radius = this.approachRadius?.(accountId) ?? null;
    const gf = this.homeGeofence();
    const st = this.states.get(accountId);
    if (radius == null || !gf || !st || st.anchorLat == null || st.anchorLon == null || st.anchorTs == null) return calm;
    const d = this.distanceM(st.lat ?? st.anchorLat, st.lon ?? st.anchorLon, gf.lat, gf.lon);
    if (d <= radius || this.now() - st.anchorTs > STILL_MS) return calm;
    const secondsAway = (d - radius) / 25; // przy 90 km/h
    return { intervalSec: Math.round(Math.max(10, Math.min(90, secondsAway / 3))), distanceM: 25 };
  }

  /** Odległość między dwoma punktami (m) — haversine. */
  private distanceM(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const R = 6_371_000;
    const rad = Math.PI / 180;
    const dLat = (lat2 - lat1) * rad;
    const dLon = (lon2 - lon1) * rad;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  private devFresh(st: State, t: number): boolean {
    return st.devTs != null && st.devHome != null && t - st.devTs < DEVICE_TTL_MS;
  }

  private derive(st: State, cfg: PresenceConfig, t: number): boolean {
    // Sygnał z telefonu (Wi-Fi/GPS) ma priorytet, gdy świeży.
    if (this.devFresh(st, t)) return st.devHome as boolean;
    // wariant sieciowy
    if (st.lastHome == null) return false;
    if (st.lastAway != null && st.lastAway > st.lastHome) return false;
    if (cfg.awayTimeoutMin > 0 && t - st.lastHome > cfg.awayTimeoutMin * 60_000) return false;
    return true;
  }

  private sourceOf(st: State, t: number): 'gps' | 'wifi' | 'network' | null {
    if (this.devFresh(st, t)) return st.devSource;
    if (st.lastHome != null || st.lastAway != null) return 'network';
    return null;
  }

  private nameOf(id: number): string {
    return this.accounts.get(id)?.username ?? `#${id}`;
  }

  anyoneHome(): boolean {
    for (const st of this.states.values()) if (st.home) return true;
    return false;
  }
  homeCount(): number {
    let n = 0;
    for (const st of this.states.values()) if (st.home) n++;
    return n;
  }
  /** Czy dana osoba (id konta jako tekst) albo „anyone” jest w domu — dla warunku automatyzacji. */
  isHome(who: string): boolean {
    if (who === 'anyone') return this.anyoneHome();
    const id = Number(who);
    if (!Number.isFinite(id)) return false;
    return this.states.get(id)?.home ?? false;
  }

  /** Przelicz stany; `fire` = odpalaj automatyzacje. Zwraca liczbę przełączeń dom/poza. */
  private recompute(fire: boolean): number {
    const cfg = this.config();
    const t = this.now();
    let liveCount = this.homeCount(); // stan sprzed zmian
    const flips: { id: number; home: boolean; awayMs: number | null }[] = [];
    for (const [id, st] of this.states) {
      st.source = this.sourceOf(st, t);
      const home = this.derive(st, cfg, t);
      if (home !== st.home) {
        flips.push({ id, home, awayMs: home && st.since != null ? t - st.since : null });
        st.home = home;
        st.since = t;
      }
    }
    if (!flips.length) return 0;
    this.save();
    for (const f of flips) {
      const before = liveCount;
      liveCount += f.home ? 1 : -1;
      const houseFlipped = (before === 0 && liveCount === 1) || (before === 1 && liveCount === 0);
      const name = this.nameOf(f.id);
      const anyoneHome = liveCount > 0;
      this.events.broadcast({ type: 'presence', accountId: f.id, name, home: f.home, anyoneHome, homeCount: liveCount } satisfies PresenceChangedEvent);
      if (fire) this.onTransition?.({ accountId: f.id, name, home: f.home, anyoneHome, houseFlipped, awayMs: f.awayMs });
    }
    return flips.length;
  }

  snapshot(): PresenceSnapshot {
    const cfg = this.config();
    const gf = this.homeGeofence();
    const t = this.now();
    const iso = (ms: number | null) => (ms != null ? new Date(ms).toISOString() : null);
    const people: PersonPresence[] = this.accounts.list().map((a) => {
      const st = this.states.get(a.id);
      const lat = st?.sharing ? st.lat : null;
      const lon = st?.sharing ? st.lon : null;
      const distanceM = lat != null && lon != null && gf ? Math.round(this.distanceM(lat, lon, gf.lat, gf.lon)) : null;
      return {
        accountId: a.id,
        name: a.username,
        home: st?.home ?? false,
        seen: !!(st && (st.lastHome != null || st.lastAway != null || st.devTs != null)),
        source: st ? this.sourceOf(st, t) : null,
        sharing: st?.sharing ?? false,
        lat,
        lon,
        accuracyM: st?.sharing ? st.accuracyM ?? null : null,
        lastLat: st?.lastLat ?? null,
        lastLon: st?.lastLon ?? null,
        lastFix: iso(st?.lastFixTs ?? null),
        distanceM,
        since: iso(st?.since ?? null),
        lastHome: iso(st?.lastHome ?? null),
        lastAway: iso(st?.lastAway ?? null),
      };
    });
    return {
      configured: cfg.homeCidrs.length > 0 || gf != null || (cfg.homeSsids?.length ?? 0) > 0 || (cfg.homeBssids?.length ?? 0) > 0,
      anyoneHome: this.anyoneHome(),
      homeCount: this.homeCount(),
      home: gf,
      people,
    };
  }
}
