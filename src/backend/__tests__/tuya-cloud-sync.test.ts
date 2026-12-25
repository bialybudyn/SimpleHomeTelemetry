import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../db';
import type { DeviceRegistry } from '../registry';
import type { TuyaDriver } from '../drivers/tuya';
import type { Device } from '../../app/models/telemetry.models';
import type { TuyaAuth, TuyaDeviceExtracted } from '../drivers/tuya-cloud';

// Funkcje chmury podstawione — testujemy samą logikę synchronizacji kluczy.
vi.mock('../drivers/tuya-cloud', () => ({
  fetchTuyaDevices: vi.fn(),
  refreshTuyaToken: vi.fn(),
  tuyaCategory: () => 'switch',
}));

import { fetchTuyaDevices, refreshTuyaToken } from '../drivers/tuya-cloud';
import { TuyaCloudSync } from '../tuya-cloud-sync';

const fetchMock = vi.mocked(fetchTuyaDevices);
const refreshMock = vi.mocked(refreshTuyaToken);

const flush = () => new Promise((r) => setTimeout(r, 0));

function cloudDev(partial: Partial<TuyaDeviceExtracted>): TuyaDeviceExtracted {
  return { id: 'x', name: 'X', local_key: 'k', category: 'cz', product_name: 'P', ...partial };
}
function panelDev(partial: Partial<Device>): Device {
  return { ieee_address: 'tuya_x', friendly_name: 'X', is_deleted: false, ...partial } as unknown as Device;
}

function setup(initial: Device[] = []) {
  const store = new Map<string, unknown>();
  const db = {
    getSetting: <T>(key: string, fallback: T): T => (store.has(key) ? (store.get(key) as T) : fallback),
    setSetting: (key: string, value: unknown) => store.set(key, JSON.parse(JSON.stringify(value))),
  } as unknown as Db;

  const map = new Map<string, Device>();
  for (const d of initial) map.set(d.ieee_address, d);
  const registry = {
    get: (id: string) => map.get(id),
    upsert: (id: string, patch: Partial<Device>) => {
      const existing = map.get(id) ?? ({ ieee_address: id } as Device);
      const merged = Object.assign(existing, patch, { ieee_address: id });
      map.set(id, merged);
      return merged;
    },
  } as unknown as DeviceRegistry;

  const sync = vi.fn();
  const notify = vi.fn();
  const tuya = { sync } as unknown as TuyaDriver;
  const service = new TuyaCloudSync(db, registry, tuya, notify);
  return { service, store, map, sync, notify };
}

