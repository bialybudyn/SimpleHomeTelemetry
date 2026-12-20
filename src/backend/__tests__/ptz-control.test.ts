import { afterEach, describe, expect, it } from 'vitest';
import { Db } from '../db';
import { parseAbsoluteRange, type OnvifPtz, type PtzPreset, type PtzRange } from '../cctv/onvif';
import { PtzControl, type PtzTimings } from '../cctv/ptz-control';

/** Udawana kamera: zapisuje polecenia, nie podaje pozycji (jak Sonoff). */
class FakeCam {
  log: string[] = [];
  camPresets: PtzPreset[] = [{ token: '1', name: 'Brama' }];
  constructor(private readonly range: PtzRange | null) {}
  absoluteRange = async () => this.range;
  absoluteMove = async (p: number, t: number) => void this.log.push(`abs ${p},${t}`);
  move = async (p: number, t: number) => void this.log.push(`move ${p},${t}`);
  stop = async () => void this.log.push('stop');
  home = async () => void this.log.push('home');
  setHome = async () => void this.log.push('sethome');
  presets = async () => this.camPresets;
  gotoPreset = async (tok: string) => void this.log.push(`goto ${tok}`);
  setPreset = async (name: string) => {
    this.camPresets.push({ token: String(this.camPresets.length + 1), name });
    return '';
  };
  removePreset = async (tok: string) => void (this.camPresets = this.camPresets.filter((p) => p.token !== tok));
}

