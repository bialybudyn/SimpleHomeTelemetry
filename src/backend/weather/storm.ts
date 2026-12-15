import type { Db } from '../db';
import type { AutomationLocation } from '../../app/models/automation.models';
import type { StormSettings, StormStatus } from '../../app/models/storm.models';
import { DEFAULT_STORM_SETTINGS, STORM_RADII } from '../../app/models/storm.models';
import { LightningSource, type Strike } from './lightning';
import { POWIATY } from './powiaty-data';

/**
 * Alarm burzowy: co 5 min sprawdza wyładowania PERUN wokół domu. Pierwsze wyładowanie w promieniu
 * alarmu uruchamia alarm JEDEN raz (powiadomienie, komunikat na TV, automatyzacje). Kolejne
 * wyładowania tej samej burzy już nic nie mówią; alarm „uzbraja się” ponownie dopiero po
 * godzinie bez wyładowań w promieniu.
 */

const KEY = 'storm_alarm';
const STATE_KEY = 'storm_alarm_state';
const HOME_KEY = 'automations.location';
const POLL_MS = 5 * 60_000;
/** Tyle ciszy w promieniu kończy burzę (następna może znów wywołać alarm). */
export const STORM_RESET_MS = 60 * 60_000;
/** Do podglądu: wyładowania w tym promieniu. */
const VIEW_KM = 100;

export class StormError extends Error {}

interface StormState {
  /** Alarm tej burzy już był (ISO) — null = czeka na burzę. */
  alarmedAt: string | null;
  /** Ostatnie wyładowanie w promieniu (ISO). */
  lastNearAt: string | null;
}

export type StormListener = (s: { km: number; strike: Strike; settings: StormSettings }) => void;

/** Środek powiatu (średnia wierzchołków granicy — wystarczy jako przybliżenie). */
export function powiatCenter(code: string): AutomationLocation | null {
  const p = POWIATY.find((x) => x[0] === code);
  if (!p) return null;
  let sx = 0, sy = 0, n = 0;
  for (const ring of p[2]) for (let i = 0; i < ring.length; i += 2) {
    sx += ring[i];
    sy += ring[i + 1];
    n++;
  }
  return n ? { lat: Math.round((sy / n) * 1e4) / 1e4, lon: Math.round((sx / n) * 1e4) / 1e4 } : null;
}

export function sanitizeStorm(v: unknown, prev: StormSettings): StormSettings {
  const o = (v ?? {}) as Partial<StormSettings>;
  const out = { ...prev };
  if (o.enabled !== undefined) out.enabled = o.enabled === true;
  if (o.notify !== undefined) out.notify = o.notify === true;
  if (o.announce !== undefined) out.announce = o.announce === true;
  if (o.radiusKm !== undefined) {
    const r = Number(o.radiusKm);
    if (!(STORM_RADII as readonly number[]).includes(r)) throw new StormError(`Promień: ${STORM_RADII.join(', ')} km.`);
    out.radiusKm = r;
  }
  return out;
}

export class StormWatch {
  private timer: ReturnType<typeof setInterval> | null = null;
  private nearest: Strike | null = null;
  private around = 0;
  private dataStamp: string | null = null;
  private checkedAt: string | null = null;
  private lastError: string | null = null;
  private readonly listeners: StormListener[] = [];
  private inflight: Promise<void> | null = null;

  constructor(
    private readonly db: Db,
    private readonly teryt: () => string | null,
    readonly source = new LightningSource(),
    private readonly now: () => number = () => Date.now(),
  ) {}

  settings(): StormSettings {
    return { ...DEFAULT_STORM_SETTINGS, ...this.db.getSetting<Partial<StormSettings>>(KEY, {}) };
  }

  setSettings(input: unknown): StormSettings {
    const next = sanitizeStorm(input, this.settings());
    this.db.setSetting(KEY, next);
    if (next.enabled) void this.check();
    return next;
  }

  /** Położenie domu: zapisane w panelu, a bez niego środek powiatu z ostrzeżeń IMGW. */
  home(): { lat: number; lon: number; source: 'home' | 'powiat' } | null {
    const saved = this.db.getSetting<AutomationLocation | null>(HOME_KEY, null);
    if (saved && Number.isFinite(saved.lat) && Number.isFinite(saved.lon)) return { lat: saved.lat, lon: saved.lon, source: 'home' };
    const t = this.teryt();
    const c = t ? powiatCenter(t) : null;
    return c ? { ...c, source: 'powiat' } : null;
  }

  /** Zapisuje położenie domu (też dla wschodu/zachodu słońca w automatyzacjach i harmonogramach). */
  setHome(lat: unknown, lon: unknown): void {
    const la = Number(lat), lo = Number(lon);
    if (!Number.isFinite(la) || !Number.isFinite(lo) || la < 48.5 || la > 55.2 || lo < 13.8 || lo > 24.5) {
      throw new StormError('Położenie poza Polską.');
    }
    this.db.setSetting(HOME_KEY, { lat: Math.round(la * 1e4) / 1e4, lon: Math.round(lo * 1e4) / 1e4 });
  }

  private state(): StormState {
    return this.db.getSetting<StormState>(STATE_KEY, { alarmedAt: null, lastNearAt: null });
  }

  status(): StormStatus {
    const st = this.state();
    return {
      settings: this.settings(),
      home: this.home(),
      nearest: this.nearest,
      within100: this.around,
      dataTime: this.dataStamp,
      checkedAt: this.checkedAt,
      alarmedAt: st.alarmedAt,
      lastNearAt: st.lastNearAt,
      error: this.lastError,
    };
  }

  onStorm(fn: StormListener): void {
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

  /** Jedno sprawdzenie naraz; równoległe wywołanie czeka na trwające i sprawdza jeszcze raz. */
  async check(): Promise<void> {
    while (this.inflight) await this.inflight;
    this.inflight = this.run().finally(() => (this.inflight = null));
    return this.inflight;
  }

  private async run(): Promise<void> {
    const s = this.settings();
    const home = this.home();
    if (!s.enabled || !home) return;
    try {
      const r = await this.source.near(home, VIEW_KM, 15);
      this.lastError = null;
      this.checkedAt = new Date(this.now()).toISOString();
      this.dataStamp = r.stamp;
      this.nearest = r.strikes[0] ?? null;
      this.around = r.strikes.length;
      const st = this.state();
      const close = r.strikes.filter((x) => x.km <= s.radiusKm);
      const t = this.now();
      if (close.length) {
        st.lastNearAt = new Date(t).toISOString();
        if (!st.alarmedAt) {
          st.alarmedAt = st.lastNearAt;
          this.db.setSetting(STATE_KEY, st);
          for (const fn of this.listeners) {
            try {
              fn({ km: close[0].km, strike: close[0], settings: s });
            } catch (err) {
              console.warn('[BURZA] Obsługa alarmu nieudana:', err);
            }
          }
          return;
        }
      } else if (st.alarmedAt && (!st.lastNearAt || t - Date.parse(st.lastNearAt) >= STORM_RESET_MS)) {
        // Burza minęła — następna znów wywoła alarm
        st.alarmedAt = null;
      }
      this.db.setSetting(STATE_KEY, st);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    }
  }
}
