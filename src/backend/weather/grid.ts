/**
 * Siatki pogodowe nad Polską z Open-Meteo (dane otwarte CC BY 4.0, bez klucza API).
 * Pobieramy całą siatkę jednym zapytaniem multi-location i cache'ujemy w pamięci na
 * 30 minut — żeby zmieścić się w limitach darmowego API i nie obciążać przeglądarki.
 *
 * Warstwy: temperatura (heatmapa/kontury), wiatr (format leaflet-velocity),
 * jakość powietrza (European AQI) oraz dane punktowe na żądanie (klik na mapie).
 */

export interface TempGridPoint {
  lat: number;
  lon: number;
  temp: number;
}

export interface AqGridPoint {
  lat: number;
  lon: number;
  aqi: number | null;
}

export interface GridMeta {
  nx: number;
  ny: number;
  lonMin: number;
  latMin: number;
  lonStep: number;
  latStep: number;
}

export interface PointWeather {
  lat: number;
  lon: number;
  temp: number | null;
  humidity: number | null;
  windSpeed: number | null;
  windDir: number | null;
  aqi: number | null;
  pm25: number | null;
  pm10: number | null;
}

const TTL_MS = 30 * 60 * 1000;

// Kroki siatki. Szerokość (lat) gęstsza niż długość (lon): w odwzorowaniu Web
// Mercator stopień szerokości zajmuje więcej pikseli w pionie, więc przy równych
// krokach heatmapa układa się w poziome pasy. Gęstsza siatka w pionie wyrównuje
// odstępy pikselowe i daje gładkie przejścia konturów.
const GRID_LAT_STEP = 0.4;
const GRID_LON_STEP = 0.6;

/** Siatka punktów nad Polską (bbox ~49–54,5°N, 14,1–24,2°E). */
function buildPolandGrid(latStep = GRID_LAT_STEP, lonStep = GRID_LON_STEP): { lats: number[]; lons: number[] } {
  const lats: number[] = [];
  const lons: number[] = [];
  for (let la = 49.0; la <= 54.5 + 1e-9; la += latStep) lats.push(Math.round(la * 100) / 100);
  for (let lo = 14.1; lo <= 24.2 + 1e-9; lo += lonStep) lons.push(Math.round(lo * 100) / 100);
  return { lats, lons };
}

function gridCsvParams(): { lats: number[]; lons: number[]; latParams: number[]; lonParams: number[] } {
  const { lats, lons } = buildPolandGrid();
  const latParams: number[] = [];
  const lonParams: number[] = [];
  for (const la of lats) {
    for (const lo of lons) {
      latParams.push(la);
      lonParams.push(lo);
    }
  }
  return { lats, lons, latParams, lonParams };
}

/** Metadane siatki do odtworzenia regularnej macierzy po stronie klienta (kontury/izopasma). */
export function gridMeta(): GridMeta {
  const { lats, lons } = buildPolandGrid();
  return {
    nx: lons.length,
    ny: lats.length,
    lonMin: lons[0],
    latMin: lats[0],
    lonStep: GRID_LON_STEP,
    latStep: GRID_LAT_STEP,
  };
}

export async function openMeteoJson(url: string, timeoutMs = 15000): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: controller.signal });
    if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// --- Temperatura ---
let tempCache: { points: TempGridPoint[]; updated: string } | null = null;
let tempCacheTs = 0;

