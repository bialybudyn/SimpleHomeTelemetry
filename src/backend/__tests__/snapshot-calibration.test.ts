import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBackend, type Backend } from '../context';
import { MotionSnapshots } from '../cctv/motion-snapshots';
import { bufferedCameras } from '../cctv/buffered-cameras';
import { FrameBuffers, bufferArgs } from '../cctv/frame-buffer';
import { SnapshotCalibration, parseRequest } from '../cctv/snapshot-calibration';
import { TsRing, nearestFrame } from '../cctv/ts-ring';
import { clampCenter, frameOffsets, offsetLabel, validOffset } from '../../app/models/snapshot-calibration.models';
import type { Automation } from '../../app/models/automation.models';
import type { Device } from '../../app/models/telemetry.models';

const PACKET = 188;
function packet(pid: number, opts: { pts?: number; key?: boolean; tag?: number } = {}): Buffer {
  const p = Buffer.alloc(PACKET, opts.tag ?? 0xff);
  p[0] = 0x47;
  p[1] = (pid >> 8) | (opts.pts !== undefined ? 0x40 : 0);
  p[2] = pid & 0xff;
  p[3] = 0x30;
  p[4] = 1;
  p[5] = opts.key ? 0x40 : 0;
  if (opts.pts !== undefined) {
    const t = Math.round(opts.pts * 90_000);
    p.set([0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5], 6);
    p.set([0x21 | (Math.floor(t / 2 ** 30) << 1), (t >> 22) & 0xff, ((t >> 14) & 0xfe) | 1, (t >> 7) & 0xff, ((t << 1) & 0xfe) | 1], 15);
  }
  return p;
}
const HEAD = Buffer.concat([packet(0), packet(0x1000)]);

/** 5 klatek na sekundę, kluczowa co 2 s; klatka o czasie t dociera w base + t*1000 + opóźnienie. */
function feed(ring: TsRing, from: number, to: number, base: number, late: (i: number) => number = () => 0): void {
  if (from === 0) ring.push(HEAD, base);
  for (let i = from * 5; i < to * 5; i++) ring.push(packet(0x100, { pts: i / 5, key: i % 10 === 0 }), base + i * 200 + late(i));
}

describe('Bufor obrazu kamery (MPEG-TS)', () => {
  it('wycinek zaczyna się od klatki kluczowej i zna czas każdej klatki mimo opóźnień sieci', () => {
    const ring = new TsRing(60_000);
    feed(ring, 0, 10, 1_000_000, (i) => (i % 7 === 0 ? 0 : 150));
    expect(ring.span()).toEqual({ from: 1_000_000, to: 1_009_800 });
    const clip = ring.clip(1_005_000, 1_005_000)!;
    expect(clip.frames[0].at).toBe(1_004_000);
    expect(nearestFrame(clip.frames, 1_005_030)!.pts).toBeCloseTo(5, 4);
    expect(clip.data.subarray(0, 2 * PACKET).equals(HEAD)).toBe(true);
    expect(clip.data.length).toBe((2 + 10) * PACKET);
  });

  it('pakiety pocięte przez sieć składają się z powrotem, a stary obraz znika', () => {
    const ring = new TsRing(4000);
    const all = Buffer.concat([HEAD, ...Array.from({ length: 100 }, (_, i) => packet(0x100, { pts: i / 5, key: i % 10 === 0 }))]);
    for (let i = 0; i < all.length; i += 61) ring.push(all.subarray(i, i + 61), 2_000_000 + ((i / PACKET) | 0) * 200);
    const s = ring.span()!;
    expect(s.to - s.from).toBeGreaterThanOrEqual(3800);
    expect(s.to - s.from).toBeLessThanOrEqual(6200);
  });

  it('przed pierwszą klatką kluczową niczego nie ma', () => {
    const ring = new TsRing(4000);
    ring.push(Buffer.concat([HEAD, packet(0x100, { pts: 1 })]), 1000);
    expect(ring.span()).toBeNull();
    expect(ring.clip(0, 5000)).toBeNull();
  });
});

const hasFfmpeg = spawnSync('ffmpeg', ['-hide_banner', '-encoders']).stdout?.toString().includes('libx264') === true;

