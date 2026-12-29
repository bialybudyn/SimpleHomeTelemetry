/**
 * Strefa wokół domu a niedokładność GPS. Czyste funkcje: odczyt rozstrzyga tylko wtedy, gdy mieści się
 * w strefie (albo poza nią) razem ze swoim błędem; reszta to „nie wiadomo” i niczego nie zmienia.
 */
export interface ZoneFix {
  distanceM: number;
  /** Promień błędu podany przez telefon; null = nieznany (traktujemy jak dokładny). */
  accuracyM: number | null;
  ts: number;
}

export function zonePosition(f: Pick<ZoneFix, 'distanceM' | 'accuracyM'>, radiusM: number): 'in' | 'out' | null {
  const acc = Math.max(0, f.accuracyM ?? 0);
  if (f.distanceM - acc > radiusM) return 'out';
  if (f.distanceM <= radiusM && acc <= Math.max(100, radiusM / 2)) return 'in';
  return null;
}

/** Wjazd do strefy rozpoznany później niż po tym czasie już nie zapala światła. */
const ENTRY_MAX_AGE_MS = 5 * 60_000;

export interface ZoneState {
  /** Od kiedy telefon jest poza strefą; null = jest w środku albo jeszcze nie wiadomo. */
  outsideSince: number | null;
  /** Czas ostatniego uwzględnionego odczytu. */
  lastTs: number;
}

export interface ZoneEntry {
  outsideMs: number;
  /** Wjazd świeży — można odpalić automatyzację. */
  fresh: boolean;
}

/** Przepuszcza odczyty przez strefę (mutuje `z`); zwraca ostatni wjazd, jeśli był. */
export function advanceZone(z: ZoneState, fixes: ZoneFix[], radiusM: number, now: number): ZoneEntry | null {
  let entry: ZoneEntry | null = null;
  for (const f of fixes) {
    if (f.ts < z.lastTs) continue;
    const pos = zonePosition(f, radiusM);
    if (!pos) continue;
    z.lastTs = f.ts;
    if (pos === 'out') {
      z.outsideSince ??= f.ts;
      entry = null; // wjechał i znów wyjechał — nieaktualne
    } else if (z.outsideSince !== null) {
      entry = { outsideMs: f.ts - z.outsideSince, fresh: now - f.ts <= ENTRY_MAX_AGE_MS };
      z.outsideSince = null;
    }
  }
  return entry;
}