export async function fetchTemperatureGrid(): Promise<{ points: TempGridPoint[]; updated: string; stale?: boolean }> {
  const now = Date.now();
  if (tempCache && now - tempCacheTs < TTL_MS) return tempCache;
  try {
    const { latParams, lonParams } = gridCsvParams();
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${latParams.join(',')}` +
      `&longitude=${lonParams.join(',')}&current=temperature_2m&timezone=UTC`;
    const raw = await openMeteoJson(url);
    const arr = (Array.isArray(raw) ? raw : [raw]) as Array<{ latitude?: number; longitude?: number; current?: { temperature_2m?: number } }>;
    const points: TempGridPoint[] = [];
    for (const item of arr) {
      const t = item?.current?.temperature_2m;
      if (typeof item?.latitude === 'number' && typeof item?.longitude === 'number' && typeof t === 'number') {
        points.push({ lat: item.latitude, lon: item.longitude, temp: Math.round(t * 10) / 10 });
      }
    }
    const payload = { points, updated: new Date().toISOString() };
    tempCache = payload;
    tempCacheTs = now;
    return payload;
  } catch (err) {
    if (tempCache) return { ...tempCache, stale: true };
    throw err;
  }
}

// --- Wiatr (format zgodny z leaflet-velocity) ---
let windCache: { data: unknown; updated: string } | null = null;
let windCacheTs = 0;

export async function fetchWindGrid(): Promise<{ data: unknown; updated: string; stale?: boolean }> {
  const now = Date.now();
  if (windCache && now - windCacheTs < TTL_MS) return windCache;
  try {
    const { lats, lons, latParams, lonParams } = gridCsvParams();
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${latParams.join(',')}` +
      `&longitude=${lonParams.join(',')}&current=wind_speed_10m,wind_direction_10m&wind_speed_unit=ms&timezone=UTC`;
    const raw = await openMeteoJson(url);
    const arr = (Array.isArray(raw) ? raw : [raw]) as Array<{ current?: { wind_speed_10m?: number; wind_direction_10m?: number } }>;

    const nx = lons.length;
    const ny = lats.length;
    const uData: number[] = new Array(nx * ny).fill(0);
    const vData: number[] = new Array(nx * ny).fill(0);

    // Siatka żądana jako (lat rosnąco) × (lon rosnąco). leaflet-velocity oczekuje
    // wierszy od północy (la1) na południe, więc odwracamy indeks szerokości.
    for (let iLat = 0; iLat < ny; iLat++) {
      for (let iLon = 0; iLon < nx; iLon++) {
        const item = arr[iLat * nx + iLon];
        const speed = Number(item?.current?.wind_speed_10m ?? 0);
        const dirDeg = Number(item?.current?.wind_direction_10m ?? 0);
        const rad = (dirDeg * Math.PI) / 180;
        // Kierunek meteo = skąd wieje; składowe wektora dokąd wieje:
        const u = -speed * Math.sin(rad);
        const v = -speed * Math.cos(rad);
        const rowFromNorth = ny - 1 - iLat;
        const idx = rowFromNorth * nx + iLon;
        uData[idx] = Math.round(u * 100) / 100;
        vData[idx] = Math.round(v * 100) / 100;
      }
    }

    const refTime = new Date().toISOString();
    const commonHeader = {
      nx,
      ny,
      lo1: lons[0],
      lo2: lons[nx - 1],
      la1: lats[ny - 1],
      la2: lats[0],
      dx: GRID_LON_STEP,
      dy: GRID_LAT_STEP,
      refTime,
      forecastTime: 0,
    };
    const data = [
      { header: { ...commonHeader, parameterCategory: 2, parameterNumber: 2, parameterNumberName: 'eastward_wind', parameterUnit: 'm.s-1' }, data: uData },
      { header: { ...commonHeader, parameterCategory: 2, parameterNumber: 3, parameterNumberName: 'northward_wind', parameterUnit: 'm.s-1' }, data: vData },
    ];
    const payload = { data, updated: refTime };
    windCache = payload;
    windCacheTs = now;
    return payload;
  } catch (err) {
    if (windCache) return { ...windCache, stale: true };
    throw err;
  }
}

// --- Europa: temperatura, wiatr i ciśnienie (izobary) jedną siatką ---

/** Siatka nad Europą z Islandią i wschodnim Atlantykiem (35–71°N, 27,5°W–42,5°E), 2° × 2,5° = 551 punktów. Pole ciśnienia jest gładkie, więc to wystarcza na izobary. */
export const EUROPE_GRID: GridMeta = { nx: 29, ny: 19, lonMin: -27.5, latMin: 35, lonStep: 2.5, latStep: 2 };
const EUROPE_TTL_MS = 60 * 60 * 1000;

