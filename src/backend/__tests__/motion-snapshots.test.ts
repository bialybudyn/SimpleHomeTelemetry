import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBackend, type Backend } from '../context';
import { MotionSnapshots } from '../cctv/motion-snapshots';

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('Klatka z kamery w chwili wykrycia ruchu', () => {
  let b: Backend;
  afterEach(() => {
    b?.stop();
    b?.db.close();
  });

  function setup() {
    b = createBackend(':memory:');
    b.registry.upsert('0xa', { friendly_name: 'Ruch taras', model: 'SNZB-03', motion_camera_id: 'cam1' }, { silent: true });
    b.registry.applyState('0xa', { occupancy: false });
    const capture = vi.fn(async () => ({ frame: Buffer.from('JPEG'), source: 'grab' as const }));
    const snaps = new MotionSnapshots(b.events, b.registry, capture);
    snaps.start();
    const events: Record<string, unknown>[] = [];
    b.events.subscribe((e) => {
      if (e['type'] === 'motion_snapshot') events.push(e);
    });
    return { snaps, capture, events };
  }

  it('zdjęcie z czujnika idzie jako push/Telegram, gdy włączone, z limitem na czujnik', async () => {
    b = createBackend(':memory:');
    b.registry.upsert('0xa', { friendly_name: 'Ruch taras', model: 'SNZB-03', motion_camera_id: 'cam1' }, { silent: true });
    const sent = vi.spyOn(b.notifier, 'cameraPhoto').mockResolvedValue();
    const shot = (at: number) => b.motionSnapshots.onShot?.({ cameraId: 'cam1', sensorIeee: '0xa', label: 'Ruch taras: ruch', kind: 'motion', jpeg: Buffer.from('J'), at });
    shot(1_000_000);
    expect(sent).not.toHaveBeenCalled(); // wyłączone domyślnie
    b.notifier.updateConfig({ telegram_enabled: true, telegram_sensor_photos: true, telegram_sensor_cooldown_sec: 60 } as never);
    shot(1_000_000);
    shot(1_030_000); // w limicie 60 s
    shot(1_070_000);
    expect(sent).toHaveBeenCalledTimes(2);
    // cameraPhoto(subject, text, jpeg) — treść (caption) jest drugim argumentem
    expect(sent.mock.calls[0][1]).toMatch(/^Ruch taras: ruch\nkamera · /);
  });

  it('robi zrzut przy zmianie na „ruch” i rozgłasza go bez obrazu', async () => {
    const { snaps, capture, events } = setup();
    b.registry.applyState('0xa', { occupancy: true });
    await flush();
    expect(capture).toHaveBeenCalledWith('cam1');
    expect(snaps.get('cam1')?.jpeg.toString()).toBe('JPEG');
    expect(snaps.list()[0]).toMatchObject({ camera_id: 'cam1', sensor_name: 'Ruch taras', source: 'grab' });
    expect(JSON.stringify(events)).not.toContain('JPEG');
    expect(events).toHaveLength(1);

    // Ruch trwa (kolejne wiadomości) — bez nowych zrzutów
    b.registry.applyState('0xa', { occupancy: true, battery: 90 });
    await flush();
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it('nie robi zrzutu dla czujnika bez kamery ani przy ponownym ruchu w ciągu 5 s', async () => {
    const { capture } = setup();
    b.registry.upsert('0xb', { friendly_name: 'Bez kamery' }, { silent: true });
    b.registry.applyState('0xb', { occupancy: false });
    b.registry.applyState('0xb', { occupancy: true });
    b.registry.applyState('0xa', { occupancy: true });
    b.registry.applyState('0xa', { occupancy: false });
    b.registry.applyState('0xa', { occupancy: true });
    await flush();
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it('zdjęcie z automatyzacji: bez limitu 5 s, po zrzucie z chwili wykrycia, bez czujnika w opisie', async () => {
    const { snaps, capture, events } = setup();
    b.registry.applyState('0xa', { occupancy: true });
    const r = await snaps.takeNow('cam1', 'Drzwi → kamera (po obrocie)', Date.now() - 3000);
    expect(r).toBe('zdjęcie zrobione');
    expect(capture).toHaveBeenCalledTimes(2);
    expect(snaps.list()[0]).toMatchObject({ camera_id: 'cam1', sensor_ieee: '', sensor_name: 'Drzwi → kamera (po obrocie)' });
    expect(snaps.list()[0].delay_ms).toBeGreaterThanOrEqual(3000);
    expect(events).toHaveLength(2);
  });

  it('czujnik otwarcia z kamerą: zrzut przy otwarciu (contact=false), nie przy zamknięciu', async () => {
    const { capture } = setup();
    b.registry.upsert('0xc', { friendly_name: 'Drzwi wejściowe', model: 'SNZB-04', motion_camera_id: 'cam2' }, { silent: true });
    b.registry.applyState('0xc', { contact: true });
    await flush();
    expect(capture).not.toHaveBeenCalled();
    b.registry.applyState('0xc', { contact: false });
    await flush();
    expect(capture).toHaveBeenCalledWith('cam2');
    b.registry.applyState('0xc', { contact: true });
    await flush();
    expect(capture).toHaveBeenCalledTimes(1);
  });
});
