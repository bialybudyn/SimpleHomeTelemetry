import type { TuyaDpSpec } from '../../app/models/telemetry.models';
import { isVacuumMap, normalizeVacuumDps, vacuumCommandToDps, vacuumDpMap } from './tuya-vacuum';

/**
 * Tłumaczenie punktów danych (DP) Tuya na atrybuty panelu i z powrotem.
 * Mapa DP (id -> kod funkcji, typ, zakres/skala) pochodzi z chmury Tuya (import kodem QR)
 * albo z ręcznej konfiguracji. Bez mapy DP są widoczne jako `dp_<id>`.
 */

/** Kod funkcji Tuya -> atrybut panelu. */
const CODE_TO_ATTR: Record<string, string> = {
  switch: 'state',
  switch_1: 'state',
  switch_led: 'state',
  cur_power: 'power',
  cur_voltage: 'voltage',
  cur_current: 'current',
  add_ele: 'energy',
  temp_current: 'temperature',
  va_temperature: 'temperature',
  humidity_value: 'humidity',
  va_humidity: 'humidity',
  battery_percentage: 'battery',
  va_battery: 'battery',
  smoke_sensor_status: 'smoke_status',
  smoke_sensor_state: 'smoke',
  fan_speed: 'fan_speed',
  fan_speed_enum: 'fan_speed',
  fan_speed_percent: 'fan_speed',
  mode: 'fan_mode',
  fan_mode: 'fan_mode',
  switch_horizontal: 'fan_oscillation',
  switch_vertical: 'fan_oscillation_vertical',
  shake: 'fan_oscillation',
  countdown_set: 'fan_timer',
  countdown_left: 'fan_timer_left',
  temp_set: 'fan_target_temp',
  switch_heat: 'fan_heat',
  heat_level: 'fan_heat_level',
  beep: 'fan_beep',
  anion: 'fan_ionizer',
  humidifier: 'fan_humidifier',
  switch_uv: 'fan_uv',
  uv: 'fan_uv',
  sterilization: 'fan_uv',
  child_lock: 'child_lock',
  relay_status: 'power_on_behavior',
};

/** Domyślny schemat gniazdka Tuya (standardowy dla większości smart plugów z pomiarem energii). */
export const DEFAULT_PLUG_DP_MAP: Record<string, TuyaDpSpec> = {
  '1': { code: 'switch_1', type: 'Boolean' },
  '17': { code: 'add_ele', type: 'Integer', values: { scale: 3, unit: 'kWh' } },
  '18': { code: 'cur_current', type: 'Integer', values: { scale: 0, unit: 'mA' } },
  '19': { code: 'cur_power', type: 'Integer', values: { scale: 1, unit: 'W' } },
  '20': { code: 'cur_voltage', type: 'Integer', values: { scale: 1, unit: 'V' } },
};

/**
 * Profile DP produktów, dla których chmura Tuya nie podaje mapy (ani /status, ani specyfikacji).
 * Klucz: nazwa produktu z chmury (`tuya_product_name`). Układ ustalony doświadczalnie — zmiany
 * w aplikacji Smart Life obserwowane na żywo w DP urządzenia.
 */
const PRODUCT_DP_MAPS: Record<string, Record<string, TuyaDpSpec>> = {
  // Wentylator z oczyszczaniem, UV i grzaniem/chłodzeniem (u użytkownika: „Mars”)
  '019HUFM-(Heating/Cooling) Air Purifying Fan-UV': {
    '1': { code: 'switch', type: 'Boolean' },
    '2': { code: 'fan_speed_enum', type: 'Enum', values: { range: ['1', '2', '3', '4', '5', '6', '7', '8', '9'] } },
    '3': { code: 'mode', type: 'Enum', values: { range: ['close', 'fresh', 'sleep', 'heavy'] } }, // brak/natural/sleep/heavy wind
    '8': { code: 'switch_horizontal', type: 'Boolean' }, // „Horizontal wind”
    '9': { code: 'temp_set', type: 'Integer', values: { scale: 0, unit: '℃' } },
    '10': { code: 'temp_current', type: 'Integer', values: { scale: 0, unit: '℃' } },
    '11': { code: 'countdown_set', type: 'Enum' },
    '12': { code: 'countdown_left', type: 'Integer', values: { scale: 0, unit: 'min' } },
    '13': { code: 'fault', type: 'Bitmap' },
    '102': { code: 'beep', type: 'Boolean' }, // dźwięk przycisków
    '103': { code: 'switch_heat', type: 'Boolean' }, // „Heat”
    '106': { code: 'heat_level', type: 'Enum', values: { range: ['1', '2', '4'] } }, // zmienia się tylko przy grzaniu
    '107': { code: 'switch_uv', type: 'Boolean' }, // „UVC Lamp”
  },
};

