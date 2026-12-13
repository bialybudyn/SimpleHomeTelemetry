/**
 * Przekazywanie odczytu czujnika do innego urządzenia (zigbee2mqtt nie robi tego sam):
 * - `trv`: głowica (np. SONOFF TRVZB) reguluje według czujnika w pokoju zamiast własnego przy kaloryferze,
 * - `display`: czujnik z ekranem (np. SONOFF SNZB-02DR2) pokazuje odczyt innego czujnika.
 */
export type SensorFeedKind = 'trv' | 'display';

export interface SensorFeed {
  /** Urządzenie, które dostaje odczyt. */
  targetId: string;
  /** Czujnik, z którego bierzemy temperaturę (i wilgotność dla ekranu). */
  sourceId: string;
  kind: SensorFeedKind;
  lastSentAt?: string | null;
  lastTemperature?: number | null;
  lastHumidity?: number | null;
  /** Błąd ostatniej wysyłki albo powód przejścia na własny pomiar. */
  lastError?: string | null;
  /** Czujnik zamilkł — urządzenie wróciło do własnego pomiaru. */
  fallback?: boolean;
}

/** Rodzaj urządzenia docelowego po tym, co zgłasza w zigbee2mqtt (null = nie przyjmuje odczytów). */
export function feedKindOf(props: Iterable<string>): SensorFeedKind | null {
  const set = new Set(props);
  if (set.has('external_temperature_input') && set.has('temperature_sensor_select')) return 'trv';
  if (set.has('external_temperature') && set.has('temperature_sensor_select')) return 'display';
  return null;
}

/** Nazwy atrybutów z (zagnieżdżonej) listy exposes zigbee2mqtt. */
export function exposedProps(exposes: { property?: string; features?: unknown[] }[] | undefined): string[] {
  const out: string[] = [];
  const walk = (list: { property?: string; features?: unknown[] }[]) => {
    for (const e of list) {
      if (e.property) out.push(e.property);
      if (Array.isArray(e.features)) walk(e.features as { property?: string; features?: unknown[] }[]);
    }
  };
  walk(exposes ?? []);
  return out;
}
