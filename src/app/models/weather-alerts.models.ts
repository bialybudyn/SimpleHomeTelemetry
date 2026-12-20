/** Ostrzeżenia meteorologiczne IMGW dla powiatu domu. */

export interface WeatherAlertSettings {
  /** Kod TERYT powiatu (4 cyfry); null = wyłączone. */
  teryt: string | null;
  /** Od tego stopnia ostrzeżenie uruchamia powiadomienia i automatyzacje. */
  minLevel: 1 | 2 | 3;
  /** Powiadomienie w panelu i na telefonie. */
  notify: boolean;
  /** Komunikat głosowy na telewizorach (z ustawień „Komunikaty głosowe”). */
  announce: boolean;
  /** Na TV dopiero od tego stopnia (np. tylko 2 i 3). */
  announceLevel: 1 | 2 | 3;
}

export const DEFAULT_WEATHER_ALERT_SETTINGS: WeatherAlertSettings = {
  teryt: null,
  minLevel: 1,
  notify: true,
  announce: false,
  announceLevel: 2,
};

export interface WeatherAlert {
  id: string;
  /** Np. „Burze z gradem”, „Upał”, „Silny wiatr”. */
  event: string;
  /** Stopień 1–3. */
  level: number;
  probability: number | null;
  /** Czas lokalny IMGW „RRRR-MM-DD GG:MM:SS”. */
  from: string;
  to: string;
  published: string | null;
  text: string;
  comment: string;
  office: string;
}

export interface WeatherAlertsInfo {
  settings: WeatherAlertSettings;
  /** Np. „powiat radomski (mazowieckie)”. */
  powiat: string | null;
  alerts: WeatherAlert[];
  checkedAt: string | null;
  error: string | null;
}

export interface PowiatInfo {
  code: string;
  name: string;
  voivodeship: string;
}

/** Najsilniejsze porywy wiatru wymienione w treści ostrzeżenia (km/h), np. „w porywach do 90 km/h”. */
export function maxGustKmh(text: string): number | null {
  let max: number | null = null;
  for (const m of text.matchAll(/(\d{2,3})\s*km\s*\/\s*h/gi)) max = Math.max(max ?? 0, Number(m[1]));
  for (const m of text.matchAll(/(\d{2})\s*m\s*\/\s*s/gi)) max = Math.max(max ?? 0, Math.round(Number(m[1]) * 3.6));
  return max;
}

/**
 * Naprawdę groźna pogoda: trąby powietrzne, orkany i huragany, wiatr od 80 km/h,
 * burze od 2. stopnia (albo z porywami od 80 km/h) i każde ostrzeżenie 3. stopnia.
 * Pomija m.in. przymrozki, mgły, oblodzenia, upał i ostrzeżenia hydrologiczne niższych stopni.
 */
export function isExtremeWarning(w: { event: string; level: number; text?: string; comment?: string; hydro?: boolean }): boolean {
  if (w.hydro) return false;
  const ev = (w.event ?? '').toLowerCase();
  const all = `${w.event ?? ''} ${w.text ?? ''} ${w.comment ?? ''}`.toLowerCase();
  if (/trąb[aey]? powietrzn|tornad|orkan|huragan/.test(all)) return true;
  if (w.level >= 3) return true;
  const wind = ev.includes('wiatr');
  const storm = ev.includes('burz');
  if (!wind && !storm) return false;
  if (w.level >= 2) return true;
  const gust = maxGustKmh(all);
  return gust !== null && gust >= 80;
}
