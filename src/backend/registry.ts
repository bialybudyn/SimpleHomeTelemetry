import type { Db } from './db';
import type { EventBus } from './events';
import type { History } from './history';
import type { Notifier } from './notifications';
import { applyFlatFields, numericSamples } from './state-mapper';
import { effectiveDpMap, fanCapabilities } from './drivers/tuya-protocol';
import { vacuumCapabilities } from './drivers/tuya-vacuum';
import type { Device, DeviceAuditLog, DeviceDriver } from '../app/models/telemetry.models';
import { BUTTON_CLICK_CODES } from '../app/models/telemetry.models';
import { scheduleActive, scheduleState, scheduleLocation } from './cctv/schedule';

export interface CommandResult {
  success: boolean;
  message: string;
}

/** Wspólny interfejs sterowników (Zigbee2MQTT, Sonoff LAN, Tuya LAN). */
export interface Driver {
  readonly name: DeviceDriver;
  start(): void;
  stop(): void;
  /** Wysyła polecenie do urządzenia. Stan w panelu zmienia się dopiero po potwierdzeniu z urządzenia. */
  sendCommand(dev: Device, command: Record<string, unknown>): Promise<CommandResult>;
  /** Odczyt bieżącego stanu na żądanie; `keys` zawęża odczyt do wybranych atrybutów (gdy sterownik to obsługuje). */
  refresh(dev: Device, keys?: string[]): Promise<CommandResult>;
  rename?(dev: Device, newName: string): Promise<CommandResult>;
  /**
   * Czy sterownik ma teraz łączność ze swoimi urządzeniami (np. broker MQTT i Zigbee2MQTT działają).
   * Bez niej zapamiętana dostępność (retained availability) jest nieaktualna.
   */
  isHealthy?(): boolean;
  remove?(dev: Device): Promise<CommandResult>;
}

/** Pola, których nie wolno wysłać do przeglądarki. */
const SECRET_FIELDS = ['local_key', 'sonoff_api_key', 'tv_client_key', 'tv_auth_key', 'tv_cert'] as const;

/** Ustawienia alarmów należące do panelu, a nie do urządzenia. */
export const PANEL_SETTING_KEYS = [
  'temp_alarm_enabled', 'temp_alarm_min', 'temp_alarm_max',
  'motion_alarm_enabled', 'contact_alarm_enabled', 'water_alarm_enabled',
  // Harmonogram alarmu czujnika ruchu/otwarcia: kiedy wolno alarmować (niezależnie od uzbrojenia)
  'alarm_schedule',
  // Kamera CCTV pokazywana w okienku na Pulpicie, gdy czujnik wykryje ruch
  'motion_camera_id',
  // Pozycja kamery obrotowej, na którą czujnik ją obraca (zawsze / przy uzbrojonym domu) i powrót
  'motion_camera_preset', 'motion_camera_aim', 'motion_camera_return_sec', 'motion_camera_from', 'motion_camera_to',
  // Moment zdjęcia względem wyzwolenia (z kalibracji)
  'motion_camera_offset_ms',
  // Pomieszczenie (sterowanie głosem: „włącz światło w salonie”, grupowanie)
  'room',
  // Światło czy nie (sterowanie głosem: „zgaś światło w salonie”); null = automatycznie
  'voice_light',
] as const;

const BATTERY_ALERT_LEVEL = 15;