export interface EuropeGrid {
  grid: GridMeta;
  /** Wartości w kolejności: szerokość rosnąco, w wierszu długość rosnąco (jak siatka Polski). */
  temp: (number | null)[];
  pressure: (number | null)[];
  /** Wiatr w formacie leaflet-velocity (m/s). */
  wind: unknown;
  updated: string;
  stale?: boolean;
}

/** Składowe u/v z prędkości i kierunku meteo (skąd wieje) w formacie leaflet-velocity: wiersze od północy. */
export function velocityData(speed: (number | null)[], dir: (number | null)[], g: GridMeta, refTime: string): unknown {
  const { nx, ny } = g;
  const u = new Array<number>(nx * ny).fill(0);
  const v = new Array<number>(nx * ny).fill(0);
  for (let iLat = 0; iLat < ny; iLat++) {
    for (let iLon = 0; iLon < nx; iLon++) {
      const i = iLat * nx + iLon;
      const sp = speed[i] ?? 0;
      const rad = ((dir[i] ?? 0) * Math.PI) / 180;
      const idx = (ny - 1 - iLat) * nx + iLon;
      u[idx] = Math.round(-sp * Math.sin(rad) * 100) / 100;
      v[idx] = Math.round(-sp * Math.cos(rad) * 100) / 100;
    }
  }
  const header = {
    nx, ny, lo1: g.lonMin, lo2: g.lonMin + (nx - 1) * g.lonStep, la1: g.latMin + (ny - 1) * g.latStep, la2: g.latMin,
    dx: g.lonStep, dy: g.latStep, refTime, forecastTime: 0,
  };
  return [
    { header: { ...header, parameterCategory: 2, parameterNumber: 2, parameterNumberName: 'eastward_wind', parameterUnit: 'm.s-1' }, data: u },
    { header: { ...header, parameterCategory: 2, parameterNumber: 3, parameterNumberName: 'northward_wind', parameterUnit: 'm.s-1' }, data: v },
  ];
}

let europeCache: EuropeGrid | null = null;
let europeCacheTs = 0;
let europeInflight: Promise<EuropeGrid> | null = null;

/** Zapas, gdy GFS jest niedostępny: Europa z Open-Meteo (551 lokalizacji to 551 zapytań w limicie Open-Meteo). */
async function fetchOpenMeteoEurope(): Promise<EuropeGrid> {
  const now = Date.now();
  if (europeCache && now - europeCacheTs < EUROPE_TTL_MS) return europeCache;
  europeInflight ??= (async () => {
    try {
      const g = EUROPE_GRID;
      const la: number[] = [];
      const lo: number[] = [];
      for (let y = 0; y < g.ny; y++) for (let x = 0; x < g.nx; x++) { la.push(g.latMin + y * g.latStep); lo.push(g.lonMin + x * g.lonStep); }
      const url =
        `https://api.open-meteo.com/v1/forecast?latitude=${la.join(',')}&longitude=${lo.join(',')}` +
        `&current=temperature_2m,pressure_msl,wind_speed_10m,wind_direction_10m&wind_speed_unit=ms&timezone=UTC`;
      const raw = await openMeteoJson(url, 30000);
      const arr = (Array.isArray(raw) ? raw : [raw]) as Array<{ current?: Record<string, unknown> }>;
      const pick = (k: string): (number | null)[] =>
        la.map((_, i) => { const v = arr[i]?.current?.[k]; return typeof v === 'number' ? Math.round(v * 10) / 10 : null; });
      const updated = new Date().toISOString();
      europeCache = {
        grid: g, temp: pick('temperature_2m'), pressure: pick('pressure_msl'),
        wind: velocityData(pick('wind_speed_10m'), pick('wind_direction_10m'), g, updated), updated,
      };
      europeCacheTs = Date.now();
      return europeCache;
    } catch (err) {
      if (europeCache) return { ...europeCache, stale: true };
      throw err;
    } finally {
      europeInflight = null;
    }
  })();
  return europeInflight;
}

