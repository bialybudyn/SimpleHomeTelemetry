/**
 * Ustawienia kamer przez ich własne API: Hikvision (ISAPI) i Hanwha Wisenet (SUNAPI).
 * Logowanie tymi samymi danymi co RTSP.
 */

export type VendorApi = 'hikvision' | 'hanwha';
export const VENDOR_APIS: VendorApi[] = ['hikvision', 'hanwha'];

/** Punkt na obrazie: 0–1 od lewego górnego rogu. */
export interface VPoint {
  x: number;
  y: number;
}

/** Kierunek przekroczenia linii: obie strony albo jedna (względem linii narysowanej od punktu 1 do 2). */
export type LineDirection = 'both' | 'left' | 'right';
export type DayNightMode = 'auto' | 'day' | 'night';

export interface VendorCamState {
  vendor: VendorApi;
  info: { model: string; firmware: string; name: string } | null;
  /** Zegar kamery (jej czas lokalny, tekst) i czy synchronizuje się sama (NTP). */
  time: { local: string; ntp: boolean } | null;
  /** Wykrywanie ruchu; czułość 0–100. */
  motion: { enabled: boolean; sensitivity: number } | null;
  /** Wtargnięcie w strefę (wielokąt). sensitivity null = kamera ma jedną czułość dla wszystkiego. */
  zone: { enabled: boolean; sensitivity: number | null; points: VPoint[] } | null;
  /** Przekroczenie linii (dwa punkty). */
  line: { enabled: boolean; sensitivity: number | null; direction: LineDirection; points: VPoint[] } | null;
  face: { enabled: boolean } | null;
  /** Zasłonięcie / sabotaż kamery. */
  tamper: { enabled: boolean } | null;
  dayNight: { mode: DayNightMode } | null;
  /** Obraz 0–100. */
  image: { brightness: number; contrast: number; saturation: number } | null;
}

export type VendorPatch =
  | { section: 'motion'; enabled?: boolean; sensitivity?: number }
  | { section: 'zone'; enabled?: boolean; sensitivity?: number; points?: VPoint[] }
  | { section: 'line'; enabled?: boolean; sensitivity?: number; direction?: LineDirection; points?: VPoint[] }
  | { section: 'face'; enabled: boolean }
  | { section: 'tamper'; enabled: boolean }
  | { section: 'dayNight'; mode: DayNightMode }
  | { section: 'image'; brightness?: number; contrast?: number; saturation?: number };

export type VendorAction = 'reboot' | 'synctime';
export const VENDOR_ACTIONS: VendorAction[] = ['reboot', 'synctime'];

/** Co wykryła kamera (zdarzenia na żywo z jej API). */
export type VendorDetection = 'motion' | 'line' | 'zone' | 'face' | 'tamper';
