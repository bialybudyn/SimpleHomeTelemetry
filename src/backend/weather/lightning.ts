import { decodePng } from './png';

/**
 * Wyładowania atmosferyczne z systemu PERUN (IMGW-PIB): te same kafelki co warstwa „Wyładowania
 * atmosferyczne” na meteo.imgw.pl. Każdy kafelek to przezroczysty PNG ze znacznikami wyładowań
 * z 5 minut; serwer odczytuje znaczniki z obrazu (skupiska nieprzezroczystych pikseli → punkt).
 * Dane są dostępne z opóźnieniem ok. 5 min i przez kilka godzin wstecz.
 *
 * Komórki burzowe RDT (satelita, NWC SAF) — GeoJSON co 15 min z tego samego serwera.
 */

export const TILE_HOST = 'https://tilesources-a.imgw.pl';
export const LIGHTNING_ZOOM = 8;
const STEP_MS = 5 * 60_000;

export interface Strike {
  lat: number;
  lon: number;
  /** Koniec 5-minutowego okresu (ISO). */
  time: string;
  km: number;
}

export type FetchBuf = (url: string) => Promise<Buffer | null>;

/** GET → bufor; null przy 404 (brak danych dla tej chwili). */
export const fetchBuf: FetchBuf = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`IMGW: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
};

/** „20261215T180500” (UTC) dla chwili wyrównanej do 5 min. */
export function stamp(t: number): string {
  return new Date(t).toISOString().replace(/[-:]/g, '').slice(0, 15);
}

export function lightningTileUrl(st: string, z: number, x: number, y: number): string {
  return `${TILE_HOST}/tileserver.php?/index.json?/lightnings-5-minute-base-${st}Z/${z}/${y}/${x}.png`;
}

/** Szablon dla Leaflet (przeglądarka pobiera kafelki prosto z IMGW). */
export function lightningTileTemplate(st: string): string {
  return `${TILE_HOST}/tileserver.php?/index.json?/lightnings-5-minute-base-${st}Z/{z}/{y}/{x}.png`;
}

const toTile = (lat: number, lon: number, z: number) => {
  const n = 2 ** z;
  const x = ((lon + 180) / 360) * n;
  const r = (lat * Math.PI) / 180;
  const y = ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n;
  return { x, y };
};

const fromTile = (x: number, y: number, z: number) => {
  const n = 2 ** z;
  const lon = (x / n) * 360 - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;
  return { lat, lon };
};

export function distanceKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/** Środki skupisk nieprzezroczystych pikseli (współrzędne w pikselach kafelka). */
export function blobs(rgba: Buffer, w: number, h: number): { x: number; y: number }[] {
  const seen = new Uint8Array(w * h);
  const out: { x: number; y: number }[] = [];
  for (let i = 0; i < w * h; i++) {
    if (seen[i] || rgba[i * 4 + 3] < 40) continue;
    let sx = 0, sy = 0, n = 0;
    const stack = [i];
    seen[i] = 1;
    while (stack.length) {
      const p = stack.pop()!;
      const px = p % w, py = (p - px) / w;
      sx += px; sy += py; n++;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const qx = px + dx, qy = py + dy;
          if (qx < 0 || qy < 0 || qx >= w || qy >= h) continue;
          const q = qy * w + qx;
          if (!seen[q] && rgba[q * 4 + 3] >= 40) {
            seen[q] = 1;
            stack.push(q);
          }
        }
      }
    }
    out.push({ x: sx / n + 0.5, y: sy / n + 0.5 });
  }
  return out;
}

export class LightningSource {
  /** Ostatnia znana chwila z danymi + kiedy sprawdzona. */
  private latest: { st: string; checked: number } | null = null;
  private readonly tiles = new Map<string, { at: number; pts: { lat: number; lon: number }[] }>();

  constructor(
    private readonly fetch: FetchBuf = fetchBuf,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Najnowszy 5-minutowy okres z danymi (null = IMGW nic nie ma). */
  async latestStamp(): Promise<string | null> {
    const t = this.now();
    if (this.latest && t - this.latest.checked < 60_000) return this.latest.st;
    const base = Math.floor(t / STEP_MS) * STEP_MS;
    // Kafelek nad Polską jako próbka (z=5 obejmuje całą Polskę)
    for (let k = 0; k <= 4; k++) {
      const st = stamp(base - k * STEP_MS);
      const buf = await this.fetch(lightningTileUrl(st, 5, 17, 10));
      if (buf && buf.readUInt32BE(0) === 0x89504e47) {
        this.latest = { st, checked: t };
        return st;
      }
    }
    return null;
  }

  /** Ostatnie `count` okresów (od najnowszego). */
  async recentStamps(count: number): Promise<string[]> {
    const st = await this.latestStamp();
    if (!st) return [];
    const t0 = Date.parse(`${st.slice(0, 4)}-${st.slice(4, 6)}-${st.slice(6, 8)}T${st.slice(9, 11)}:${st.slice(11, 13)}:00Z`);
    return Array.from({ length: count }, (_, i) => stamp(t0 - i * STEP_MS));
  }

  private async tilePoints(st: string, x: number, y: number): Promise<{ lat: number; lon: number }[]> {
    const key = `${st}/${x}/${y}`;
    const hit = this.tiles.get(key);
    if (hit) return hit.pts;
    const buf = await this.fetch(lightningTileUrl(st, LIGHTNING_ZOOM, x, y));
    let pts: { lat: number; lon: number }[] = [];
    if (buf && buf.readUInt32BE(0) === 0x89504e47) {
      const png = decodePng(buf);
      pts = blobs(png.rgba, png.width, png.height).map((b) =>
        fromTile(x + b.x / png.width, y + b.y / png.height, LIGHTNING_ZOOM),
      );
    }
    this.tiles.set(key, { at: this.now(), pts });
    // Pamięć: tylko ostatnie ~2 h
    for (const [k, v] of this.tiles) if (this.now() - v.at > 2 * 3600_000) this.tiles.delete(k);
    return pts;
  }

  /** Wyładowania w promieniu `radiusKm` od punktu z ostatnich `minutes` minut (od najbliższego). */
  async near(home: { lat: number; lon: number }, radiusKm: number, minutes = 15): Promise<{ stamp: string | null; strikes: Strike[] }> {
    const stamps = await this.recentStamps(Math.max(1, Math.round(minutes / 5)));
    if (!stamps.length) return { stamp: null, strikes: [] };
    const dLat = radiusKm / 111;
    const dLon = radiusKm / (111 * Math.cos((home.lat * Math.PI) / 180));
    const a = toTile(home.lat + dLat, home.lon - dLon, LIGHTNING_ZOOM);
    const b = toTile(home.lat - dLat, home.lon + dLon, LIGHTNING_ZOOM);
    const strikes: Strike[] = [];
    for (const st of stamps) {
      const time = `${st.slice(0, 4)}-${st.slice(4, 6)}-${st.slice(6, 8)}T${st.slice(9, 11)}:${st.slice(11, 13)}:00Z`;
      for (let x = Math.floor(a.x); x <= Math.floor(b.x); x++) {
        for (let y = Math.floor(a.y); y <= Math.floor(b.y); y++) {
          for (const p of await this.tilePoints(st, x, y)) {
            const km = distanceKm(home, p);
            if (km <= radiusKm) strikes.push({ lat: Math.round(p.lat * 1000) / 1000, lon: Math.round(p.lon * 1000) / 1000, time, km: Math.round(km * 10) / 10 });
          }
        }
      }
    }
    strikes.sort((p, q) => p.km - q.km);
    return { stamp: stamps[0], strikes };
  }

  /** Komórki burzowe RDT (GeoJSON) z ostatniej godziny; null = brak danych. */
  async rdt(): Promise<{ time: string; geojson: unknown } | null> {
    const base = Math.floor(this.now() / (15 * 60_000)) * 15 * 60_000;
    for (let k = 0; k <= 4; k++) {
      const t = new Date(base - k * 15 * 60_000).toISOString();
      const st = t.replace(/[-:T]/g, '').slice(0, 12);
      for (const g of ['_MTG', '']) {
        const buf = await this.fetch(`${TILE_HOST}/vector/sat/rdt/${st}_RDT${g}_NWCSAF.json`);
        if (!buf) continue;
        try {
          const geojson = JSON.parse(buf.toString('utf8')) as { features?: unknown[] };
          if (Array.isArray(geojson.features)) return { time: t, geojson };
        } catch {
          // niepełny plik — następny termin
        }
      }
    }
    return null;
  }
}
