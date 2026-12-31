import type { Device, FirmwareResult } from '../models/telemetry.models';

/** Stan aktualizacji oprogramowania wg Zigbee2MQTT (pole `update` w stanie urządzenia). */
export interface FirmwareState {
  state: 'idle' | 'available' | 'updating' | 'scheduled';
  installed: number | null;
  latest: number | null;
  /** Postęp w % i pozostały czas w sekundach (tylko w trakcie aktualizacji). */
  progress: number | null;
  remaining: number | null;
  notes: string | null;
}

const STATES = ['idle', 'available', 'updating', 'scheduled'];
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Odczytuje pole `update`; null, gdy urządzenie nie zgłasza aktualizacji. */
export function readFirmware(raw: Record<string, unknown> | null | undefined): FirmwareState | null {
  const u = raw?.['update'];
  if (!u || typeof u !== 'object') return null;
  const o = u as Record<string, unknown>;
  if (!STATES.includes(String(o['state']))) return null;
  return {
    state: o['state'] as FirmwareState['state'],
    installed: num(o['installed_version']),
    latest: num(o['latest_version']),
    progress: num(o['progress']),
    remaining: num(o['remaining']),
    notes: typeof o['latest_release_notes'] === 'string' && o['latest_release_notes'].trim() ? o['latest_release_notes'].trim() : null,
  };
}

/** Numer wersji dla człowieka. SONOFF koduje go w liczbie: 4353 = 0x1101 = 1.1.1. */
export function firmwareVersion(v: number | null, vendor?: string | null): string {
  if (v === null) return '?';
  if ((vendor ?? '').toUpperCase() === 'SONOFF' && v >= 0x1000 && v <= 0xffff) return `${v >> 12}.${(v >> 8) & 0xf}.${v & 0xff}`;
  return String(v);
}

/** Urządzenie na baterii śpi — aktualizację trzeba zaplanować, odbierze ją przy następnym zgłoszeniu. */
export function needsScheduledUpdate(d: Pick<Device, 'power_source'>): boolean {
  return d.power_source === 'Battery';
}

/** Zigbee2MQTT podaje postęp co ok. 30 s, więc przy tylu sekundach do końca całość jest już praktycznie wgrana. */
const FINISHING_S = 35;

/**
 * Oprogramowanie wgrane, urządzenie jeszcze nie potwierdziło. Głowice SONOFF potwierdzenia nie wysyłają:
 * Zigbee2MQTT czeka godzinę, wraca do „scheduled”, a nową wersję poznaje przy następnym zgłoszeniu głowicy.
 */
export function firmwareFinishing(fw: FirmwareState | null): boolean {
  return fw?.state === 'updating' && fw.remaining !== null && fw.remaining <= FINISHING_S;
}

/**
 * Wynik zakończonej aktualizacji na podstawie zmiany stanu; null, gdy nic się nie zakończyło.
 * Udana = zmienił się numer wersji (po restarcie Zigbee2MQTT w trakcie stan też wraca do „idle”, ale ze starą wersją).
 */
export function firmwareResult(prev: FirmwareState | null, next: FirmwareState | null, vendor?: string | null): Omit<FirmwareResult, 'at'> | null {
  if (!prev || !next || next.state === 'updating' || (prev.state !== 'updating' && prev.state !== 'scheduled')) return null;
  if (next.state === 'idle' && next.installed !== null && next.installed !== prev.installed) {
    return { ok: true, text: `Zaktualizowano do wersji ${firmwareVersion(next.installed, vendor)}.` };
  }
  // Odwołany plan albo wgrane i czekające na potwierdzenie — to nie jest nieudana aktualizacja
  if (prev.state === 'scheduled' || (next.state === 'scheduled' && firmwareFinishing(prev))) return null;
  return {
    ok: false,
    text: next.state === 'scheduled' ? 'Aktualizacja przerwana — urządzenie spróbuje ponownie przy następnym zgłoszeniu.' : 'Aktualizacja nie została dokończona.',
  };
}

/** Wynik aktualizacji pokazujemy na kafelku przez dobę. */
const RESULT_VISIBLE_MS = 24 * 3_600_000;

export function recentResult(d: Pick<Device, 'raw_state' | 'firmware_result'>, now = Date.now()): FirmwareResult | null {
  const r = d.firmware_result;
  const fw = readFirmware(d.raw_state);
  // Urządzenie ma już najnowszą wersję, więc wcześniejsze niepowodzenie jest nieaktualne
  if (r && !r.ok && fw?.state === 'idle' && fw.installed !== null && fw.installed === fw.latest) return null;
  return r && now - Date.parse(r.at) < RESULT_VISIBLE_MS ? r : null;
}

/** Modele, w których nowe oprogramowanie zmienia dostępne pola. */
const FEATURES_BY_FIRMWARE = new Set(['SNZB-01P', 'SNZB-02DR2', 'ZBMINIR2', 'ZBMINIL2']);

/**
 * Oprogramowanie jest nowsze niż to, które zna Zigbee2MQTT: urządzenie nie potwierdziło końca aktualizacji,
 * więc Zigbee2MQTT nie odczytał jego nowych funkcji. Trzeba je odczytać ręcznie.
 */
export function featuresOutdated(d: Pick<Device, 'raw_state' | 'vendor' | 'model' | 'software_build'>): boolean {
  const fw = readFirmware(d.raw_state);
  if (!fw || fw.state === 'updating' || fw.installed === null || !d.software_build || !FEATURES_BY_FIRMWARE.has(d.model ?? '')) return false;
  const installed = firmwareVersion(fw.installed, d.vendor);
  return installed.includes('.') && installed !== d.software_build;
}

/** Czy kafelek ma co pokazać: nowsza wersja, aktualizacja w toku lub zaplanowana, świeży wynik, nieodczytane funkcje. */
export function firmwareVisible(d: Pick<Device, 'raw_state' | 'firmware_result' | 'vendor' | 'model' | 'software_build'>): boolean {
  const fw = readFirmware(d.raw_state);
  return (!!fw && fw.state !== 'idle') || !!recentResult(d) || featuresOutdated(d);
}
