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
