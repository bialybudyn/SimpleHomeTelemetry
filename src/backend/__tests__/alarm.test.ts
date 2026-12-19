import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Db } from '../db';
import { EventBus } from '../events';
import { ArmService } from '../arm';
import { AlarmSystem, normalizeAlarmConfig } from '../alarm';
import type { Device } from '../../app/models/telemetry.models';

const sensor = (id: string, name: string, extra: Record<string, unknown>): Device =>
  ({ ieee_address: id, friendly_name: name, model: '', category: 'contact', last_seen: new Date().toISOString(), battery: null, linkquality: null, ...extra }) as Device;

function setup() {
  const db = new Db(':memory:');
  const events = new EventBus();
  const arm = new ArmService(db, events);
  const devices: Device[] = [
    sensor('door', 'Drzwi wejściowe', { contact: true }),
    sensor('win', 'Okno kuchnia', { contact: true }),
    sensor('pir', 'Ruch salon', { occupancy: false, category: 'occupancy' }),
    sensor('other', 'Okno strych', { contact: true }),
  ];
  const notify = vi.fn();
  const cameraAlarm = vi.fn(async () => undefined);
  const announce = vi.fn();
  const onAlarm = vi.fn();
  const alarm = new AlarmSystem(db, events, arm, { devices: () => devices, notify, cameraAlarm, announce, onAlarm });
  alarm.saveConfig({
    sensors: [{ id: 'door', delayed: true }, { id: 'win', delayed: false }, { id: 'pir', delayed: true }],
    exitDelaySec: 30,
    entryDelaySec: 20,
    sirenSec: 60,
    cameraIds: ['cam1'],
  });
  alarm.start();
  const update = (id: string, patch: Record<string, unknown>) => {
    const d = devices.find((x) => x.ieee_address === id)!;
    Object.assign(d, patch, { last_seen: new Date().toISOString() });
    events.broadcast({ type: 'device_updated', device: { ...d } });
  };
  return { db, arm, alarm, notify, cameraAlarm, announce, onAlarm, update };
}

describe('alarm domu', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('czas na wyjście, potem okno → alarm od razu (powiadomienie, kamera, TV, automatyzacje); po syrenie dalej czuwa', () => {
    const { alarm, arm, notify, cameraAlarm, announce, onAlarm, update } = setup();
    arm.set(true, 'test');
    expect(alarm.status().phase).toBe('exit');
    update('win', { contact: false }); // w czasie wyjścia nic
    update('win', { contact: true });
    expect(alarm.status().phase).toBe('exit');
    vi.advanceTimersByTime(30_000);
    expect(alarm.status().phase).toBe('armed');
    update('other', { contact: false }); // czujnik spoza alarmu
    expect(alarm.status().phase).toBe('armed');
    update('win', { contact: false });
    expect(alarm.status()).toMatchObject({ phase: 'alarm', sensor: 'Okno kuchnia: otwarcie', open: ['Okno kuchnia'] });
    expect(notify).toHaveBeenCalledWith('critical', 'ALARM', expect.stringContaining('Okno kuchnia'));
    expect(cameraAlarm).toHaveBeenCalledWith('cam1', true);
    expect(announce).toHaveBeenCalledWith('Uwaga! Alarm! Okno kuchnia: otwarcie.');
    expect(onAlarm).toHaveBeenCalledWith('Okno kuchnia: otwarcie');
    vi.advanceTimersByTime(60_000);
    expect(alarm.status().phase).toBe('armed');
    expect(cameraAlarm).toHaveBeenLastCalledWith('cam1', false);
    expect(alarm.status().lastAlarm?.sensor).toBe('Okno kuchnia: otwarcie');
  });

  it('drzwi wejściowe: czas na rozbrojenie; rozbrojenie w czasie — bez alarmu', () => {
    const { alarm, arm, notify, update } = setup();
    arm.set(true, 'test');
    vi.advanceTimersByTime(30_000);
    update('door', { contact: false });
    expect(alarm.status()).toMatchObject({ phase: 'entry', sensor: 'Drzwi wejściowe: otwarcie' });
    update('pir', { occupancy: true }); // ruch w przedpokoju też „wejście” — dalej odliczanie
    expect(alarm.status().phase).toBe('entry');
    vi.advanceTimersByTime(15_000);
    arm.set(false, 'panel');
    vi.advanceTimersByTime(60_000);
    expect(alarm.status().phase).toBe('off');
    expect(notify).not.toHaveBeenCalledWith('critical', expect.anything(), expect.anything());
  });

  it('wejście bez rozbrojenia → alarm; okno w czasie wejścia → alarm od razu; wyciszenie zostawia uzbrojenie', () => {
    const { alarm, arm, cameraAlarm, update } = setup();
    arm.set(true, 'test');
    vi.advanceTimersByTime(30_000);
    update('door', { contact: false });
    vi.advanceTimersByTime(20_000);
    expect(alarm.status().phase).toBe('alarm');
    alarm.silence();
    expect(alarm.status().phase).toBe('armed');
    expect(cameraAlarm).toHaveBeenLastCalledWith('cam1', false);
    expect(arm.armed()).toBe(true);

    update('door', { contact: true });
    update('door', { contact: false });
    expect(alarm.status().phase).toBe('entry');
    update('win', { contact: false });
    expect(alarm.status()).toMatchObject({ phase: 'alarm', sensor: 'Okno kuchnia: otwarcie' });
    arm.set(false, 'panel');
    expect(alarm.status().phase).toBe('off');
  });

  it('uzbrojenie z otwartym oknem: ostrzeżenie; konfiguracja jest sprawdzana', () => {
    const { arm, notify, update } = setup();
    update('win', { contact: false });
    arm.set(true, 'test');
    expect(notify).toHaveBeenCalledWith('warning', expect.any(String), expect.stringContaining('Okno kuchnia'));
    const c = normalizeAlarmConfig({ sensors: [{ id: 'a', delayed: 1 }, { id: 'a' }, { id: 5 }], exitDelaySec: 9999, sirenSec: 1, cameraIds: ['../x', 'ok'] });
    expect(c).toMatchObject({ sensors: [{ id: 'a', delayed: false }], exitDelaySec: 300, sirenSec: 10, cameraIds: ['ok'], panelSiren: true });
  });
});
