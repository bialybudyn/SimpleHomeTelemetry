import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Db } from '../db';
import { createBackend, type Backend } from '../context';
import { RulesService } from '../rules/service';
import { SnapshotStore, SNAPSHOT_KEEP_MS } from '../cctv/snapshot-store';
import { VoiceService, type VoiceDeps } from '../voice/service';
import { floorsIn, parseCommand } from '../voice/parse';
import type { Device } from '../../app/models/telemetry.models';
import type { Automation } from '../../app/models/automation.models';

const dev = (id: string, name: string, category: Device['category'], extra: Record<string, unknown> = {}): Device =>
  ({ ieee_address: id, friendly_name: name, model: '', category, last_seen: null, battery: null, linkquality: null, ...extra }) as Device;

describe('rejestr zdjęć z kamer (48 h)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('zapisuje plik i wpis, lista od najnowszych, po 48 h znika razem z plikiem', () => {
    const db = new Db(':memory:');
    const dir = mkdtempSync(join(tmpdir(), 'snaps-'));
    dirs.push(dir);
    let now = 1_000_000_000_000;
    const store = new SnapshotStore(db, dir, () => now);
    const a = store.add('cam1', 'motion', 'Drzwi: otwarcie', Buffer.from('JPEG1'))!;
    now += 60_000;
    const b = store.add('cam2', 'automation', 'Drzwi → kamera (po obrocie)', Buffer.from('JPEG2'))!;
    expect(store.list().map((s) => s.id)).toEqual([b, a]);
    expect(store.list('cam1').map((s) => s.label)).toEqual(['Drzwi: otwarcie']);
    expect(existsSync(store.filePath(a)!)).toBe(true);
    // zła kamera (ścieżka) nie trafia na dysk
    expect(store.add('../etc', 'motion', 'x', Buffer.from('X'))).toBeNull();
    now += SNAPSHOT_KEEP_MS - 30_000; // a ma już ponad 48 h, b jeszcze nie
    store.prune();
    expect(store.list().map((s) => s.id)).toEqual([b]);
    expect(store.filePath(a)).toBeNull();
    expect(readdirSync(join(dir, 'cam1'))).toEqual([]);
    store.forget('cam2');
    expect(store.list()).toEqual([]);
    db.close();
  });
});

describe('uzbrojenie domu', () => {
  let b: Backend;
  let rules: RulesService | null = null;
  afterEach(() => {
    rules?.stop();
    b?.stop();
    b?.db.close();
  });

  it('automatyzacja „tylko gdy uzbrojony”, wyzwalacz uzbrojenia i akcja rozbrojenia', async () => {
    b = createBackend(':memory:', { fetchOutdoor: async () => null });
    const msg = (topic: string, payload: unknown) => b.z2m.handleMessage(`zigbee2mqtt/${topic}`, Buffer.from(JSON.stringify(payload)));
    msg('bridge/devices', [
      { ieee_address: '0xdoor', type: 'EndDevice', friendly_name: 'Drzwi', definition: { model: 'SNZB-04', vendor: 'SONOFF', exposes: [{ type: 'binary', property: 'contact', access: 1, value_on: false, value_off: true }] } },
    ]);
    msg('Drzwi', { contact: true });
    rules = b.rules;
    const alarms: string[] = [];
    rules.cctvAlarm = async (act) => (alarms.push(`${act.cameraId}:${act.on}`), 'ok');
    rules.start();
    const base = { conditions: { logic: 'AND' as const, items: [] }, cooldownSec: 0, enabled: true };
    rules.create({ id: 'w', name: 'Włamanie', trigger: { kind: 'motion', deviceIds: ['0xdoor'] }, actions: [{ kind: 'notification', level: 'critical', subject: 'Włamanie', message: 'Drzwi!' }], armedOnly: true, ...base } as Automation);
    rules.create({ id: 's', name: 'Syrena przy uzbrojeniu', trigger: { kind: 'arm', armed: true }, actions: [{ kind: 'cctv_alarm', cameraId: 'cam1', on: true }], ...base } as Automation);
    rules.create({ id: 'r', name: 'Przycisk rozbraja', trigger: { kind: 'schedule', time: '25:00', days: [] }, actions: [{ kind: 'arm', armed: false }], ...base } as Automation);
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

    msg('Drzwi', { contact: false });
    await wait(20);
    expect(rules.get('w')?.lastRun).toBeFalsy(); // dom rozbrojony

    b.arm.set(true, 'test');
    await wait(20);
    expect(alarms).toEqual(['cam1:true']);
    expect(b.arm.get()).toMatchObject({ armed: true, by: 'test' });
    b.arm.set(true, 'drugi raz'); // ten sam stan: bez ponownego odpalania
    await wait(20);
    expect(alarms).toHaveLength(1);

    msg('Drzwi', { contact: true });
    msg('Drzwi', { contact: false });
    await wait(20);
    expect(rules.get('w')?.lastResult).toContain('otwarcie: Drzwi');

    await rules.runNow('r');
    expect(b.arm.armed()).toBe(false);
    expect(b.arm.get().by).toContain('Przycisk rozbraja');
  });
});