describe.skipIf(!hasFfmpeg)('Klatki z bufora (prawdziwy ffmpeg)', () => {
  it('dekoduje dokładnie wybrane klatki ze środka strumienia', async () => {
    const src = ['-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=8', '-c:v', 'libx264', '-g', '20', '-bf', '0', '-pix_fmt', 'yuv420p', '-f', 'mpegts', 'pipe:1'];
    // te same opcje wyjścia co dla kamery (nagłówki przy klatkach kluczowych, bez opóźnienia muksera)
    const raw = spawnSync('ffmpeg', ['-loglevel', 'error', ...src], { maxBuffer: 50e6 }).stdout;
    const args = bufferArgs('pipe:0').filter((a, i, l) => a !== '-nostdin' && a !== '-timeout' && l[i - 1] !== '-timeout');
    const ts = spawnSync('ffmpeg', args, { input: raw, maxBuffer: 50e6 }).stdout;
    const ring = new TsRing(60_000);
    ring.push(ts, 5_000_000);
    const span = ring.span()!;
    expect(span.to - span.from).toBeCloseTo(7900, -2);
    const clip = ring.clip(span.from + 5000, span.from + 6000)!;
    const buffers = new FrameBuffers({ url: () => null, wanted: () => [] });
    const pts = [5000, 5500, 6000].map((o) => nearestFrame(clip.frames, span.from + o)!.pts);
    const got = await buffers.decode(clip, pts, 160, 5);
    expect([...got.keys()]).toEqual(pts);
    for (const j of got.values()) expect([j[0], j[1]]).toEqual([0xff, 0xd8]);
  }, 20_000);
});

const device = (id: string, extra: Partial<Device>): Device => ({ ieee_address: id, friendly_name: `Czujnik ${id}`, ...extra }) as Device;