// --- Cały świat: model GFS (NOAA) z serwera ERDDAP PacIOOS, jednym zapytaniem ---

const GFS_ERDDAP = 'https://pae-paha.pacioos.hawaii.edu/erddap/griddap/ncep_global.csv';
/** Siatka 2° (co 4. węzeł 0,5° GFS), 80°S–84°N: poza tym odwzorowanie Mercatora i tak rozciąga bieguny w nieskończoność. */
export const GLOBAL_GRID: GridMeta = { nx: 180, ny: 83, lonMin: -180, latMin: -80, lonStep: 2, latStep: 2 };

/**
 * CSV z ERDDAP (time, latitude, longitude, tmp2m [K], ugrd10m, vgrd10m [m/s], prmslmsl [Pa]) → siatka
 * w układzie aplikacji: wiersze od południa, długość od −180°. Brakujące wartości to null.
 */
export function parseGfsCsv(csv: string, g: GridMeta = GLOBAL_GRID, updated = new Date().toISOString()): EuropeGrid {
  const n = g.nx * g.ny;
  const temp = new Array<number | null>(n).fill(null);
  const pressure = new Array<number | null>(n).fill(null);
  const speed = new Array<number | null>(n).fill(null);
  const dir = new Array<number | null>(n).fill(null);
  const num = (v: string): number | null => {
    const x = Number(v);
    return v !== '' && v !== 'NaN' && Number.isFinite(x) && Math.abs(x) < 1e8 ? x : null;
  };
  let filled = 0;
  for (const line of csv.split('\n').slice(2)) {
    const c = line.split(',');
    if (c.length < 7) continue;
    const lat = Number(c[1]);
    let lon = Number(c[2]);
    if (lon >= 180) lon -= 360;
    const iy = Math.round((lat - g.latMin) / g.latStep);
    const ix = Math.round((lon - g.lonMin) / g.lonStep);
    if (iy < 0 || iy >= g.ny || ix < 0 || ix >= g.nx) continue;
    const i = iy * g.nx + ix;
    const t = num(c[3]);
    const u = num(c[4]);
    const v = num(c[5]);
    const p = num(c[6]);
    temp[i] = t === null ? null : Math.round((t - 273.15) * 10) / 10;
    pressure[i] = p === null ? null : Math.round(p / 10) / 10;
    if (u !== null && v !== null) {
      speed[i] = Math.hypot(u, v);
      // Kierunek meteo (skąd wieje) — velocityData odwraca go z powrotem na u/v.
      dir[i] = ((Math.atan2(-u, -v) * 180) / Math.PI + 360) % 360;
    }
    filled++;
  }
  if (filled < n * 0.9) throw new Error(`GFS: niepełna siatka (${filled}/${n})`);
  return { grid: g, temp, pressure, wind: velocityData(speed, dir, g, updated), updated };
}

