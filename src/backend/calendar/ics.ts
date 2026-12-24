/**
 * Minimalny parser iCalendar (RFC 5545) — tyle, ile trzeba dla kalendarza domowego:
 * rozwijanie złożonych linii, VEVENT, DTSTART/DTEND/DURATION (DATE, UTC „Z", TZID przez Intl, floating),
 * podstawowe RRULE (DAILY/WEEKLY/MONTHLY/YEARLY + INTERVAL/COUNT/UNTIL/BYDAY) i EXDATE.
 * Zwraca rozwinięte wystąpienia przecinające okno [winStart, winEnd]. Bez zewnętrznych zależności.
 */

export interface IcsOccurrence {
  uid: string;
  title: string;
  start: Date;
  end: Date;
  allDay: boolean;
  location?: string;
}

interface Prop {
  name: string;
  params: Record<string, string>;
  value: string;
}

interface Rrule {
  freq: string;
  interval: number;
  count?: number;
  until?: Date;
  byday?: string[];
}

interface RawEvent {
  uid?: string;
  title?: string;
  location?: string;
  status?: string;
  start?: Date;
  end?: Date;
  allDay: boolean;
  durationMs?: number;
  rrule?: Rrule | null;
  exdates: number[];
}

const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const DAY_MS = 24 * 3600 * 1000;

/** Rozwijanie linii: kontynuacje zaczynają się spacją/tabem (RFC 5545 §3.1). */
function unfold(ics: string): string[] {
  const raw = ics.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const out: string[] = [];
  for (const line of raw) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && out.length) {
      out[out.length - 1] += line.slice(1);
    } else {
      out.push(line);
    }
  }
  return out;
}

function parseLine(line: string): Prop | null {
  const colon = line.indexOf(':');
  if (colon < 0) return null;
  const left = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const segs = left.split(';');
  const params: Record<string, string> = {};
  for (let i = 1; i < segs.length; i++) {
    const eq = segs[i].indexOf('=');
    if (eq > 0) params[segs[i].slice(0, eq).toUpperCase()] = segs[i].slice(eq + 1).replace(/^"|"$/g, '');
  }
  return { name: segs[0].toUpperCase(), params, value };
}

function unescapeText(v: string): string {
  return v.replace(/\\n/gi, '\n').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\');
}

/** O ile ms strefa wyprzedza UTC w danej chwili (dodatnie = na wschód od UTC). */
function zoneOffsetMs(tz: string, instant: Date): number {
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const map: Record<string, number> = {};
    for (const p of dtf.formatToParts(instant)) {
      if (p.type !== 'literal') map[p.type] = Number(p.value);
    }
    let hour = map['hour'];
    if (hour === 24) hour = 0;
    const asUtc = Date.UTC(map['year'], map['month'] - 1, map['day'], hour, map['minute'], map['second']);
    return asUtc - instant.getTime();
  } catch {
    return 0;
  }
}

/** Czas ścienny w strefie TZID → instant UTC (iteracja dla poprawności wokół zmiany czasu). */
function wallToUtc(y: number, mo: number, d: number, h: number, mi: number, s: number, tz: string): Date {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  let off = zoneOffsetMs(tz, new Date(guess));
  off = zoneOffsetMs(tz, new Date(guess - off));
  return new Date(guess - off);
}

function parseDate(value: string, params: Record<string, string>): { date: Date; allDay: boolean } | null {
  const v = value.trim();
  if (params['VALUE'] === 'DATE' || /^\d{8}$/.test(v)) {
    const y = +v.slice(0, 4);
    const mo = +v.slice(4, 6);
    const d = +v.slice(6, 8);
    if (!y) return null;
    return { date: new Date(y, mo - 1, d), allDay: true };
  }
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(v);
  if (!m) return null;
  const y = +m[1];
  const mo = +m[2];
  const d = +m[3];
  const h = +m[4];
  const mi = +m[5];
  const s = +m[6];
  if (m[7] === 'Z') return { date: new Date(Date.UTC(y, mo - 1, d, h, mi, s)), allDay: false };
  const tz = params['TZID'];
  if (tz) return { date: wallToUtc(y, mo, d, h, mi, s, tz), allDay: false };
  return { date: new Date(y, mo - 1, d, h, mi, s), allDay: false };
}

function parseDuration(v: string): number | null {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v.trim());
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const w = +(m[2] || 0);
  const d = +(m[3] || 0);
  const h = +(m[4] || 0);
  const mi = +(m[5] || 0);
  const s = +(m[6] || 0);
  return sign * ((((w * 7 + d) * 24 + h) * 60 + mi) * 60 + s) * 1000;
}

function parseRrule(v: string): Rrule | null {
  const o: Record<string, string> = {};
  for (const part of v.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) o[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1);
  }
  if (!o['FREQ']) return null;
  const r: Rrule = { freq: o['FREQ'].toUpperCase(), interval: Math.max(1, +(o['INTERVAL'] || 1) || 1) };
  if (o['COUNT']) r.count = +o['COUNT'];
  if (o['UNTIL']) {
    const pd = parseDate(o['UNTIL'], {});
    if (pd) r.until = pd.date;
  }
  if (o['BYDAY']) r.byday = o['BYDAY'].split(',').map((x) => x.trim().toUpperCase());
  return r;
}

function stripOrdinal(b: string): string {
  return b.replace(/^[+-]?\d+/, '');
}

