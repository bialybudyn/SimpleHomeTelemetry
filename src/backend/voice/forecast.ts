import { openMeteoJson } from '../weather/grid';

/**
 * Prognoza dla domu (współrzędne z ustawień automatyzacji) do odpowiedzi głosowych:
 * stan bieżący + 7 dni (Open-Meteo, czas lokalny Europe/Warsaw). Pamięć podręczna 30 min.
 */

export interface DayForecast {
  date: string; // YYYY-MM-DD (czas lokalny)
  code: number | null;
  tMin: number | null;
  tMax: number | null;
  precip: number | null; // mm
  precipProb: number | null; // %
  snow: number | null; // cm
  windMax: number | null; // km/h
  gustMax: number | null; // km/h
}

export interface HomeForecast {
  now: { temp: number | null; feels: number | null; code: number | null; wind: number | null; humidity: number | null };
  days: DayForecast[];
}

const TTL = 30 * 60_000;
let cache: { key: string; at: number; data: HomeForecast } | null = null;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function parseForecast(j: unknown): HomeForecast {
  const o = (j ?? {}) as { current?: Record<string, unknown>; daily?: Record<string, unknown[]> };
  const c = o.current ?? {};
  const d = o.daily ?? {};
  const dates = (d['time'] ?? []) as string[];
  return {
    now: {
      temp: num(c['temperature_2m']),
      feels: num(c['apparent_temperature']),
      code: num(c['weather_code']),
      wind: num(c['wind_speed_10m']),
      humidity: num(c['relative_humidity_2m']),
    },
    days: dates.map((date, i) => ({
      date,
      code: num(d['weather_code']?.[i]),
      tMin: num(d['temperature_2m_min']?.[i]),
      tMax: num(d['temperature_2m_max']?.[i]),
      precip: num(d['precipitation_sum']?.[i]),
      precipProb: num(d['precipitation_probability_max']?.[i]),
      snow: num(d['snowfall_sum']?.[i]),
      windMax: num(d['wind_speed_10m_max']?.[i]),
      gustMax: num(d['wind_gusts_10m_max']?.[i]),
    })),
  };
}

export async function fetchHomeForecast(lat: number, lon: number): Promise<HomeForecast> {
  const key = `${lat.toFixed(3)},${lon.toFixed(3)}`;
  if (cache && cache.key === key && Date.now() - cache.at < TTL) return cache.data;
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}` +
    '&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,relative_humidity_2m' +
    '&daily=weather_code,temperature_2m_min,temperature_2m_max,precipitation_sum,precipitation_probability_max,snowfall_sum,wind_speed_10m_max,wind_gusts_10m_max' +
    '&timezone=Europe%2FWarsaw&forecast_days=7';
  const data = parseForecast(await openMeteoJson(url));
  cache = { key, at: Date.now(), data };
  return data;
}

/** Kod pogody WMO → opis po polsku. */
export function weatherText(code: number | null): string {
  if (code == null) return '';
  if (code === 0) return 'bezchmurnie';
  if (code === 1) return 'przeważnie słonecznie';
  if (code === 2) return 'częściowe zachmurzenie';
  if (code === 3) return 'pochmurno';
  if (code === 45 || code === 48) return 'mgła';
  if (code >= 51 && code <= 55) return 'mżawka';
  if (code === 56 || code === 57 || code === 66 || code === 67) return 'marznący deszcz';
  if (code === 61) return 'słaby deszcz';
  if (code === 63) return 'deszcz';
  if (code === 65) return 'ulewny deszcz';
  if (code >= 71 && code <= 77) return code === 75 ? 'intensywny śnieg' : 'śnieg';
  if (code >= 80 && code <= 82) return 'przelotne opady deszczu';
  if (code === 85 || code === 86) return 'przelotne opady śniegu';
  if (code >= 95) return 'burze';
  return '';
}