export class DeviceRegistry {
  private devices = new Map<string, Device>();
  private dirty = new Set<string>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private drivers = new Map<DeviceDriver, Driver>();
  /** Znacznik czasu ostatniego ticka całkowania per urządzenie. */
  private energyIntegrators = new Map<string, number>();
  /** Akumulator energii pełnej precyzji (kWh) per urządzenie; w `energy` zapisujemy zaokrąglenie. */
  private energyAccum = new Map<string, number>();
  /** Ostatnia zmierzona moc (W) i jej czas — do całkowania energii gniazdek bez własnego licznika. */
  private lastPowerSample = new Map<string, { power: number; ts: number }>();
  /** Urządzenia, które mają własny licznik energii (nie całkujemy ich z mocy). */
  private deviceHasOwnEnergy = new Set<string>();
  private energyTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly db: Db,
    private readonly events: EventBus,
    private readonly history: History,
    private readonly notifier: Notifier,
  ) {
    const rows = db.sql.prepare('SELECT id, data FROM devices').all() as { id: string; data: string }[];
    for (const r of rows) {
      try {
        this.devices.set(r.id, JSON.parse(r.data) as Device);
      } catch {
        console.warn(`[REGISTRY] Uszkodzony wpis urządzenia ${r.id} — pomijam.`);
      }
    }
  }

  registerDriver(driver: Driver): void {
    this.drivers.set(driver.name, driver);
  }

  driverFor(dev: Device): Driver | undefined {
    return dev.driver ? this.drivers.get(dev.driver) : undefined;
  }

  get(id: string): Device | undefined {
    return this.devices.get(id);
  }

  all(): Device[] {
    return [...this.devices.values()];
  }

  byDriver(driver: DeviceDriver): Device[] {
    return this.all().filter((d) => d.driver === driver);
  }

  /** Tworzy lub aktualizuje metadane urządzenia (bez stanu). */
  upsert(id: string, patch: Partial<Device>, opts: { silent?: boolean } = {}): Device {
    const now = new Date().toISOString();
    let dev = this.devices.get(id);
    if (!dev) {
      dev = {
        ieee_address: id,
        friendly_name: patch.friendly_name ?? id,
        model: patch.model ?? '',
        last_seen: null,
        added_at: now,
        first_seen: now,
        is_deleted: false,
        battery: null,
        linkquality: null,
        last_temperature: null,
        last_humidity: null,
        last_pressure: null,
        raw_state: {},
      };
      this.devices.set(id, dev);
      this.audit('created', dev, `Dodano urządzenie "${patch.friendly_name ?? id}".`);
    }
    Object.assign(dev, patch, { ieee_address: id });
    this.markDirty(id);
    if (!opts.silent) this.emitDevice(dev);
    return dev;
  }

  /** Przyjmuje znormalizowany stan zgłoszony przez urządzenie. */
  applyState(id: string, state: Record<string, unknown>, opts: { cached?: boolean; seenAt?: string } = {}): Device | undefined {
    const dev = this.devices.get(id);
    if (!dev) return undefined;
    // Czy urządzenie ma WŁASNY licznik energii (energy/total_energy prosto z urządzenia)?
    // Jeśli tak, nie dorabiamy energii z całkowania mocy.
    if (typeof state['energy'] === 'number' || typeof state['total_energy'] === 'number') {
      this.deviceHasOwnEnergy.add(id);
    }
    // SONOFF BASIC-ZB1GSP (i pokrewne gniazdka/styczniki) raportują licznik energii jako
    // `total_energy`, a model (kafelek, energy-monitor, historia) używa pola `energy`.
    if (state['energy'] === undefined && typeof state['total_energy'] === 'number') {
      state = { ...state, energy: state['total_energy'] as number };
    }
    // Gniazdka bez własnego licznika (np. SONOFF S60 po LAN): zapamiętujemy ostatnią moc.
    // Energię liczy okresowy tick (integrateEnergyTick) — niezależnie od tego, jak często
    // urządzenie raportuje (sterownik pomija niezmienione stany, więc całkowanie na zdarzeniach
    // by prawie nie tykało przy stałym poborze).
    if (!opts.cached && typeof state['power'] === 'number' && !this.deviceHasOwnEnergy.has(id)) {
      this.lastPowerSample.set(id, { power: state['power'] as number, ts: Date.now() });
    }
    dev.raw_state = { ...(dev.raw_state ?? {}), ...state };
    applyFlatFields(dev, state);
    if (opts.cached) {
      // Stan z pamięci mostka (np. rozsyłany przy starcie Zigbee2MQTT), a nie nowy pomiar:
      // uzupełnia wartości na kafelku, ale nie odświeża "ostatnio widziane", historii ani alarmów.
      if (opts.seenAt) dev.last_seen = opts.seenAt;
      this.markDirty(id);
      this.emitDevice(dev);
      return dev;
    }
    dev.last_seen = opts.seenAt ?? new Date().toISOString();
    if (dev.available !== false) dev.connection_status = 'online';
    dev.last_error = null;
    this.markDirty(id);

    // Przyciski (np. SNZB-01P) zgłaszają kliknięcie w polu "action" — osobne zdarzenie, bo ta sama
    // wartość może przyjść kilka razy z rzędu, a raw_state zapamiętuje tylko ostatnią
    if (typeof state['action'] === 'string' && state['action'] !== '') {
      dev.last_action = state['action'];
      dev.last_action_at = dev.last_seen;
      this.history.record(id, { click: BUTTON_CLICK_CODES[state['action']] ?? 9 });
      this.events.broadcast({ type: 'device_action', device_ieee: id, action: state['action'] });
    }

    const samples = numericSamples(state);
    if (Object.keys(samples).length > 0) {
      this.history.record(id, samples);
      this.events.broadcast({ type: 'telemetry', device_ieee: id, data: { ...samples, timestamp: dev.last_seen } });
    }
    this.emitDevice(dev);
    this.checkAlarms(dev, state);
    return dev;
  }

  /** Uruchamia okresowe całkowanie energii dla gniazdek bez własnego licznika. */
  startEnergyIntegration(tickMs = 30_000): void {
    if (this.energyTimer) return;
    this.energyTimer = setInterval(() => this.integrateEnergyTick(), tickMs);
    this.energyTimer.unref?.();
  }

  stopEnergyIntegration(): void {
    if (this.energyTimer) clearInterval(this.energyTimer);
    this.energyTimer = null;
  }

  /** Jeden krok całkowania: dla każdego urządzenia ze świeżą mocą i bez własnego licznika
   * dodaje moc × czas od poprzedniego ticka do energii. */
  private integrateEnergyTick(): void {
    const now = Date.now();
    const STALE_MS = 3 * 60_000; // brak świeżej mocy > 3 min → nie całkujemy (urządzenie offline/nieaktualne)
    const MAX_GAP_H = 15 / 60; // zabezpieczenie przed dużą luką
    for (const [id, sample] of this.lastPowerSample) {
      if (this.deviceHasOwnEnergy.has(id)) continue;
      const dev = this.devices.get(id);
      if (!dev || dev.available === false) continue;
      const prevTick = this.energyIntegrators.get(id);
      this.energyIntegrators.set(id, now);
      if (now - sample.ts > STALE_MS) continue; // moc nieaktualna — nic nie dodajemy
      if (prevTick === undefined) continue; // pierwszy tick: tylko ustawiamy punkt odniesienia
      const dtH = (now - prevTick) / 3_600_000;
      if (dtH <= 0 || dtH > MAX_GAP_H) continue;
      let accum = this.energyAccum.get(id);
      if (accum === undefined) accum = typeof dev.energy === 'number' ? dev.energy : 0;
      accum += (sample.power * dtH) / 1000;
      this.energyAccum.set(id, accum);
      const rounded = Math.round(accum * 1000) / 1000;
      if (dev.energy !== rounded) {
        dev.energy = rounded;
        this.markDirty(id);
        this.emitDevice(dev);
      }
    }
  }

  setAvailability(id: string, available: boolean): void {
    const dev = this.devices.get(id);
    if (!dev || dev.available === available) return;
    dev.available = available;
    dev.connection_status = available ? 'online' : 'offline';
    this.markDirty(id);
    this.emitDevice(dev);
  }

  setError(id: string, message: string): void {
    const dev = this.devices.get(id);
    if (!dev) return;
    dev.last_error = message;
    dev.connection_status = 'error';
    this.markDirty(id);
    this.emitDevice(dev);
  }

  /** Zmiana identyfikatora (np. gdy Z2M zgłosi urządzenie pod innym kluczem). Przenosi historię. */
  rekey(from: string, to: string): void {
    const dev = this.devices.get(from);
    if (!dev || from === to) return;
    this.devices.delete(from);
    dev.ieee_address = to;
    this.devices.set(to, dev);
    this.history.renameDevice(from, to);
    this.db.sql.prepare('DELETE FROM devices WHERE id = ?').run(from);
    this.markDirty(to);
  }

  softDelete(id: string): Device | undefined {
    const dev = this.devices.get(id);
    if (!dev) return undefined;
    dev.is_deleted = true;
    dev.deleted_at = new Date().toISOString();
    this.markDirty(id);
    this.audit('soft_delete', dev, `Ukryto urządzenie "${dev.friendly_name}" z pulpitu.`);
    this.events.broadcast({ type: 'device_deleted', ieee_address: id });
    return dev;
  }

  restore(id: string): Device | undefined {
    const dev = this.devices.get(id);
    if (!dev) return undefined;
    dev.is_deleted = false;
    dev.deleted_at = null;
    this.markDirty(id);
    this.audit('restore', dev, `Przywrócono urządzenie "${dev.friendly_name}".`);
    this.emitDevice(dev);
    return dev;
  }

  /** Usuwa urządzenie z panelu wraz z historią (nie usuwa go z Zigbee2MQTT — to robi sterownik). */
  purge(id: string): boolean {
    const dev = this.devices.get(id);
    if (!dev) return false;
    this.devices.delete(id);
    this.dirty.delete(id);
    this.history.deleteDevice(id);
    this.db.sql.prepare('DELETE FROM devices WHERE id = ?').run(id);
    this.audit('permanent_delete', dev, `Trwale usunięto urządzenie "${dev.friendly_name}".`);
    this.events.broadcast({ type: 'device_permanently_deleted', ieee_address: id });
    return true;
  }

  purgeAll(): void {
    this.devices.clear();
    this.dirty.clear();
    this.db.sql.exec('DELETE FROM devices');
    this.history.clear();
    this.events.broadcast({ type: 'devices_updated', devices: [] });
  }

  audit(action: DeviceAuditLog['action'] | 'control' | 'warning', dev: Pick<Device, 'ieee_address' | 'friendly_name'>, message: string): void {
    this.db.sql
      .prepare('INSERT INTO audit_log (ts, action, device, device_name, message) VALUES (?, ?, ?, ?, ?)')
      .run(Date.now(), action, dev.ieee_address, dev.friendly_name, message);
  }

  auditLog(limit = 300): DeviceAuditLog[] {
    const rows = this.db.sql
      .prepare('SELECT id, ts, action, device, device_name, message FROM audit_log ORDER BY id DESC LIMIT ?')
      .all(limit) as Array<{ id: number; ts: number; action: string; device: string; device_name: string; message: string }>;
    return rows.map((r) => ({
      id: r.id,
      timestamp: new Date(r.ts).toISOString(),
      action: r.action as DeviceAuditLog['action'],
      device_ieee: r.device,
      device_name: r.device_name,
      message: r.message,
    }));
  }

  /** Kopia urządzenia bezpieczna do wysłania do przeglądarki (bez kluczy). */
  toPublic(dev: Device): Device {
    const copy: Device = { ...dev };
    copy.has_local_key = Boolean(dev.local_key);
    copy.has_sonoff_key = Boolean(dev.sonoff_api_key);
    if (dev.driver === 'tv') copy.has_tv_pairing = Boolean(dev.tv_client_key || dev.tv_auth_key || dev.tv_api === '1' || dev.tv_api === '5');
    for (const f of SECRET_FIELDS) delete copy[f];
    copy.connection_status = this.isOnline(dev) ? (dev.connection_status ?? 'online') : 'offline';
    if (dev.driver === 'tuya' && dev.category === 'vacuum') copy.vacuum_caps = vacuumCapabilities(effectiveDpMap(dev)) ?? null;
    else if (dev.driver === 'tuya') copy.fan_caps = fanCapabilities(effectiveDpMap(dev)) ?? null;
    copy.alarm_state = dev.alarm_schedule ? scheduleState(dev.alarm_schedule, new Date(), scheduleLocation(this.db)) : null;
    return copy;
  }

  isOnline(dev: Device): boolean {
    if (dev.is_deleted) return false;
    // Gdy Zigbee2MQTT albo broker nie działa, ostatnie "online" z availability jest nieaktualne
    const driver = this.driverFor(dev);
    if (driver?.isHealthy && !driver.isHealthy()) return false;
    if (dev.available === false) return false;
    if (dev.available === true) return true;
    if (!dev.last_seen) return false;
    return Date.now() - new Date(dev.last_seen).getTime() <= this.silenceLimitMs(dev);
  }

  /**
   * Jak długą ciszę uznajemy za normalną, gdy sterownik nie zgłasza dostępności.
   * Urządzenia Zigbee (bateryjne i sieciowe) wysyłają stan tylko przy zmianie lub co kilka godzin,
   * a Zigbee2MQTT bez włączonego `availability` ich nie odpytuje — krótki limit dawał fałszywe "offline".
   */
  private silenceLimitMs(dev: Device): number {
    if (dev.driver === 'zigbee2mqtt') return 25 * 3600_000;
    const battery = (dev.battery !== null && dev.battery !== undefined) || dev.power_source === 'Battery';
    return battery ? 25 * 3600_000 : 2 * 3600_000;
  }

  emitDevice(dev: Device): void {
    this.events.broadcast({ type: 'device_updated', device: this.toPublic(dev) });
  }

  emitAll(): void {
    this.events.broadcast({ type: 'devices_updated', devices: this.all().map((d) => this.toPublic(d)) });
  }

  private markDirty(id: string): void {
    this.dirty.add(id);
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flush(), 2000);
    }
  }

  flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (this.dirty.size === 0) return;
    const stmt = this.db.sql.prepare(
      'INSERT INTO devices (id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at',
    );
    const now = Date.now();
    for (const id of this.dirty) {
      const dev = this.devices.get(id);
      if (dev) stmt.run(id, JSON.stringify(dev), now);
    }
    this.dirty.clear();
  }

  private checkAlarms(dev: Device, state: Record<string, unknown>): void {
    if (dev.is_deleted) return;
    // Robot odkurzający sam wraca się naładować — jego bateria nie jest do wymiany
    if (dev.category !== 'vacuum' && typeof state['battery'] === 'number' && state['battery'] <= BATTERY_ALERT_LEVEL) {
      this.notifier.battery(dev, state['battery']);
    }
    const temp = typeof state['temperature'] === 'number' ? state['temperature'] : undefined;
    if (dev.temp_alarm_enabled && temp !== undefined) {
      const min = dev.temp_alarm_min ?? 16;
      const max = dev.temp_alarm_max ?? 28;
      if (temp < min) this.notifier.alarm(dev, 'temp_low', `Zbyt niska temperatura: ${temp.toFixed(1)}°C (min ${min}°C)`);
      else if (temp > max) this.notifier.alarm(dev, 'temp_high', `Zbyt wysoka temperatura: ${temp.toFixed(1)}°C (max ${max}°C)`);
    }
    // Harmonogram alarmu (ruch/otwarcie): poza oknem czuwania czujnik nie alarmuje.
    // Alarmy bezpieczeństwa (woda, dym, sabotaż) celowo działają zawsze — nie podlegają harmonogramowi.
    const outsideAlarmWindow = (): boolean => !!dev.alarm_schedule && !scheduleActive(dev.alarm_schedule, new Date(), scheduleLocation(this.db));
    if (dev.motion_alarm_enabled && (state['occupancy'] === true || state['presence'] === true) && !outsideAlarmWindow()) {
      this.notifier.alarm(dev, 'motion_detected', 'Wykryto ruch.');
    }
    if (dev.contact_alarm_enabled && state['contact'] === false && !outsideAlarmWindow()) {
      this.notifier.alarm(dev, 'contact_opened', 'Otwarto drzwi lub okno.');
    }
    if (dev.water_alarm_enabled && state['water_leak'] === true) {
      this.notifier.alarm(dev, 'water_leak_alarm', 'Wykryto wyciek wody!');
    }
    if (state['smoke'] === true || state['smoke_alarm'] === true) {
      this.notifier.alarm(dev, 'smoke', 'Wykryto dym!');
    }
    // Sabotaż: czujnik zdjęty z podstawy / otwarta obudowa (np. Sonoff SNZB-04PR2). Cooldown chroni przed powtórkami.
    if (state['tamper'] === true) {
      this.notifier.alarm(dev, 'tamper', 'Czujnik naruszony lub zdjęty z podstawy (sabotaż).');
    }
    // Elektrozawór wody: wyciek za zaworem i brak wody na wejściu
    const valveStatus = typeof state['current_device_status'] === 'string' ? state['current_device_status'] : '';
    if (valveStatus.includes('water_leakage')) this.notifier.alarm(dev, 'valve_leak', 'Zawór wykrył wyciek wody!');
    if (valveStatus.includes('water_shortage')) this.notifier.alarm(dev, 'valve_water_shortage', 'Brak wody na zaworze.');
  }
}
