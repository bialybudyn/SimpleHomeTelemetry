import type { Device, TelemetryPoint } from '../models/telemetry.models';

/** Punkt rosy w °C z temperatury i wilgotności względnej (wzór Magnusa). */
export function dewPoint(temperature: number | null | undefined, humidity: number | null | undefined): number | null {
  if (typeof temperature !== 'number' || typeof humidity !== 'number') return null;
  if (!Number.isFinite(temperature) || !(humidity > 0 && humidity <= 100)) return null;
  const g = Math.log(humidity / 100) + (17.62 * temperature) / (243.12 + temperature);
  return Math.round(((243.12 * g) / (17.62 - g)) * 10) / 10;
}

const own = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Bieżący punkt rosy czujnika: własny odczyt (SNZB-02M), a gdy go nie ma, wyliczony. */
export function deviceDewPoint(d: Pick<Device, 'last_temperature' | 'last_humidity' | 'raw_state'>): number | null {
  return own(d.raw_state?.['dew_point']) ?? dewPoint(d.last_temperature, d.last_humidity);
}

/** Punkt rosy w punkcie wykresu — także dla historii sprzed dodania tej funkcji. */
export function pointDewPoint(p: Pick<TelemetryPoint, 'temperature' | 'humidity' | 'values'>): number | null {
  return own(p.values?.['dew_point']) ?? dewPoint(p.temperature, p.humidity);
}