function voiceSetup(armed = { value: false }, extra: Device[] = [], automations: unknown[] = []) {
  const devices: Device[] = [
    ...extra,
    dev('l1', 'Światło salon', 'switch', { state: 'ON', room: 'Salon' }),
    dev('l2', 'Lampa kuchnia', 'switch', { state: 'ON', room: 'Kuchnia' }),
    dev('l3', 'Światło sypialnia', 'switch', { state: 'ON', room: 'Sypialnia' }),
    dev('l4', 'Kinkiet korytarz', 'switch', { state: 'ON', room: 'Korytarz Góra' }),
    dev('p1', 'Gniazdko lodówka', 'plug', { state: 'ON', room: 'Kuchnia' }),
    dev('p2', 'Gniazdko biurko', 'plug', { state: 'ON', room: 'Sypialnia' }),
    dev('din', 'Stycznik', 'plug', { state: 'ON', room: 'Sypialnia', model: 'BASIC-ZB1GSP' }),
  ];
  const send = vi.fn(async (_d: Device, _c: Record<string, unknown>) => ({ success: true, message: 'ok' }));
  const set = vi.fn((a: boolean) => (armed.value = a));
  const deps: VoiceDeps = {
    devices: () => devices,
    roomList: () => ['Salon', 'Kuchnia', 'Sypialnia', 'Korytarz Góra', 'Strych'],
    floors: () => [
      { name: 'Parter', rooms: ['Salon', 'Kuchnia'] },
      { name: 'Góra', rooms: ['Sypialnia', 'Korytarz Góra'] },
      { name: 'Strych', rooms: [] },
    ],
    arm: { get: () => ({ armed: armed.value }), set },
    send,
    heating: { list: () => [], statuses: () => [], update: async () => undefined, startFireplace: async () => undefined, stopFireplace: async () => undefined, fireplaceActive: () => false },
    automations: () => automations as never,
    runAutomation: async () => ({ success: true, result: 'ok' }),
    audit: () => undefined,
  };
  return { voice: new VoiceService(deps), send, set, armed };
}

