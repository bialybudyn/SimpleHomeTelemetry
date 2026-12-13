/**
 * Przekazywanie odczytu czujnika do głowicy albo wyświetlacza (zigbee2mqtt tego nie robi:
 * „synchronisation of this value with the external temperature sensor needs to happen outside of Zigbee2MQTT”).
 *
 * - Głowica TRVZB: `external_temperature_input` + `temperature_sensor_select: remote_temperature`.
 *   Reguluje wtedy według temperatury w pokoju, a nie przy gorącym kaloryferze.
 * - SNZB-02DR2: `external_temperature` / `external_humidity` + `temperature_sensor_select: external`.
 *
 * Nowy odczyt idzie od razu (gdy zmienił się o ≥ 0,1), a co REFRESH_MS — nawet bez zmiany, żeby głowica
 * nie uznała źródła za martwe. Gdy czujnik zamilknie na STALE_MS, urządzenie wraca do własnego pomiaru.
 */
import type { Db } from '../db';
import type { EventBus } from '../events';
import type { DeviceRegistry } from '../registry';
import type { Device } from '../../app/models/telemetry.models';
import { exposedProps, feedKindOf, type SensorFeed, type SensorFeedKind } from '../../app/models/sensor-feed.models';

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

  /** Ustawia albo usuwa (sourceId = null) źródło odczytu dla urządzenia. */
  async set(targetId: string, sourceId: string | null): Promise<SensorFeed | null> {
    const target = this.registry.get(targetId);
    const kind = this.kindOf(target);
    if (!target || !kind) throw new SensorFeedError('To urządzenie nie przyjmuje odczytu z innego czujnika.');
    const prev = this.feeds.find((f) => f.targetId === targetId);
    if (!sourceId) {
      if (!prev) return null;
      this.feeds = this.feeds.filter((f) => f.targetId !== targetId);
      this.persist();
      await this.send(target, { temperature_sensor_select: LOCAL[kind] }).catch(() => undefined);
      return null;
    }
    const source = this.registry.get(sourceId);
    if (!source || sourceId === targetId || typeof source.last_temperature !== 'number')
      throw new SensorFeedError('Wybierz czujnik, który mierzy temperaturę.');
    const feed: SensorFeed = { targetId, sourceId, kind };
    this.feeds = [...this.feeds.filter((f) => f.targetId !== targetId), feed];
    this.persist();
    await this.push(feed, true);
    return this.feeds.find((f) => f.targetId === targetId) ?? feed;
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
    if (this.sending.has(f.targetId)) return;
    const target = this.registry.get(f.targetId);
    const source = this.registry.get(f.sourceId);
    if (!target) return;
    this.sending.add(f.targetId);
    try {
      const raw = (target.raw_state ?? {}) as Record<string, unknown>;
      if (!this.fresh(source)) {
        // Czujnik zamilkł: urządzenie wraca do własnego pomiaru (raz), wróci samo, gdy czujnik odżyje
        if (!f.fallback) {
          f.fallback = true;
          f.lastError = `${source?.friendly_name ?? 'Czujnik'} nie odpowiada — urządzenie używa własnego pomiaru.`;
          await this.send(target, { temperature_sensor_select: LOCAL[f.kind] }).catch(() => undefined);
          this.persist();
        }
        return;
      }
      const temp = round1(source!.last_temperature as number);
      const hum = typeof source!.last_humidity === 'number' ? Math.round(source!.last_humidity) : null;
      const sentAt = f.lastSentAt ? Date.parse(f.lastSentAt) : 0;
      const changed = f.lastTemperature !== temp || (f.kind === 'display' && hum !== null && f.lastHumidity !== hum);
      const selectOk = raw['temperature_sensor_select'] === REMOTE[f.kind];
      if (!force && !f.fallback && selectOk && !changed && this.now() - sentAt < REFRESH_MS) return;

      const payload: Record<string, unknown> = {};
      if (f.kind === 'trv') {
        if (temp < 0 || temp > 99.9) return; // poza zakresem głowicy
        payload['external_temperature_input'] = temp;
      } else {
        payload['external_temperature'] = Math.max(-50, Math.min(125, temp));
        if (hum !== null) payload['external_humidity'] = Math.max(0, Math.min(100, hum));
      }
      if (!selectOk || f.fallback || force) payload['temperature_sensor_select'] = REMOTE[f.kind];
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
      this.sending.delete(f.targetId);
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
