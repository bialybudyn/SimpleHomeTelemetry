import type { Db } from '../db';
import type { EventBus } from '../events';
import type { AccountStore } from '../accounts';
import {
  DEFAULT_PRESENCE_CONFIG,
  MAX_PRESENCE_TIMEOUT_MIN,
  type PresenceConfig,
  type PersonPresence,
  type PresenceSnapshot,
  type PresenceChangedEvent,
} from '../../app/models/presence.models';
import { ipInCidr } from './cidr';

const CONFIG_KEY = 'presence.config';
const TICK_MS = 30_000;

interface State {
  lastHome: number | null;
  lastAway: number | null;
  home: boolean;
  since: number | null;
}

/** Zmiana obecności jednej osoby, przekazywana do silnika reguł. */
export interface PresenceTransition {
  accountId: number;
  name: string;
  /** Nowy stan: w domu / poza domem. */
  home: boolean;
  /** Czy ktokolwiek jest w domu po tej zmianie. */
  anyoneHome: boolean;
  /** Czy TA zmiana przełączyła zajętość domu (pusty↔zajęty) — dla wyzwalacza „ktokolwiek”. */
  houseFlipped: boolean;
}

/**
 * Obecność domowników (geofencing sieciowy). Serwer rozpoznaje „dom/poza domem” po adresie IP,
 * z którego konto rozmawia z panelem: adres w domowej podsieci (LAN) = dom, spoza niej = poza domem.
 *
 * Zasada bezpieczeństwa: „dom” jest trwały — osoba przestaje być „w domu” dopiero po realnym
 * połączeniu spoza domu, albo (opcjonalnie) po `awayTimeoutMin` minutach ciszy. Dzięki temu
 * uśpiony w domu telefon nie zgłasza fałszywego wyjścia (np. nie uzbroi alarmu nad ranem).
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
    };
  }
  setConfig(c: Partial<PresenceConfig>): PresenceConfig {
    const clean: PresenceConfig = {
      homeCidrs: Array.from(new Set((Array.isArray(c.homeCidrs) ? c.homeCidrs : []).map((s) => String(s).trim()).filter(Boolean))),
      awayTimeoutMin: Math.max(0, Math.min(MAX_PRESENCE_TIMEOUT_MIN, Math.round(Number(c.awayTimeoutMin) || 0))),
    };
    this.db.setSetting(CONFIG_KEY, clean);
    // Zmiana podsieci może zmienić stany — przelicz, ale bez odpalania automatyzacji (to nie jest realne wyjście/przyjście).
    this.recompute(false);
    return clean;
  }

  /** Dom / poza domem / null (ignoruj: obecność wyłączona, loopback, nie-IPv4). */
  private classify(ip: string): 'home' | 'away' | null {
    const cfg = this.config();
    if (!cfg.homeCidrs.length) return null;
    const bare = String(ip || '').replace(/^::ffff:/i, '');
    if (!bare || bare === 'unknown' || bare === '127.0.0.1' || bare === '::1') return null;
    for (const cidr of cfg.homeCidrs) if (ipInCidr(bare, cidr)) return 'home';
    return 'away';
  }

  /** Aktywność konta z danego IP (z middleware HTTP / WS). */
  observe(accountId: number, ip: string): void {
    if (!Number.isFinite(accountId)) return;
    const cls = this.classify(ip);
    if (!cls) return;
    const st = this.states.get(accountId) ?? { lastHome: null, lastAway: null, home: false, since: null };
    if (cls === 'home') st.lastHome = this.now();
    else st.lastAway = this.now();
    this.states.set(accountId, st);
    this.recompute(true);
  }

  private derive(st: State, cfg: PresenceConfig, t: number): boolean {
    if (st.lastHome == null) return false;
    // realny dowód spoza domu nowszy niż z domu → poza domem
    if (st.lastAway != null && st.lastAway > st.lastHome) return false;
    // opcjonalny timeout ciszy z domowej sieci
    if (cfg.awayTimeoutMin > 0 && t - st.lastHome > cfg.awayTimeoutMin * 60_000) return false;
    return true;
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

  /** Przelicz stany; `fire` = odpalaj automatyzacje (false przy zmianie ustawień). */
  private recompute(fire: boolean): void {
    const cfg = this.config();
    const t = this.now();
    let liveCount = this.homeCount(); // stan sprzed zmian
    const flips: { id: number; home: boolean }[] = [];
    for (const [id, st] of this.states) {
      const home = this.derive(st, cfg, t);
      if (home !== st.home) {
        st.home = home;
        st.since = t;
        flips.push({ id, home });
      }
    }
    if (!flips.length) return;
    for (const f of flips) {
      const before = liveCount;
      liveCount += f.home ? 1 : -1;
      const houseFlipped = (before === 0 && liveCount === 1) || (before === 1 && liveCount === 0);
      const name = this.nameOf(f.id);
      const anyoneHome = liveCount > 0;
      this.events.broadcast({ type: 'presence', accountId: f.id, name, home: f.home, anyoneHome, homeCount: liveCount } satisfies PresenceChangedEvent);
      if (fire) this.onTransition?.({ accountId: f.id, name, home: f.home, anyoneHome, houseFlipped });
    }
  }

  snapshot(): PresenceSnapshot {
    const cfg = this.config();
    const iso = (ms: number | null | undefined) => (ms != null ? new Date(ms).toISOString() : null);
    const people: PersonPresence[] = this.accounts.list().map((a) => {
      const st = this.states.get(a.id);
      return {
        accountId: a.id,
        name: a.username,
        home: st?.home ?? false,
        seen: !!(st && (st.lastHome != null || st.lastAway != null)),
        since: iso(st?.since ?? null),
        lastHome: iso(st?.lastHome ?? null),
        lastAway: iso(st?.lastAway ?? null),
      };
    });
    return { configured: cfg.homeCidrs.length > 0, anyoneHome: this.anyoneHome(), homeCount: this.homeCount(), people };
  }
}
