import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createBackend, type Backend } from '../context';
import { rulesRouter } from '../routes/rules';
import { offCommands } from '../rules/scene-runs';
import type { Automation } from '../../app/models/automation.models';

const MIN = 60_000;
const dev = (ieee: string, name: string, exposes: unknown[]) => ({
  ieee_address: ieee, type: 'Router', friendly_name: name, power_source: 'Mains (single phase)',
  definition: { model: 'X', vendor: 'SONOFF', exposes },
});
const plug = (ieee: string, name: string) => dev(ieee, name, [{ type: 'switch', features: [{ property: 'state', access: 7 }] }]);
const sensor = (ieee: string, name: string) => dev(ieee, name, [{ type: 'numeric', property: 'temperature', access: 1 }]);
const cmd = (deviceId: string, command: Record<string, unknown>, extra = {}) => ({ kind: 'device_command', deviceId, command, ...extra });

describe('scena z automatycznym końcem', () => {
  let b: Backend;
  let srv: Server;
  let sent: { mockClear(): void; mock: { calls: any[][] }; mockImplementation(fn: any): unknown };
  /** Czy gniazdko wykonuje polecenia (zgłasza nowy stan). */
  let obeys: boolean;
  let accepts: boolean;

  const call = async (method: string, path = '', body?: unknown) => {
    const r = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/automations${path}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    });
    return (await r.json()) as any;
  };
  const msg = (name: string, payload: unknown) => b.z2m.handleMessage(`zigbee2mqtt/${name}`, Buffer.from(JSON.stringify(payload)));
  const sentNow = () => sent.mock.calls.map((c) => [c[0].friendly_name, c[1]]);
  const until = (value: unknown = 21, maxMin = 60) => ({ logic: 'OR', maxMin, items: [{ kind: 'device_state', deviceId: '0xt', attribute: 'last_temperature', op: '>=', value }] });
  const create = async (over: Record<string, unknown> = {}) =>
    (await call('POST', '', { name: 'Dogrzanie', trigger: { kind: 'manual' }, scene: { icon: 'local_fire_department' }, until: until(), actions: [cmd('0x1', { state: 'ON' })], ...over })).automation as Automation;
  const running = async () => (await call('GET')).running as { id: string; ending?: string }[];
  const settle = async () => { await b.rules.scenes.check(); };
  let now: number;
  const later = async (ms: number) => { now += ms; await settle(); };

  beforeEach(async () => {
    obeys = accepts = true;
    now = Date.now();
    b = createBackend(':memory:', { fetchOutdoor: async () => null });
    b.z2m.handleMessage('zigbee2mqtt/bridge/devices', Buffer.from(JSON.stringify([plug('0x1', 'Grzejnik'), plug('0x2', 'Lampka'), sensor('0xt', 'Termometr')])));
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(b.registry, 'isOnline').mockImplementation(() => true);
    sent = vi.spyOn(b.z2m, 'sendCommand').mockImplementation(async (d: any, c: any) => {
      if (!accepts) return { success: false, message: 'brak połączenia' };
      if (obeys && c.state) msg(d.friendly_name, { state: c.state });
      return { success: true, message: 'OK' };
    }) as never;
    msg('Termometr', { temperature: 19 });
    msg('Grzejnik', { state: 'OFF' });
    b.rules.start();
    const app = express().use(express.json()).use(rulesRouter(b));
    await new Promise<void>((r) => (srv = app.listen(0, '127.0.0.1', () => r())));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    srv.close();
    b.stop();
    b.db.close();
  });

  it('włącza grzejnik i sama wyłącza go, gdy czujnik pokaże zadaną temperaturę', async () => {
    const a = await create();
    await call('POST', `/${a.id}/run`, {});
    expect(sentNow()).toEqual([['Grzejnik', { state: 'ON' }]]);
    msg('Termometr', { temperature: 20.9 });
    await settle();
    expect(await running()).toMatchObject([{ id: a.id }]);
    msg('Termometr', { temperature: 21 });
    await vi.waitFor(() => expect(b.rules.scenes.list()).toEqual([]));
    expect(sentNow()).toEqual([['Grzejnik', { state: 'ON' }], ['Grzejnik', { state: 'OFF' }]]);
    expect(b.rules.get(a.id)!.lastResult).toBe('koniec → warunek spełniony (Termometr: 21)');
  });

  it('limit czasu wyłącza i powiadamia, gdy temperatura nie została osiągnięta', async () => {
    const note = vi.spyOn(b.notifier, 'system');
    const a = await create();
    await call('POST', `/${a.id}/run`, {});
    await later(59 * MIN);
    expect(b.rules.scenes.has(a.id)).toBe(true);
    await later(1 * MIN);
    expect(sentNow().at(-1)).toEqual(['Grzejnik', { state: 'OFF' }]);
    expect(b.rules.scenes.has(a.id)).toBe(false);
    expect(note).toHaveBeenCalledWith('automation', 'warning', 'Dogrzanie', 'Scena zakończona: minął limit 60 min.');
  });

  it('ponowne naciśnięcie kończy, a ręczne wyłączenie urządzenia kończy bez poleceń', async () => {
    const a = await create();
    await call('POST', `/${a.id}/run`, {});
    expect((await call('POST', `/${a.id}/run`, {})).skipped).toBe('już trwa');
    expect(await call('POST', `/${a.id}/stop`, {})).toEqual({ success: true });
    expect(sentNow()).toEqual([['Grzejnik', { state: 'ON' }], ['Grzejnik', { state: 'OFF' }]]);

    await call('POST', `/${a.id}/run`, {});
    await settle();
    sent.mockClear();
    msg('Grzejnik', { state: 'OFF' });
    await vi.waitFor(() => expect(b.rules.scenes.has(a.id)).toBe(false));
    expect(sentNow()).toEqual([]);
    expect(b.rules.get(a.id)!.lastResult).toBe('koniec → wyłączono ręcznie');
  });

  it('nie rusza, gdy jest już ciepło albo czujnik nie odpowiada', async () => {
    const a = await create({ until: until('18,5') });
    expect((await call('POST', `/${a.id}/run`, {})).skipped).toBe('warunek już spełniony (Termometr: 19)');
    vi.mocked(b.registry.isOnline).mockImplementation((d) => d.ieee_address !== '0xt');
    expect((await call('POST', `/${a.id}/run`, {})).skipped).toBe('Termometr nie odpowiada');
    expect(sentNow()).toEqual([]);
  });

  it('czujnik, który zamilkł w trakcie, kończy scenę po 10 minutach, a krótka przerwa nie', async () => {
    const a = await create();
    await call('POST', `/${a.id}/run`, {});
    vi.mocked(b.registry.isOnline).mockImplementation((d) => d.ieee_address !== '0xt');
    await settle();
    await later(9 * MIN);
    vi.mocked(b.registry.isOnline).mockImplementation(() => true);
    await settle();
    vi.mocked(b.registry.isOnline).mockImplementation((d) => d.ieee_address !== '0xt');
    await later(1 * MIN);
    await later(9 * MIN);
    expect(b.rules.scenes.has(a.id)).toBe(true);
    await later(1 * MIN);
    expect(b.rules.scenes.has(a.id)).toBe(false);
    expect(sentNow().at(-1)).toEqual(['Grzejnik', { state: 'OFF' }]);
  });

  it('nieudane wyłączenie jest ponawiane do skutku i zgłaszane raz', async () => {
    const note = vi.spyOn(b.notifier, 'system');
    const a = await create();
    await call('POST', `/${a.id}/run`, {});
    accepts = false;
    await call('POST', `/${a.id}/stop`, {});
    expect(await running()).toMatchObject([{ id: a.id, ending: 'przerwano przyciskiem' }]);
    for (let i = 0; i < 10; i++) await later(20_000);
    expect(note.mock.calls.filter((c) => c[1] === 'critical')).toHaveLength(1);
    accepts = true;
    await later(20_000);
    expect(b.rules.scenes.has(a.id)).toBe(false);
    expect(b.registry.get('0x1')!.state).toBe('OFF');
  });

  it('wyłącza ponownie, gdy urządzenie przyjęło polecenie, ale nadal zgłasza „włączone”', async () => {
    const a = await create();
    await call('POST', `/${a.id}/run`, {});
    obeys = false;
    await call('POST', `/${a.id}/stop`, {});
    expect(b.rules.scenes.has(a.id)).toBe(true);
    sent.mockClear();
    await later(5_000);
    expect(sentNow()).toEqual([]); // za wcześnie na ponowienie
    obeys = true;
    await later(15_000);
    expect(sentNow()).toEqual([['Grzejnik', { state: 'OFF' }]]);
    expect(b.rules.scenes.has(a.id)).toBe(false);
  });

  it('trwająca scena przeżywa restart panelu', async () => {
    const a = await create();
    await call('POST', `/${a.id}/run`, {});
    const { RulesService } = await import('../rules/service');
    const again = new RulesService(b.db, b.registry, b.notifier, b.events, () => null);
    expect(again.scenes.list()).toMatchObject([{ id: a.id }]);
    now += 61 * MIN;
    await again.scenes.check();
    expect(sentNow().at(-1)).toEqual(['Grzejnik', { state: 'OFF' }]);
    expect(again.scenes.list()).toEqual([]);
  });

  it('przerwanie w trakcie akcji i zaplanowane akcje nie włączają niczego z powrotem', async () => {
    const a = await create({ actions: [cmd('0x1', { state: 'ON' }), cmd('0x2', { state: 'ON' }, { delaySec: 30 })] });
    let release = () => undefined as void;
    sent.mockImplementation(async (d: any, c: any) => {
      if (c.state === 'ON') await new Promise<void>((r) => (release = r));
      msg(d.friendly_name, { state: c.state });
      return { success: true, message: 'OK' };
    });
    const run = b.rules.runNow(a.id);
    await b.rules.scenes.stop(a.id, 'przerwano przyciskiem');
    expect(sentNow()).toEqual([['Grzejnik', { state: 'ON' }]]);
    release();
    await run;
    expect(b.registry.get('0x1')!.state).toBe('OFF');
    expect(b.rules.scenes.has(a.id)).toBe(false);
  });

  it('usunięcie sceny wyłącza jej urządzenia; nieudany start niczego nie pilnuje', async () => {
    const a = await create();
    await call('POST', `/${a.id}/run`, {});
    await call('DELETE', `/${a.id}`);
    await vi.waitFor(() => expect(b.registry.get('0x1')!.state).toBe('OFF'));
    const c = await create();
    accepts = false;
    expect((await call('POST', `/${c.id}/run`, {})).failed).toHaveLength(1);
    expect(b.rules.scenes.has(c.id)).toBe(false);
  });

  it('zapis: koniec tylko przy scenie, liczby z przecinkiem, błędy po polsku', async () => {
    expect((await create({ until: until('21,5', 90) })).until).toEqual({ logic: 'OR', maxMin: 90, items: [{ kind: 'device_state', deviceId: '0xt', attribute: 'last_temperature', op: '>=', value: 21.5 }] });
    expect((await create({ scene: null })).until).toBeNull();
    const bad = async (u: unknown) => (await call('POST', '', { name: 'X', trigger: { kind: 'manual' }, scene: { icon: 'tv' }, until: u, actions: [cmd('0x1', { state: 'ON' })] })).message;
    expect(await bad(until('ciepło'))).toBe('Koniec sceny: podaj wartość.');
    expect(await bad(until(21, 0))).toContain('Limit czasu sceny');
    expect(await bad({ maxMin: 10, items: [{ kind: 'device_state', deviceId: '', attribute: 'x', op: '>=', value: 1 }] })).toContain('Wybierz czujnik');
  });

  it('wie, co wyłączyć: grzanie wentylatora, a głowicy oddaje poprzednią nastawę', () => {
    const list = (actions: unknown[]) => offCommands({ actions: actions as Automation['actions'] }, () => ({ current_heating_setpoint: 18 }) as never);
    expect(list([cmd('m', { state: 'ON', fan_heat: true }), cmd('m', { fan_target_temp: 21 })])).toEqual([{ deviceId: 'm', command: { state: 'OFF' } }]);
    expect(list([cmd('m', { fan_heat: true, fan_speed: 5, fan_uv: false })])).toEqual([{ deviceId: 'm', command: { fan_heat: false } }]);
    expect(list([cmd('g', { current_heating_setpoint: 22 })])).toEqual([{ deviceId: 'g', command: { current_heating_setpoint: 18 } }]);
    expect(list([cmd('l', { state: 'OFF' })])).toEqual([]);
  });
});
