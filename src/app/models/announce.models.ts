/** Komunikaty głosowe na telewizorach z Chromecastem (synteza mowy na serwerze). */

export interface AnnounceSettings {
  /** Telewizory (ieee_address), na których mówić; pusta lista = żaden. */
  targets: string[];
  /** Głos Pipera (np. pl_PL-gosia-medium). */
  voice: string;
  /** Głośność komunikatu w % (potem wraca poprzednia); null = bez zmiany. */
  volume: number | null;
  /** Mów alarmy panelu (drzwi, zalanie, dym, osoba na kamerze…). */
  alarms: boolean;
  /** Włącz telewizor (Wake-on-LAN), gdy jest wyłączony. */
  wake: boolean;
  /** Cisza nocna: w tych godzinach (GG:MM) bez komunikatów z alarmów; puste = bez ciszy. */
  quiet_from: string;
  quiet_to: string;
}

export const DEFAULT_ANNOUNCE: AnnounceSettings = {
  targets: [],
  voice: '',
  volume: 40,
  alarms: false,
  wake: true,
  quiet_from: '',
  quiet_to: '',
};

export interface AnnounceTarget {
  id: string;
  name: string;
  ip: string | null;
  /** Chromecast odpowiada (port 8009). */
  cast: boolean;
  on: boolean;
}

export interface AnnounceInfo {
  settings: AnnounceSettings;
  voices: string[];
  ready: boolean;
  targets: AnnounceTarget[];
  /** Ostatni błąd mówienia (np. telewizor nie odpowiada). */
  lastError: string | null;
}
