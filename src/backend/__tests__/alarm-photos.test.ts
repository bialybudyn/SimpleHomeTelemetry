import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Db } from '../db';
import { EventBus } from '../events';
import { ArmService } from '../arm';
import { AlarmSystem } from '../alarm';
import { AlarmPhotos, BURST_FRAMES, BURST_GAP_MS, MAX_PER_WINDOW } from '../alarm-photos';
import type { Device } from '../../app/models/telemetry.models';

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function photos() {
  let now = 1_000_000;
  let rowId = 0;
  const capture = vi.fn(async (_id: string) => ({ frame: Buffer.from('jpg') }));
  const add = vi.fn(() => ++rowId);
  const notify = vi.fn();
  const broadcast = vi.fn();
  const sleep = vi.fn(async (ms: number) => {
    now += ms;
  });
  const p = new AlarmPhotos({ capture, store: { add }, cameraName: (id) => `Kam ${id}`, notify, broadcast }, () => now, sleep);
  return { p, capture, add, notify, broadcast, sleep, advance: (ms: number) => (now += ms) };
}

describe('zdjęcia przy uzbrojonym domu', () => {
  it('zdarzenie = seria zdjęć z każdej kamery, rejestr „alarm”, jedno powiadomienie ze zdjęciem na kamerę', async () => {
    const { p, capture, add, notify, broadcast, sleep } = photos();
    p.event(['a', 'b', 'a'], 'Okno kuchnia: otwarcie', false);
    await flush();
    await flush();
    await flush();
    expect(capture).toHaveBeenCalledTimes(BURST_FRAMES * 2);
    expect(add).toHaveBeenCalledWith('a', 'alarm', 'Uzbrojony dom — Okno kuchnia: otwarcie', expect.any(Buffer), expect.any(Number));
    expect(broadcast).toHaveBeenCalledTimes(BURST_FRAMES * 2);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[0][0]).toMatchObject({ camera_id: 'a', camera_name: 'Kam a', critical: false });
    expect(sleep).toHaveBeenCalledWith(BURST_GAP_MS);
  });

  it('alarm po zwykłym zdjęciu: od razu powiadomienie krytyczne; limit zdjęć z kamery', async () => {
    const { p, notify, capture, advance } = photos();
    p.event(['a'], 'Ruch salon: ruch', false);
    await flush();
    await flush();
    p.event(['a'], 'Okno: otwarcie', true);
    for (let i = 0; i < 5; i++) await flush();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1][0]).toMatchObject({ critical: true, label: 'Okno: otwarcie' });
    capture.mockClear();
    for (let i = 0; i < MAX_PER_WINDOW; i++) {
      p.event(['a'], 'ruch', false);
      for (let j = 0; j < 5; j++) await flush();
      advance(1000);
    }
    expect(capture.mock.calls.length).toBeLessThanOrEqual(MAX_PER_WINDOW);
  });

  it('nieudane zdjęcie nie wysyła powiadomienia', async () => {
    const { p, capture, notify, add } = photos();
    capture.mockResolvedValue({ error: 'kamera wyłączona' } as never);
    p.event(['a'], 'x', true);
    for (let i = 0; i < 5; i++) await flush();
    expect(add).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
});

const sensor = (id: string, name: string, extra: Record<string, unknown>): Device =>
  ({ ieee_address: id, friendly_name: name, model: '', category: 'contact', last_seen: new Date().toISOString(), battery: null, linkquality: null, ...extra }) as Device;

