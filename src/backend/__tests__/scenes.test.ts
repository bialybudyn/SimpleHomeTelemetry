import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createBackend, type Backend } from '../context';
import { rulesRouter } from '../routes/rules';

const relay = (ieee: string, name: string) => ({
  ieee_address: ieee, type: 'Router', friendly_name: name, power_source: 'Mains (single phase)',
  definition: { model: 'ZBMINIL2', vendor: 'SONOFF', exposes: [{ type: 'switch', features: [{ property: 'state', access: 7 }] }] },
});
const act = (deviceId: string, state: string) => ({ kind: 'device_command', deviceId, command: { state } });

describe('sceny na Pulpicie', () => {
  let b: Backend;
  let srv: Server;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/automations${path}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, json: (await r.json()) as any };
  };

  beforeEach(async () => {
    b = createBackend(':memory:', { fetchOutdoor: async () => null });
    b.z2m.handleMessage('zigbee2mqtt/bridge/devices', Buffer.from(JSON.stringify([relay('0x1', 'Salon LED'), relay('0x2', 'Kuchnia')])));
    const app = express().use(express.json()).use(rulesRouter(b));
    await new Promise<void>((r) => (srv = app.listen(0, '127.0.0.1', () => r())));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    srv.close();
    b.stop();
    b.db.close();
  });

  it('scena „tylko przyciskiem” zapisuje się bez warunków i wykonuje wszystkie akcje', async () => {
    const sent = vi.spyOn(b.z2m, 'sendCommand').mockResolvedValue({ success: true, message: 'OK' });
    const events: string[] = [];
    b.events.subscribe((e) => void events.push(String(e['type'])));
    const { json } = await call('POST', '', {
      name: 'Wieczór', trigger: { kind: 'manual' }, scene: { icon: 'bedtime' }, armedOnly: true,
      active: { mode: 'window', from: '20:00', to: '22:00', days: [] },
      conditions: { logic: 'AND', items: [{ kind: 'time_between', from: '01:00', to: '01:01' }] },
      actions: [act('0x1', 'ON'), act('0x2', 'OFF')],
    });
    expect(json.automation).toMatchObject({ scene: { icon: 'bedtime' }, trigger: { kind: 'manual' }, conditions: { items: [] } });
    expect(json.automation.active).toBeUndefined();
    expect(json.automation.armedOnly).toBeUndefined();
    expect(events).toContain('automations_changed');

    const run = await call('POST', `/${json.automation.id}/run`, {});
    expect(run.json).toMatchObject({ success: true, failed: [] });
    expect(sent.mock.calls.map((c) => [c[0].friendly_name, c[1]])).toEqual([['Salon LED', { state: 'ON' }], ['Kuchnia', { state: 'OFF' }]]);
  });

  it('nieudana akcja nie zatrzymuje pozostałych i jest zgłaszana po nazwie', async () => {
    const sent = vi.spyOn(b.z2m, 'sendCommand').mockImplementation(async (d) => (d.ieee_address === '0x1' ? { success: false, message: 'brak połączenia' } : { success: true, message: 'OK' }));
    const { json } = await call('POST', '', { name: 'Test', trigger: { kind: 'manual' }, scene: { icon: 'tv' }, actions: [act('0x1', 'ON'), act('', 'ON'), act('0x2', 'OFF')] });
    const run = await call('POST', `/${json.automation.id}/run`, {});
    expect(run.json.failed).toEqual(['Salon LED: brak połączenia', 'nie wybrano urządzenia']);
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it('zwykła automatyzacja może mieć przycisk, a nieznana ikona dostaje domyślną', async () => {
    const base = { name: 'Rano', trigger: { kind: 'schedule', time: '07:00', days: [] }, actions: [act('0x1', 'ON')] };
    const on = await call('POST', '', { ...base, scene: { icon: '<script>' } });
    expect(on.json.automation).toMatchObject({ scene: { icon: 'nights_stay' }, trigger: { kind: 'schedule' } });
    const off = await call('PUT', `/${on.json.automation.id}`, { ...base, scene: null });
    expect(off.json.automation.scene).toBeNull();
  });
});
