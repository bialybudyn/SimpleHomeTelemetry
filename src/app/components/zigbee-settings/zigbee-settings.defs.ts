/** Pole ustawień urządzenia Zigbee (nazwa atrybutu jak w Zigbee2MQTT). */
export interface ZigbeeSettingDef {
  key: string;
  label: string;
  kind: 'toggle' | 'number' | 'select';
  hint?: string;
  unit?: string;
  /** Zakres używany, gdy Zigbee2MQTT nie poda własnego. */
  min?: number;
  max?: number;
  step?: number;
  /** Polskie nazwy wartości wyliczeniowych. */
  optionLabels?: Record<string, string>;
  /** Przełącznik, od którego zależy to pole. */
  enabledBy?: string;
}

/** Tryb impulsowy przekaźników SONOFF (Zigbee2MQTT: inching_control_set). */
export interface Inching {
  inching_control: 'ENABLE' | 'DISABLE';
  inching_time: number;
  /** OFF: wyłącz po czasie od załączenia. ON: załącz po czasie od wyłączenia (opis z zigbee-herdsman-converters). */
  inching_mode: 'ON' | 'OFF';
}

export const INCHING_KEY = 'inching_control_set';

/** Odczytuje tryb impulsowy ze stanu urządzenia; braki uzupełnia domyślnymi wartościami. */
export function readInching(raw: Record<string, unknown> | undefined | null): Inching {
  const cur = (raw?.[INCHING_KEY] ?? {}) as Partial<Inching>;
  return {
    inching_control: cur.inching_control === 'ENABLE' ? 'ENABLE' : 'DISABLE',
    inching_time: typeof cur.inching_time === 'number' && cur.inching_time > 0 ? cur.inching_time : 1,
    inching_mode: cur.inching_mode === 'ON' ? 'ON' : 'OFF',
  };
}

/** Czas impulsu (s), gdy przekaźnik sam wyłącza się po załączeniu — wtedy przycisk w panelu daje impuls. */
export function impulseSeconds(raw: Record<string, unknown> | undefined | null): number | null {
  if (!raw?.[INCHING_KEY]) return null;
  const i = readInching(raw);
  return i.inching_control === 'ENABLE' && i.inching_mode === 'OFF' ? i.inching_time : null;
}

export const POWER_ON_LABELS: Record<string, string> = {
  off: 'wyłączony',
  on: 'włączony',
  toggle: 'odwrotnie niż przed zanikiem',
  previous: 'jak przed zanikiem',
};

/** SONOFF MINI-ZBD / ZBMINIR2: przekaźnik ze stykiem bezpotencjałowym i wejściem S1/S2. */
export const DRY_CONTACT_RELAY_SETTINGS: ZigbeeSettingDef[] = [
  { key: 'power_on_behavior', label: 'Stan po powrocie zasilania', kind: 'select', optionLabels: POWER_ON_LABELS },
  {
    key: 'external_trigger_mode',
    label: 'Wejście S1/S2',
    kind: 'select',
    hint: 'Rodzaj podłączonego łącznika',
    optionLabels: {
      edge: 'łącznik zwykły (każda zmiana przełącza)',
      pulse: 'przycisk dzwonkowy (impuls)',
      'following(off)': 'styk zgodnie z łącznikiem',
      'following(on)': 'styk odwrotnie do łącznika',
    },
  },
  {
    key: 'detach_relay_mode',
    label: 'Odłącz łącznik od przekaźnika',
    kind: 'toggle',
    hint: 'S1/S2 tylko wysyła zdarzenie, styk przełącza wyłącznie panel/automatyka',
  },
  { key: 'delayed_power_on_state', label: 'Opóźnione załączenie po zaniku zasilania', kind: 'toggle' },
  {
    key: 'delayed_power_on_time',
    label: 'Opóźnienie załączenia',
    kind: 'number',
    unit: 's',
    min: 0.5,
    max: 3599.5,
    step: 0.5,
    enabledBy: 'delayed_power_on_state',
  },
  { key: 'turbo_mode', label: 'Tryb turbo radia', kind: 'toggle', hint: 'Większa moc nadawania — lepszy zasięg w garażu/kotłowni' },
  { key: 'network_indicator', label: 'Dioda sieci', kind: 'toggle' },
];

/** SONOFF SNZB-02DR2 (AirGuard TH): progi ikon komfortu na wyświetlaczu, jednostka, kalibracja. */
export const DISPLAY_TH_SENSOR_SETTINGS: ZigbeeSettingDef[] = [
  { key: 'comfort_temperature_min', label: 'Komfort: temperatura od', kind: 'number', unit: '°C', min: -10, max: 60, step: 0.1, hint: 'Poniżej — ikona ❄️ na ekranie' },
  { key: 'comfort_temperature_max', label: 'Komfort: temperatura do', kind: 'number', unit: '°C', min: -10, max: 60, step: 0.1, hint: 'Powyżej — ikona 🔥 na ekranie' },
  { key: 'comfort_humidity_min', label: 'Komfort: wilgotność od', kind: 'number', unit: '%', min: 5, max: 95, step: 0.1, hint: 'Poniżej — ikona ☀️ (sucho)' },
  { key: 'comfort_humidity_max', label: 'Komfort: wilgotność do', kind: 'number', unit: '%', min: 5, max: 95, step: 0.1, hint: 'Powyżej — ikona 💧 (wilgotno)' },
  { key: 'temperature_units', label: 'Jednostka na wyświetlaczu', kind: 'select', optionLabels: { celsius: '°C', fahrenheit: '°F' } },
  { key: 'temperature_calibration', label: 'Korekta temperatury', kind: 'number', unit: '°C', min: -50, max: 50, step: 0.1 },
  { key: 'humidity_calibration', label: 'Korekta wilgotności', kind: 'number', unit: '%', min: -50, max: 50, step: 0.1 },
  { key: 'pressure_calibration', label: 'Korekta ciśnienia', kind: 'number', unit: 'hPa', min: -200, max: 200, step: 0.1 },
];

/** SONOFF SNZB-01P (od 2.2.2): co kliknięcie wysyła wprost do połączonej lampy. Pole dodaje ops/zigbee2mqtt. */
export const BUTTON_SETTINGS: ZigbeeSettingDef[] = [
  {
    key: 'switch_actions',
    label: 'Kliknięcie wprost do lampy',
    kind: 'select',
    optionLabels: { on_off: 'włącz / wyłącz', off_on: 'wyłącz / włącz', toggle: 'przełącz' },
  },
];

/** SONOFF TRVZB (od 1.4.0, Zigbee2MQTT od 2.14.4); pozostałe ustawienia głowicy ma jej własny kafelek. */
export const TRV_DISPLAY_SETTINGS: ZigbeeSettingDef[] = [
  { key: 'screen_orientation', label: 'Ekran', kind: 'select', optionLabels: { standard: 'normalnie', flipped: 'do góry nogami' } },
];

export type ComfortLevel = 'low' | 'ok' | 'high' | null;

/** Ocena komfortu jak ikony na ekranie SNZB-02DR2 (null, gdy brak odczytu albo progów). */
export function comfortLevel(value: number | null | undefined, min: unknown, max: unknown): ComfortLevel {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (typeof min !== 'number' || typeof max !== 'number' || min > max) return null;
  if (value < min) return 'low';
  if (value > max) return 'high';
  return 'ok';
}
