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

const CONFIG_KEY = 'presence.config';
const TICK_MS = 30_000;
/** Jak długo ufać ostatniemu sygnałowi GPS (zanim wrócimy do wariantu sieciowego). Pokrywa luki
 *  między zdarzeniami geofence (wejście/wyjście bywają godziny od siebie); apka i tak dosyła pozycję. */
const GPS_TTL_MS = 12 * 3_600_000;

interface State {
  // wariant sieciowy
  lastHome: number | null;
  lastAway: number | null;
  // wariant GPS
  gpsHome: boolean | null;
  gpsTs: number | null;
  lat: number | null;
  lon: number | null;
  accuracyM: number | null;
  sharing: boolean;
  // wynik
  home: boolean;
  source: 'gps' | 'network' | null;
  since: number | null;
}

/** Zmiana obecności jednej osoby, przekazywana do silnika reguł. */
export interface PresenceTransition {
  accountId: number;
  name: string;
  home: boolean;
  anyoneHome: boolean;
  /** Czy TA zmiana przełączyła zajętość domu (pusty↔zajęty) — dla wyzwalacza „ktokolwiek”. */
  houseFlipped: boolean;
}

/**
 * Obecność domowników (geofencing). Dwa źródła:
 *  - SIEĆ: serwer klasyfikuje IP, z którego konto rozmawia z panelem (LAN = dom, spoza = poza).
 *  - GPS: aplikacja zgłasza wejście/wyjście z geofence domowego (+ opcjonalnie pozycję na mapę).
 * GPS ma priorytet, gdy świeży (ostatnie `GPS_TTL_MS`); inaczej obowiązuje wariant sieciowy.
 *
 * Zasada bezpieczeństwa wariantu sieciowego: „dom” jest trwały — osoba przestaje być „w domu”
 * dopiero po realnym połączeniu spoza domu albo po `awayTimeoutMin` minutach ciszy.
 */
export class PresenceService {
  private states = new Map<number, State>();
  private timer: ReturnType<typeof setInterval> | null = null;

  /** Wpięcie w silnik reguł (ustawiane w context.ts). */
  onTransition: ((t: PresenceTransition) => void) | null = null;

  constructor(
    private readonly db: Db,
    private readonly events: EventBus,
    private readonly accounts: AccountStore,
    private readonly now: () => number = Date.now,
  ) {}