describe('TuyaCloudSync — automatyczne odświeżanie kluczy', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    refreshMock.mockReset();
  });

  it('zapisuje logowanie i NIE ujawnia tokenów w status()', () => {
    const { service, store } = setup();
    service.saveAuth({ access_token: 'A', refresh_token: 'R', endpoint: 'https://e', username: 'Jan', expire_time: 7200, t: 1_000_000 });

    expect(service.hasAuth()).toBe(true);
    const st = service.status();
    expect(st.connected).toBe(true);
    expect(st.username).toBe('Jan');
    // status wysyłany do przeglądarki — bez surowych tokenów
    expect((st as Record<string, unknown>)['access_token']).toBeUndefined();
    expect((st as Record<string, unknown>)['refresh_token']).toBeUndefined();

    const saved = store.get('tuya.cloud') as TuyaAuth;
    expect(saved.refresh_token).toBe('R');
    expect(saved.expire_at).toBe(1_000_000 + 7200 * 1000);
  });

  it('bez zapisanego logowania prosi o import kodem QR i nie bije do chmury', async () => {
    const { service } = setup();
    const r = await service.refreshKeys();
    expect(r.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(r.message).toMatch(/kodem QR/i);
  });

  it('aktualizuje zmieniony klucz, dodaje nowe, pomija bez zmian i nie wskrzesza usuniętych', async () => {
    const existing = panelDev({ ieee_address: 'tuya_aaa', local_key: 'old', friendly_name: 'Wentylator' });
    const unchanged = panelDev({ ieee_address: 'tuya_bbb', local_key: 'same' });
    const deleted = panelDev({ ieee_address: 'tuya_ccc', local_key: 'keep', is_deleted: true });
    const { service, store, map, sync } = setup([existing, unchanged, deleted]);
    store.set('tuya.cloud', { access_token: 'A', refresh_token: 'R' });

    fetchMock.mockResolvedValue({
      devices: [
        cloudDev({ id: 'aaa', local_key: 'NEW' }),
        cloudDev({ id: 'bbb', local_key: 'same' }),
        cloudDev({ id: 'ccc', local_key: 'resurrect' }),
        cloudDev({ id: 'ddd', name: 'Kyvol', local_key: 'KKK' }),
      ],
    });

    const r = await service.refreshKeys();
    expect(r.ok).toBe(true);
    expect(r.updated).toBe(1);
    expect(r.added).toBe(1);
    expect(map.get('tuya_aaa')!.local_key).toBe('NEW');
    expect(map.get('tuya_bbb')!.local_key).toBe('same');
    expect(map.get('tuya_ccc')!.local_key).toBe('keep'); // usunięte — nietknięte
    expect(map.get('tuya_ddd')!.friendly_name).toBe('Kyvol');
    expect(refreshMock).not.toHaveBeenCalled(); // token bez znanego wygaśnięcia — nie odświeżamy proaktywnie
    expect(sync).toHaveBeenCalledTimes(2); // tylko zaktualizowane + dodane
  });

  it('odświeża token i ponawia pobranie, gdy chmura zwróci błąd', async () => {
    const { service, store, map } = setup([]);
    store.set('tuya.cloud', { access_token: 'OLD', refresh_token: 'R' });
    fetchMock
      .mockResolvedValueOnce({ devices: [], error: 'token invalid' })
      .mockResolvedValueOnce({ devices: [cloudDev({ id: 'z', local_key: 'ZK' })] });
    refreshMock.mockResolvedValue({ access_token: 'NEW', refresh_token: 'R2', expire_at: Date.now() + 3_600_000 });

    const r = await service.refreshKeys();
    expect(refreshMock).toHaveBeenCalledOnce();
    expect(r.ok).toBe(true);
    expect(r.added).toBe(1);
    expect((store.get('tuya.cloud') as TuyaAuth).access_token).toBe('NEW');
    expect(map.get('tuya_z')).toBeTruthy();
  });

  it('oznacza „zaloguj ponownie", gdy refresh_token też wygasł', async () => {
    const { service, store } = setup([]);
    store.set('tuya.cloud', { access_token: 'OLD', refresh_token: 'R' });
    fetchMock.mockResolvedValue({ devices: [], error: 'token invalid' });
    refreshMock.mockResolvedValue(null);

    const r = await service.refreshKeys();
    expect(r.ok).toBe(false);
    expect(service.status().needsLogin).toBe(true);
    expect(service.status().connected).toBe(false);
    expect(r.message).toMatch(/zaloguj/i);
  });

  it('onDeviceTrouble: bez logowania nic nie robi; z logowaniem odświeża raz (blokada równoległości)', async () => {
    const { service } = setup([]);
    service.onDeviceTrouble();
    expect(fetchMock).not.toHaveBeenCalled();

    const { service: s2, store } = setup([]);
    store.set('tuya.cloud', { access_token: 'A', refresh_token: 'R' });
    let resolveFetch!: (v: { devices: TuyaDeviceExtracted[] }) => void;
    fetchMock.mockReturnValue(new Promise<{ devices: TuyaDeviceExtracted[] }>((res) => (resolveFetch = res)));

    s2.onDeviceTrouble();
    s2.onDeviceTrouble(); // trwa poprzednie — ignorowane
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch({ devices: [] });
    await flush();
  });
});
