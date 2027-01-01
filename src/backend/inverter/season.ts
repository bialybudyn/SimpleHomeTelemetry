import type { TouSlot } from '../../app/models/inverter.models';

/**
 * Popołudniowa tania strefa taryfy G12 (PGE Dystrybucja): 13–15 od października do marca, 15–17 od kwietnia do września.
 * Nocna (22–6) jest przez cały rok taka sama, więc przesuwa się tylko przedział popołudniowy.
 */
const AFTERNOON_START = { winter: 13 * 60, summer: 15 * 60 };
const ZONE_MIN = 120;

const toMin = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const toText = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

export function season(now: Date): 'winter' | 'summer' {
  const month = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Warsaw', month: 'numeric' }).format(now));
  return month >= 4 && month <= 9 ? 'summer' : 'winter';
}

/**
 * Harmonogram z godzinami bieżącej pory roku albo null, gdy nie ma czego zmieniać. Rusza wyłącznie przedział ładowania
 * zaczynający się dokładnie o początku strefy z drugiej pory roku i jego koniec — inne układy użytkownika zostają.
 */
export function seasonalTou(tou: TouSlot[], now: Date): TouSlot[] | null {
  const to = season(now);
  const from = AFTERNOON_START[to === 'summer' ? 'winter' : 'summer'];
  const shift = AFTERNOON_START[to] - from;
  const i = tou.findIndex((s) => s.grid_charge && toMin(s.start) === from);
  const end = tou[i + 1];
  if (i < 0 || !end || end.grid_charge || toMin(end.start) > from + ZONE_MIN) return null;
  return tou.map((s, n) => (n === i || n === i + 1 ? { ...s, start: toText(toMin(s.start) + shift) } : s));
}

/**
 * Czy falownik jest w połowie zmiany `from` → `to` (przyjął część godzin albo połączenie padło w trakcie zapisu).
 * Każda inna różnica znaczy, że użytkownik zmienił harmonogram sam — wtedy go nie ruszamy.
 */
export function isHalfApplied(cur: TouSlot[], from: TouSlot[], to: TouSlot[]): boolean {
  const same = (a: TouSlot, b: TouSlot) => a.start === b.start && a.power === b.power && a.soc === b.soc && a.grid_charge === b.grid_charge;
  return cur.every((s, i) => same(s, from[i]) || same(s, to[i])) && !cur.every((s, i) => same(s, to[i]));
}

/** O ile minut zegar falownika ("RRRR-MM-DD GG:MM:SS", czas lokalny) różni się od czasu w Polsce; + = spieszy się. */
export function clockOffsetMin(inverterTime: string, now: Date): number {
  const local = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Warsaw', dateStyle: 'short', timeStyle: 'medium' }).format(now);
  const utc = (s: string) => Date.parse(`${s.replace(' ', 'T')}Z`);
  return Math.round((utc(inverterTime) - utc(local)) / 60_000);
}
