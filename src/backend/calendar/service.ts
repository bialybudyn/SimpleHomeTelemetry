import type { Db } from '../db';
import type { EventBus } from '../events';
import type { Notifier } from '../notifications';
import { parseIcs } from './ics';
import {
  DEFAULT_CALENDAR_CONFIG,
  type CalendarConfig,
  type CalendarEvent,
  type CalendarSnapshot,
  type CalendarSource,
  type CalendarSourceStatus,
} from '../../app/models/calendar.models';

const CONFIG_KEY = 'calendar.config';
const REFRESH_MS = 15 * 60_000;
const TICK_MS = 30_000;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_EVENTS_PER_SOURCE = 300;
const DAY_MS = 24 * 3600 * 1000;
const DEFAULT_COLORS = ['#38bdf8', '#34d399', '#f472b6', '#fbbf24', '#a78bfa', '#fb7185', '#2dd4bf'];

function clampInt(n: unknown, min: number, max: number): number {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

/**
 * Kalendarz domowy: subskrypcja iCal (read-only, np. „sekretny adres" Google) konfigurowana w panelu.
 * Okresowo pobiera i parsuje źródła, trzyma najbliższe wydarzenia w pamięci, wysyła przypomnienia
 * (powiadomienie w apce przez notifier + toast w webie przez EventBus). Adresy iCal to sekrety:
 * trzymane tylko w bazie, nigdy nie trafiają do logów, odpowiedzi API ani zdarzeń.
 */
export class CalendarService {
  private readonly bySource = new Map<string, CalendarEvent[]>();
  private readonly statusBySource = new Map<string, CalendarSourceStatus>();
  /** id wystąpienia → start (ms); zapobiega wielokrotnemu przypomnieniu. */
  private readonly reminded = new Map<string, number>();
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private refreshing = false;

  constructor(
    private readonly db: Db,
    private readonly events: EventBus,
    private readonly notifier: Notifier,
  ) {
    this.refreshTimer = setInterval(() => void this.refreshAll(), REFRESH_MS);
    this.refreshTimer.unref?.();
    this.tickTimer = setInterval(() => this.tickReminders(), TICK_MS);
    this.tickTimer.unref?.();
    // pierwsze pobranie krótko po starcie (nie blokuje startu serwera)
    setTimeout(() => void this.refreshAll(), 4000).unref?.();
  }

  stop(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.refreshTimer = null;
    this.tickTimer = null;
  }

  private rawConfig(): CalendarConfig {
    const c = this.db.getSetting<CalendarConfig>(CONFIG_KEY, DEFAULT_CALENDAR_CONFIG);
    return {
      enabled: !!c.enabled,
      reminderLeadMin: clampInt(c.reminderLeadMin ?? DEFAULT_CALENDAR_CONFIG.reminderLeadMin, 0, 1440),
      horizonDays: clampInt(c.horizonDays ?? DEFAULT_CALENDAR_CONFIG.horizonDays, 1, 400),
      sources: Array.isArray(c.sources) ? c.sources : [],
    };
  }

  /** Konfiguracja dla panelu — bez sekretnych adresów (url puste; panel wkleja nowy, by zmienić). */
  config(): CalendarConfig {
    const c = this.rawConfig();
    return { ...c, sources: c.sources.map((s) => ({ ...s, url: '' })) };
  }

  setConfig(patch: Partial<CalendarConfig>): CalendarConfig {
    const cur = this.rawConfig();
    const next: CalendarConfig = {
      enabled: patch.enabled ?? cur.enabled,
      reminderLeadMin: clampInt(patch.reminderLeadMin ?? cur.reminderLeadMin, 0, 1440),
      horizonDays: clampInt(patch.horizonDays ?? cur.horizonDays, 1, 400),
      sources: cur.sources,
    };
    if (Array.isArray(patch.sources)) {
      const byId = new Map(cur.sources.map((s) => [s.id, s]));
      const out: CalendarSource[] = [];
      let colorIdx = 0;
      for (const raw of patch.sources) {
        const existing = raw.id ? byId.get(raw.id) : undefined;
        const url = raw.url && raw.url.trim() ? raw.url.trim() : (existing?.url ?? '');
        // potrzebny poprawny link http(s); bez niego źródło pomijamy
        if (!/^https?:\/\//i.test(url)) continue;
        out.push({
          id: existing?.id ?? crypto.randomUUID(),
          name: (raw.name?.trim() || existing?.name || 'Kalendarz').slice(0, 60),
          url,
          color: /^#[0-9a-fA-F]{6}$/.test(raw.color ?? '') ? raw.color : (existing?.color ?? DEFAULT_COLORS[colorIdx % DEFAULT_COLORS.length]),
          enabled: raw.enabled ?? existing?.enabled ?? true,
        });
        colorIdx++;
      }
      next.sources = out;
      const keep = new Set(out.map((s) => s.id));
      for (const id of [...this.bySource.keys()]) {
        if (!keep.has(id)) {
          this.bySource.delete(id);
          this.statusBySource.delete(id);
        }
      }
    }
    this.db.setSetting(CONFIG_KEY, next);
    void this.refreshAll();
    return this.config();
  }

  private allEvents(): CalendarEvent[] {
    const all: CalendarEvent[] = [];
    for (const list of this.bySource.values()) all.push(...list);
    all.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    return all;
  }

  /** Migawka dla panelu: najbliższe wydarzenia + stan źródeł. */
  snapshot(): CalendarSnapshot {
    const cfg = this.rawConfig();
    const now = Date.now();
    const events = this.allEvents()
      .filter((e) => Date.parse(e.end) >= now)
      .slice(0, 100);
    const sources = cfg.sources.map(
      (s) =>
        this.statusBySource.get(s.id) ?? {
          id: s.id,
          name: s.name,
          color: s.color,
          enabled: s.enabled,
          ok: false,
          lastSync: null,
          error: null,
          eventCount: 0,
        },
    );
    return { enabled: cfg.enabled, events, sources };
  }

  async refreshNow(): Promise<CalendarSnapshot> {
    await this.refreshAll();
    return this.snapshot();
  }

  private async refreshAll(): Promise<void> {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      const cfg = this.rawConfig();
      if (!cfg.enabled) {
        this.bySource.clear();
        for (const s of cfg.sources) {
          this.statusBySource.set(s.id, { id: s.id, name: s.name, color: s.color, enabled: s.enabled, ok: true, lastSync: null, error: null, eventCount: 0 });
        }
        return;
      }
      const winEnd = new Date(Date.now() + cfg.horizonDays * DAY_MS);
      for (const src of cfg.sources) {
        await this.refreshSource(src, winEnd);
      }
    } finally {
      this.refreshing = false;
    }
  }

  private async refreshSource(src: CalendarSource, winEnd: Date): Promise<void> {
    const status: CalendarSourceStatus = {
      id: src.id,
      name: src.name,
      color: src.color,
      enabled: src.enabled,
      ok: false,
      lastSync: this.statusBySource.get(src.id)?.lastSync ?? null,
      error: null,
      eventCount: this.bySource.get(src.id)?.length ?? 0,
    };
    if (!src.enabled) {
      this.bySource.set(src.id, []);
      status.ok = true;
      status.eventCount = 0;
      status.error = null;
      this.statusBySource.set(src.id, status);
      return;
    }
    const now = new Date();
    let errMsg: string | null = null;
    try {
      const res = await fetch(src.url, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        redirect: 'follow',
        headers: { 'User-Agent': 'SimpleHome-Calendar', Accept: 'text/calendar, text/plain;q=0.9, */*;q=0.8' },
      });
      if (!res.ok) {
        errMsg = `Błąd serwera kalendarza (HTTP ${res.status})`;
      } else {
        const text = await res.text();
        if (!/BEGIN:VCALENDAR/i.test(text)) {
          errMsg = 'To nie jest plik iCal (.ics)';
        } else {
          const occ = parseIcs(text, now, winEnd).slice(0, MAX_EVENTS_PER_SOURCE);
          const events: CalendarEvent[] = occ.map((o) => ({
            id: `${src.id}:${o.uid}:${o.start.toISOString()}`,
            sourceId: src.id,
            sourceName: src.name,
            color: src.color,
            title: o.title,
            start: o.start.toISOString(),
            end: o.end.toISOString(),
            allDay: o.allDay,
            location: o.location,
          }));
          this.bySource.set(src.id, events);
          status.ok = true;
          status.lastSync = new Date().toISOString();
          status.eventCount = events.length;
          status.error = null;
        }
      }
    } catch (e) {
      // komunikaty bez adresu URL (sekret!)
      const name = e instanceof Error ? e.name : '';
      errMsg = name === 'TimeoutError' ? 'Przekroczono czas pobierania' : 'Nie udało się pobrać kalendarza';
    }
    if (errMsg) {
      status.ok = false;
      status.error = errMsg;
      // zachowujemy poprzednie wydarzenia (jeśli były), nie czyścimy przy chwilowym błędzie
      if (!this.bySource.has(src.id)) this.bySource.set(src.id, []);
      status.eventCount = this.bySource.get(src.id)?.length ?? 0;
    }
    this.statusBySource.set(src.id, status);
  }

  private tickReminders(): void {
    const cfg = this.rawConfig();
    const now = Date.now();
    this.pruneReminded(now);
    if (!cfg.enabled || cfg.reminderLeadMin <= 0) return;
    const leadMs = cfg.reminderLeadMin * 60_000;
    for (const ev of this.allEvents()) {
      if (ev.allDay) continue; // przypomnienia tylko dla wydarzeń z godziną
      const start = Date.parse(ev.start);
      if (!Number.isFinite(start) || start <= now) continue;
      if (start - now > leadMs) continue;
      if (this.reminded.has(ev.id)) continue;
      this.reminded.set(ev.id, start);
      this.fireReminder(ev, start - now);
    }
  }

  private fireReminder(ev: CalendarEvent, msUntil: number): void {
    const mins = Math.max(1, Math.round(msUntil / 60_000));
    let when = ev.start;
    try {
      when = new Date(ev.start).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Warsaw' });
    } catch {
      /* fallback: ISO */
    }
    const subject = `Kalendarz: ${ev.title}`;
    const message = `${ev.title} — ${when}${ev.location ? ` • ${ev.location}` : ''} (za ${mins} min)`;
    // powiadomienie push w apce (ntfy) — kategoria „calendar"
    try {
      void this.notifier.system('calendar', 'info', subject, message);
    } catch {
      /* nie przerywaj tiku, gdy powiadomienia są wyłączone */
    }
    // toast/alert w webie — panel nasłuchuje 'calendar_reminder'
    this.events.broadcast({
      type: 'calendar_reminder',
      id: ev.id,
      title: ev.title,
      start: ev.start,
      location: ev.location ?? null,
      minutes: mins,
      sourceName: ev.sourceName,
      color: ev.color,
    });
  }

  private pruneReminded(now: number): void {
    for (const [id, start] of this.reminded) {
      if (start < now - 2 * 3600_000) this.reminded.delete(id);
    }
  }
}