describe('alarm → zdjęcia', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup(cfg: Record<string, unknown> = {}) {
    const db = new Db(':memory:');
    const events = new EventBus();
    const arm = new ArmService(db, events);
    const devices: Device[] = [
      sensor('door', 'Drzwi wejściowe', { contact: true, motion_camera_id: 'ptz' }),
      sensor('win', 'Okno kuchnia', { contact: true }),
      sensor('pir', 'Ruch strych', { occupancy: false, category: 'occupancy' }),
    ];
    const photosFn = vi.fn();
    const cameraAlarm = vi.fn(async () => undefined);
    const alarm = new AlarmSystem(db, events, arm, { devices: () => devices, notify: vi.fn(), cameraAlarm, photos: photosFn, cameras: () => ['ptz', 'taras'] });
    alarm.saveConfig({ allContacts: true, exitDelaySec: 10, entryDelaySec: 20, sirenSec: 60, ...cfg });
    alarm.start();
    const update = (id: string, patch: Record<string, unknown>) => {
      const d = devices.find((x) => x.ieee_address === id)!;
      Object.assign(d, patch, { last_seen: new Date().toISOString() });
      events.broadcast({ type: 'device_updated', device: { ...d } });
    };
    return { alarm, arm, photosFn, cameraAlarm, update };
  }

  it('czujnik alarmu przy uzbrojonym domu: zdjęcia z przypisanej kamery i wszystkich; w czasie wyjścia i rozbrojony — nic', () => {
    const { arm, photosFn, update } = setup();
    update('win', { contact: false });
    update('win', { contact: true });
    arm.set(true, 't');
    update('win', { contact: false });
    update('win', { contact: true });
    expect(photosFn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10_000);
    update('door', { contact: false });
    expect(photosFn).toHaveBeenLastCalledWith(['ptz', 'taras'], 'Drzwi wejściowe: otwarcie', false);
    update('win', { contact: false }); // okno w czasie wejścia → alarm, zdjęcia krytyczne
    expect(photosFn).toHaveBeenLastCalledWith(['ptz', 'taras'], 'Okno kuchnia: otwarcie', true);
    update('pir', { occupancy: true }); // czujnik ruchu spoza alarmu
    expect(photosFn).toHaveBeenCalledTimes(2);
  });

  it('wykrycie przez kamerę: tylko wybrane kamery i tylko przy uzbrojonym domu; wyłączone zdjęcia', () => {
    const { alarm, arm, photosFn } = setup({ photoAllCameras: false, photoCameraIds: ['taras', 'nieistniejaca'] });
    alarm.cameraDetected('taras', 'Kamera wykryła ruch');
    expect(alarm.wantsCamera('taras')).toBe(false);
    arm.set(true, 't');
    expect(alarm.wantsCamera('taras')).toBe(true);
    expect(alarm.wantsCamera('ptz')).toBe(false);
    vi.advanceTimersByTime(10_000);
    alarm.cameraDetected('ptz', 'Kamera wykryła ruch');
    alarm.cameraDetected('taras', 'Kamera wykryła osobę');
    expect(photosFn).toHaveBeenCalledTimes(1);
    expect(photosFn).toHaveBeenCalledWith(['taras'], 'Kamera wykryła osobę', false);
  });

  it('rozbrojenie wycisza alarm kamery włączony przez automatyzację', () => {
    const { alarm, arm, cameraAlarm } = setup();
    arm.set(true, 't');
    alarm.noteCameraAlarm('ptz', true);
    arm.set(false, 't');
    expect(cameraAlarm).toHaveBeenCalledWith('ptz', false);
  });

  it('zdjęcia wyłączone w ustawieniach', () => {
    const { arm, photosFn, update } = setup({ photos: false });
    arm.set(true, 't');
    vi.advanceTimersByTime(10_000);
    update('win', { contact: false });
    expect(photosFn).not.toHaveBeenCalled();
  });
});

import { cameraAlarmKind } from '../../app/models/cctv-vendor.models';
describe('kamera z alarmem', () => {
  it('według możliwości, nie modelu', () => {
    expect(cameraAlarmKind({ sonoff_api: true })).toBe('deterrent');
    expect(cameraAlarmKind({ vendor_api: 'hikvision' })).toBe('output');
    expect(cameraAlarmKind({ vendor_api: 'hanwha' })).toBe('output');
    expect(cameraAlarmKind({})).toBeNull();
  });
  it('„wszystkie kamery z alarmem” bierze też nowe kamery', () => {
    vi.useFakeTimers();
    const db = new Db(':memory:');
    const events = new EventBus();
    const arm = new ArmService(db, events);
    const devices = [sensor('win', 'Okno', { contact: true })];
    const cameraAlarm = vi.fn(async () => undefined);
    const alarm = new AlarmSystem(db, events, arm, { devices: () => devices, notify: vi.fn(), cameraAlarm, alarmCameras: () => ['nowa1', 'nowa2'] });
    alarm.saveConfig({ allContacts: true, exitDelaySec: 0, allAlarmCameras: true, cameraIds: ['stara'] });
    alarm.start();
    arm.set(true, 't');
    devices[0].contact = false;
    devices[0].last_seen = new Date().toISOString();
    events.broadcast({ type: 'device_updated', device: { ...devices[0] } });
    expect(cameraAlarm.mock.calls.map((c) => c[0])).toEqual(['nowa1', 'nowa2']);
    vi.useRealTimers();
  });
});
