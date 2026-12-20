import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../events';
import { SensorAim, MANUAL_PAUSE_MS } from '../cctv/sensor-aim';
import type { Device } from '../../app/models/telemetry.models';

const dev = (id: string, extra: Record<string, unknown>): Device =>
  ({ ieee_address: id, friendly_name: id === 'pir' ? 'Ruch korytarz' : 'Drzwi taras', model: '', category: 'occupancy', last_seen: new Date().toISOString(), battery: null, linkquality: null, ...extra }) as Device;

function setup() {
  const events = new EventBus();
  const devices = [
    dev('pir', { occupancy: false, motion_camera_id: 'ptz', motion_camera_preset: 'korytarz' }),
    dev('door', { contact: true, category: 'contact', motion_camera_id: 'ptz', motion_camera_preset: 'salon', motion_camera_aim: 'armed', motion_camera_return_sec: 60 }),
    dev('plain', { occupancy: false, motion_camera_id: 'ptz' }),
  ];
  let armed = false;
  let manual = Infinity;
  const goto = vi.fn(async (_c: string, p: string) => `PTZ: pozycja „${p}”`);
  const home = vi.fn(async () => undefined);
  const snapshot = vi.fn(async () => undefined);
  const aim = new SensorAim(events, { all: () => devices }, { goto, home, snapshot, armed: () => armed, sinceManual: () => manual });
  aim.start();
  const update = (id: string, patch: Record<string, unknown>) => {
    const d = devices.find((x) => x.ieee_address === id)!;
    Object.assign(d, patch, { last_seen: new Date().toISOString() });
    events.broadcast({ type: 'device_updated', device: { ...d } });
  };
  return { aim, goto, home, snapshot, update, arm: (v: boolean) => (armed = v), manualAgo: (ms: number) => (manual = ms) };
}

describe('pozycja kamery przypisana do czujnika', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('ruch obraca kamerę na pozycję czujnika i robi zdjęcie po dojechaniu; czujnik bez pozycji — nic', async () => {
    const { goto, snapshot, update } = setup();
    update('pir', { occupancy: true });
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledWith('ptz', 'Ruch korytarz: ruch (po obrocie)'));
    expect(goto).toHaveBeenCalledWith('ptz', 'korytarz');
    update('plain', { occupancy: true });
    update('pir', { occupancy: false });
    update('pir', { occupancy: true }); // za szybko — bez ponownego obrotu
    expect(goto).toHaveBeenCalledTimes(1);
  });

  it('„tylko gdy uzbrojony”: rozbrojony dom — bez obrotu; uzbrojony — obrót i powrót po czasie od ostatniego wyzwolenia', async () => {
    const { goto, home, update, arm } = setup();
    update('door', { contact: false });
    expect(goto).not.toHaveBeenCalled();
    update('door', { contact: true });
    arm(true);
    update('door', { contact: false });
    expect(goto).toHaveBeenCalledWith('ptz', 'salon');
    vi.advanceTimersByTime(40_000);
    update('door', { contact: true });
    update('door', { contact: false }); // przesuwa powrót
    vi.advanceTimersByTime(40_000);
    expect(home).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20_000);
    expect(home).toHaveBeenCalledWith('ptz');
  });

  it('„w godzinach”: tylko od–do (przez północ)', () => {
    const { goto, update } = setup();
    update('plain', { motion_camera_preset: 'schody', motion_camera_aim: 'hours', motion_camera_from: '21:00', motion_camera_to: '06:00' });
    vi.setSystemTime(new Date(2026, 11, 20, 14, 0));
    update('plain', { occupancy: true });
    expect(goto).not.toHaveBeenCalled();
    update('plain', { occupancy: false });
    vi.setSystemTime(new Date(2026, 11, 20, 23, 30));
    update('plain', { occupancy: true });
    expect(goto).toHaveBeenCalledWith('ptz', 'schody');
  });

  it('ręczne sterowanie kamerą wstrzymuje obrót', () => {
    const { goto, update, manualAgo } = setup();
    manualAgo(MANUAL_PAUSE_MS - 1000);
    update('pir', { occupancy: true });
    expect(goto).not.toHaveBeenCalled();
  });
});

import { sensorCameraWhen } from '../../app/models/telemetry.models';
describe('kiedy kamera reaguje na czujnik', () => {
  it('zawsze / uzbrojony / w godzinach przez północ', () => {
    const night = new Date(2026, 11, 20, 23, 0);
    const day = new Date(2026, 11, 20, 12, 0);
    expect(sensorCameraWhen({}, false, day)).toBe(true);
    expect(sensorCameraWhen({ motion_camera_aim: 'armed' }, false, day)).toBe(false);
    expect(sensorCameraWhen({ motion_camera_aim: 'armed' }, true, day)).toBe(true);
    const h = { motion_camera_aim: 'hours' as const, motion_camera_from: '21:00', motion_camera_to: '06:00' };
    expect(sensorCameraWhen(h, false, night)).toBe(true);
    expect(sensorCameraWhen(h, true, day)).toBe(false);
  });
});
