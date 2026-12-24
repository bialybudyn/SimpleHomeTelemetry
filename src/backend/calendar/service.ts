import type { Db } from '../db';
import type { EventBus } from '../events';
import type { Notifier } from '../notifications';
import type { AccountStore } from '../accounts';
import { parseIcs } from './ics';
import {
  DEFAULT_CALENDAR_CONFIG,
  type CalendarConfig,
  type CalendarEvent,
  type CalendarSnapshot,
  type CalendarSource,
  type CalendarSourceStatus,
} from '../../app/models/calendar.models';

const CONFIG_PREFIX = 'calendar.config:';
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
 * Kalendarz domowy **per konto**: każdy użytkownik ma własne źródła iCal (read-only, np. „sekretny
 * adres" Google), widzi tylko swoje wydarzenia i dostaje swoje przypomnienia. Config trzymany pod
 * kluczem `calendar.config:<accountId>` (konto 0 = tryb bez logowania). Adresy iCal to sekrety:
 * tylko w bazie, nigdy w odpowiedziach API, logach ani zdarzeniach.
 */
export class CalendarService {
  /** accountId → (sourceId → wydarzenia). */
  private readonly byAccount = new Map<number, Map<string, CalendarEvent[]>>();
  private readonly statusByAccount = new Map<number, Map<string, CalendarSourceStatus>>();
  /** id wystąpienia → start (ms); przypomnienie raz. */
  private readonly reminded = new Map<string, number>();
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private refreshing = false;

  constructor(
    private readonly db: Db,
    private readonly events: EventBus,
    private readonly notifier: Notifier,
    private readonly accounts: AccountStore,
  ) {
    this.refreshTimer = setInterval(() => void this.refreshAll(), REFRESH_MS);
    this.refreshTimer.unref?.();
    this.tickTimer = setInterval(() => this.tickReminders(), TICK_MS);
    this.tickTimer.unref?.();
    setTimeout(() => void this.refreshAll(), 4000).unref?.();
  }

  stop(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.refreshTimer = null;
    this.tickTimer = null;
  }

  private configKey(accountId: number): string {
    return `${CONFIG_PREFIX}${accountId}`;
  }

  private rawConfig(accountId: number): CalendarConfig {
    const c = this.db.getSetting<CalendarConfig>(this.configKey(accountId), DEFAULT_CALENDAR_CONFIG);
    return {
      enabled: !!c.enabled,
      reminderLeadMin: clampInt(c.reminderLeadMin ?? DEFAULT_CALENDAR_CONFIG.reminderLeadMin, 0, 1440),
      horizonDays: clampInt(c.horizonDays ?? DEFAULT_CALENDAR_CONFIG.horizonDays, 1, 400),
      sources: Array.isArray(c.sources) ? c.sources : [],
    };
  }

  /** Konfiguracja konta dla panelu — bez sekretnych adresów (url puste; panel wkleja nowy, by zmienić). */
  config(accountId: number): CalendarConfig {
    const c = this.rawConfig(accountId);
    return { ...c, sources: c.sources.map((s) => ({ ...s, url: '' })) };
  }

  setConfig(accountId: number, patch: Partial<CalendarConfig>): CalendarConfig {
    const cur = this.rawConfig(accountId);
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
      const m = this.byAccount.get(accountId);
      const sm = this.statusByAccount.get(accountId);
      if (m) for (const id of [...m.keys()]) if (!keep.has(id)) m.delete(id);
      if (sm) for (const id of [...sm.keys()]) if (!keep.has(id)) sm.delete(id);
    }
    this.db.setSetting(this.configKey(accountId), next);
    void this.refreshOne(accountId);
    return this.config(accountId);
  }

  private eventsFor(accountId: number): CalendarEvent[] {
    const m = this.byAccount.get(accountId);
    if (!m) return [];
    const all: CalendarEvent[] = [];
    for (const list of m.values()) all.push(...list);
    all.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    return all;
  }

  /** Migawka dla konta: najbliższe wydarzenia + stan źródeł. */
  snapshot(accountId: number): CalendarSnapshot {
    const cfg = this.rawConfig(accountId);
    const now = Date.now();
    const events = this.eventsFor(accountId)
      .filter((e) => Date.parse(e.end) >= now)
      .slice(0, 100);
    const statusMap = this.statusByAccount.get(accountId);
    const sources = cfg.sources.map(
      (s) =>
        statusMap?.get(s.id) ?? {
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

  async refreshAccount(accountId: number): Promise<CalendarSnapshot> {
    await this.refreshOne(accountId);
    return this.snapshot(accountId);
  }

  /** Konta do odświeżenia/przypomnień: 0 (tryb otwarty) + realne konta + te z cache. */
  private accountIds(): number[] {
    const ids = new Set<number>([0]);
    try {
      for (const a of this.accounts.list()) ids.add(a.id);
    } catch {
      /* brak kont (tryb otwarty) */
    }
    for (const id of this.byAccount.keys()) ids.add(id);
    return [...ids];
  }

  private async refreshAll(): Promise<void> {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      for (const id of this.accountIds()) await this.refreshOne(id);
    } finally {
      this.refreshing = false;
    }
  }

  private async refreshOne(accountId: number): Promise<void> {
    const cfg = this.rawConfig(accountId);
    let m = this.byAccount.get(accountId);
    if (!m) {
      m = new Map();
      this.byAccount.set(accountId, m);
    }
    let sm = this.statusByAccount.get(accountId);
    if (!sm) {
      sm = new Map();
      this.statusByAccount.set(accountId, sm);
    }
    if (!cfg.enabled) {
      m.clear();
      sm.clear();
      for (const s of cfg.sources) sm.set(s.id, { id: s.id, name: s.name, color: s.color, enabled: s.enabled, ok: true, lastSync: null, error: null, eventCount: 0 });
      return;
    }
    const ids = new Set(cfg.sources.map((s) => s.id));
    for (const id of [...m.keys()]) if (!ids.has(id)) m.delete(id);
    for (const id of [...sm.keys()]) if (!ids.has(id)) sm.delete(id);
    const winEnd = new Date(Date.now() + cfg.horizonDays * DAY_MS);
    for (const src of cfg.sources) await this.refreshSource(accountId, src, winEnd, m, sm);
  }

  private async refreshSource(
    accountId: number,
    src: CalendarSource,
    winEnd: Date,
    m: Map<string, CalendarEvent[]>,
    sm: Map<string, CalendarSourceStatus>,
  ): Promise<void> {
    const status: CalendarSourceStatus = {
      id: src.id,
      name: src.name,
      color: src.color,
      enabled: src.enabled,
      ok: false,
      lastSync: sm.get(src.id)?.lastSync ?? null,
      error: null,
      eventCount: m.get(src.id)?.length ?? 0,
    };
    if (!src.enabled) {
      m.set(src.id, []);
      status.ok = true;
      status.eventCount = 0;
      sm.set(src.id, status);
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
          m.set(src.id, events);
          status.ok = true;
          status.lastSync = new Date().toISOString();
          status.eventCount = events.length;
        }
      }
    } catch (e) {
      const name = e instanceof Error ? e.name : '';
      errMsg = name === 'TimeoutError' ? 'Przekroczono czas pobierania' : 'Nie udało się pobrać kalendarza';
    }
    if (errMsg) {
      status.ok = false;
      status.error = errMsg;
      if (!m.has(src.id)) m.set(src.id, []);
      status.eventCount = m.get(src.id)?.length ?? 0;
    }
    sm.set(src.id, status);
  }

  private tickReminders(): void {
    const now = Date.now();
    this.pruneReminded(now);
    for (const accountId of this.accountIds()) {
      const cfg = this.rawConfig(accountId);
      if (!cfg.enabled || cfg.reminderLeadMin <= 0) continue;
      const leadMs = cfg.reminderLeadMin * 60_000;
      for (const ev of this.eventsFor(accountId)) {
        if (ev.allDay) continue;
        const start = Date.parse(ev.start);
        if (!Number.isFinite(start) || start <= now) continue;
        if (start - now > leadMs) continue;
        if (this.reminded.has(ev.id)) continue;
        this.reminded.set(ev.id, start);
        this.fireReminder(accountId, ev, start - now);
      }
    }
  }

  private fireReminder(accountId: number, ev: CalendarEvent, msUntil: number): void {
    const mins = Math.max(1, Math.round(msUntil / 60_000));
    let when = ev.start;
    try {
      when = new Date(ev.start).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Warsaw' });
    } catch {
      /* fallback: ISO */
    }
    const who = accountId ? (this.accounts.get(accountId)?.username ?? null) : null;
    const subject = who ? `Kalendarz (${who}): ${ev.title}` : `Kalendarz: ${ev.title}`;
    const message = `${ev.title} — ${when}${ev.location ? ` • ${ev.location}` : ''} (za ${mins} min)`;
    // powiadomienie push w apce (ntfy, jeden wspólny temat domu — podpisane czyje); web toast tylko do właściciela
    try {
      void this.notifier.system('calendar', 'info', subject, message);
    } catch {
      /* nie przerywaj tiku, gdy powiadomienia wyłączone */
    }
    this.events.broadcast({
      type: 'calendar_reminder',
      account: accountId,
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