async function fetchGfsGlobal(): Promise<EuropeGrid> {
  const hour = new Date();
  hour.setUTCMinutes(0, 0, 0);
  const t = hour.toISOString().replace('.000Z', 'Z');
  // Wiersze 84°N → 80°S co 2°, długości 0 → 358° co 2°; czas: najbliższa godzina prognozy.
  const dims = `[(${t})][(84):4:(-80)][(0):4:(358)]`;
  const query = ['tmp2m', 'ugrd10m', 'vgrd10m', 'prmslmsl'].map((v) => v + dims).join(',');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const res = await fetch(`${GFS_ERDDAP}?${encodeURI(query).replace(/\[/g, '%5B').replace(/\]/g, '%5D')}`, { signal: controller.signal });
    if (!res.ok) throw new Error(`ERDDAP HTTP ${res.status}`);
    return parseGfsCsv(await res.text());
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Siatka temperatury, ciśnienia i wiatru do widoku kontynentu/świata: GFS dla całego globu,
 * a gdy ERDDAP nie odpowiada — Europa z Open-Meteo. Pobierana tylko, gdy ktoś ogląda mapę; trzymana godzinę.
 */
let globalCache: EuropeGrid | null = null;
let globalCacheTs = 0;
let globalInflight: Promise<EuropeGrid> | null = null;

export async function fetchEuropeGrid(): Promise<EuropeGrid> {
  if (globalCache && Date.now() - globalCacheTs < EUROPE_TTL_MS) return globalCache;
  globalInflight ??= (async () => {
    try {
      globalCache = await fetchGfsGlobal();
      globalCacheTs = Date.now();
      return globalCache;
    } catch (err) {
      console.warn('[weather] GFS niedostępny, siatka Europy z Open-Meteo:', err instanceof Error ? err.message : err);
      if (globalCache) return { ...globalCache, stale: true };
      return fetchOpenMeteoEurope();
    } finally {
      globalInflight = null;
    }
  })();
  return globalInflight;
}

// --- Jakość powietrza (European AQI) ---
let aqCache: { points: AqGridPoint[]; updated: string } | null = null;
let aqCacheTs = 0;

export async function fetchAirQualityGrid(): Promise<{ points: AqGridPoint[]; updated: string; stale?: boolean }> {
  const now = Date.now();
  if (aqCache && now - aqCacheTs < TTL_MS) return aqCache;
  try {
    const { lats, lons, latParams, lonParams } = gridCsvParams();
    const url =
      `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${latParams.join(',')}` +
      `&longitude=${lonParams.join(',')}&current=european_aqi&timezone=UTC`;
    const raw = await openMeteoJson(url);
    const arr = (Array.isArray(raw) ? raw : [raw]) as Array<{ latitude?: number; longitude?: number; current?: { european_aqi?: number } }>;

    // Pełna siatka w kolejności żądania (null gdy brak wartości), do odtworzenia macierzy.
    const points: AqGridPoint[] = [];
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i];
      const aqi = item?.current?.european_aqi;
      const lat = typeof item?.latitude === 'number' ? item.latitude : lats[Math.floor(i / lons.length)];
      const lon = typeof item?.longitude === 'number' ? item.longitude : lons[i % lons.length];
      points.push({ lat, lon, aqi: typeof aqi === 'number' ? Math.round(aqi) : null });
    }
    const payload = { points, updated: new Date().toISOString() };
    aqCache = payload;
    aqCacheTs = now;
    return payload;
  } catch (err) {
    if (aqCache) return { ...aqCache, stale: true };
    throw err;
  }
}

// --- Dane punktowe (klik na mapie): bieżąca temp/wilgotność/wiatr + jakość powietrza ---
export async function fetchPointWeather(lat: number, lon: number): Promise<PointWeather> {
  const num = (v: unknown): number | null => (typeof v === 'number' ? Math.round(v * 10) / 10 : null);
  const fUrl =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&current=temperature_2m,relative_humidity_2m,wind_speed_10m,wind_direction_10m&wind_speed_unit=ms&timezone=UTC`;
  const aUrl =
    `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lon}` +
    `&current=european_aqi,pm2_5,pm10&timezone=UTC`;
  const [f, a] = await Promise.all([openMeteoJson(fUrl), openMeteoJson(aUrl).catch(() => null)]);
  const fc = ((f as { current?: Record<string, unknown> } | null)?.current ?? {}) as Record<string, unknown>;
  const ac = ((a as { current?: Record<string, unknown> } | null)?.current ?? {}) as Record<string, unknown>;
  return {
    lat,
    lon,
    temp: num(fc['temperature_2m']),
    humidity: num(fc['relative_humidity_2m']),
    windSpeed: num(fc['wind_speed_10m']),
    windDir: num(fc['wind_direction_10m']),
    aqi: num(ac['european_aqi']),
    pm25: num(ac['pm2_5']),
    pm10: num(ac['pm10']),
  };
}
