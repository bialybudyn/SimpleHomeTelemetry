import { afterEach, describe, expect, it } from 'vitest';
import { createBackend, type Backend } from '../context';
import { RulesService } from '../rules/service';
import { activeWindowAllows } from '../rules/engine';
import type { Automation, AutomationAction } from '../../app/models/automation.models';
import { activeWindowLabel } from '../../app/models/automation.models';

const sensor = {
  ieee_address: '0xpir', type: 'EndDevice', friendly_name: 'Czujnik taras',
  definition: { model: 'SNZB-03', vendor: 'SONOFF', exposes: [{ type: 'binary', property: 'occupancy', access: 1, value_on: true, value_off: false }] },
};

const door = {
  ieee_address: '0xdoor', type: 'EndDevice', friendly_name: 'Drzwi wejściowe',
  definition: { model: 'SNZB-04', vendor: 'SONOFF', exposes: [{ type: 'binary', property: 'contact', access: 1, value_on: false, value_off: true }] },
};

type Ptz = Extract<AutomationAction, { kind: 'cctv_ptz' }>;

describe('automatyzacje: czujnik ruchu → obrót kamery', () => {
  let b: Backend;
  let rules: RulesService | null = null;
  afterEach(() => {
    rules?.stop();
    b?.stop();
    b?.db.close();
  });

  it('ruch obraca kamerę, trwający ruch odsuwa powrót, potem kamera wraca do pozycji domowej', async () => {
    b = createBackend(':memory:', { fetchOutdoor: async () => null });
    const msg = (topic: string, payload: unknown) => b.z2m.handleMessage(`zigbee2mqtt/${topic}`, Buffer.from(JSON.stringify(payload)));
    msg('bridge/devices', [sensor]);
    msg('Czujnik taras', { occupancy: false });
    const calls: string[] = [];
    rules = new RulesService(b.db, b.registry, b.notifier, b.events, () => null, async (act: Ptz) => {
      calls.push(`${act.op}:${act.target ?? ''}`);
      return 'ok';
    });
    rules.start();
    const a: Automation = {
      id: 'm1', name: 'Ruch → kamera', enabled: true,
      trigger: { kind: 'motion', deviceIds: ['0xpir'] },
      conditions: { logic: 'AND', items: [] },
      actions: [{ kind: 'cctv_ptz', cameraId: 'cam', op: 'preset', target: 'brama', returnAfterSec: 0.15 }],
      cooldownSec: 0,
    };
    rules.create(a);
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

    msg('Czujnik taras', { occupancy: true });
    await wait(20);
    expect(calls).toEqual(['preset:brama']);
    expect(rules.get('m1')?.lastResult).toContain('ruch: Czujnik taras');

    // Ruch nadal trwa (kolejne „true”): kamera nie odpala ponownie i jeszcze nie wraca
    await wait(100);
    msg('Czujnik taras', { occupancy: true, battery: 90 });
    await wait(100);
    expect(calls).toEqual(['preset:brama']);

    await wait(120);
    expect(calls).toEqual(['preset:brama', 'home:']);
  });

  it('poza harmonogramem zadziałania ruch nic nie robi', async () => {
    b = createBackend(':memory:', { fetchOutdoor: async () => null });
    const msg = (topic: string, payload: unknown) => b.z2m.handleMessage(`zigbee2mqtt/${topic}`, Buffer.from(JSON.stringify(payload)));
    msg('bridge/devices', [sensor]);
    msg('Czujnik taras', { occupancy: false });
    const calls: string[] = [];
    rules = new RulesService(b.db, b.registry, b.notifier, b.events, () => null, async (act: Ptz) => {
      calls.push(act.op);
      return 'ok';
    });
    rules.start();
    const now = new Date();
    const h = (now.getHours() + 2) % 24; // okno zaczyna się za 2 h i trwa godzinę
    const hh = (x: number) => `${String(x).padStart(2, '0')}:00`;
    rules.create({
      id: 'm2', name: 'Noc', enabled: true,
      trigger: { kind: 'motion', deviceIds: ['0xpir'] },
      conditions: { logic: 'AND', items: [] },
      actions: [{ kind: 'cctv_ptz', cameraId: 'cam', op: 'home' }],
      active: { mode: 'window', from: hh(h), to: hh((h + 1) % 24), days: [] },
      cooldownSec: 0,
    });
    msg('Czujnik taras', { occupancy: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toEqual([]);
  });
});

describe('automatyzacje: czujnik otwarcia → obrót kamery i zdjęcie po dojechaniu', () => {
  let b: Backend;
  let rules: RulesService | null = null;
  afterEach(() => {
    rules?.stop();
    b?.stop();
    b?.db.close();
  });

  it('otwarcie drzwi obraca kamerę, zdjęcie dopiero po obrocie; zamknięcie nic nie odpala', async () => {
    b = createBackend(':memory:', { fetchOutdoor: async () => null });
    const msg = (topic: string, payload: unknown) => b.z2m.handleMessage(`zigbee2mqtt/${topic}`, Buffer.from(JSON.stringify(payload)));
    msg('bridge/devices', [door]);
    msg('Drzwi wejściowe', { contact: true });
    const calls: string[] = [];
    rules = new RulesService(b.db, b.registry, b.notifier, b.events, () => null, async (act: Ptz) => {
      calls.push(`${act.op}:${act.target ?? ''}`);
      return 'Schody: pozycja „Drzwi”';
    });
    rules.ptzSnapshot = async (cameraId, label) => {
      calls.push(`snap:${cameraId}:${label}`);
      return 'zdjęcie zrobione';
    };
    rules.start();
    rules.create({
      id: 'd1', name: 'Drzwi → kamera', enabled: true,
      trigger: { kind: 'motion', deviceIds: ['0xdoor'] },
      conditions: { logic: 'AND', items: [] },
      actions: [{ kind: 'cctv_ptz', cameraId: 'cam', op: 'preset', target: 'drzwi', snapshot: true }],
      cooldownSec: 0,
    });
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    msg('Drzwi wejściowe', { contact: false });
    await wait(20);
    expect(calls).toEqual(['preset:drzwi', 'snap:cam:Drzwi → kamera (po obrocie)']);
    expect(rules.get('d1')?.lastResult).toContain('otwarcie: Drzwi wejściowe');
    expect(rules.get('d1')?.lastResult).toContain('zdjęcie po dojechaniu');
    msg('Drzwi wejściowe', { contact: true });
    await wait(20);
    expect(calls).toHaveLength(2);
    msg('Drzwi wejściowe', { contact: false });
    await wait(20);
    expect(calls).toHaveLength(4);
  });
});

describe('harmonogram zadziałania (activeWindowAllows)', () => {
  // 2026-12-18 to piątek
  const at = (day: number, hhmm: string) => {
    const [h, m] = hhmm.split(':').map(Number);
    return new Date(2026, 11, 13 + day, h, m); // 13.12.2026 = niedziela (0)
  };
  it('brak okna albo „zawsze” = zawsze', () => {
    expect(activeWindowAllows(undefined, at(3, '03:00'))).toBe(true);
    expect(activeWindowAllows({ mode: 'always', from: '08:00', to: '09:00', days: [1] }, at(3, '03:00'))).toBe(true);
  });
  it('okno w ciągu dnia, w wybrane dni; koniec wyłączny', () => {
    const w = { mode: 'window' as const, from: '08:00', to: '16:00', days: [1, 2, 3, 4, 5] };
    expect(activeWindowAllows(w, at(1, '08:00'))).toBe(true);
    expect(activeWindowAllows(w, at(1, '15:59'))).toBe(true);
    expect(activeWindowAllows(w, at(1, '16:00'))).toBe(false);
    expect(activeWindowAllows(w, at(6, '10:00'))).toBe(false); // sobota
  });
  it('okno przez północ należy do dnia, w którym się zaczyna', () => {
    const w = { mode: 'window' as const, from: '22:00', to: '06:00', days: [5] }; // noc z piątku na sobotę
    expect(activeWindowAllows(w, at(5, '23:30'))).toBe(true);
    expect(activeWindowAllows(w, at(6, '02:00'))).toBe(true); // sobota rano = piątkowa noc
    expect(activeWindowAllows(w, at(5, '02:00'))).toBe(false); // piątek rano = noc z czwartku
    expect(activeWindowAllows(w, at(5, '12:00'))).toBe(false);
  });
  it('te same godziny = cała doba w wybrane dni; opis po polsku', () => {
    const w = { mode: 'window' as const, from: '00:00', to: '00:00', days: [0, 6] };
    expect(activeWindowAllows(w, at(6, '13:00'))).toBe(true);
    expect(activeWindowAllows(w, at(1, '13:00'))).toBe(false);
    expect(activeWindowLabel(w)).toBe('00:00–00:00 · So,Nd');
    expect(activeWindowLabel(undefined)).toBe('zawsze');
  });
});