describe('głos: alarm i piętra', () => {
  it('uzbrój / rozbrój / pytanie; z mikrofonu kamery nie rozbraja', async () => {
    const { voice, set, armed } = voiceSetup();
    expect((await voice.handle('czy alarm jest uzbrojony')).reply).toBe('Alarm jest rozbrojony.');
    expect((await voice.handle('uzbrój alarm', { spoken: true, source: 'camera' })).reply).toBe('Uzbroiłem dom.');
    expect(set).toHaveBeenCalledWith(true, 'głos (kamera)');
    expect(armed.value).toBe(true);
    const r = await voice.handle('rozbrój alarm', { spoken: true, source: 'camera' });
    expect(r.ok).toBe(false);
    expect(armed.value).toBe(true);
    expect((await voice.handle('rozbrój alarm', { spoken: true, source: 'browser' })).reply).toBe('Rozbroiłem alarm.');
    expect(armed.value).toBe(false);
    expect(parseCommand('włącz alarm')).toEqual({ kind: 'arm', armed: true });
    expect(parseCommand('włącz alarm w kuchni').kind).toBe('power');
  });

  it('„wyłącz oświetlenie na górze / parter” gasi światła piętra; „wszystko na górze” bez stycznika', async () => {
    const { voice, send } = voiceSetup();
    const ids = () => send.mock.calls.map(([d, c]) => `${d.ieee_address}:${c['state']}`).sort();
    const r1 = await voice.handle('wyłącz oświetlenie na górze');
    expect(r1.ok).toBe(true);
    expect(ids()).toEqual(['l3:OFF', 'l4:OFF']);
    send.mockClear();
    await voice.handle('zgaś światło parter');
    expect(ids()).toEqual(['l1:OFF', 'l2:OFF']);
    send.mockClear();
    await voice.handle('wyłącz oświetlenie piętro');
    expect(ids()).toEqual(['l3:OFF', 'l4:OFF']);
    send.mockClear();
    // korytarz na górze to pomieszczenie, nie piętro
    await voice.handle('zgaś światło na korytarzu góra');
    expect(ids()).toEqual(['l4:OFF']);
    send.mockClear();
    const r2 = await voice.handle('włącz oświetlenie strych');
    expect(r2.ok).toBe(false);
    expect(r2.reply).toContain('Strych');
    const r3 = await voice.handle('wyłącz wszystko na górze');
    expect(ids()).toEqual(['l3:OFF', 'l4:OFF', 'p2:OFF']);
    expect(r3.reply).toContain('Pomijam Stycznik');
  });

  it('samo piętro („włącz parter”) znaczy jego światła, bez gniazdek', async () => {
    const { voice, send } = voiceSetup(undefined, [dev('l5', 'Lampa Góra', 'switch', { state: 'ON', room: 'Salon' })]);
    const said = async (text: string) => {
      send.mockClear();
      await voice.handle(text, { spoken: true });
      return send.mock.calls.map(([d, c]) => `${d.ieee_address}:${c['state']}`).sort();
    };
    expect(await said('włącz parter')).toEqual(['l1:ON', 'l2:ON', 'l5:ON']);
    expect(await said('wyłącz na parterze')).toEqual(['l1:OFF', 'l2:OFF', 'l5:OFF']);
    // nie urządzenie z „góra” w nazwie, tylko całe piętro
    expect(await said('włącz górę')).toEqual(['l3:ON', 'l4:ON']);
    // nazwa pomieszczenia i urządzenia dalej działa po staremu
    expect(await said('włącz lodówka')).toEqual(['p1:ON']);
  });

  it('urządzenie albo automatyzacja o nazwie piętra wygrywa', async () => {
    const own = voiceSetup(undefined, [dev('x', 'Parter', 'switch', { state: 'OFF', room: 'Salon' })]);
    await own.voice.handle('włącz parter');
    expect(own.send.mock.calls.map(([d]) => d.ieee_address)).toEqual(['x']);
    const auto = voiceSetup(undefined, [], [{ id: 'a', name: 'Włącz światła Parter', enabled: true, trigger: { kind: 'manual' }, actions: [] }]);
    expect((await auto.voice.handle('włącz parter')).reply).toContain('Uruchamiam');
    expect(auto.send).not.toHaveBeenCalled();
  });

  it('piętra: aliasy i remis', () => {
    const floors = [{ name: 'Piętro 1' }, { name: 'Piętro 2' }, { name: 'Parter' }];
    expect(floorsIn(['pietrze'], floors).floors).toEqual([]);
    expect(floorsIn(['pietro', '2'], floors).floors.map((f) => f.name)).toEqual(['Piętro 2']);
    expect(floorsIn(['dole'], floors).floors.map((f) => f.name)).toEqual(['Parter']);
  });

  it('automatyzacja „całe piętro”: światła albo wszystko', async () => {
    const { voice, send } = voiceSetup();
    expect(await voice.floorPower('Parter', false, 'lights')).toBe('piętro Parter: wyłączono 2/2');
    send.mockClear();
    expect(await voice.floorPower('góra', false, 'all')).toBe('piętro Góra: wyłączono 3/3');
    expect(await voice.floorPower('Piwnica', true, 'lights')).toContain('nie ma piętra');
  });
});
