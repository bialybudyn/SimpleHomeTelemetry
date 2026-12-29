import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBackend, type Backend } from '../context';

const relay = (ieee: string, name: string, power = 'Mains (single phase)') => ({
  ieee_address: ieee, type: 'Router', friendly_name: name, power_source: power,
  definition: { model: 'ZBMINIR2', vendor: 'SONOFF', exposes: [{ type: 'switch', features: [{ property: 'state', access: 7 }] }] },
});
const upd = (state: string, installed = 4100, extra = {}) => ({ state: 'OFF', update: { state, installed_version: installed, latest_version: 4353, ...extra } });

describe('aktualizacja oprogramowania Zigbee', () => {
  let b: Backend;
  const msg = (topic: string, payload: unknown) => b.z2m.handleMessage(`zigbee2mqtt/${topic}`, Buffer.from(JSON.stringify(payload)));
  const dev = (id: string) => b.registry.get(id)!;
  const stub = (impl: (name: string) => Promise<{ success: boolean; message: string }>) => vi.spyOn(b.z2m, 'bridgeRequest').mockImplementation(impl);

  beforeEach(() => {
    b = createBackend(':memory:', { fetchOutdoor: async () => null });
    msg('bridge/devices', [relay('0x1', 'Gniazdko'), relay('0x2', 'Lampa'), relay('0x3', 'Głowica', 'Battery')]);
    for (const n of ['Gniazdko', 'Lampa', 'Głowica']) msg(n, upd('available'));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    b.stop();
    b.db.close();
  });

  it('start wraca od razu, a wynik zapisuje się po zakończeniu', async () => {
    vi.useFakeTimers();
    const req = stub(() => new Promise(() => undefined));
    const p = b.z2m.startFirmware(dev('0x1'));
    await vi.advanceTimersByTimeAsync(8_100);
    expect(await p).toMatchObject({ success: true });
    expect(req).toHaveBeenCalledWith('device/ota_update/update', { id: '0x1' }, expect.any(Number));
    msg('Gniazdko', upd('updating', 4100, { progress: 40, remaining: 600 }));
    expect(dev('0x1').firmware_result).toBeNull();
    msg('Gniazdko', upd('idle', 4353));
    expect(dev('0x1').firmware_result).toMatchObject({ ok: true, text: 'Zaktualizowano do wersji 1.1.1.' });
  });

  it('odmowa Zigbee2MQTT wraca jako błąd', async () => {
    stub(async () => ({ success: false, message: 'już trwa' }));
    expect(await b.z2m.startFirmware(dev('0x1'))).toEqual({ success: false, message: 'już trwa' });
  });

  it('jedna aktualizacja naraz i tylko gdy jest nowsza wersja', async () => {
    const req = stub(async () => ({ success: true, message: 'OK' }));
    msg('Lampa', upd('updating'));
    expect((await b.z2m.startFirmware(dev('0x1'))).message).toContain('Lampa');
    msg('Lampa', upd('idle', 4353));
    msg('Gniazdko', upd('idle', 4353));
    expect((await b.z2m.startFirmware(dev('0x1'))).success).toBe(false);
    expect(req).not.toHaveBeenCalled();
  });

  it('urządzenie bateryjne jest planowane, a plan można odwołać', async () => {
    const req = stub(async () => ({ success: true, message: 'OK' }));
    expect((await b.z2m.startFirmware(dev('0x3'))).message).toContain('Zaplanowano');
    expect(req.mock.calls[0][0]).toBe('device/ota_update/schedule');
    msg('Głowica', upd('scheduled'));
    await b.z2m.cancelFirmware(dev('0x3'));
    expect(req.mock.calls.map((c) => c[0])).toContain('device/ota_update/unschedule');
  });

  it('przerwanie przez użytkownika nie pokazuje błędu z Zigbee2MQTT', async () => {
    stub(async () => ({ success: true, message: 'OK' }));
    msg('Gniazdko', upd('updating'));
    await b.z2m.cancelFirmware(dev('0x1'));
    msg('Gniazdko', upd('available'));
    expect(dev('0x1').firmware_result).toMatchObject({ ok: false, text: 'Aktualizacja przerwana na życzenie.' });
  });
});
