/**
 * Naziemne stacje jakości powietrza (dane GIOŚ przez OpenAQ v3).
 *
 * api.gios.gov.pl blokuje klientów serwerowych (ochrona anty-bot), a starsze
 * otwarte usługi GIOŚ wycofano 30.06.2025. OpenAQ agreguje dane polskich
 * rządowych stacji (GIOŚ). Klucz API wyłącznie ze zmiennej środowiskowej
 * OPENAQ_API_KEY (nigdy w repozytorium). Limit OpenAQ to 60 żądań/min, więc
 * pobieramy najnowsze pomiary dla ograniczonej liczby najświeższych stacji.
 */
import { config } from '../config';

export interface GiosStationPoint {
  id: number;
  name: string;
  city: string;
  lat: number;
  lon: number;
  index: string | null;
  pm25: number | null;
  pm10: number | null;
  time: string | null;
}

const GIOS_MAX_STATIONS = 50;
const TTL_MS = 30 * 60 * 1000;
let cache: { stations: GiosStationPoint[]; updated: string } | null = null;
let cacheTs = 0;

async function fetchJson(url: string, timeoutMs: number, headers: Record<string, string>): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { Accept: 'application/json', ...headers }, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Indeks jakości powietrza (skala GIOŚ) z PM2.5 (µg/m³); fallback PM10. */
export function airIndexFromPm(pm25: number | null, pm10: number | null): string | null {
  const pick = (v: number, bands: [number, string][]): string => {
    for (const [thr, label] of bands) if (v <= thr) return label;
    return 'Bardzo zły';
  };
  if (pm25 !== null) {
    return pick(pm25, [
      [13, 'Bardzo dobry'],
      [35, 'Dobry'],
      [55, 'Umiarkowany'],
      [75, 'Dostateczny'],
      [110, 'Zły'],
    ]);
  }
  if (pm10 !== null) {
    return pick(pm10, [
      [20, 'Bardzo dobry'],
      [50, 'Dobry'],
      [80, 'Umiarkowany'],
      [110, 'Dostateczny'],
      [150, 'Zły'],
    ]);
  }
  return null;
}

/** Mapowanie z ograniczoną równoległością (nie zalewamy API OpenAQ). */
async function mapWithConcurrency<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let idx = 0;
  const worker = async (): Promise<void> => {
    while (idx < items.length) {
      const cur = idx++;
      try {
        await fn(items[cur]);
      } catch {
        /* pojedyncza stacja może się nie powieść — pomijamy */
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
}

export async function fetchGiosStations(): Promise<{ stations: GiosStationPoint[]; updated: string; stale?: boolean }> {
  const now = Date.now();
  if (cache && now - cacheTs < TTL_MS) return cache;

  const apiKey = config.openaqApiKey;
  if (!apiKey) throw new Error('Brak OPENAQ_API_KEY w środowisku');
  const authHeaders = { 'X-API-Key': apiKey };

  try {
    // 1. Lista polskich lokalizacji (jedno żądanie). OpenAQ agreguje dane stacji GIOŚ.
    const raw = (await fetchJson('https://api.openaq.org/v3/locations?iso=PL&limit=1000', 15000, authHeaders)) as {
      results?: Array<{
        id: number;
        name?: string;
        locality?: string | null;
        coordinates?: { latitude?: number; longitude?: number } | null;
        datetimeLast?: { utc?: string } | null;
        sensors?: Array<{ id: number; parameter?: { name?: string } }>;
      }>;
    };
    const list = raw?.results ?? [];

    // Tylko świeże stacje (pomiar w ostatnich 30 dniach) z czujnikiem PM i współrzędnymi.
    const cutoff = now - 30 * 24 * 60 * 60 * 1000;
    type Prep = { st: GiosStationPoint; sensorParam: Map<number, string>; last: number };
    const prep: Prep[] = [];
    for (const loc of list) {
      const lat = Number(loc.coordinates?.latitude);
      const lon = Number(loc.coordinates?.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const dl = loc.datetimeLast?.utc;
      const lastTs = dl ? new Date(dl).getTime() : 0;
      if (!lastTs || lastTs < cutoff) continue;
      const sensorParam = new Map<number, string>();
      let hasPm = false;
      for (const s of loc.sensors ?? []) {
        const p = s.parameter?.name || '';
        sensorParam.set(s.id, p);
        if (p === 'pm25' || p === 'pm10') hasPm = true;
      }
      if (!hasPm) continue;
      prep.push({
        st: { id: loc.id, name: loc.name || `Stacja ${loc.id}`, city: loc.locality || '', lat, lon, index: null, pm25: null, pm10: null, time: null },
        sensorParam,
        last: lastTs,
      });
    }

    // Najświeższe najpierw, ogranicz liczbę (limit OpenAQ 60 żądań/min).
    prep.sort((a, b) => b.last - a.last);
    const selected = prep.slice(0, GIOS_MAX_STATIONS);

    // 2. Najnowsze pomiary per lokalizacja (ograniczona równoległość).
    await mapWithConcurrency(selected, 5, async (p) => {
      const latest = (await fetchJson(`https://api.openaq.org/v3/locations/${p.st.id}/latest`, 10000, authHeaders)) as {
        results?: Array<{ sensorsId?: number; value?: number; datetime?: { utc?: string } }>;
      };
      for (const r of latest?.results ?? []) {
        const param = p.sensorParam.get(Number(r.sensorsId));
        const val = typeof r.value === 'number' ? r.value : null;
        if (val === null) continue;
        if (param === 'pm25') p.st.pm25 = Math.round(val * 10) / 10;
        else if (param === 'pm10') p.st.pm10 = Math.round(val * 10) / 10;
        const t = r.datetime?.utc;
        if (t && (!p.st.time || t > p.st.time)) p.st.time = t;
      }
      p.st.index = airIndexFromPm(p.st.pm25, p.st.pm10);
    });

    const stations = selected.map((p) => p.st).filter((s) => s.pm25 !== null || s.pm10 !== null);
    const payload = { stations, updated: new Date().toISOString() };
    cache = payload;
    cacheTs = now;
    return payload;
  } catch (err) {
    if (cache) return { ...cache, stale: true };
    throw err;
  }
}