/** Generator początków wystąpień (rosnąco) od baseStart. */
function* occurrenceStarts(baseStart: Date, rule: Rrule): Generator<Date> {
  const interval = rule.interval;
  if (rule.freq === 'WEEKLY' && rule.byday?.length) {
    const days = rule.byday
      .map((b) => WEEKDAYS.indexOf(stripOrdinal(b)))
      .filter((i) => i >= 0)
      .sort((a, b) => a - b);
    if (!days.length) {
      yield new Date(baseStart);
      return;
    }
    const base0 = new Date(baseStart.getFullYear(), baseStart.getMonth(), baseStart.getDate());
    const weekSunday = new Date(base0);
    weekSunday.setDate(base0.getDate() - base0.getDay());
    const hh = baseStart.getHours();
    const mm = baseStart.getMinutes();
    const ss = baseStart.getSeconds();
    for (;;) {
      for (const dow of days) {
        const d = new Date(weekSunday);
        d.setDate(weekSunday.getDate() + dow);
        d.setHours(hh, mm, ss, 0);
        if (d.getTime() >= baseStart.getTime()) yield new Date(d);
      }
      weekSunday.setDate(weekSunday.getDate() + 7 * interval);
    }
  } else {
    const cur = new Date(baseStart);
    for (;;) {
      yield new Date(cur);
      if (rule.freq === 'DAILY') cur.setDate(cur.getDate() + interval);
      else if (rule.freq === 'WEEKLY') cur.setDate(cur.getDate() + 7 * interval);
      else if (rule.freq === 'MONTHLY') cur.setMonth(cur.getMonth() + interval);
      else if (rule.freq === 'YEARLY') cur.setFullYear(cur.getFullYear() + interval);
      else return;
    }
  }
}

function expand(
  baseStart: Date,
  durMs: number,
  rule: Rrule,
  winStart: Date,
  winEnd: Date,
  exdates: number[],
): { start: Date; end: Date }[] {
  const out: { start: Date; end: Date }[] = [];
  const until = rule.until ? rule.until.getTime() : Infinity;
  const maxCount = rule.count ?? Infinity;
  let n = 0;
  let iter = 0;
  for (const s of occurrenceStarts(baseStart, rule)) {
    if (++iter > 20000) break;
    const t = s.getTime();
    if (n >= maxCount) break;
    if (t > until) break;
    n++;
    if (t > winEnd.getTime()) break;
    if (t + durMs >= winStart.getTime() && !exdates.includes(t)) out.push({ start: s, end: new Date(t + durMs) });
  }
  return out;
}

function emitEvent(cur: RawEvent, winStart: Date, winEnd: Date, out: IcsOccurrence[]): void {
  if (cur.status === 'CANCELLED' || !cur.start) return;
  const title = (cur.title || '(bez tytułu)').trim();
  const start = cur.start;
  let durMs: number;
  if (cur.end) durMs = cur.end.getTime() - start.getTime();
  else if (cur.durationMs != null) durMs = cur.durationMs;
  else durMs = cur.allDay ? DAY_MS : 0;
  if (durMs < 0) durMs = 0;
  const base = { uid: cur.uid || title, title, allDay: cur.allDay, location: cur.location };
  if (cur.rrule) {
    for (const occ of expand(start, durMs, cur.rrule, winStart, winEnd, cur.exdates)) {
      out.push({ ...base, start: occ.start, end: occ.end });
    }
  } else {
    const t = start.getTime();
    if (t + durMs >= winStart.getTime() && t <= winEnd.getTime() && !cur.exdates.includes(t)) {
      out.push({ ...base, start, end: new Date(t + durMs) });
    }
  }
}

/** Parsuje tekst .ics i zwraca wystąpienia przecinające okno [winStart, winEnd], posortowane rosnąco. */
export function parseIcs(ics: string, winStart: Date, winEnd: Date): IcsOccurrence[] {
  const out: IcsOccurrence[] = [];
  let cur: RawEvent | null = null;
  for (const line of unfold(ics)) {
    if (line === 'BEGIN:VEVENT') {
      cur = { allDay: false, exdates: [] };
      continue;
    }
    if (line === 'END:VEVENT') {
      if (cur) emitEvent(cur, winStart, winEnd, out);
      cur = null;
      continue;
    }
    if (!cur) continue;
    const p = parseLine(line);
    if (!p) continue;
    switch (p.name) {
      case 'UID':
        cur.uid = p.value.trim();
        break;
      case 'SUMMARY':
        cur.title = unescapeText(p.value);
        break;
      case 'LOCATION':
        cur.location = unescapeText(p.value) || undefined;
        break;
      case 'STATUS':
        cur.status = p.value.trim().toUpperCase();
        break;
      case 'DTSTART': {
        const d = parseDate(p.value, p.params);
        if (d) {
          cur.start = d.date;
          cur.allDay = d.allDay;
        }
        break;
      }
      case 'DTEND': {
        const d = parseDate(p.value, p.params);
        if (d) cur.end = d.date;
        break;
      }
      case 'DURATION': {
        const ms = parseDuration(p.value);
        if (ms != null) cur.durationMs = ms;
        break;
      }
      case 'RRULE':
        cur.rrule = parseRrule(p.value);
        break;
      case 'EXDATE': {
        for (const v of p.value.split(',')) {
          const d = parseDate(v, p.params);
          if (d) cur.exdates.push(d.date.getTime());
        }
        break;
      }
    }
  }
  out.sort((a, b) => a.start.getTime() - b.start.getTime());
  return out;
}
