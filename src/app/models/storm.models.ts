/** Alarm burzowy: wyładowania PERUN (IMGW) w promieniu od domu. */

export const STORM_RADII = [5, 10, 15, 20, 30, 50] as const;

export interface StormSettings {
  /** Pilnowanie wyładowań wokół domu. */
  enabled: boolean;
  /** Alarm, gdy wyładowanie jest bliżej niż tyle km. */
  radiusKm: number;
  /** Powiadomienie w panelu i na telefonie. */
  notify: boolean;
  /** Komunikat na telewizorach (raz na burzę). */
  announce: boolean;
}

export const DEFAULT_STORM_SETTINGS: StormSettings = { enabled: false, radiusKm: 15, notify: true, announce: true };

export interface StormStrike {
  lat: number;
  lon: number;
  time: string;
  km: number;
}

export interface StormStatus {
  settings: StormSettings;
  /** Skąd liczona odległość: zapisane położenie domu albo środek powiatu. */
  home: { lat: number; lon: number; source: 'home' | 'powiat' } | null;
  /** Najbliższe wyładowanie z ostatnich 15 min (do 100 km). */
  nearest: StormStrike | null;
  /** Ile wyładowań w 100 km w ostatnich 15 min. */
  within100: number;
  /** Okres danych PERUN (np. 20261215T180500). */
  dataTime: string | null;
  checkedAt: string | null;
  /** Alarm tej burzy już był — kolejny po godzinie bez wyładowań w promieniu. */
  alarmedAt: string | null;
  lastNearAt: string | null;
  error: string | null;
}

export interface StormMapData {
  /** Szablony kafelków wyładowań dla Leaflet, od najnowszego (ostatnie 30 min). */
  tiles: { time: string; url: string }[];
  /** Komórki burzowe RDT (GeoJSON) z czasem. */
  rdt: { time: string; geojson: unknown } | null;
  home: { lat: number; lon: number } | null;
  radiusKm: number | null;
}