/** Mapa DP do użycia: zapisana w urządzeniu, a gdy jej brak — wbudowany profil produktu. */
export function effectiveDpMap(dev: { category?: string; tuya_dp_map?: Record<string, TuyaDpSpec> | null; tuya_product_name?: string | null }): Record<string, TuyaDpSpec> | null {
  if (dev.category === 'vacuum') return vacuumDpMap(hasDpMap(dev.tuya_dp_map) ? dev.tuya_dp_map : null);
  if (hasDpMap(dev.tuya_dp_map)) return dev.tuya_dp_map;
  return (dev.tuya_product_name && PRODUCT_DP_MAPS[dev.tuya_product_name.trim()]) || null;
}

/** Co kafelek wentylatora może pokazać dla danej mapy DP (przyciski tylko dla istniejących funkcji). */
export interface FanCapabilities {
  features: string[];
  modes?: string[];
  speed_max?: number;
}

export function fanCapabilities(dpMap: Record<string, TuyaDpSpec> | null | undefined): FanCapabilities | undefined {
  if (!hasDpMap(dpMap)) return undefined;
  const caps: FanCapabilities = { features: [] };
  for (const spec of Object.values(dpMap)) {
    const attr = attrForCode(spec.code);
    if (!attr.startsWith('fan_') && attr !== 'state') continue;
    if (!caps.features.includes(attr)) caps.features.push(attr);
    const range = (spec.values as { range?: unknown; max?: unknown } | undefined)?.range;
    if (attr === 'fan_mode' && Array.isArray(range)) caps.modes = range.map(String);
    if (attr === 'fan_speed') {
      const max = Array.isArray(range) ? Math.max(...range.map(Number)) : Number((spec.values as { max?: unknown } | undefined)?.max);
      if (Number.isFinite(max) && max > 0) caps.speed_max = max;
    }
  }
  return caps;
}

function scaleOf(spec: TuyaDpSpec): number {
  const v = spec.values as { scale?: number } | undefined;
  return typeof v?.scale === 'number' ? v.scale : 0;
}

function unitOf(spec: TuyaDpSpec): string {
  const v = spec.values as { unit?: string } | undefined;
  return typeof v?.unit === 'string' ? v.unit : '';
}

/** Zamienia kod funkcji na atrybut panelu (switch_2 -> state_l2, nieznane -> kod). */
export function attrForCode(code: string): string {
  if (CODE_TO_ATTR[code]) return CODE_TO_ATTR[code];
  const m = code.match(/^switch_(\d+)$/);
  if (m) return `state_l${m[1]}`;
  return code;
}

/** Czy mapa DP coś zawiera — pusty obiekt `{}` (np. z nieudanego importu) traktujemy jak brak mapy. */
export function hasDpMap(dpMap: Record<string, TuyaDpSpec> | null | undefined): dpMap is Record<string, TuyaDpSpec> {
  return Boolean(dpMap && Object.keys(dpMap).length > 0);
}

/**
 * DP używany jako włącznik, gdy urządzenie nie ma mapy DP. W urządzeniach Tuya (gniazdka, wentylatory,
 * oczyszczacze, grzejniki) zasilanie to prawie zawsze DP 1 typu Boolean.
 */
const FALLBACK_SWITCH_DP = '1';

/** DP -> znormalizowany stan. */
export function normalizeTuyaDps(dps: Record<string, unknown>, dpMap: Record<string, TuyaDpSpec> | null | undefined): Record<string, unknown> {
  if (dpMap && isVacuumMap(dpMap)) return normalizeVacuumDps(dps, dpMap);
  const out: Record<string, unknown> = {};
  const mapped = hasDpMap(dpMap);
  for (const [dpId, raw] of Object.entries(dps)) {
    out[`dp_${dpId}`] = raw;
    if (!mapped) {
      if (dpId === FALLBACK_SWITCH_DP && typeof raw === 'boolean') out['state'] = raw ? 'ON' : 'OFF';
      continue;
    }
    const spec = dpMap?.[dpId];
    if (!spec) continue;
    const attr = attrForCode(spec.code);
    let value: unknown = raw;
    if (typeof raw === 'number' && (spec.type === 'Integer' || spec.type === 'Value')) {
      value = raw / Math.pow(10, scaleOf(spec));
      if (attr === 'current' && unitOf(spec).toLowerCase() === 'ma') value = (value as number) / 1000;
    }
    if (attr === 'state' || attr.startsWith('state_l')) {
      value = raw === true ? 'ON' : raw === false ? 'OFF' : raw;
    }
    if (attr === 'smoke') value = raw === '1' || raw === 'alarm' || raw === true;
    out[attr] = value;
    // Pierwszy kanał listwy jest też "głównym" stanem kafelka
    if (attr === 'state_l1') out['state'] = value;
  }
  return out;
}

