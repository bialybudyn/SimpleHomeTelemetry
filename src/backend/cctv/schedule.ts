import type { Db } from '../db';
import { sunTimes } from '../rules/sun';
import { DEFAULT_AUTOMATION_LOCATION, type AutomationLocation } from '../../app/models/automation.models';
import { SCHEDULE_KINDS, type CameraSchedule, type ScheduleState } from '../../app/models/cctv-schedule.models';
import { CctvValidationError } from './errors';

/** Lokalizacja do wschodu/zachodu słońca — ta sama co w automatyzacjach. */
export function scheduleLocation(db: Pick<Db, 'getSetting'>): AutomationLocation {
  return db.getSetting<AutomationLocation>('automations.location', DEFAULT_AUTOMATION_LOCATION);
}

const DAY_MS = 86_400_000;

function at(day: Date, hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m).getTime();
}

function addDays(day: Date, n: number): Date {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + n);
}

/** Okno harmonogramu zaczynające się w dniu `day` (lokalna północ) albo null (dzień pominięty, noc polarna). */
function windowOn(s: CameraSchedule, day: Date, loc: AutomationLocation): [number, number] | null {
  if (s.days?.length && !s.days.includes(day.getDay())) return null;
  const off = (s.offset_min ?? 0) * 60_000;
  const sun = (d: Date) => sunTimes(new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12), loc.lat, loc.lon);
  switch (s.kind) {
    case 'always':
      return [day.getTime(), addDays(day, 1).getTime()];
    case 'hours': {
      if (!s.from || !s.to) return [day.getTime(), addDays(day, 1).getTime()];
      const start = at(day, s.from);
      let end = at(day, s.to);
      if (end <= start) end = at(addDays(day, 1), s.to);
      return [start, end];
    }
    case 'day': {
      const t = sun(day);
      return t.sunrise && t.sunset ? [t.sunrise.getTime() - off, t.sunset.getTime() + off] : null;
    }
    case 'night': {
      const a = sun(day).sunset;
      const b = sun(addDays(day, 1)).sunrise;
      return a && b ? [a.getTime() - off, b.getTime() + off] : null;
    }
  }
}

/** Scalone okna od wczoraj do `daysAhead` dni naprzód. */
function windows(s: CameraSchedule, now: Date, loc: AutomationLocation, daysAhead: number): [number, number][] {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const raw: [number, number][] = [];
  for (let i = -1; i <= daysAhead; i++) {
    const w = windowOn(s, addDays(today, i), loc);
    if (w && w[1] > w[0]) raw.push(w);
  }
  raw.sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const w of raw) {
    const last = out.at(-1);
    if (last && w[0] <= last[1]) last[1] = Math.max(last[1], w[1]);
    else out.push([...w]);
  }
  return out;
}

/** Czy harmonogram obejmuje chwilę `now`. Brak harmonogramu = zawsze. */
export function scheduleActive(s: CameraSchedule | undefined, now: Date, loc: AutomationLocation): boolean {
  if (!s || (s.kind === 'always' && !s.days?.length)) return true;
  const t = now.getTime();
  return windows(s, now, loc, 1).some(([a, b]) => t >= a && t < b);
}

/** Stan teraz i najbliższa zmiana (w ciągu 8 dni). */
export function scheduleState(s: CameraSchedule | undefined, now: Date, loc: AutomationLocation): ScheduleState {
  if (!s || (s.kind === 'always' && !s.days?.length)) return { active: true, next: null };
  const t = now.getTime();
  const ws = windows(s, now, loc, 8);
  const cur = ws.find(([a, b]) => t >= a && t < b);
  if (cur) return { active: true, next: cur[1] - t < 9 * DAY_MS ? new Date(cur[1]).toISOString() : null };
  const nx = ws.find(([a]) => a > t);
  return { active: false, next: nx ? new Date(nx[0]).toISOString() : null };
}

/** Walidacja harmonogramu z formularza. undefined = bez zmian, null/'always' bez dni = całą dobę (usuń). */
export function sanitizeSchedule(v: unknown): CameraSchedule | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  if (typeof v !== 'object') throw new CctvValidationError('Nieprawidłowy harmonogram.');
  const b = v as Record<string, unknown>;
  const kind = String(b['kind'] ?? '') as CameraSchedule['kind'];
  if (!SCHEDULE_KINDS.includes(kind)) throw new CctvValidationError('Nieznany rodzaj harmonogramu.');
  const out: CameraSchedule = { kind };
  const days = Array.isArray(b['days']) ? [...new Set(b['days'].map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort() : [];
  if (Array.isArray(b['days']) && !days.length) throw new CctvValidationError('Zaznacz co najmniej jeden dzień.');
  if (days.length && days.length < 7) out.days = days;
  if (kind === 'hours') {
    const hhmm = (x: unknown) => {
      const t = String(x ?? '').trim();
      if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(t)) throw new CctvValidationError('Godziny harmonogramu w formacie GG:MM.');
      return t.padStart(5, '0');
    };
    out.from = hhmm(b['from']);
    out.to = hhmm(b['to']);
  }
  if (kind === 'night' || kind === 'day') {
    const off = Math.round(Number(b['offset_min'] ?? 0));
    if (!Number.isFinite(off) || off < -180 || off > 180) throw new CctvValidationError('Zapas: od −180 do 180 minut.');
    if (off) out.offset_min = off;
  }
  if (out.kind === 'always' && !out.days) return undefined;
  return out;
}
