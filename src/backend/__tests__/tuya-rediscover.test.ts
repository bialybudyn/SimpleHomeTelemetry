import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { DeviceRegistry } from '../registry';
import type { Device } from '../../app/models/telemetry.models';

// Podstawione TuyAPI: find() „znajduje” urządzenie pod nowym adresem (jak rozgłoszenie UDP),
// connect() udaje się tylko pod adresem osiągalnym — tak jak router po restarcie dał inny IP z DHCP.
const net = { foundIp: '', reachableIp: '' };

class FakeTuya extends EventEmitter {
  device: { id?: string; ip?: string; version?: string };
  constructor(opts: { id: string; ip?: string; version?: string }) {
    super();
    this.device = { id: opts.id, ip: opts.ip, version: opts.version };
  }
  async find(): Promise<boolean> {
    // find() szuka tylko, gdy IP jest wyczyszczone (sterownik je czyści) — dopasowanie po Device ID
    if (!this.device.ip) this.device.ip = net.foundIp;
    return true;
  }
  async connect(): Promise<boolean> {
    if (this.device.ip === net.reachableIp) {
      this.emit('connected');
      return true;
    }
    throw new Error('ECONNREFUSED');
  }
  async set(): Promise<boolean> {
    return true;
  }
  async get(): Promise<Record<string, unknown>> {
    return {};
  }
  disconnect(): void {
    /* nic */
  }
}

vi.mock('tuyapi', () => ({ default: FakeTuya }));

function fakeRegistry(dev: Device): DeviceRegistry {
  const devs = new Map<string, Device>([[dev.ieee_address, dev]]);
  return {
    byDriver: () => [...devs.values()],
    get: (id: string) => devs.get(id),
    upsert: (id: string, patch: Partial<Device>) => {
      const d = devs.get(id)!;
      Object.assign(d, patch);
      return d;
    },
    setAvailability: (id: string, available: boolean) => {
      devs.get(id)!.available = available;
    },
    audit: () => undefined,
  } as unknown as DeviceRegistry;
}

describe('Tuya pod nowym adresem IP (DHCP po restarcie sieci)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('po kilku nieudanych próbach szuka urządzenia po Device ID i przestawia adres', async () => {
    net.foundIp = '10.0.0.77';
    net.reachableIp = '10.0.0.77';
    const dev = {
      ieee_address: 'tuya_abc',
      friendly_name: 'Mars',
      driver: 'tuya',
      tuya_dev_id: 'abc',
      local_key: 'key',
      ip_address: '10.0.0.36', // stary adres — już nieosiągalny
      tuya_protocol_version: '3.3',
    } as unknown as Device;
    const registry = fakeRegistry(dev);
    const onMoved = vi.fn();

    const { TuyaDriver } = await import('../drivers/tuya');
    const driver = new TuyaDriver(registry, onMoved);
    driver.start();

    await vi.advanceTimersByTimeAsync(0); // 1. próba (stary IP) — nieudana
    expect(dev.ip_address).toBe('10.0.0.36');
    expect(onMoved).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000); // 2. próba — nadal stary IP
    expect(dev.ip_address).toBe('10.0.0.36');

    await vi.advanceTimersByTimeAsync(20_000); // 3. próba — szukanie po Device ID i połączenie

    expect(dev.ip_address).toBe('10.0.0.77');
    expect(dev.available).toBe(true);
    expect(onMoved).toHaveBeenCalledTimes(1);
    expect(onMoved).toHaveBeenCalledWith(expect.objectContaining({ ieee_address: 'tuya_abc' }), '10.0.0.36', '10.0.0.77');

    driver.stop();
  });

  it('nie szuka, gdy pierwsze połączenie się udaje', async () => {
    net.foundIp = '10.0.0.99';
    net.reachableIp = '10.0.0.50';
    const dev = {
      ieee_address: 'tuya_def',
      friendly_name: 'Mars 2',
      driver: 'tuya',
      tuya_dev_id: 'def',
      local_key: 'key',
      ip_address: '10.0.0.50', // osiągalny od razu
      tuya_protocol_version: '3.3',
    } as unknown as Device;
    const registry = fakeRegistry(dev);
    const onMoved = vi.fn();

    const { TuyaDriver } = await import('../drivers/tuya');
    const driver = new TuyaDriver(registry, onMoved);
    driver.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(dev.available).toBe(true);
    expect(dev.ip_address).toBe('10.0.0.50'); // nie podmienione na foundIp
    expect(onMoved).not.toHaveBeenCalled();

    driver.stop();
  });
});

describe('„Szukaj teraz” — wymuszone odnalezienie urządzenia Tuya', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('znajduje offline urządzenie po Device ID, przestawia adres i łączy', async () => {
    net.foundIp = '10.0.0.88';
    net.reachableIp = '10.0.0.88';
    const dev = {
      ieee_address: 'tuya_xyz',
      friendly_name: 'Mars',
      driver: 'tuya',
      tuya_dev_id: 'xyz',
      local_key: 'key',
      ip_address: '10.0.0.36', // stary adres — nieosiągalny
      tuya_protocol_version: '3.3',
    } as unknown as Device;
    const registry = fakeRegistry(dev);
    const onMoved = vi.fn();

    const { TuyaDriver } = await import('../drivers/tuya');
    const driver = new TuyaDriver(registry, onMoved);
    driver.start();
    await vi.advanceTimersByTimeAsync(0); // pierwsza próba pod starym IP — nieudana (offline)
    expect(dev.available).not.toBe(true);

    const res = await driver.rediscover('tuya_xyz');

    expect(res.success).toBe(true);
    expect(res.message).toContain('10.0.0.88');
    expect(dev.ip_address).toBe('10.0.0.88');
    expect(dev.available).toBe(true);
    expect(onMoved).toHaveBeenCalledWith(expect.objectContaining({ ieee_address: 'tuya_xyz' }), '10.0.0.36', '10.0.0.88');

    driver.stop();
  });

  it('zwraca błąd, gdy urządzenia nie ma w sieci (brak rozgłoszeń UDP)', async () => {
    net.foundIp = ''; // nikt się nie zgłasza
    net.reachableIp = '10.0.0.88';
    const dev = {
      ieee_address: 'tuya_off',
      friendly_name: 'Mars',
      driver: 'tuya',
      tuya_dev_id: 'off',
      local_key: 'key',
      ip_address: '10.0.0.36',
      tuya_protocol_version: '3.3',
    } as unknown as Device;
    const registry = fakeRegistry(dev);

    const { TuyaDriver } = await import('../drivers/tuya');
    const driver = new TuyaDriver(registry);
    driver.start();
    await vi.advanceTimersByTimeAsync(0);

    const res = await driver.rediscover('tuya_off');

    expect(res.success).toBe(false);
    expect(res.message).toContain('Nie znaleziono');
    expect(dev.available).not.toBe(true);

    driver.stop();
  });
});
