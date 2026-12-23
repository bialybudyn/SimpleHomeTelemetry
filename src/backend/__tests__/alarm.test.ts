import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Db } from '../db';
import { EventBus } from '../events';
import { ArmService } from '../arm';
import { AlarmPinError, AlarmSystem, normalizeAlarmConfig, PIN_MAX_FAILS } from '../alarm';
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
    allContacts: false,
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
    expect(notify).toHaveBeenCalledWith('critical', 'ALARM', expect.stringContaining('Okno kuchnia'), { alarm: true });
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
    expect(notify.mock.calls.some((c) => c[0] === 'critical')).toBe(false);
  });

  it('wejście bez rozbrojenia → alarm; okno w czasie wejścia → alarm od razu; wyciszenie zostawia uzbrojenie', async () => {
    const { alarm, arm, cameraAlarm, update } = setup();
    arm.set(true, 'test');
    vi.advanceTimersByTime(30_000);
    update('door', { contact: false });
    vi.advanceTimersByTime(20_000);
    expect(alarm.status().phase).toBe('alarm');
    await alarm.silence();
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
    expect(c).toMatchObject({ allContacts: true, sensors: [{ id: 'a', delayed: false }], exitDelaySec: 300, sirenSec: 10, cameraIds: ['ok'], panelSiren: true });
  });

  it('wszystkie czujniki otwarcia: także nowe, bez wykluczonych; drzwi po nazwie z czasem na wejście', () => {
    const { alarm, arm, update } = setup();
    alarm.saveConfig({ allContacts: true, excluded: ['other'], sensors: [{ id: 'pir', delayed: false }], exitDelaySec: 0, entryDelaySec: 10, sirenSec: 30 });
    expect(alarm.activeSensors()).toEqual([
      { id: 'pir', delayed: false, fullscreen: true },
      { id: 'door', delayed: true, fullscreen: true },
      { id: 'win', delayed: false, fullscreen: true },
    ]);
    arm.set(true, 'test');
    expect(alarm.status().phase).toBe('armed');
    update('other', { contact: false });
    expect(alarm.status().phase).toBe('armed');
    update('door', { contact: false });
    expect(alarm.status().phase).toBe('entry');
    // przy uzbrojonym domu ustawień nie da się zmienić
    expect(() => alarm.saveConfig({ allContacts: false })).toThrow(AlarmPinError);
  });

  it('PIN: wymagany do rozbrojenia i wyciszenia, zmiana z obecnym, blokada po błędach', async () => {
    vi.useRealTimers();
    const { alarm, notify } = setup();
    await expect(alarm.authorize(undefined)).resolves.toBeUndefined(); // bez PIN-u przepuszcza
    await expect(alarm.setPin('12a4', undefined)).rejects.toMatchObject({ status: 400 });
    await alarm.setPin('1234', undefined);
    expect(alarm.status().pin).toBe(true);
    await expect(alarm.authorize(undefined)).rejects.toMatchObject({ status: 403 });
    await expect(alarm.authorize('1234')).resolves.toBeUndefined();
    await expect(alarm.setPin('5678', '0000')).rejects.toMatchObject({ status: 403 });
    await alarm.setPin('5678', '1234');
    await expect(alarm.silence('1234')).rejects.toMatchObject({ status: 403 });
    for (let i = 2; i < PIN_MAX_FAILS; i++) await expect(alarm.authorize('9999')).rejects.toMatchObject({ status: 403 });
    await expect(alarm.authorize('9999')).rejects.toMatchObject({ status: 429 });
    expect(notify).toHaveBeenCalledWith('warning', 'Alarm: błędny PIN', expect.any(String));
    await expect(alarm.authorize('5678')).rejects.toMatchObject({ status: 429 }); // dobry, ale blokada
    expect(alarm.status().lockedUntil).not.toBeNull();
    alarm.resetPin();
    expect(alarm.status()).toMatchObject({ pin: false, lockedUntil: null });
  }, 20_000);

  it('sabotaż (tamper) czujnika objętego alarmem → alarm od razu; spoza alarmu nie wyzwala', () => {
    const { alarm, arm, notify, cameraAlarm, update } = setup();
    arm.set(true, 'test');
    vi.advanceTimersByTime(30_000);
    expect(alarm.status().phase).toBe('armed');
    update('other', { tamper_alarm: true }); // czujnik spoza alarmu (allContacts:false) — tylko powiadomienie
    expect(alarm.status().phase).toBe('armed');
    update('win', { tamper_alarm: true }); // czujnik objęty alarmem → od razu, bez zwłoki na wejście
    expect(alarm.status()).toMatchObject({ phase: 'alarm', sensor: 'Okno kuchnia: sabotaż' });
    expect(notify).toHaveBeenCalledWith('critical', 'ALARM', expect.stringContaining('sabotaż'), { alarm: true });
    expect(cameraAlarm).toHaveBeenCalledWith('cam1', true);
  });

  it('czujnik z wyłączonym „pełny ekran” → alarm bez markera pełnoekranowego (zwykłe krytyczne)', () => {
    const { alarm, arm, notify, update } = setup();
    alarm.saveConfig({
      allContacts: false,
      sensors: [
        { id: 'win', delayed: false, fullscreen: false },
        { id: 'door', delayed: true, fullscreen: true },
      ],
      exitDelaySec: 0,
      entryDelaySec: 20,
      sirenSec: 60,
      cameraIds: ['cam1'],
    });
    arm.set(true, 'test');
    expect(alarm.status().phase).toBe('armed'); // czas na wyjście 0
    update('win', { contact: false });
    expect(alarm.status()).toMatchObject({ phase: 'alarm', sensor: 'Okno kuchnia: otwarcie' });
    // marker alarm=false → apka nie odpala pełnego ekranu, zostaje zwykłe powiadomienie krytyczne
    expect(notify).toHaveBeenCalledWith('critical', 'ALARM', expect.stringContaining('Okno kuchnia'), { alarm: false });
  });

  it('sabotaż sprzed uzbrojenia nie wyzwala alarmu po uzbrojeniu (zbocze, nie stan)', () => {
    const { alarm, arm, update } = setup();
    update('win', { tamper_alarm: true }); // sabotaż zanim uzbrojono
    arm.set(true, 'test');
    vi.advanceTimersByTime(30_000);
    expect(alarm.status().phase).toBe('armed'); // brak alarmu mimo tamper=true
  });
});