const SONOFF: PtzRange = { panMin: -168.4, panMax: 174.4, tiltMin: -78.8, tiltMax: 101.3 };
const FAST: Partial<PtzTimings> = { stepMs: 20, watchdogMs: 200, fullRangeSec: 0, settleMs: 0, retryMs: 50, manualPauseMs: 150 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let dbs: Db[] = [];
let ctrls: PtzControl[] = [];
function setup(range: PtzRange | null, db = new Db(':memory:')) {
  const cam = new FakeCam(range);
  const ctrl = new PtzControl(db, (_id, fn) => fn(cam as unknown as OnvifPtz), (id) => (id === 'c1' ? 'Sonoff' : null), FAST);
  dbs.push(db);
  ctrls.push(ctrl);
  return { cam, ctrl, db };
}

afterEach(() => {
  for (const c of ctrls) c.shutdown();
  for (const d of dbs) d.close();
  dbs = [];
  ctrls = [];
});

describe('PtzControl', () => {
  it('zakres ruchu absolutnego z GetNodes kamery Sonoff', () => {
    const xml =
      '<tptz:PTZNode token="PTZNodeToken"><tt:SupportedPTZSpaces><tt:AbsolutePanTiltPositionSpace><tt:URI>x</tt:URI>' +
      '<tt:XRange><tt:Min>-168.4</tt:Min><tt:Max>174.4</tt:Max></tt:XRange><tt:YRange><tt:Min>-78.8</tt:Min><tt:Max>101.3</tt:Max></tt:YRange>' +
      '</tt:AbsolutePanTiltPositionSpace><tt:AbsoluteZoomPositionSpace><tt:XRange><tt:Min>0.0</tt:Min><tt:Max>0.0</tt:Max></tt:XRange></tt:AbsoluteZoomPositionSpace>';
    expect(parseAbsoluteRange(xml)).toEqual(SONOFF);
    expect(parseAbsoluteRange('<tt:ContinuousPanTiltVelocitySpace/>')).toBeNull();
  });

  it('pozycja śledzona przez serwer: dom → krzyżak krokami → zapis → powrót', async () => {
    const { cam, ctrl } = setup(SONOFF);
    expect((await ctrl.state('c1')).mode).toBe('absolute');
    await expect(ctrl.savePreset('c1', 'Okno')).rejects.toThrow('Kliknij środek krzyżaka');

    await ctrl.home('c1');
    expect(cam.log).toEqual(['abs 0,0']);
    expect((await ctrl.state('c1')).position).toEqual({ pan: 0, tilt: 0 });

    await ctrl.move('c1', 1, 0); // pierwszy krok od razu, kolejne co stepMs
    await sleep(70);
    await ctrl.stop('c1');
    const pos = (await ctrl.state('c1')).position!;
    expect(pos.pan).toBeGreaterThan(10);
    expect(pos.tilt).toBe(0);
    expect(cam.log.at(-1)).toBe(`abs ${pos.pan},0`); // ostatni krok = pozycja serwera; bez Stop
    expect(cam.log).not.toContain('stop');

    const st = await ctrl.savePreset('c1', 'Okno');
    expect(st.presets).toEqual([{ id: expect.any(String), name: 'Okno', pan: pos.pan, tilt: 0 }]);
    await ctrl.home('c1');
    await ctrl.gotoPreset('c1', st.presets[0].id);
    expect(cam.log.at(-1)).toBe(`abs ${pos.pan},0`);
  });

  it('kroki zatrzymują się na krańcu zakresu i po zgubieniu „puść”', async () => {
    const { cam, ctrl } = setup(SONOFF);
    await ctrl.home('c1');
    await ctrl.move('c1', 0, 1);
    await sleep(400); // watchdog 200 ms — bez ponowienia ruch staje sam
    const n = cam.log.length;
    await sleep(80);
    expect(cam.log.length).toBe(n);
    const pos = (await ctrl.state('c1')).position!;
    expect(pos.tilt).toBeLessThanOrEqual(101.3);
  });

  it('trasa w pętli, wstrzymanie ręcznym ruchem i polecenie z automatyzacji', async () => {
    const { cam, ctrl } = setup(SONOFF);
    await ctrl.home('c1');
    const a = (await ctrl.savePreset('c1', 'A')).presets[0];
    await ctrl.move('c1', 1, 0);
    await ctrl.stop('c1');
    const b = (await ctrl.savePreset('c1', 'B')).presets[1];
    const tour = (await ctrl.saveTour('c1', { name: 'Obchód', loop: true, steps: [{ presetId: a.id, dwellSec: 1 }, { presetId: b.id, dwellSec: 1 }] })).tours[0];
    await expect(ctrl.saveTour('c1', { name: 'Zła', steps: [{ presetId: 'x', dwellSec: 5 }] })).rejects.toThrow('pozycję, której już nie ma');

    cam.log = [];
    expect((await ctrl.startTour('c1', tour.id)).running).toMatchObject({ tourId: tour.id, name: 'Obchód' });
    await sleep(2300);
    const targets = cam.log.filter((l) => l.startsWith('abs'));
    expect(targets.slice(0, 3)).toEqual([`abs ${a.pan},${a.tilt}`, `abs ${b.pan},${b.tilt}`, `abs ${a.pan},${a.tilt}`]);

    // Ruch ręczny wstrzymuje trasę
    await ctrl.move('c1', -1, 0);
    await ctrl.stop('c1');
    expect((await ctrl.state('c1')).running?.pausedUntil).toBeTruthy();

    // Automatyzacja: pozycja zatrzymuje trasę
    expect(await ctrl.runAction('c1', 'preset', b.id)).toBe('Sonoff: pozycja „B”');
    expect((await ctrl.state('c1')).running).toBeNull();
    expect(await ctrl.runAction('c1', 'tour', tour.id)).toBe('Sonoff: trasa „Obchód”');
    expect(await ctrl.runAction('c1', 'stop_tour')).toBe('Sonoff: trasa zatrzymana');
    await expect(ctrl.runAction('inna', 'home')).rejects.toThrow('nie istnieje');
  });

  it('śledzenie ma pierwszeństwo: ruch wstrzymuje trasę, po ciszy rusza od tej samej pozycji', async () => {
    const { cam, ctrl } = setup(SONOFF);
    await ctrl.home('c1');
    const a = (await ctrl.savePreset('c1', 'A')).presets[0];
    await ctrl.move('c1', 1, 0);
    await ctrl.stop('c1');
    const b = (await ctrl.savePreset('c1', 'B')).presets[1];
    const tour = (await ctrl.saveTour('c1', { name: 'Obchód', loop: true, steps: [{ presetId: a.id, dwellSec: 1 }, { presetId: b.id, dwellSec: 1 }] })).tours[0];
    await sleep(200); // koniec pauzy po ręcznym ruchu
    cam.log = [];
    await ctrl.startTour('c1', tour.id);
    await sleep(100);
    expect(ctrl.tourRunning('c1')).toBe(true);
    expect(cam.log.filter((l) => l.startsWith('abs'))).toEqual([`abs ${a.pan},${a.tilt}`]);
    // Ruch na postoju: trasa stoi, dopóki ruch trwa (podtrzymanie co chwilę)
    ctrl.holdTour('c1', 600);
    await sleep(500);
    ctrl.holdTour('c1', 1200);
    await sleep(900);
    expect(cam.log.filter((l) => l.startsWith('abs'))).toEqual([`abs ${a.pan},${a.tilt}`]);
    expect(ctrl.tourHeldUntil('c1')).toBeGreaterThan(0);
    // Cisza: trasa rusza dalej od tej samej pozycji, potem następna
    await sleep(1700);
    const abs = cam.log.filter((l) => l.startsWith('abs'));
    expect(abs.slice(0, 3)).toEqual([`abs ${a.pan},${a.tilt}`, `abs ${a.pan},${a.tilt}`, `abs ${b.pan},${b.tilt}`]);
    expect(ctrl.tourRunning('c1')).toBe(true);
  });

  it('trasa jednorazowa kończy się sama; usunięcie pozycji czyści kroki tras', async () => {
    const { ctrl } = setup(SONOFF);
    await ctrl.home('c1');
    const a = (await ctrl.savePreset('c1', 'A')).presets[0];
    const tour = (await ctrl.saveTour('c1', { name: 'Raz', loop: false, steps: [{ presetId: a.id, dwellSec: 1 }] })).tours[0];
    await ctrl.startTour('c1', tour.id);
    await sleep(1200);
    expect((await ctrl.state('c1')).running).toBeNull();
    const st = await ctrl.removePreset('c1', a.id);
    expect(st.presets).toEqual([]);
    expect(st.tours[0].steps).toEqual([]);
    await expect(ctrl.startTour('c1', tour.id)).rejects.toThrow('nie ma żadnej pozycji');
  });

  it('trasa wraca po restarcie serwera', async () => {
    const db = new Db(':memory:');
    const first = setup(SONOFF, db);
    await first.ctrl.home('c1');
    const a = (await first.ctrl.savePreset('c1', 'A')).presets[0];
    const tour = (await first.ctrl.saveTour('c1', { name: 'Pętla', loop: true, steps: [{ presetId: a.id, dwellSec: 30 }] })).tours[0];
    await first.ctrl.startTour('c1', tour.id);
    first.ctrl.shutdown(); // restart: zapis „trasa działa” zostaje

    const cam2 = new FakeCam(SONOFF);
    const ctrl2 = new PtzControl(db, (_id, fn) => fn(cam2 as unknown as OnvifPtz), () => 'Sonoff', FAST);
    ctrls.push(ctrl2);
    ctrl2.resumeTours((id) => id === 'c1');
    await sleep(30);
    expect(cam2.log).toEqual([`abs ${a.pan},${a.tilt}`]);
    expect((await ctrl2.state('c1')).running?.tourId).toBe(tour.id);
    expect((await ctrl2.state('c1')).position).toEqual({ pan: a.pan, tilt: a.tilt });
  });

  it('pozycja domowa ustawiona w panelu: dom, powrót po śledzeniu, odbicie obrazu, przywrócenie środka', async () => {
    const { cam, ctrl } = setup(SONOFF);
    await expect(ctrl.setHome('c1')).rejects.toThrow('nie zna bieżącej pozycji');
    await ctrl.home('c1');
    await ctrl.move('c1', 1, 0);
    await sleep(50);
    await ctrl.stop('c1');
    const pos = (await ctrl.state('c1')).position!;
    expect((await ctrl.setHome('c1')).home).toEqual(pos);
    await ctrl.aim('c1', { pan: -50, tilt: 10 });
    await ctrl.home('c1');
    expect(cam.log.at(-1)).toBe(`abs ${pos.pan},${pos.tilt}`);
    await ctrl.aim('c1', { pan: -50, tilt: 10 });
    await ctrl.aimPreset('c1', 'home');
    expect(cam.log.at(-1)).toBe(`abs ${pos.pan},${pos.tilt}`);
    ctrl.mirror('c1');
    expect((await ctrl.state('c1')).home).toEqual({ pan: -pos.pan, tilt: -pos.tilt || 0 });
    expect((await ctrl.clearHome('c1')).home).toBeNull();
    await ctrl.home('c1');
    expect(cam.log.at(-1)).toBe('abs 0,0');
  });

  it('kamera bez ruchu absolutnego: pozycja domowa zapisana w kamerze', async () => {
    const { cam, ctrl } = setup(null);
    await ctrl.setHome('c1');
    expect(cam.log).toEqual(['sethome']);
    await ctrl.home('c1');
    expect(cam.log.at(-1)).toBe('home');
  });

  it('kamera bez ruchu absolutnego: ruch ciągły i pozycje zapisane w kamerze', async () => {
    const { cam, ctrl } = setup(null);
    const st = await ctrl.state('c1');
    expect(st).toMatchObject({ mode: 'continuous', position: null, presets: [{ id: 'cam:1', name: 'Brama', token: '1' }] });
    await ctrl.move('c1', 0.5, 0);
    await ctrl.stop('c1');
    expect(cam.log).toEqual(['move 0.5,0', 'stop']);
    expect((await ctrl.savePreset('c1', 'Garaż')).presets.map((p) => p.name)).toEqual(['Brama', 'Garaż']);
    await ctrl.gotoPreset('c1', 'cam:2');
    expect(cam.log.at(-1)).toBe('goto 2');
    expect((await ctrl.removePreset('c1', 'cam:1')).presets.map((p) => p.id)).toEqual(['cam:2']);
  });
});
