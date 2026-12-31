/**
 * Przekazywanie odczytu czujnika do głowicy albo wyświetlacza (zigbee2mqtt tego nie robi:
 * „synchronisation of this value with the external temperature sensor needs to happen outside of Zigbee2MQTT”).
 *
 * - Głowica TRVZB: `external_temperature_input` + `temperature_sensor_select: remote_temperature`.
 *   Reguluje wtedy według temperatury w pokoju, a nie przy gorącym kaloryferze.
 * - SNZB-02DR2: `external_temperature` / `external_humidity` + `temperature_sensor_select: external`,
 *   a od wersji 1.0.5 `source_1_*` / `source_2_*` (dwa czujniki) + `remote_source_status`.
 *
 * Nowy odczyt idzie od razu (gdy zmienił się o ≥ 0,1), a co REFRESH_MS — nawet bez zmiany, żeby głowica
 * nie uznała źródła za martwe. Gdy czujnik zamilknie na STALE_MS, urządzenie wraca do własnego pomiaru.
 */
import type { Db } from '../db';
import type { EventBus } from '../events';
import type { DeviceRegistry } from '../registry';
import type { Device } from '../../app/models/telemetry.models';
import { exposedProps, feedKindOf, hasTwoSources, slotOf, type SensorFeed, type SensorFeedKind } from '../../app/models/sensor-feed.models';

export const REFRESH_MS = 10 * 60_000;
export const STALE_MS = 90 * 60_000;
const TICK_MS = 60_000;

const round1 = (v: number) => Math.round(v * 10) / 10;
const LOCAL: Record<SensorFeedKind, string> = { trv: 'local_temperature', display: 'internal' };
const REMOTE: Record<SensorFeedKind, string> = { trv: 'remote_temperature', display: 'external' };

export class SensorFeedError extends Error {}

