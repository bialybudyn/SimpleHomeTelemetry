import { afterEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { MotionTracker, aimTarget, trackerArgs } from '../cctv/motion-tracker';
import type { CameraConfig, CctvService } from '../cctv/service';

const W = 160;
const H = 90;
const frame = (rect?: { x: number; y: number; w: number; h: number }) => {
  const f = Buffer.alloc(W * H, 100);
  if (rect) for (let y = rect.y; y < rect.y + rect.h; y++) for (let x = rect.x; x < rect.x + rect.w; x++) f[y * W + x] = 220;
  return f;
};

function fakeProc() {
  const p = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: () => void; killed: boolean };
  p.stdout = new PassThrough();
  p.stderr = new PassThrough();
  p.killed = false;
  p.kill = () => {
    p.killed = true;
  };
  return p;
}

function setup(cam: Partial<CameraConfig> = {}) {
  const cfg: CameraConfig = { id: 'c1', name: 'Sonoff', url: 'rtsp://u:p@10.0.0.39/av', sub_url: '', enabled: true, ptz: true, track_motion: true, track_return_sec: 1, ...cam };
  const aims: { pan: number; tilt: number }[] = [];
  const returns: string[] = [];
  let position = { pan: 0, tilt: 0 };
  let busy = false;
  let manualAgo = Infinity;
  const ptz = {
    busy: () => busy,
    stepping: () => busy,
    tourRunning: () => false,
    tourTravelling: () => false,
    holdTour: () => undefined,
    sinceManual: () => manualAgo,
    where: async () => ({ range: { panMin: -168, panMax: 174, tiltMin: -78, tiltMax: 101 }, position }),
    aim: async (_id: string, t: { pan: number; tilt: number }) => {
      aims.push(t);
      position = t;
      return 0;
    },
    aimPreset: async (_id: string, to: string) => {
      returns.push(to);
      position = { pan: 0, tilt: 0 };
      return 0;
    },
  };
  const cctv = { configsWithSecrets: () => [cfg], isActive: () => true, ptz } as unknown as CctvService;
  const procs: ReturnType<typeof fakeProc>[] = [];
  const spawned: string[][] = [];
  const tracker = new MotionTracker(cctv, {
    settleMs: 0,
    spawn: (args) => {
      spawned.push(args);
      const p = fakeProc();
      procs.push(p);
      return p as unknown as ChildProcess;
    },
  });
  const send = async (f: Buffer, n = 1) => {
    for (let i = 0; i < n; i++) {
      procs.at(-1)!.stdout.write(f);
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  return { cfg, tracker, procs, spawned, aims, returns, send, setBusy: (v: boolean) => (busy = v), setManual: (ms: number) => (manualAgo = ms) };
}

describe('CCTV: śledzenie ruchu', () => {
  let t: MotionTracker | null = null;
  afterEach(() => t?.stop());

  it('obrót: ruch z prawej → w prawo, ruch na środku → bez obrotu', () => {
    const o = { hfov: 90, vfov: 52, gain: 0.7, deadX: 0.25, deadY: 0.35, minStepDeg: 3 };
    expect(aimTarget({ x: 0.8, y: 0, area: 0.1 }, { pan: 10, tilt: 5 }, o)).toEqual({ pan: 10 + 0.8 * 45 * 0.7, tilt: 5 });
    expect(aimTarget({ x: 0.1, y: -0.2, area: 0.1 }, { pan: 0, tilt: 0 }, o)).toBeNull();
    const up = aimTarget({ x: 0, y: 0.9, area: 0.1 }, { pan: 0, tilt: 0 }, o)!;
    expect(up.tilt).toBeGreaterThan(10);
    expect(trackerArgs('rtsp://x/y', { width: W, height: H, fps: 4 })).toEqual(expect.arrayContaining(['-pix_fmt', 'gray', 'fps=4,scale=160:90']));
  });

  it('obraca kamerę za ruchem, a po chwili spokoju wraca do domu', async () => {
    const s = setup();
    t = s.tracker;
    s.tracker.sync();
    expect(s.spawned).toHaveLength(1);
    expect(s.tracker.status('c1').active).toBe(true);
    await s.send(frame(), 10); // tło (uspokojenie obrazu + nauka tła)
    await s.send(frame({ x: 130, y: 30, w: 25, h: 40 }), 3); // ruch po prawej, trzy klatki
    expect(s.aims).toHaveLength(1);
    expect(s.aims[0].pan).toBeGreaterThan(15);
    expect(s.tracker.status('c1').lastAimAt).not.toBeNull();
    // spokój dłużej niż track_return_sec (1 s) → powrót
    await s.send(frame(), 4);
    await new Promise((r) => setTimeout(r, 1100));
    await s.send(frame(), 2);
    expect(s.returns).toEqual(['home']);
  });

  it('krótkie zakłócenie (2 klatki) nie obraca kamery', async () => {
    const s = setup();
    t = s.tracker;
    s.tracker.sync();
    await s.send(frame(), 10);
    await s.send(frame({ x: 130, y: 30, w: 25, h: 40 }), 2); // za krótko (potrzeba 3 klatek)
    await s.send(frame(), 3);
    expect(s.aims).toHaveLength(0);
  });

  it('trasa albo ręczne sterowanie wstrzymują śledzenie', async () => {
    const s = setup();
    t = s.tracker;
    s.tracker.sync();
    s.setManual(5000);
    await s.send(frame(), 10);
    await s.send(frame({ x: 130, y: 30, w: 25, h: 40 }), 3);
    expect(s.aims).toHaveLength(0);
    expect(s.tracker.status('c1').paused).toBe('sterowanie ręczne');
    s.setManual(Infinity);
    s.setBusy(true);
    await s.send(frame({ x: 0, y: 30, w: 25, h: 40 }), 3);
    expect(s.aims).toHaveLength(0);
  });

  it('po obrocie czeka, aż obraz przestanie się zmieniać (opóźnienie strumienia)', async () => {
    const s = setup();
    t = s.tracker;
    s.tracker.sync();
    await s.send(frame(), 10);
    await s.send(frame({ x: 130, y: 30, w: 25, h: 40 }), 3);
    expect(s.aims).toHaveLength(1);
    // spóźnione klatki z obrotu: cały kadr się przesuwa — to nie ruch do śledzenia
    for (let i = 0; i < 6; i++) await s.send(frame({ x: (i * 37) % 120, y: 10, w: 60, h: 80 }), 1);
    expect(s.aims).toHaveLength(1);
    await s.send(frame(), 10); // obraz stanął
    await s.send(frame({ x: 0, y: 30, w: 25, h: 40 }), 3);
    expect(s.aims).toHaveLength(2);
    expect(s.aims[1].pan).toBeLessThan(s.aims[0].pan);
  });

  it('podczas śledzenia następny obrót po 2 klatkach ruchu (na starcie potrzeba 3)', async () => {
    const s = setup();
    t = s.tracker;
    s.tracker.sync();
    await s.send(frame(), 10);
    await s.send(frame({ x: 130, y: 30, w: 25, h: 40 }), 2);
    expect(s.aims).toHaveLength(0);
    await s.send(frame({ x: 130, y: 30, w: 25, h: 40 }), 1);
    expect(s.aims).toHaveLength(1);
    await s.send(frame(), 6); // obraz stanął, nowe tło
    await s.send(frame({ x: 0, y: 30, w: 25, h: 40 }), 2);
    expect(s.aims).toHaveLength(2);
  });

  it('wyłączenie w ustawieniach zatrzymuje ffmpeg', async () => {
    const s = setup();
    t = s.tracker;
    s.tracker.sync();
    s.cfg.track_motion = false;
    s.tracker.sync();
    expect(s.procs[0].killed).toBe(true);
    expect(s.tracker.status('c1').active).toBe(false);
  });
});