  start(): void {
    this.stop();
    this.timer = setInterval(() => this.recompute(true), TICK_MS);
    this.timer.unref?.();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  config(): PresenceConfig {
    const c = this.db.getSetting<PresenceConfig>(CONFIG_KEY, DEFAULT_PRESENCE_CONFIG);
    return {
      homeCidrs: Array.isArray(c?.homeCidrs) ? c.homeCidrs.map((s) => String(s)) : [],
      awayTimeoutMin: Number(c?.awayTimeoutMin) || 0,
      homeLat: typeof c?.homeLat === 'number' ? c.homeLat : null,
      homeLon: typeof c?.homeLon === 'number' ? c.homeLon : null,
      homeRadiusM: Number(c?.homeRadiusM) || DEFAULT_HOME_RADIUS_M,
    };
  }
  setConfig(c: Partial<PresenceConfig>): PresenceConfig {
    const cur = this.config();
    const lat = c.homeLat === null ? null : typeof c.homeLat === 'number' ? c.homeLat : cur.homeLat ?? null;
    const lon = c.homeLon === null ? null : typeof c.homeLon === 'number' ? c.homeLon : cur.homeLon ?? null;
    const clean: PresenceConfig = {
      homeCidrs: Array.from(new Set((Array.isArray(c.homeCidrs) ? c.homeCidrs : cur.homeCidrs).map((s) => String(s).trim()).filter(Boolean))),
      awayTimeoutMin: Math.max(0, Math.min(MAX_PRESENCE_TIMEOUT_MIN, Math.round(Number(c.awayTimeoutMin ?? cur.awayTimeoutMin) || 0))),
      homeLat: lat !== null && Number.isFinite(lat) && Math.abs(lat) <= 90 ? lat : null,
      homeLon: lon !== null && Number.isFinite(lon) && Math.abs(lon) <= 180 ? lon : null,
      homeRadiusM: Math.max(MIN_HOME_RADIUS_M, Math.min(MAX_HOME_RADIUS_M, Math.round(Number(c.homeRadiusM ?? cur.homeRadiusM) || DEFAULT_HOME_RADIUS_M))),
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

  private blank(): State {
    return { lastHome: null, lastAway: null, gpsHome: null, gpsTs: null, lat: null, lon: null, accuracyM: null, sharing: false, home: false, source: null, since: null };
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

  /** Raport z aplikacji (GPS): wejście/wyjście z geofence i/lub pozycja. */
  reportGps(accountId: number, report: PresenceReport): void {
    if (!Number.isFinite(accountId)) return;
    const st = this.states.get(accountId) ?? this.blank();
    const t = this.now();
    if (typeof report.sharing === 'boolean') st.sharing = report.sharing;
    if (!st.sharing) {
      st.lat = st.lon = st.accuracyM = null;
    } else if (typeof report.lat === 'number' && typeof report.lon === 'number') {
      st.lat = report.lat;
      st.lon = report.lon;
      st.accuracyM = typeof report.accuracyM === 'number' ? report.accuracyM : null;
    }
    let gpsHome: boolean | null = null;
    if (report.event === 'enter') gpsHome = true;
    else if (report.event === 'exit') gpsHome = false;
    else if (typeof report.lat === 'number' && typeof report.lon === 'number') {
      const gf = this.homeGeofence();
      if (gf) gpsHome = this.distanceM(report.lat, report.lon, gf.lat, gf.lon) <= gf.radiusM;
    }
    if (gpsHome !== null) {
      st.gpsHome = gpsHome;
      st.gpsTs = t;
    }
    this.states.set(accountId, st);
    const flips = this.recompute(true);
    // Sama zmiana pozycji (bez przełączenia dom/poza) też odświeża mapę w panelu.
    if (flips === 0) {
      this.events.broadcast({ type: 'presence', accountId, name: this.nameOf(accountId), home: st.home, anyoneHome: this.anyoneHome(), homeCount: this.homeCount() } satisfies PresenceChangedEvent);
    }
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

  private gpsFresh(st: State, t: number): boolean {
    return st.gpsTs != null && st.gpsHome != null && t - st.gpsTs < GPS_TTL_MS;
  }

  private derive(st: State, cfg: PresenceConfig, t: number): boolean {
    // GPS ma priorytet, gdy świeży
    if (this.gpsFresh(st, t)) return st.gpsHome as boolean;
    // wariant sieciowy
    if (st.lastHome == null) return false;
    if (st.lastAway != null && st.lastAway > st.lastHome) return false;
    if (cfg.awayTimeoutMin > 0 && t - st.lastHome > cfg.awayTimeoutMin * 60_000) return false;
    return true;
  }

  private sourceOf(st: State, t: number): 'gps' | 'network' | null {
    if (this.gpsFresh(st, t)) return 'gps';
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
    const flips: { id: number; home: boolean }[] = [];
    for (const [id, st] of this.states) {
      st.source = this.sourceOf(st, t);
      const home = this.derive(st, cfg, t);
      if (home !== st.home) {
        st.home = home;
        st.since = t;
        flips.push({ id, home });
      }
    }
    if (!flips.length) return 0;
    for (const f of flips) {
      const before = liveCount;
      liveCount += f.home ? 1 : -1;
      const houseFlipped = (before === 0 && liveCount === 1) || (before === 1 && liveCount === 0);
      const name = this.nameOf(f.id);
      const anyoneHome = liveCount > 0;
      this.events.broadcast({ type: 'presence', accountId: f.id, name, home: f.home, anyoneHome, homeCount: liveCount } satisfies PresenceChangedEvent);
      if (fire) this.onTransition?.({ accountId: f.id, name, home: f.home, anyoneHome, houseFlipped });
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
        seen: !!(st && (st.lastHome != null || st.lastAway != null || st.gpsTs != null)),
        source: st ? this.sourceOf(st, t) : null,
        sharing: st?.sharing ?? false,
        lat,
        lon,
        accuracyM: st?.sharing ? st.accuracyM ?? null : null,
        distanceM,
        since: iso(st?.since ?? null),
        lastHome: iso(st?.lastHome ?? null),
        lastAway: iso(st?.lastAway ?? null),
      };
    });
    return {
      configured: cfg.homeCidrs.length > 0 || gf != null,
      anyoneHome: this.anyoneHome(),
      homeCount: this.homeCount(),
      home: gf,
      people,
    };
  }
}