export class SensorFeedService {
  private feeds: SensorFeed[];
  private unsub: (() => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly sending = new Set<string>();

  constructor(
    private readonly db: Db,
    private readonly registry: DeviceRegistry,
    private readonly events: EventBus,
    private readonly now: () => number = Date.now,
  ) {
    const list = this.db.getSetting<SensorFeed[]>('sensor_feeds', []);
    this.feeds = Array.isArray(list) ? list : [];
  }

  list(): SensorFeed[] {
    return this.feeds;
  }

  /** Czy urządzenie przyjmuje odczyt z zewnątrz i jako co. */
  kindOf(dev: Device | undefined): SensorFeedKind | null {
    return dev ? feedKindOf(exposedProps(dev.exposes as never)) : null;
  }

  private twoSources(dev: Device): boolean {
    return hasTwoSources(exposedProps(dev.exposes as never));
  }

  /** Polecenie, które przywraca własny pomiar urządzenia (albo zwalnia jedno z dwóch miejsc na ekranie). */
  private localPayload(target: Device, kind: SensorFeedKind, slot: 1 | 2): Record<string, unknown> {
    if (!this.twoSources(target)) return { temperature_sensor_select: LOCAL[kind] };
    const other = this.feeds.some((f) => f.targetId === target.ieee_address && slotOf(f) !== slot && !f.fallback);
    return other
      ? { [`source_${slot}_temperature_state`]: 'unbound', [`source_${slot}_humidity_state`]: 'unbound' }
      : { remote_source_status: 'unbound' };
  }

  /** Ustawia albo usuwa (sourceId = null) źródło odczytu dla urządzenia. */
  async set(targetId: string, sourceId: string | null, slot: 1 | 2 = 1): Promise<SensorFeed | null> {
    const target = this.registry.get(targetId);
    const kind = this.kindOf(target);
    if (!target || !kind) throw new SensorFeedError('To urządzenie nie przyjmuje odczytu z innego czujnika.');
    if (slot === 2 && !this.twoSources(target)) throw new SensorFeedError('To urządzenie pokazuje tylko jeden czujnik.');
    const same = (f: SensorFeed) => f.targetId === targetId && slotOf(f) === slot;
    const prev = this.feeds.find(same);
    if (!sourceId) {
      if (!prev) return null;
      this.feeds = this.feeds.filter((f) => !same(f));
      this.persist();
      await this.send(target, this.localPayload(target, kind, slot)).catch(() => undefined);
      return null;
    }
    const source = this.registry.get(sourceId);
    if (!source || sourceId === targetId || typeof source.last_temperature !== 'number')
      throw new SensorFeedError('Wybierz czujnik, który mierzy temperaturę.');
    const feed: SensorFeed = { targetId, sourceId, kind, ...(slot === 2 ? { slot } : {}) };
    this.feeds = [...this.feeds.filter((f) => !same(f)), feed];
    this.persist();
    await this.push(feed, true);
    return this.feeds.find(same) ?? feed;
  }

  start(): void {
    this.stop();
    this.unsub = this.events.subscribe((ev) => void this.onEvent(ev));
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    void this.tick();
  }

  stop(): void {
    this.unsub?.();
    this.unsub = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Nowy odczyt czujnika (publiczne dla testów). */
  async onEvent(ev: Record<string, unknown>): Promise<void> {
    if (ev['type'] !== 'device_updated') return;
    const id = (ev['device'] as Record<string, unknown> | undefined)?.['ieee_address'];
    if (typeof id !== 'string') return;
    for (const f of this.feeds) if (f.sourceId === id) await this.push(f, false);
  }

  /** Odświeżenie co REFRESH_MS i przejście na własny pomiar, gdy czujnik zamilkł. */
  async tick(): Promise<void> {
    for (const f of this.feeds) await this.push(f, false);
  }

  private fresh(source: Device | undefined): boolean {
    if (!source || source.available === false || typeof source.last_temperature !== 'number') return false;
    const seen = source.last_seen ? Date.parse(source.last_seen) : NaN;
    return Number.isFinite(seen) && this.now() - seen < STALE_MS;
  }

  private async push(f: SensorFeed, force: boolean): Promise<void> {
    const slot = slotOf(f);
    const lock = `${f.targetId}#${slot}`;
    if (this.sending.has(lock)) return;
    const target = this.registry.get(f.targetId);
    const source = this.registry.get(f.sourceId);
    // Drugie miejsce istnieje tylko, gdy urządzenie je zgłasza
    if (!target || (slot === 2 && !this.twoSources(target))) return;
    this.sending.add(lock);
    try {
      const raw = (target.raw_state ?? {}) as Record<string, unknown>;
      if (!this.fresh(source)) {
        // Czujnik zamilkł: urządzenie wraca do własnego pomiaru (raz), wróci samo, gdy czujnik odżyje
        if (!f.fallback) {
          f.fallback = true;
          f.lastError = `${source?.friendly_name ?? 'Czujnik'} nie odpowiada — urządzenie używa własnego pomiaru.`;
          await this.send(target, this.localPayload(target, f.kind, slot)).catch(() => undefined);
          this.persist();
        }
        return;
      }
      const temp = round1(source!.last_temperature as number);
      const hum = typeof source!.last_humidity === 'number' ? Math.round(source!.last_humidity) : null;
      const sentAt = f.lastSentAt ? Date.parse(f.lastSentAt) : 0;
      const changed = f.lastTemperature !== temp || (f.kind === 'display' && hum !== null && f.lastHumidity !== hum);
      const two = this.twoSources(target);
      const selectOk = two ? raw['remote_source_status'] !== 'unbound' && raw['remote_source_status'] !== 'offline' : raw['temperature_sensor_select'] === REMOTE[f.kind];
      if (!force && !f.fallback && selectOk && !changed && this.now() - sentAt < REFRESH_MS) return;

      const payload: Record<string, unknown> = {};
      if (f.kind === 'trv') {
        if (temp < 0 || temp > 99.9) return; // poza zakresem głowicy
        payload['external_temperature_input'] = temp;
      } else if (two) {
        // Wysłanie wartości samo przełącza ekran na zewnętrzne czujniki
        payload[`source_${slot}_temperature`] = Math.max(-20, Math.min(60, temp));
        if (hum !== null) payload[`source_${slot}_humidity`] = Math.max(0, Math.min(99.9, hum));
        else if (force) payload[`source_${slot}_humidity_state`] = 'unbound';
      } else {
        payload['external_temperature'] = Math.max(-50, Math.min(125, temp));
        if (hum !== null) payload['external_humidity'] = Math.max(0, Math.min(100, hum));
      }
      if (!two && (!selectOk || f.fallback || force)) payload['temperature_sensor_select'] = REMOTE[f.kind];
      await this.send(target, payload);
      f.lastSentAt = new Date(this.now()).toISOString();
      f.lastTemperature = temp;
      if (f.kind === 'display') f.lastHumidity = hum;
      f.lastError = null;
      f.fallback = false;
      this.persist();
    } catch (err) {
      f.lastError = err instanceof Error ? err.message : String(err);
      this.persist();
    } finally {
      this.sending.delete(lock);
    }
  }

  private async send(target: Device, payload: Record<string, unknown>): Promise<void> {
    const driver = this.registry.driverFor(target);
    if (!driver) throw new SensorFeedError('Brak sterownika urządzenia.');
    const res = await driver.sendCommand(target, payload);
    if (!res.success) throw new SensorFeedError(res.message || 'Urządzenie nie przyjęło polecenia.');
  }

  private persist(): void {
    this.db.setSetting('sensor_feeds', this.feeds);
  }
}
