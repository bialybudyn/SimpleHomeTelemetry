import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBackend, type Backend } from '../context';
import { cctvRouter } from '../routes/cctv';

describe('CCTV: przełącznik śledzenia — kamera (API Sonoff) albo panel', () => {
  let b: Backend;
  let close: () => void = () => undefined;
  afterEach(() => {
    close();
    b?.stop();
    b?.db.close();
  });

  const setup = async (withApi: boolean) => {
    b = createBackend(':memory:', { fetchOutdoor: async () => null });
    const cam = b.cctv.add({ name: 'PT2', url: 'rtsp://u:p@10.0.0.39:554/x', ptz: true, ...(withApi ? { sonoff_password: 'haslo1234' } : {}) });
    let smart = false;
    vi.spyOn(b.cctv, 'ptzState').mockResolvedValue({ mode: 'absolute', position: null, presets: [], tours: [], running: null });
    vi.spyOn(b.cctv, 'sonoffSmartTrace').mockImplementation(async () => (withApi ? smart : null));
    vi.spyOn(b.cctv, 'sonoffSetSmartTrace').mockImplementation(async (_id, on) => void (smart = on));
    vi.spyOn(b.cctv, 'sonoffLight').mockResolvedValue(withApi ? false : null); // bez sieci
    vi.spyOn(b.motionTracker, 'sync').mockImplementation(() => undefined);
    const app = express();
    app.use(express.json());
    app.use(cctvRouter(b));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    close = () => server.close();
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/cctv/cameras/${cam.id}/ptz`;
    const put = async (body: unknown) => {
      const r = await fetch(`${base}/tracking`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return (await r.json()) as { success: boolean; message?: string; state: { tracking: { enabled: boolean; mode: string; cameraAvailable: boolean } } };
    };
    const panelOn = () => b.cctv.configsWithSecrets()[0].track_motion === true;
    return { put, panelOn, smart: () => smart };
  };

  it('z API: domyślnie włącza śledzenie w kamerze; zmiana trybu przenosi włączenie, nigdy oba naraz', async () => {
    const s = await setup(true);
    let r = await s.put({ enabled: true });
    expect(r.state.tracking).toMatchObject({ enabled: true, mode: 'camera', cameraAvailable: true });
    expect([s.smart(), s.panelOn()]).toEqual([true, false]);

    r = await s.put({ mode: 'panel' });
    expect(r.state.tracking).toMatchObject({ enabled: true, mode: 'panel' });
    expect([s.smart(), s.panelOn()]).toEqual([false, true]);

    r = await s.put({ mode: 'camera' });
    expect([s.smart(), s.panelOn()]).toEqual([true, false]);

    r = await s.put({ enabled: false });
    expect(r.state.tracking.enabled).toBe(false);
    expect([s.smart(), s.panelOn()]).toEqual([false, false]);
  });

  it('bez API: jak dotąd śledzenie panelu, tryb „kamera” odrzucony', async () => {
    const s = await setup(false);
    let r = await s.put({ enabled: true });
    expect(r.state.tracking).toMatchObject({ enabled: true, mode: 'panel', cameraAvailable: false });
    expect(s.panelOn()).toBe(true);
    r = await s.put({ mode: 'camera' });
    expect(r.success).toBe(false);
    expect(r.message).toContain('API');
  });
});
