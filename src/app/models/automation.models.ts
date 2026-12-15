/**
 * Model automatyzacji (reguł): wyzwalacz → warunki (AND/OR) → akcje.
 * Współdzielony między backendem (silnik RulesService) a frontendem (widok + modal).
 */
import type { PtzActionOp } from './cctv-ptz.models';

/** Operatory porównania wartości. `changed` = reaguj na każdą zmianę. */
export type AutomationOp = '<' | '<=' | '>' | '>=' | '==' | '!=' | 'changed';

/** Metryki falownika dostępne jako wyzwalacz/warunek (z InverterLive). */
export type InverterMetric = 'pv_power' | 'battery_soc' | 'load_power' | 'grid_power' | 'battery_power';

/** Co uruchamia ewaluację reguły. */
export type AutomationTrigger =
  | { kind: 'device_state'; deviceId: string; attribute: string; op: AutomationOp; value?: number | string | boolean }
  | { kind: 'schedule'; time: string /* HH:MM */; days: number[] /* 0=niedziela…6=sobota; [] = codziennie */ }
  | { kind: 'sun'; event: 'sunrise' | 'sunset'; offsetMin: number }
  | { kind: 'inverter'; metric: InverterMetric; op: AutomationOp; value: number }
  /** Kliknięcie przycisku/pilota (np. SNZB-01P): każde kliknięcie danego rodzaju, także kilka takich samych z rzędu. */
  | { kind: 'button'; deviceId: string; action: string }
  /**
   * Nowe ostrzeżenie IMGW dla powiatu domu (ustawienia: Pogoda → Ostrzeżenia), od danego stopnia.
   * match: tylko zjawiska zawierające ten tekst (np. „burz”); puste = każde.
   */
  | { kind: 'weather_warning'; minLevel: 1 | 2 | 3; match?: string }
  /** Burza w pobliżu: wyładowanie w promieniu alarmu burzowego (raz na burzę). */
  | { kind: 'storm_near' };

/**
 * Wstawki w treści komunikatu i powiadomienia z automatyzacji.
 * Ostrzeżenie (tylko wyzwalacz „ostrzeżenie IMGW”): {zjawisko} {stopien} {od} {do} {tresc} {ostrzezenie}.
 * Zawsze: {godzina} {data} {ostrzezenia} (wszystkie aktualne ostrzeżenia dla powiatu).
 */
export const TEXT_VARS: { v: string; label: string; warningOnly?: boolean; stormOnly?: boolean }[] = [
  { v: '{ostrzezenie}', label: 'całe ostrzeżenie (zdanie do przeczytania)', warningOnly: true },
  { v: '{zjawisko}', label: 'nazwa zjawiska, np. Burze z gradem', warningOnly: true },
  { v: '{stopien}', label: 'stopień ostrzeżenia', warningOnly: true },
  { v: '{od}', label: 'od kiedy', warningOnly: true },
  { v: '{do}', label: 'do kiedy', warningOnly: true },
  { v: '{tresc}', label: 'opis IMGW', warningOnly: true },
  { v: '{burza}', label: 'komunikat o burzy (zdanie do przeczytania)', stormOnly: true },
  { v: '{odleglosc}', label: 'odległość wyładowania od domu (km)', stormOnly: true },
  { v: '{ostrzezenia}', label: 'wszystkie aktualne ostrzeżenia IMGW dla powiatu' },
  { v: '{godzina}', label: 'bieżąca godzina' },
  { v: '{data}', label: 'dzisiejsza data' },
];

/** Rodzaje kliknięć przycisków (wartości „action” z Zigbee2MQTT) z polskimi nazwami. */
export const BUTTON_ACTION_LABELS: Record<string, string> = {
  single: 'pojedyncze kliknięcie',
  double: 'podwójne kliknięcie',
  triple: 'potrójne kliknięcie',
  long: 'długie przytrzymanie',
  hold: 'przytrzymanie',
  release: 'puszczenie',
};

/** Warunek-strażnik sprawdzany przed wykonaniem akcji. */
export type AutomationCondition =
  | { kind: 'device_state'; deviceId: string; attribute: string; op: AutomationOp; value?: number | string | boolean }
  | { kind: 'inverter'; metric: InverterMetric; op: AutomationOp; value: number }
  | { kind: 'time_between'; from: string /* HH:MM */; to: string /* HH:MM */ };

/** Grupa warunków łączonych AND lub OR (v1: jedna płaska grupa; pusta = brak strażników). */
export interface AutomationConditionGroup {
  logic: 'AND' | 'OR';
  items: AutomationCondition[];
}

/** Co robi reguła po spełnieniu wyzwalacza i warunków. Scena = wiele akcji device_command. */
export type AutomationAction =
  | { kind: 'device_command'; deviceId: string; command: Record<string, unknown> }
  | { kind: 'notification'; level: 'info' | 'warning' | 'critical'; subject: string; message: string }
  /** Obrót kamery: pozycja, trasa (sekwencja pozycji), stop trasy, pozycja domowa. */
  | { kind: 'cctv_ptz'; cameraId: string; op: PtzActionOp; target?: string }
  /** Komunikat głosowy na telewizorach (Chromecast); brak targets = telewizory z ustawień komunikatów. */
  | { kind: 'announce'; text: string; targets?: string[] };

export interface Automation {
  id: string;
  name: string;
  enabled: boolean;
  trigger: AutomationTrigger;
  conditions: AutomationConditionGroup;
  actions: AutomationAction[];
  /** Minimalny odstęp między kolejnymi uruchomieniami tej reguły (s). Domyślnie 30. */
  cooldownSec?: number;
  /** Ustawiane przez silnik po uruchomieniu. */
  lastRun?: string | null;
  lastResult?: string | null;
}

/** Lokalizacja do obliczeń wschodu/zachodu słońca (domyślnie Warszawa). */
export interface AutomationLocation {
  lat: number;
  lon: number;
}

export const DEFAULT_AUTOMATION_LOCATION: AutomationLocation = { lat: 52.2297, lon: 21.0122 };

/** Zdarzenie rozgłaszane po uruchomieniu reguły (do podglądu na żywo w UI). */
export interface AutomationRanEvent {
  type: 'automation_ran';
  id: string;
  name: string;
  result: string;
  timestamp: string;
}