describe('Kalibracja momentu zdjęcia', () => {
  let b: Backend;
  let open: Backend | null = null;
  afterEach(() => {
    open?.stop();
    open?.db.close();
    open = null;
  });

  function setup() {
    b = open = createBackend(':memory:');
    b.registry.upsert('0xd', { friendly_name: 'Drzwi', model: 'SNZB-04' }, { silent: true });
    b.registry.applyState('0xd', { contact: true });
    let t = 1_000_000;
    const frames = () => Array.from({ length: 60 }, (_, i) => ({ pts: i / 2, at: 985_000 + i * 500 }));
    const buffers = {
      lease: vi.fn(),
      release: vi.fn(),
      span: () => ({ from: t - 15_000, to: t }),
      clip: vi.fn(() => ({ data: Buffer.alloc(0), frames: frames() })),
      decode: vi.fn(async (_c: unknown, pts: number[]) => new Map(pts.map((p) => [p, Buffer.from(`J${p}`)]))),
    };
    const goto = vi.fn(async () => 'ok');
    const home = vi.fn(async () => 'ok');
    const cal = new SnapshotCalibration(
      b.events,
      { buffers, device: (id) => b.registry.get(id), offReason: (id) => (id === 'off' ? 'Kamera jest wyłączona.' : null), goto, home },
      () => t,
      async (ms) => {
        t += ms;
        await Promise.resolve();
      },
    );
    cal.start();
    return { cal, buffers, goto, home };
  }
  const settle = async () => {
    for (let i = 0; i < 300; i++) await Promise.resolve();
  };

  it('czeka na otwarcie, zbiera obraz 10 s przed i po, i oddaje klatki o podanych przesunięciach', async () => {
    const { cal, buffers, goto, home } = setup();
    const { id } = cal.open({ cameraId: 'cam', watch: { kind: 'sensors', deviceIds: ['0xd'] }, preset: 'p1', returnHome: true });
    b.registry.applyState('0xd', { contact: true, battery: 90 });
    expect(cal.state(id)!.phase).toBe('waiting');
    b.registry.applyState('0xd', { contact: false });
    expect(cal.state(id)).toMatchObject({ phase: 'recording', by: 'Drzwi: otwarcie' });
    await settle();
    expect(cal.state(id)).toMatchObject({ phase: 'ready', fromMs: -10_000, toMs: 10_000 });
    expect(buffers.clip).toHaveBeenCalledWith('cam', 990_000, 1_010_000);
    expect(goto).toHaveBeenCalledWith('cam', 'p1');
    expect(home).toHaveBeenCalledWith('cam');
    const got = await cal.frames(id, [-500, 0, 500]);
    expect(got!.map((f) => f.offsetMs)).toEqual([-500, 0, 500]);
    expect(Buffer.from(got![0].image.split(',')[1], 'base64').toString()).toBe('J14.5');
    // drugi raz bez ponownego dekodowania
    await cal.frames(id, [0]);
    expect(buffers.decode).toHaveBeenCalledTimes(1);
    cal.stop();
  });

  it('stan urządzenia jak w automatyzacji, opóźnienie akcji przesuwa chwilę 0, przycisk wyzwala bez czujnika', async () => {
    const { cal, buffers } = setup();
    const a = cal.open({ cameraId: 'cam', watch: { kind: 'state', deviceId: '0xd', attribute: 'contact', op: '==', value: false }, delaySec: 5 });
    b.registry.applyState('0xd', { contact: false });
    await settle();
    expect(buffers.clip).toHaveBeenLastCalledWith('cam', 995_000, 1_015_000);
    // ta sama kamera: nowa sesja zastępuje starą
    const c = cal.open({ cameraId: 'cam', watch: { kind: 'manual' } });
    expect(cal.state(a.id)).toBeNull();
    expect(cal.trigger(c.id)).toBe(true);
    expect(cal.trigger(c.id)).toBe(false);
    cal.stop();
  });

  it('odrzuca wyłączoną kamerę i zbyt długie opóźnienie', () => {
    const { cal } = setup();
    expect(() => cal.open({ cameraId: 'off' })).toThrow('wyłączona');
    expect(() => parseRequest({ cameraId: 'c', delaySec: 500 })).toThrow('120 s');
    cal.stop();
  });

  it('czujnik z ustawionym momentem: jedno zdjęcie z tej chwili, z ujemnym opóźnieniem', async () => {
    b = open = createBackend(':memory:');
    b.registry.upsert('0xa', { friendly_name: 'Ruch', motion_camera_id: 'cam1', motion_camera_offset_ms: -500 }, { silent: true });
    b.registry.applyState('0xa', { occupancy: false });
    const capture = vi.fn();
    const snaps = new MotionSnapshots(b.events, b.registry, capture, () => 50_000);
    const captureAt = vi.fn(async (_id: string, at: number) => ({ frame: Buffer.from('J'), source: 'buffer' as const, at }));
    snaps.captureAt = captureAt;
    snaps.start();
    b.registry.applyState('0xa', { occupancy: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(captureAt).toHaveBeenCalledWith('cam1', 49_500);
    expect(capture).not.toHaveBeenCalled();
    expect(snaps.list()[0]).toMatchObject({ delay_ms: -500, source: 'buffer' });
    snaps.stop();
  });

  it('stałe połączenie tylko z kamerą, której zdjęcie może teraz powstać', () => {
    const rule = (extra: Partial<Automation>): Automation => ({ id: 'a', name: 'A', enabled: true, trigger: { kind: 'manual' }, conditions: { logic: 'AND', items: [] }, actions: [{ kind: 'telegram_photo', cameraIds: ['t1', 't2'], caption: '', offsets: { t1: 500, t2: 8000 } }], ...extra }) as Automation;
    const now = new Date();
    const devs = [device('1', { motion_camera_id: 'c1', motion_camera_offset_ms: 0, motion_camera_aim: 'armed' }), device('2', { motion_camera_id: 'c2' })];
    expect([...bufferedCameras(devs, [], false, now)]).toEqual([]);
    expect([...bufferedCameras(devs, [rule({})], true, now)]).toEqual(['c1', 't1']);
    expect([...bufferedCameras([], [rule({ enabled: false }), rule({ armedOnly: true })], false, now)]).toEqual([]);
  });
});

describe('Klatki do wyboru', () => {
  it('5 przed, środek i 5 po, w zebranym zakresie', () => {
    expect(frameOffsets(0, 500, -10_000, 10_000)).toEqual([-2500, -2000, -1500, -1000, -500, 0, 500, 1000, 1500, 2000, 2500]);
    expect(frameOffsets(0, 500, -900, 10_000)[0]).toBe(-500);
    expect(clampCenter(9000, 500, -10_000, 10_000)).toBe(7500);
    expect(clampCenter(3000, 2000, -9_950, 9_980)).toBe(0);
  });
  it('opisy i zakres', () => {
    expect(offsetLabel(-500)).toBe('0,5 s przed wyzwoleniem');
    expect(offsetLabel(0)).toBe('w chwili wyzwolenia');
    expect(validOffset(-10_001)).toBeNull();
    expect(validOffset('5')).toBeNull();
  });
});
