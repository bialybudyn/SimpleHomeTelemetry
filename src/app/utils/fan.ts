import type { Device } from '../models/telemetry.models';

/** Nazwa i ikona trybu nawiewu — wspólne dla kafelka i automatyzacji. */
const FAN_MODE_LABELS: Record<string, [string, string]> = {
  close: ['Normalny', 'toys'],
  normal: ['Normalny', 'toys'],
  fresh: ['Naturalny', 'eco'],
  nature: ['Naturalny', 'eco'],
  natural: ['Naturalny', 'eco'],
  sleep: ['Sen', 'bedtime'],
  heavy: ['Mocny', 'air'],
  strong: ['Mocny', 'air'],
  auto: ['Auto', 'hdr_auto'],
};

export const fanModeLabel = (mode: string): string => FAN_MODE_LABELS[mode]?.[0] ?? mode;
export const fanModeIcon = (mode: string): string => FAN_MODE_LABELS[mode]?.[1] ?? 'tune';

/** Zakres temperatury grzania, jak na kafelku. */
export const FAN_TEMP_MIN = 5;
export const FAN_TEMP_MAX = 35;

type FanValue = string | number | boolean;
type Command = Record<string, unknown>;

/** Jedno ustawienie wentylatora do wyboru w akcji automatyzacji. */
export interface FanField {
  attr: string;
  label: string;
  options: { value: FanValue; label: string }[];
}

const SWITCHES: [string, string][] = [
  ['fan_heat', 'Grzanie'],
  ['fan_uv', 'Lampa UV'],
  ['fan_oscillation', 'Obrót'],
  ['fan_ionizer', 'Jonizator'],
  ['fan_humidifier', 'Nawilżacz'],
];

/** Ustawienia, które ten wentylator naprawdę ma; puste, gdy panel nie zna jego funkcji. */
export function fanFields(d: Pick<Device, 'category' | 'fan_caps'> | undefined): FanField[] {
  const caps = d?.category === 'fan' ? d.fan_caps : null;
  if (!caps) return [];
  const out: FanField[] = [];
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  if (caps.speed_max) out.push({ attr: 'fan_speed', label: 'Bieg', options: range(1, caps.speed_max).map((n) => ({ value: n, label: String(n) })) });
  if (caps.modes?.length) out.push({ attr: 'fan_mode', label: 'Nawiew', options: caps.modes.map((m) => ({ value: m, label: fanModeLabel(m).toLowerCase() })) });
  for (const [attr, label] of SWITCHES) {
    if (caps.features.includes(attr)) out.push({ attr, label, options: [{ value: true, label: 'włącz' }, { value: false, label: 'wyłącz' }] });
    if (attr === 'fan_heat' && caps.features.includes('fan_target_temp')) {
      out.push({ attr: 'fan_target_temp', label: 'Temperatura', options: range(FAN_TEMP_MIN, FAN_TEMP_MAX).map((n) => ({ value: n, label: `${n}°C` })) });
    }
  }
  return out;
}

/** Wartość ustawienia w poleceniu. Starsze automatyzacje zapisały temperaturę jak dla głowicy. */
export function fanFieldValue(command: Command, attr: string): unknown {
  return command[attr] ?? (attr === 'fan_target_temp' ? command['current_heating_setpoint'] : undefined);
}

/** Polecenie ze zmienionym ustawieniem; `undefined` = bez zmian. */
export function withFanField(command: Command, attr: string, value: FanValue | undefined): Command {
  const next = { ...command };
  delete next[attr];
  if (attr === 'fan_target_temp') delete next['current_heating_setpoint'];
  if (value !== undefined) next[attr] = value;
  return next;
}

/** Polecenie po zmianie urządzenia w akcji: ustawienia wentylatora nie przechodzą na inne urządzenie. */
export function withoutFanFields(command: Command): Command {
  const entries = Object.entries(command).filter(([k]) => !k.startsWith('fan_'));
  return entries.length ? Object.fromEntries(entries) : { state: 'ON' };
}