/** Polecenie z panelu -> DP do wysłania. Obsługuje `dps: {...}` i klucze `dp_<id>` bez mapy. */
export function commandToDps(command: Record<string, unknown>, dpMap: Record<string, TuyaDpSpec> | null | undefined, rawState?: Record<string, unknown> | null): Record<string, unknown> {
  if (dpMap && isVacuumMap(dpMap)) return vacuumCommandToDps(command, dpMap, rawState);
  const dps: Record<string, unknown> = {};
  const raw = command['dps'];
  if (raw && typeof raw === 'object') Object.assign(dps, raw as Record<string, unknown>);

  const byAttr = new Map<string, [string, TuyaDpSpec]>();
  for (const [dpId, spec] of Object.entries(dpMap ?? {})) {
    const attr = attrForCode(spec.code);
    if (!byAttr.has(attr)) byAttr.set(attr, [dpId, spec]);
    if (attr === 'state_l1' && !byAttr.has('state')) byAttr.set('state', [dpId, spec]);
  }

  // Temperatura wentylatora z grzaniem zapisana w automatyzacji jak nastawa głowicy
  const temp = byAttr.get('fan_target_temp');
  if (temp && command['fan_target_temp'] === undefined) byAttr.set('current_heating_setpoint', temp);

  if (!hasDpMap(dpMap)) byAttr.set('state', [FALLBACK_SWITCH_DP, { code: 'switch', type: 'Boolean' }]);

  for (const [key, value] of Object.entries(command)) {
    if (key === 'dps' || value === undefined) continue;
    const dpMatch = key.match(/^dp_(\d+)$/);
    if (dpMatch) {
      dps[dpMatch[1]] = value;
      continue;
    }
    const hit = byAttr.get(key);
    if (!hit) continue;
    const [dpId, spec] = hit;
    let v: unknown = value;
    if (key === 'state' || key.startsWith('state_l')) v = String(value).toUpperCase() === 'ON' || value === true;
    else if (spec.type === 'Integer' && typeof value === 'number') v = Math.round(value * Math.pow(10, scaleOf(spec)));
    else if (spec.type === 'Enum') v = clampEnum(String(value), spec);
    else if (spec.type === 'Boolean') v = Boolean(value);
    dps[dpId] = v;
  }
  return dps;
}

/**
 * Wartość spoza zakresu Enum z samych liczb (np. bieg 12 z kafelka przy wentylatorze 1–9)
 * dociągamy do najbliższej dozwolonej — inaczej urządzenie odrzuca polecenie.
 */
function clampEnum(value: string, spec: TuyaDpSpec): string {
  const range = (spec.values as { range?: unknown } | undefined)?.range;
  if (!Array.isArray(range) || range.length === 0 || range.includes(value)) return value;
  const nums = range.map(Number);
  const n = Number(value);
  if (!Number.isFinite(n) || nums.some((x) => !Number.isFinite(x))) return value;
  let best = 0;
  for (let i = 1; i < nums.length; i++) if (Math.abs(nums[i] - n) < Math.abs(nums[best] - n)) best = i;
  return String(range[best]);
}

/**
 * Przetwarza odpowiedź chmury Tuya `dpStatusRelationDTOS` na mapę DP.
 * valueDesc to JSON w tekście, np. {"min":0,"max":99999,"scale":1,"unit":"W"} lub {"range":["1","2"]}.
 */
export function dpMapFromCloud(relations: Array<Record<string, unknown>>): Record<string, TuyaDpSpec> {
  const map: Record<string, TuyaDpSpec> = {};
  for (const r of relations) {
    const dpId = r['dpId'];
    const code = r['statusCode'];
    if (dpId === undefined || typeof code !== 'string') continue;
    let values: unknown = undefined;
    if (typeof r['valueDesc'] === 'string') {
      try {
        values = JSON.parse(r['valueDesc']);
      } catch {
        values = r['valueDesc'];
      }
    }
    map[String(dpId)] = { code, type: typeof r['valueType'] === 'string' ? r['valueType'] : undefined, values };
  }
  return map;
}


/**
 * Przetwarza odpowiedź `/v1.1/m/life/{id}/specifications` (functions + status, każdy wpis z `dp_id`)
 * na mapę DP. Zapas dla urządzeń, którym `/status` nie zwraca kodów — np. nietypowe wentylatory
 * i oczyszczacze. `functions` (sterowalne) mają pierwszeństwo przed `status` (tylko odczyt).
 */
export function dpMapFromSpecification(result: Record<string, unknown> | null | undefined): Record<string, TuyaDpSpec> {
  const map: Record<string, TuyaDpSpec> = {};
  for (const key of ['functions', 'status']) {
    const list = result?.[key];
    if (!Array.isArray(list)) continue;
    for (const item of list as Array<Record<string, unknown>>) {
      const dpId = item['dp_id'] ?? item['dpId'];
      const code = item['code'];
      if (dpId === undefined || dpId === null || typeof code !== 'string' || !code) continue;
      if (map[String(dpId)]) continue;
      let values: unknown = item['values'];
      if (typeof values === 'string') {
        try {
          values = JSON.parse(values);
        } catch {
          // zostawiamy tekst
        }
      }
      map[String(dpId)] = { code, type: typeof item['type'] === 'string' ? item['type'] : undefined, values };
    }
  }
  return map;
}
