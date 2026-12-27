import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildGrammar, inflections, parseCommand, wordMatch, wordsToNumbers, tokens } from '../voice/parse';
import { VoiceService, type VoiceDeps } from '../voice/service';
import { findTime, formatDuration, type VoiceTimer } from '../voice/timers';
import type { Device } from '../../app/models/telemetry.models';
import type { AccountAccess } from '../../app/models/access.models';
import { newHeatingController } from '../../app/models/heating.models';

const dev = (id: string, name: string, category: Device['category'], extra: Record<string, unknown> = {}): Device =>
  ({ ieee_address: id, friendly_name: name, model: '', category, last_seen: null, battery: null, linkquality: null, ...extra }) as Device;

const DEVICES: Device[] = [
  dev('salon', 'Salon', 'switch', { state: 'OFF', room: 'Salon' }),
  dev('din', 'Kanciapa Stycznik', 'plug', { state: 'ON', room: 'Kanciapa', model: 'BASIC-ZB1GSP' }),
  dev('gk', 'Gniazdko Kanciapa', 'plug', { state: 'ON', room: 'Kanciapa' }),
  dev('sled', 'Salon LED', 'switch', { state: 'OFF', room: 'Salon' }),
  dev('jadalnia', 'Jadalnia', 'switch', { state: 'ON' }),
  dev('lazienka', 'Łazienka Góra', 'switch', { state: 'OFF' }),
  dev('ganek', 'Ganek', 'switch', { state: 'OFF' }),
  dev('piec', 'Piec', 'switch', { state: 'OFF' }),
  dev('g1', 'Gniazdko1', 'plug', { state: 'OFF', power: 3 }),
  dev('g2', 'Gniazdko2', 'plug', { state: 'ON', power: 120 }),
  dev('akw', 'Akwarium', 'plug', { state: 'ON', power: 15 }),
  dev('lampki', 'Lampki Albert', 'plug', { state: 'OFF', room: 'Pokój Alberta' }),
  dev('tvs', 'Telewizor w salonie', 'tv', {
    state: 'ON', room: 'Salon', tv_brand: 'androidtv', tv_app_title: 'YouTube',
    tv_apps: [{ id: 'com.google.android.youtube.tv', title: 'YouTube' }, { id: 'com.netflix.ninja', title: 'Netflix' }, { id: 'org.xbmc.kodi', title: 'Kodi' }],
  }),
  dev('tvlg', 'Telewizor LG', 'tv', { state: 'OFF', room: 'Sypialnia', tv_brand: 'lg', tv_apps: [] }),
  dev('cs', 'Czujnik C Salon', 'sensor', { temperature: 21.4, humidity: 45, room: 'Salon' }),
  dev('csyp', 'Czujnik C Sypialnia', 'sensor', { temperature: 19.2, humidity: 50 }),
  dev('tsyp', 'Termostat Sypialnia', 'climate', { current_heating_setpoint: 20, local_temperature: 19.5, battery: 24, system_mode: 'heat', raw_state: { running_state: 'heat', open_window: 'OFF' } }),
  dev('tlaz', 'Termostat łazienka', 'climate', { current_heating_setpoint: 24, local_temperature: 24, battery: 100, system_mode: 'heat', raw_state: { running_state: 'idle', open_window: 'ON' } }),
  dev('dw', 'Drzwi Wejściowe', 'contact', { contact: true }),
  dev('dt', 'Drzwi Taras', 'contact', { contact: false }),
  dev('rk', 'Czujnik Ruchu Korytarz', 'occupancy', { occupancy: true }),
  dev('zaw', 'Zawór Ogród', 'valve', { state: 'OFF', room: 'Ogród', flow: 0, daily_irrigation_volume: 42, real_time_irrigation_volume: 18, current_device_status: 'normal_state' }),
];

function setup() {
  const controller = { ...newHeatingController(), id: 'h1', name: 'Ferro', enabled: true, boilerId: 'piec', sensorIds: ['cs'], trvIds: ['tsyp'], syncTrvSetpoints: true };
  const send = vi.fn(async (_d: Device, _c: Record<string, unknown>) => ({ success: true, message: 'ok' }));
  const update = vi.fn(async () => undefined);
  const startFireplace = vi.fn(async () => undefined);
  const runAutomation = vi.fn(async () => ({ success: true, result: 'ok' }));
  const deps: VoiceDeps = {
    devices: () => DEVICES,
    send,
    heating: {
      list: () => [controller],
      statuses: () => [{ id: 'h1', currentTemp: 20.4, targetTemp: 21, relayOn: true, outdoorTemp: -2 } as never],
      update,
      startFireplace,
      stopFireplace: async () => undefined,
      fireplaceActive: () => false,
    },
    automations: () => [
      { id: 'a1', name: 'Dobranoc' } as never,
      { id: 'a2', name: 'Ruch kamera' } as never,
      { id: 'k1', name: 'Kino', room: 'Salon' } as never,
      { id: 'k2', name: 'Kino', room: 'Sypialnia' } as never,
      { id: 'w1', name: 'Wieczór', room: 'Salon' } as never,
      { id: 'j1', name: 'Kolacja', room: 'Jadalnia' } as never,
    ],
    runAutomation,
    audit: () => undefined,
    forecast: async () => ({
      now: { temp: 4.6, feels: 0.5, code: 3, wind: 12, humidity: 80 },
      // 2026-12-16 to środa
      days: ['2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20', '2026-12-21', '2026-12-22'].map((date, i) => ({
        date, code: i === 1 ? 63 : 2, tMin: 1 + i, tMax: 6 + i, precip: i === 1 ? 4.2 : 0, precipProb: i === 1 ? 85 : 10,
        snow: i === 3 ? 2 : 0, windMax: 20 + i, gustMax: i === 4 ? 62 : 30,
      })),
    }),
  };
  const ptz = {
    cameras: vi.fn(async () => [
      {
        id: 'cam1',
        name: 'Sonoff PTZ',
        presets: [
          { id: 'p1', name: 'Schody', pan: -40, tilt: 0 },
          { id: 'p2', name: 'Schody 2', pan: -30, tilt: -10 },
          { id: 'p3', name: 'Kuchnia', pan: 20, tilt: 0 },
          { id: 'p4', name: 'Salon', pan: 60, tilt: -12 },
          { id: 'p5', name: 'Salon2', pan: 80, tilt: -5 },
        ],
        tours: [{ id: 't1', name: 'Salonkuchniaschody' }],
        running: ptzRunning.value,
        position: { pan: 59.6, tilt: -12.2 },
        span: 340,
      },
    ]),
    preset: vi.fn(async () => undefined),
    home: vi.fn(async () => undefined),
    startTour: vi.fn(async () => undefined),
    stopTour: vi.fn(() => undefined),
    nudge: vi.fn(async () => undefined),
    tracking: vi.fn(async () => true),
    setTracking: vi.fn(async () => undefined),
    light: vi.fn(async (): Promise<boolean | null> => false),
    setLight: vi.fn(async () => undefined),
  };
  deps.ptz = ptz;
  const remind = vi.fn((_t: string) => undefined);
  const mem = new Map<string, unknown>();
  let saved: VoiceTimer[] = [];
  Object.assign(deps, {
    remind,
    tvWakeMs: 0,
    timerStore: { load: () => saved, save: (l: VoiceTimer[]) => (saved = [...l]) },
    memory: { get: (k: string, d: unknown) => (mem.has(k) ? mem.get(k) : d), set: (k: string, v: unknown) => mem.set(k, v) },
    cameraNames: () => ['Taras', 'Tele', 'Sonoff PTZ'],
    cameraEvents: (from: number, to: number) => CAM_EVENTS().filter((e) => e.ts >= from && e.ts <= to),
    inverter: () => ({
      configured: true,
      connected: true,
      live: { pv_power: 2450, load_power: 650, grid_power: -1800, battery_power: -1200, battery_soc: 64, today: { pv: 12.34, load: 7, grid_import: 0.4, grid_export: 5.1, battery_charge: 3, battery_discharge: 0 } },
      yesterday: { pv: 20, load: 11.2, grid_import: 1, grid_export: 8, battery_charge: 4, battery_discharge: 4 },
    }),
  });
  const voice = new VoiceService(deps);
  voice.start();
  return { voice, send, update, startFireplace, runAutomation, ptz, remind, saved: () => saved };
}
const ptzRunning: { value: string | null } = { value: null };
const ago = (min: number) => Date.now() - min * 60_000;
const CAM_EVENTS = () => [
  { camera: 'Taras', kind: 'motion', ts: ago(10) },
  { camera: 'Taras', kind: 'motion', ts: ago(40) },
  { camera: 'Tele', kind: 'face', ts: ago(90) },
  { camera: 'Taras', kind: 'motion', ts: ago(60 * 30) },
];

describe('parser poleceń głosowych', () => {
  it('liczby słownie', () => {
    expect(wordsToNumbers(tokens('ustaw na dwadzieścia jeden i pół stopnia'))).toContain('21.5');
    expect(wordsToNumbers(tokens('dwadzieścia przecinek pięć'))).toEqual(['20.5']);
    expect(wordsToNumbers(tokens('włącz piec'))).toEqual(['wlacz', 'piec']);
    expect(wordsToNumbers(tokens('kominek na pięć godzin'))).toEqual(['kominek', 'na', '5', 'godzin']);
    expect(wordsToNumbers(tokens('gniazdko dwa'))).toEqual(['gniazdko', '2']);
  });

  it('odmiana nazw', () => {
    expect(wordMatch('salonie', 'salon')).toBe(true);
    expect(wordMatch('lazience', 'lazienka')).toBe(true);
    expect(wordMatch('gorze', 'gora')).toBe(true);
    expect(wordMatch('ganku', 'ganek')).toBe(true);
    expect(wordMatch('sypialni', 'sypialnia')).toBe(true);
    expect(wordMatch('salon', 'sypialnia')).toBe(false);
    expect(inflections('Łazienka')).toContain('łazience');
    expect(inflections('Salon')).toContain('salonie');
    expect(inflections('Ganek')).toContain('ganku');
    expect(buildGrammar(['Kanciapa'])).toContain('kanciapie');
  });

  it('rozpoznaje zamiary', () => {
    expect(parseCommand('włącz światło w salonie')).toMatchObject({ kind: 'power', on: true, target: ['salonie'], types: ['light'] });
    // przesłyszane „zapal” jako „hbo”: zdanie o świetle nie uruchamia aplikacji w telewizorze
    expect(parseCommand('hbo światło jadalnię')).toMatchObject({ kind: 'power', types: ['light'] });
    expect(parseCommand('włącz hbo')).toMatchObject({ kind: 'tv_app', app: 'max' });
    expect(parseCommand('ustaw piec na dwadzieścia jeden')).toMatchObject({ kind: 'set_temp', value: 21 });
    expect(parseCommand('jaka jest temperatura w sypialni')).toMatchObject({ kind: 'query_temp', target: ['sypialni'] });
    expect(parseCommand('czy piec grzeje')).toMatchObject({ kind: 'query_heating' });
    expect(parseCommand('włącz kominek na trzy godziny')).toMatchObject({ kind: 'fireplace', on: true, hours: 3 });
    expect(parseCommand('tryb automatyczny')).toMatchObject({ kind: 'heating_mode', mode: 'auto' });
    expect(parseCommand('czy drzwi są zamknięte')).toMatchObject({ kind: 'query_open' });
    expect(parseCommand('uruchom automatyzację dobranoc')).toMatchObject({ kind: 'run_automation', target: ['dobranoc'] });
    expect(parseCommand('głośniej')).toMatchObject({ kind: 'tv_volume', op: 'up' });
    expect(parseCommand('bla bla')).toMatchObject({ kind: 'unknown' });
  });
});

describe('warianty wypowiedzi', () => {
  it.each([
    ['zaświeć lampę w salonie', true],
    ['możesz włączyć światło w salonie', true],
    ['czy możesz zgasić światło w kuchni', false],
    ['gasimy światło w salonie', false],
    ['daj światło w kuchni', true],
    ['potrzebuję światła w kuchni', true],
    ['ciemno w salonie', true],
    ['za jasno w kuchni', false],
  ])('„%s” → światło %s, bez słów grzecznościowych w nazwie', (text, on) => {
    const i = parseCommand(text);
    expect(i).toMatchObject({ kind: 'power', on, types: ['light'] });
    expect((i as { target: string[] }).target).toHaveLength(1);
  });

  it('„światło w kuchni” bez czasownika przełącza', () => {
    expect(parseCommand('światło w kuchni')).toMatchObject({ kind: 'power', on: 'toggle', target: ['kuchni'] });
  });

  it('cieplej / chłodniej / zimno mi → zmiana nastawy o stopień', () => {
    expect(parseCommand('cieplej w salonie')).toMatchObject({ kind: 'adjust_temp', delta: 1, target: ['salonie'] });
    expect(parseCommand('zimno mi')).toMatchObject({ kind: 'adjust_temp', delta: 1, target: [] });
    expect(parseCommand('chłodniej w sypialni')).toMatchObject({ kind: 'adjust_temp', delta: -1, target: ['sypialni'] });
    expect(parseCommand('podnieś temperaturę o dwa stopnie')).toMatchObject({ kind: 'adjust_temp', delta: 2 });
    expect(parseCommand('podkręć ogrzewanie w salonie')).toMatchObject({ kind: 'adjust_temp', delta: 1, types: [] });
    // Nadal: liczba bez „o” to nastawa, a „zrób głośniej” to telewizor
    expect(parseCommand('ustaw dwadzieścia stopni w salonie')).toMatchObject({ kind: 'set_temp', value: 20 });
    expect(parseCommand('zrób głośniej')).toMatchObject({ kind: 'tv_volume', op: 'up' });
  });

  it('podlewanie: zacznij / skończ / na czas', () => {
    expect(parseCommand('zacznij podlewanie')).toMatchObject({ kind: 'valve', op: 'open', target: [] });
    expect(parseCommand('skończ podlewać')).toMatchObject({ kind: 'valve', op: 'close', target: [] });
    expect(parseCommand('nawadnianie na dziesięć minut')).toMatchObject({ kind: 'valve', op: 'open', seconds: 600 });
    expect(parseCommand('ile wody poszło dzisiaj')).toMatchObject({ kind: 'valve', op: 'usage', target: [] });
  });

  it('godzina i data, „jak jest na dworze”, „kto był w nocy”', () => {
    expect(parseCommand('która godzina')).toMatchObject({ kind: 'clock', what: 'time' });
    expect(parseCommand('jaki dziś dzień')).toMatchObject({ kind: 'clock', what: 'date', offset: 0 });
    expect(parseCommand('którego jest jutro')).toMatchObject({ kind: 'clock', what: 'date', offset: 1 });
    expect(parseCommand('jak jest na dworze')).toMatchObject({ kind: 'weather', aspect: 'general' });
    expect(parseCommand('kto był w nocy')).toMatchObject({ kind: 'camera_events', target: [], human: true, period: 'night' });
    expect(parseCommand('co możesz')).toMatchObject({ kind: 'help' });
  });
});

describe('sceny w pomieszczeniach', () => {
  it('parser: uruchomienie, lista, dobranoc w pomieszczeniu', () => {
    expect(parseCommand('uruchom scenę kino w salonie')).toMatchObject({ kind: 'run_automation', target: ['kino', 'salonie'] });
    expect(parseCommand('włącz scenę w kuchni')).toMatchObject({ kind: 'run_automation', target: ['kuchni'] });
    expect(parseCommand('jakie są sceny w salonie')).toMatchObject({ kind: 'list_scenes', target: ['salonie'] });
    expect(parseCommand('jakie mam sceny')).toMatchObject({ kind: 'list_scenes', target: [] });
    expect(parseCommand('dobranoc w sypialni')).toMatchObject({ kind: 'scene', scene: 'goodnight', target: ['sypialni'] });
  });

  it('„uruchom scenę kino w salonie” wybiera scenę z tego pomieszczenia', async () => {
    const { voice, runAutomation } = setup();
    const r = await voice.handle('uruchom scenę kino w salonie');
    expect(r.ok).toBe(true);
    expect(runAutomation).toHaveBeenLastCalledWith('k1');
    await voice.handle('włącz scenę kino w sypialni');
    expect(runAutomation).toHaveBeenLastCalledWith('k2');
  });

  it('sama nazwa pomieszczenia: jedna scena → uruchamia, kilka → pyta', async () => {
    const { voice, runAutomation } = setup();
    await voice.handle('włącz scenę w jadalni');
    expect(runAutomation).toHaveBeenLastCalledWith('j1');
    const r = await voice.handle('uruchom scenę w salonie');
    expect(r.ok).toBe(false);
    expect(r.reply).toBe('Salon: Kino i Wieczór. Którą scenę uruchomić?');
  });

  it('„uruchom kino” bez pomieszczenia przy dwóch scenach — pyta, gdzie', async () => {
    const { voice, runAutomation } = setup();
    const r = await voice.handle('uruchom kino');
    expect(r.reply).toMatch(/Kino \(Salon\) i Kino \(Sypialnia\)\. Powiedz, w którym pomieszczeniu/);
    expect(runAutomation).not.toHaveBeenCalled();
  });

  it('„włącz wieczór w salonie” — nie ma takiego urządzenia, jest scena', async () => {
    const { voice, runAutomation, send } = setup();
    const r = await voice.handle('włącz wieczór w salonie');
    expect(r.ok).toBe(true);
    expect(runAutomation).toHaveBeenLastCalledWith('w1');
    expect(send).not.toHaveBeenCalled();
  });

  it('lista scen: w pomieszczeniu i całego domu', async () => {
    const { voice } = setup();
    expect((await voice.handle('jakie są sceny w salonie')).reply).toBe('Salon: Kino i Wieczór.');
    expect((await voice.handle('jakie mam sceny')).reply).toMatch(/^Cały dom: Dobranoc i Ruch kamera\. Salon: Kino i Wieczór\. Sypialnia: Kino\. Jadalnia: Kolacja\.$/);
  });

  it('„dobranoc w sypialni” wyłącza tylko telewizor w sypialni (bez sceny pomieszczenia)', async () => {
    const { voice, send, runAutomation } = setup();
    const r = await voice.handle('dobranoc w sypialni');
    expect(runAutomation).not.toHaveBeenCalled();
    expect(r.reply).toMatch(/^Dobranoc\. /);
    for (const [d] of send.mock.calls) expect((d as Device).room).toBe('Sypialnia');
  });
});

describe('VoiceService', () => {
  it('„cieplej w łazience” podnosi nastawę głowicy o stopień; głowica z harmonogramem odmawia', async () => {
    const { voice, send } = setup();
    const r = await voice.handle('cieplej w łazience');
    expect(r.ok).toBe(true);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ ieee_address: 'tlaz' }), { current_heating_setpoint: 25 });
    const r2 = await voice.handle('cieplej w sypialni');
    expect(r2.ok).toBe(false);
    expect(r2.reply).toMatch(/harmonogramem/);
  });

  it('„zimno mi” nie zmienia ogrzewania domu (piec głosem tylko boost) — podpowiada boost', async () => {
    const { voice, update } = setup();
    const r = await voice.handle('zimno mi');
    expect(r.ok).toBe(false);
    expect(r.reply).toMatch(/boost/);
    expect(update).not.toHaveBeenCalled();
  });

  it('która godzina', async () => {
    const { voice } = setup();
    const r = await voice.handle('która godzina');
    expect(r.reply).toMatch(/^Jest \d{2}:\d{2}\.$/);
  });

  it('światło w salonie → przekaźnik Salon (nie telewizor ani czujnik)', async () => {
    const { voice, send } = setup();
    const r = await voice.handle('włącz światło w salonie');
    expect(r.ok).toBe(true);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ ieee_address: 'salon' }), { state: 'ON' });
  });

  it('kilka świateł w salonie: „wyłącz oświetlenie salon” gasi wszystkie, „wyłącz salon” tylko urządzenie Salon', async () => {
    const { voice, send } = setup();
    const r = await voice.handle('wyłącz oświetlenie salon');
    expect(r.ok).toBe(true);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ ieee_address: 'salon' }), { state: 'OFF' });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ ieee_address: 'sled' }), { state: 'OFF' });
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ ieee_address: 'tvs' }), expect.anything());
    send.mockClear();
    await voice.handle('wyłącz światło salonie');
    expect(send).toHaveBeenCalledTimes(2);
    send.mockClear();
    await voice.handle('wyłącz salon');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ ieee_address: 'salon' }), { state: 'OFF' });
  });

  it('światła w pomieszczeniach: „zgaś w salonie”, kilka pomieszczeń, pomieszczenie bez świateł', async () => {
    const { voice, send } = setup();
    await voice.handle('zgaś w salonie');
    expect(send.mock.calls.map((c) => c[0].ieee_address).sort()).toEqual(['salon', 'sled']);
    send.mockClear();
    await voice.handle('wyłącz światło w salonie i w pokoju alberta');
    expect(send.mock.calls.map((c) => c[0].ieee_address).sort()).toEqual(['lampki', 'salon', 'sled']);
    send.mockClear();
    const r = await voice.handle('zgaś światło w sypialni');
    expect(r.ok).toBe(false);
    expect(r.reply).toMatch(/Sypialnia nie ma przypisanych świateł/);
    expect(send).not.toHaveBeenCalled();
    expect(parseCommand('zgaś wszędzie')).toMatchObject({ kind: 'lights_all', on: false });
    expect(parseCommand('wyłącz światło wszędzie')).toMatchObject({ kind: 'lights_all', on: false });
    expect(parseCommand('zgaś piec')).toMatchObject({ kind: 'heating_mode', mode: 'off' });
    expect(parseCommand('zgaś telewizor')).toMatchObject({ kind: 'power', types: ['tv'] });
  });

  it('odmiana: „zgaś w łazience na górze”, „wyłącz ganek”', async () => {
    const { voice, send } = setup();
    await voice.handle('zgaś światło w łazience na górze');
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ ieee_address: 'lazienka' }), { state: 'OFF' });
    await voice.handle('wyłącz światło na ganku');
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ ieee_address: 'ganek' }), { state: 'OFF' });
  });

  it('pomieszczenie nadane w panelu: lampki w pokoju Alberta', async () => {
    const { voice, send } = setup();
    await voice.handle('włącz światło w pokoju alberta');
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ ieee_address: 'lampki' }), { state: 'ON' });
  });

  it('numer w nazwie: gniazdko dwa', async () => {
    const { voice, send } = setup();
    await voice.handle('wyłącz gniazdko dwa');
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ ieee_address: 'g2' }), { state: 'OFF' });
  });

  it('telewizor: dwa pasują, wyłącza tylko ten włączony', async () => {
    const { voice, send } = setup();
    await voice.handle('wyłącz telewizor');
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ ieee_address: 'tvs' }), { state: 'OFF' });
  });

  it('piec: głosem tylko boost — bez wyłączania, trybów i przełączania przekaźnika', async () => {
    const { voice, send, update } = setup();
    for (const said of ['wyłącz piec', 'zgaś piec', 'włącz ogrzewanie', 'tryb automatyczny', 'wyłącz ogrzewanie']) {
      const r = await voice.handle(said);
      expect(r.ok, said).toBe(false);
      expect(r.reply, said).toMatch(/tylko przez boost/);
    }
    expect(send).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect((await voice.handle('włącz boost')).ok).toBe(true);
    expect(update).toHaveBeenLastCalledWith('h1', expect.objectContaining({ boostUntil: expect.any(String) }));
    expect((await voice.handle('wyłącz boost')).ok).toBe(true);
    expect(update).toHaveBeenLastCalledWith('h1', expect.objectContaining({ boostUntil: null }));
  });

  it('przekaźnik DIN: głos go nie przełącza i nie myli z innym urządzeniem w pomieszczeniu', async () => {
    const { voice, send } = setup();
    for (const said of ['wyłącz stycznik w kanciapie', 'wyłącz stycznik', 'włącz kanciapa stycznik']) {
      const r = await voice.handle(said);
      expect(r.ok, said).toBe(false);
      expect(r.reply, said).toMatch(/szynie DIN/);
    }
    expect(send).not.toHaveBeenCalled();
    // „wyłącz wszystko w kanciapie” pomija stycznik
    await voice.handle('wyłącz wszystko w kanciapie');
    expect(send.mock.calls.map((c) => c[0].ieee_address)).toEqual(['gk']);
    // nawet lumos / nox go nie ruszają
    send.mockClear();
    await voice.handle('nox');
    expect(send.mock.calls.map((c) => c[0].ieee_address)).not.toContain('din');
  });

  it('nazwa spoza słownika modelu mowy: „kanapie” z mowy to „kanciapie”, wpisane zostaje bez zmian', async () => {
    const { voice, send } = setup();
    const g = await voice.grammar();
    expect(g).toEqual(expect.arrayContaining(['kanciapie', 'kanapie', 'kanciasty']));
    await voice.handle('wyłącz gniazdko w kanapie', { spoken: true });
    expect(send.mock.calls.map((c) => [c[0].ieee_address, c[1]])).toEqual([['gk', { state: 'OFF' }]]);
    send.mockClear();
    expect((await voice.handle('wyłącz gniazdko w kanapie')).ok).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('światło w pomieszczeniu: ustawienie „to światło” przy urządzeniu wygrywa z typem', async () => {
    const extra = [
      // przekaźnik dopuszkowy (bez pomiaru) sterujący gniazdkiem — oznaczony „nie”
      dev('rel', 'Przekaźnik Salon', 'switch', { state: 'ON', room: 'Salon', voice_light: false }),
      // przekaźnik bez oznaczenia, ale z „gniazdko” w nazwie — automatycznie nie światło
      dev('rel2', 'Gniazdko Kanapa', 'switch', { state: 'ON', room: 'Salon' }),
      // lampki w zwykłym gniazdku z pomiarem — oznaczone „tak”
      dev('lamp', 'Stojąca', 'plug', { state: 'ON', room: 'Salon', voice_light: true }),
      // gniazdko z pomiarem bez oznaczenia — nie światło
      dev('gs', 'Gniazdko Salon', 'plug', { state: 'ON', room: 'Salon' }),
    ];
    DEVICES.push(...extra);
    onTestFinished(() => void DEVICES.splice(DEVICES.length - extra.length, extra.length));
    const { voice, send } = setup();
    await voice.handle('zgaś światło w salonie');
    expect(send.mock.calls.map((c) => c[0].ieee_address).sort()).toEqual(['lamp', 'salon', 'sled']);
    send.mockClear();
    // „gniazdka w salonie”: przekaźnik oznaczony „nie” i gniazdko, ale nie lampki oznaczone jako światło
    await voice.handle('wyłącz gniazdka w salonie');
    expect(send.mock.calls.map((c) => c[0].ieee_address).sort()).toEqual(['gs', 'rel']);
  });

  it('gniazdka w liczbie mnogiej: wszystkie pasujące, także te oznaczone jako światło; stycznik pominięty, bez telewizora', async () => {
    const extra = [
      dev('gk2', 'Gniazdko Kanciapa2', 'plug', { state: 'OFF', room: 'Kanciapa', voice_light: true }),
      dev('gk3', 'Gniazdko Kanciapa3', 'plug', { state: 'OFF', room: 'Kanciapa', voice_light: true }),
      dev('tvk', 'Telewizor Kanciapa', 'tv', { state: 'OFF', room: 'Kanciapa', tv_brand: 'lg', tv_apps: [] }),
    ];
    DEVICES.push(...extra);
    onTestFinished(() => void DEVICES.splice(DEVICES.length - extra.length, extra.length));
    const { voice, send } = setup();
    const ids = () => send.mock.calls.map((c) => c[0].ieee_address).sort();

    const r = await voice.handle('włącz gniazdka w kanciapie');
    expect(r.ok).toBe(true);
    expect(ids()).toEqual(['gk', 'gk2', 'gk3']);
    expect(r.reply).toContain('Pomijam Kanciapa Stycznik');
    send.mockClear();

    await voice.handle('wyłącz wszystkie gniazdka w kanciapie');
    expect(ids()).toEqual(['gk', 'gk2', 'gk3']);
    send.mockClear();

    // „gniazdka” bez pomieszczenia: wszystkie gniazdka w domu (oprócz stycznika), bez dopytywania
    const all = await voice.handle('wyłącz gniazdka');
    expect(all.ok).toBe(true);
    expect(ids()).not.toContain('din');
    expect(ids()).not.toContain('tvk');
    expect(ids()).toEqual(expect.arrayContaining(['gk', 'gk2', 'g1', 'g2']));
    send.mockClear();

    // sam stycznik dalej odmawia
    expect((await voice.handle('wyłącz stycznik w kanciapie')).ok).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('aplikacje: tylko z czasownikiem albo sama nazwa; telewizor z listą bez aplikacji jej nie dostaje; YouTube, nie YouTube Kids', async () => {
    const extra = [
      dev('tvk', 'Telewizor Kanciapa', 'tv', {
        state: 'ON', room: 'Kanciapa', tv_brand: 'lg',
        tv_apps: [{ id: 'youtube.leanback.kids.v4', title: 'YouTube Kids' }, { id: 'youtube.leanback.v4', title: 'YouTube' }, { id: 'netflix', title: 'Netflix' }],
      }),
    ];
    DEVICES.push(...extra);
    onTestFinished(() => void DEVICES.splice(DEVICES.length - extra.length, extra.length));
    expect(parseCommand('jadalnią łazienki disney').kind).not.toBe('tv_app');
    expect(parseCommand('hbo obróć kamerę na korytarz').kind).not.toBe('tv_app');
    expect(parseCommand('włącz netflix w salonie').kind).toBe('tv_app');
    expect(parseCommand('netflix na telewizorze').kind).toBe('tv_app');
    const { voice, send } = setup();
    await voice.handle('włącz youtube w kanciapie');
    expect(send.mock.calls.map((c) => c[1])).toEqual([{ tv_app: 'youtube.leanback.v4' }]);
    send.mockClear();
    // Kodi jest tylko na telewizorze w salonie; LG w kanciapie (włączony) ma listę bez Kodi
    await voice.handle('włącz kodi');
    expect(send.mock.calls.map((c) => [c[0].ieee_address, c[1]])).toEqual([['tvs', { tv_app: 'org.xbmc.kodi' }]]);
  });

  it('polecenie mówione wykonuje się tak, jak usłyszane (bez zgadywania odwrotnego)', async () => {
    const { voice, send } = setup();
    // Gniazdko Kanciapa jest włączone — „włącz” nic nie zmienia, ale nie zamienia się w „wyłącz”
    await voice.handle('włącz gniazdko kanciapa', { spoken: true });
    expect(send.mock.calls.map((c) => c[1])).toEqual([{ state: 'ON' }]);
  });

  it('ogrzewanie domu na 21,5 → odmowa (tylko boost); głowica z harmonogramem odmawia', async () => {
    const { voice, update, send } = setup();
    const r = await voice.handle('ustaw ogrzewanie na dwadzieścia jeden i pół');
    expect(r.ok).toBe(false);
    expect(r.reply).toMatch(/tylko przez boost/);
    expect(update).not.toHaveBeenCalled();
    const r2 = await voice.handle('ustaw temperaturę w sypialni na dwadzieścia');
    expect(r2.ok).toBe(false);
    expect(r2.reply).toContain('Ferro');
    expect(send).not.toHaveBeenCalled();
  });

  it('pytania: temperatura, drzwi, piec, ruch', async () => {
    const { voice } = setup();
    expect((await voice.handle('jaka jest temperatura w salonie')).reply).toBe('Salon: 21,4°, wilgotność 45 procent.');
    expect((await voice.handle('jaka jest temperatura w sypialni')).reply).toContain('19,2°');
    expect((await voice.handle('czy drzwi są zamknięte')).reply).toBe('Otwarte: Drzwi Taras.');
    expect((await voice.handle('czy piec grzeje')).reply).toBe('Piec grzeje, w domu 20,4°, zadana 21°.');
    expect((await voice.handle('czy jest ruch na korytarzu')).reply).toContain('jest ruch');
  });

  it('kominek i automatyzacja', async () => {
    const { voice, startFireplace, runAutomation } = setup();
    const r = await voice.handle('włącz kominek na dwie godziny');
    expect(r.ok).toBe(false);
    expect(startFireplace).not.toHaveBeenCalled();
    await voice.handle('uruchom automatyzację dobranoc');
    expect(runAutomation).toHaveBeenCalledWith('a1');
  });

  it('nieznane urządzenie', async () => {
    const { voice, send } = setup();
    const r = await voice.handle('włącz pralkę');
    expect(r.ok).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('pogoda: teraz, jutro, deszcz, dzień tygodnia, weekend', async () => {
    const { voice } = setup();
    expect((await voice.handle('jaka jest pogoda')).reply).toBe('Teraz 4,6°, odczuwalnie 0,5°, pochmurno. Dziś częściowe zachmurzenie, od 1 do 6 stopni, bez opadów.');
    expect((await voice.handle('jaka będzie pogoda jutro')).reply).toBe('Jutro deszcz, od 2 do 7 stopni, opady 4,2 mm, szansa 85 procent.');
    expect((await voice.handle('czy jutro będzie padać')).reply).toBe('Jutro może padać: opady 4,2 mm, szansa 85 procent.');
    expect((await voice.handle('czy w sobotę będzie padać')).reply).toContain('W sobotę');
    expect((await voice.handle('jaka będzie temperatura w piątek')).reply).toBe('Pojutrze od 3 do 8 stopni.');
    expect((await voice.handle('jaka będzie temperatura w poniedziałek')).reply).toBe('W poniedziałek od 6 do 11 stopni.');
    expect((await voice.handle('ile stopni jest na zewnątrz')).reply).toBe('Teraz 4,6°, odczuwalnie 0,5°, pochmurno.');
    expect((await voice.handle('jaka pogoda w weekend')).reply).toMatch(/^W sobotę .* W niedzielę/);
    expect((await voice.handle('czy jutro będzie wiać')).reply).toBe('Jutro wiatr do 21 km/h.');
  });

  it('termostaty: nastawa w pokoju, które grzeją, baterie, okna, przegląd', async () => {
    const { voice, send } = setup();
    expect((await voice.handle('jaka jest nastawa termostatu w sypialni')).reply).toBe('Termostat Sypialnia: 19,5°, nastawa 20°, grzeje, bateria 24 procent.');
    expect((await voice.handle('które głowice grzeją')).reply).toBe('Grzeją: Termostat Sypialnia.');
    expect((await voice.handle('czy kaloryfer w łazience grzeje')).reply).toBe('Termostat łazienka teraz nie grzeje.');
    expect((await voice.handle('jaka bateria w termostatach')).reply).toBe('Słaba bateria: Termostat Sypialnia 24 procent.');
    expect((await voice.handle('czy termostaty wykryły otwarte okno')).reply).toBe('Otwarte okno wykryły: Termostat łazienka.');
    expect((await voice.handle('co pokazują termostaty')).reply).toContain('Termostat łazienka: 24°, nastawa 24°');
    expect(send).not.toHaveBeenCalled();
  });

  it('wentylator to nie wiatr', () => {
    expect(parseCommand('włącz wiatrak')).toMatchObject({ kind: 'power', types: ['fan'] });
  });

  it('kamery PTZ: pozycje, dom, obrót, trasa, śledzenie, „gdzie patrzy”', async () => {
    const { voice, ptz, runAutomation } = setup();
    expect(parseCommand('ustaw kamerę na schody dwa')).toMatchObject({ kind: 'ptz', op: 'goto', target: ['schody'] });
    expect(parseCommand('obróć kamerę trochę w lewo')).toMatchObject({ kind: 'ptz', op: 'nudge', pan: -1, amount: 1 });
    expect(parseCommand('uruchom automatyzację ruch kamera')).toMatchObject({ kind: 'run_automation' });

    expect((await voice.handle('obróć kamerę na kuchnię')).reply).toBe('Sonoff PTZ: obracam na „Kuchnia”.');
    expect(ptz.preset).toHaveBeenLastCalledWith('cam1', 'p3');
    await voice.handle('ustaw kamerę na schody dwa');
    expect(ptz.preset).toHaveBeenLastCalledWith('cam1', 'p2');
    await voice.handle('pokaż salon na kamerze');
    expect(ptz.preset).toHaveBeenLastCalledWith('cam1', 'p4');
    await voice.handle('kamera na salon dwa');
    expect(ptz.preset).toHaveBeenLastCalledWith('cam1', 'p5');
    expect((await voice.handle('obróć kamerę na garaż')).ok).toBe(false);

    await voice.handle('kamera do pozycji domowej');
    expect(ptz.home).toHaveBeenCalledWith('cam1');
    await voice.handle('obróć kamerę bardziej w prawo');
    expect(ptz.nudge).toHaveBeenLastCalledWith('cam1', 1, 0, 10);
    await voice.handle('kamera w dół');
    expect(ptz.nudge).toHaveBeenLastCalledWith('cam1', 0, -1, 5);

    expect((await voice.handle('włącz trasę kamery')).reply).toBe('Sonoff PTZ: uruchamiam trasę „Salonkuchniaschody”.');
    expect(ptz.startTour).toHaveBeenCalledWith('cam1', 't1');
    expect((await voice.handle('zatrzymaj patrol')).reply).toContain('żadna trasa nie działa');
    ptzRunning.value = 't1';
    expect((await voice.handle('zatrzymaj trasę kamery')).reply).toBe('Sonoff PTZ: trasa „Salonkuchniaschody” zatrzymana.');
    expect(ptz.stopTour).toHaveBeenCalledWith('cam1');
    expect((await voice.handle('kamera na kuchnię')).reply).toContain('Trasa stoi przez 2 minuty');
    ptzRunning.value = null;

    await voice.handle('wyłącz śledzenie');
    expect(ptz.setTracking).toHaveBeenLastCalledWith('cam1', false);
    await voice.handle('włącz śledzenie ruchu na kamerze');
    expect(ptz.setTracking).toHaveBeenLastCalledWith('cam1', true);
    expect((await voice.handle('gdzie patrzy kamera')).reply).toBe('Sonoff PTZ patrzy na „Salon”. Śledzenie ruchu włączone.');
    // białe światło kamery
    expect((await voice.handle('włącz światło w kamerze')).reply).toBe('Sonoff PTZ: białe światło włączone — kamera zaświeci, gdy będzie ciemno.');
    expect(ptz.setLight).toHaveBeenLastCalledWith('cam1', true);
    ptz.light.mockResolvedValue(true);
    expect((await voice.handle('zapal lampę kamery')).reply).toBe('Sonoff PTZ: białe światło już włączone.');
    expect(ptz.setLight).toHaveBeenCalledTimes(1);
    expect((await voice.handle('zgaś światło w kamerze')).reply).toBe('Sonoff PTZ: białe światło wyłączone.');
    expect(ptz.setLight).toHaveBeenLastCalledWith('cam1', false);
    ptz.light.mockResolvedValue(null);
    expect((await voice.handle('włącz światło w kamerze')).ok).toBe(false);
    expect(ptz.setLight).toHaveBeenCalledTimes(2);
    expect(runAutomation).not.toHaveBeenCalled();
    expect(await voice.grammar()).toEqual(expect.arrayContaining(['kuchnię', 'schody', 'kamerę']));
  });

  it('lumos maxima / nox: wszystkie światła (bez pieca i gniazdek, które nie są światłem)', async () => {
    const { voice, send } = setup();
    for (const said of ['lumos maxima', 'lu mos maxima', 'lumen maxima']) expect(parseCommand(said)).toMatchObject({ kind: 'lights_all', on: true, magic: true });
    expect(parseCommand('nox')).toMatchObject({ kind: 'lights_all', on: false, magic: true });
    expect(parseCommand('zgaś wszystkie światła w domu')).toMatchObject({ kind: 'lights_all', on: false, magic: false });
    expect(parseCommand('jaka jest noc')).not.toMatchObject({ kind: 'lights_all' });
    const r = await voice.handle('lumos maxima');
    expect(r.reply).toMatch(/^Lumos maxima! Zapalam: /);
    const on = send.mock.calls.map((c) => c[0].ieee_address).sort();
    expect(on).toEqual(['ganek', 'lampki', 'lazienka', 'salon', 'sled']); // Jadalnia już świeci; bez Pieca, Akwarium, Gniazdek
    send.mockClear();
    expect((await voice.handle('nox')).reply).toMatch(/^Nox\. Gaszę: Jadalnia\.$/);
  });

  it('czas: za 20 minut, pół godziny, o siódmej trzydzieści, jutro o 7:30', () => {
    const now = new Date(2026, 11, 17, 10, 0, 0);
    expect(findTime('przypomnij mi za 20 minut o piekarniku', now)).toMatchObject({ at: now.getTime() + 20 * 60_000, label: 'za 20 minut', rest: ['przypomnij', 'mi', 'o', 'piekarniku'] });
    expect(findTime('za pół godziny', now)?.at).toBe(now.getTime() + 1800_000);
    expect(findTime('za dwie godziny i piętnaście minut', now)?.label).toBe('za 2 godziny 15 minut');
    expect(findTime('za minutę', now)?.label).toBe('za minutę');
    expect(new Date(findTime('o siódmej trzydzieści wyłącz', now)!.at)).toEqual(new Date(2026, 11, 18, 7, 30)); // 7:30 już minęła → jutro
    expect(new Date(findTime('włącz kominek o dwudziestej pierwszej', now)!.at)).toEqual(new Date(2026, 11, 17, 21, 0));
    expect(findTime('jutro o 7:30', now)).toMatchObject({ label: 'jutro o 7:30' });
    expect(findTime('podnieś temperaturę o 2 stopnie', now)).toBeNull();
    expect(findTime('włącz kominek na 3 godziny', now)).toBeNull();
    expect(formatDuration(90 * 60)).toBe('półtorej godziny');
  });

  it('przypomnienia, minutnik i polecenie odłożone w czasie', async () => {
    vi.useFakeTimers();
    try {
      const { voice, send, remind, saved } = setup();
      expect((await voice.handle('przypomnij mi za 20 minut o piekarniku')).reply).toBe('Dobrze, przypomnę za 20 minut: o piekarniku.');
      expect((await voice.handle('minutnik na 10 minut')).reply).toBe('Minutnik na 10 minut ustawiony.');
      expect((await voice.handle('wyłącz telewizor w salonie za godzinę')).reply).toBe('Dobrze, za godzinę: wyłącz telewizor w salonie.');
      expect(saved()).toHaveLength(3);
      expect((await voice.handle('jakie mam przypomnienia')).reply).toMatch(/^Zaplanowane: minutnik 10 minut, zostało 10 minut; przypomnienie „o piekarniku” za 20 minut; „wyłącz telewizor w salonie” za godzinę\.$/);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(remind).toHaveBeenLastCalledWith('Minutnik: minęło 10 minut.');
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(remind).toHaveBeenLastCalledWith('Przypominam: o piekarniku.');
      expect(send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(40 * 60_000);
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ ieee_address: 'tvs' }), { state: 'OFF' });
      expect(saved()).toHaveLength(0);
      await voice.handle('minutnik na 5 minut');
      expect((await voice.handle('anuluj minutnik')).reply).toBe('Odwołane: minutnik (1).');
      expect((await voice.handle('przypomnij mi coś')).ok).toBe(false);
      voice.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('falownik: produkcja, zużycie, bateria, sieć, dziś, wczoraj', async () => {
    const { voice } = setup();
    expect(parseCommand('ile produkują panele')).toMatchObject({ kind: 'inverter', aspect: 'pv' });
    expect(parseCommand('ile prądu pobiera dom')).toMatchObject({ kind: 'inverter', aspect: 'load' });
    expect(parseCommand('jaki jest stan baterii')).toMatchObject({ kind: 'inverter', aspect: 'battery' });
    expect(parseCommand('jaka bateria w termostatach')).toMatchObject({ kind: 'query_thermostat' });
    expect(parseCommand('ile pobiera akwarium')).toMatchObject({ kind: 'query_power' });
    expect((await voice.handle('ile produkują panele')).reply).toBe('Panele produkują 2,5 kilowata. Dziś wyprodukowały 12,3 kilowatogodziny.');
    expect((await voice.handle('ile prądu pobiera dom')).reply).toBe('Dom pobiera 650 watów. Do sieci oddajemy 1,8 kilowata.');
    expect((await voice.handle('jaki jest stan magazynu energii')).reply).toBe('Magazyn energii: 64 procent, ładuje się mocą 1,2 kilowata.');
    expect((await voice.handle('ile dziś zużyliśmy prądu')).reply).toBe('Dziś: produkcja 12,3 kilowatogodziny, zużycie 7 kilowatogodzin, z sieci 0,4 kilowatogodziny, do sieci 5,1 kilowatogodziny.');
    expect((await voice.handle('ile wyprodukowały panele wczoraj')).reply).toMatch(/^Wczoraj: produkcja 20 kilowatogodzin/);
  });

  it('zdarzenia z kamer: czy ktoś był, kiedy ostatnio, co się działo', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 17, 12, 0));
    onTestFinished(() => void vi.useRealTimers());
    const { voice } = setup();
    expect(parseCommand('co wykryła kamera w nocy')).toMatchObject({ kind: 'camera_events', period: 'night' });
    expect(parseCommand('gdzie patrzy kamera')).toMatchObject({ kind: 'ptz' });
    expect((await voice.handle('czy ktoś był przed domem')).reply).toBe('Kamery wykryły w ciągu ostatnich 3 godzin: Tele: twarz raz, ostatnio dziś o ' + hm(ago(90)) + '.');
    expect((await voice.handle('czy ktoś był na tarasie')).reply).toMatch(/^Osoby nie wykryto w ciągu ostatnich 3 godzin \(Taras\), ale był ruch\. Taras: ruch 2 razy/);
    expect((await voice.handle('kiedy ostatnio był ruch na tarasie')).reply).toBe(`Taras: ruch dziś o ${hm(ago(10))}.`);
  });

  it('sceny: dobranoc (automatyzacja użytkownika), wychodzę, wróciłem', async () => {
    const { voice, send, runAutomation } = setup();
    const night = await voice.handle('dobranoc');
    expect(runAutomation).toHaveBeenCalledWith('a1');
    expect(night.reply).toBe('Dobranoc. Uruchamiam „Dobranoc”. Uwaga, otwarte: Drzwi Taras. Głowice wykryły otwarte okno: Termostat łazienka.');
    expect(send).not.toHaveBeenCalled();
    const out = await voice.handle('wychodzę');
    expect(out.reply).toBe('Do zobaczenia. Wyłączam: Jadalnia i Telewizor w salonie. Uwaga, otwarte: Drzwi Taras. Głowice wykryły otwarte okno: Termostat łazienka.');
    expect((await voice.handle('wróciłem')).reply).toMatch(/^Witaj w domu\. Od \d+:\d\d kamery nic nie zgłosiły\./);
  });

  it('telewizor: aplikacje, kanał, wejście, pauza, co leci', async () => {
    const { voice, send } = setup();
    expect(parseCommand('włącz youtube')).toMatchObject({ kind: 'tv_app', app: 'youtube' });
    expect((await voice.handle('włącz netflix')).reply).toBe('Telewizor w salonie: uruchamiam Netflix.');
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ ieee_address: 'tvs' }), { tv_app: 'com.netflix.ninja' });
    expect((await voice.handle('otwórz aplikację kodi')).reply).toBe('Telewizor w salonie: uruchamiam Kodi.');
    // LG wyłączony: włącza i po chwili uruchamia aplikację (znany identyfikator LG)
    expect((await voice.handle('włącz youtube na telewizorze lg')).reply).toBe('Włączam Telewizor LG i uruchamiam YouTube.');
    await new Promise((r) => setTimeout(r, 5));
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ ieee_address: 'tvlg' }), { tv_app: 'youtube.leanback.v4' });
    await voice.handle('kanał pięć');
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ ieee_address: 'tvs' }), { tv_channel: '5' });
    await voice.handle('następny kanał');
    expect(send).toHaveBeenLastCalledWith(expect.anything(), { tv_channel_step: 1 });
    await voice.handle('przełącz telewizor na hdmi dwa');
    expect(send).toHaveBeenLastCalledWith(expect.anything(), { tv_input: 'HDMI_2' });
    await voice.handle('pauza');
    expect(send).toHaveBeenLastCalledWith(expect.anything(), { tv_media: 'pause' });
    expect((await voice.handle('co leci na telewizorze')).reply).toBe('Telewizor w salonie: YouTube.');
  });

  it('elektrozawór: otwórz, podlej na czas, zakręć, stan, zużycie; nie jest światłem', async () => {
    const { voice, send } = setup();
    expect(parseCommand('podlej ogród przez 15 minut')).toMatchObject({ kind: 'valve', op: 'open', seconds: 900, target: ['ogrod'] });
    expect(parseCommand('podlej ogród')).toMatchObject({ kind: 'valve', op: 'open', seconds: 600 });
    expect(parseCommand('otwórz zawór')).toMatchObject({ kind: 'valve', op: 'open', seconds: null });
    expect(parseCommand('otwórz zawór za godzinę')).toMatchObject({ kind: 'delayed', inner: 'valve' });
    expect(parseCommand('czy zawór jest otwarty')).toMatchObject({ kind: 'valve', op: 'status' });
    expect((await voice.handle('otwórz zawór na pół godziny')).reply).toBe('Otwieram Zawór Ogród na pół godziny.');
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ ieee_address: 'zaw' }), { state: 'ON', on_time: 1800 });
    expect((await voice.handle('zakręć wodę')).reply).toBe('Zamykam Zawór Ogród.');
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ ieee_address: 'zaw' }), { state: 'OFF' });
    expect((await voice.handle('czy zawór jest otwarty')).reply).toBe('Zawór Ogród: zamknięty.');
    expect((await voice.handle('ile wody dziś poleciało')).reply).toBe('Zawór Ogród: dziś 42 litry, ostatnio 18 litrów.');
    send.mockClear();
    await voice.handle('nox');
    await voice.handle('lumos maxima');
    await voice.handle('wychodzę');
    expect(send.mock.calls.some((c) => c[0].ieee_address === 'zaw')).toBe(false);
  });
});

describe('głos — konto ograniczone do pomieszczeń', () => {
  const ALBERT: AccountAccess = { rooms: ['Pokój Alberta'], sections: [] };

  it('steruje tylko urządzeniami z dostępnych pomieszczeń', async () => {
    const { voice, send } = setup();
    const ok = await voice.handle('włącz lampki', { access: ALBERT });
    expect(ok.ok).toBe(true);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ ieee_address: 'lampki' }), { state: 'ON' });
    send.mockClear();
    const no = await voice.handle('włącz salon', { access: ALBERT });
    expect(no.reply).toMatch(/Nie znalazłem/);
    expect(send).not.toHaveBeenCalled();
    // Pełny dostęp (null) steruje całym domem, w tym salonem.
    await voice.handle('włącz salon');
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ ieee_address: 'salon' }), expect.objectContaining({ state: 'ON' }));
  });

  it('odmawia sekcji i scen spoza dostępu', async () => {
    const { voice, runAutomation } = setup();
    expect((await voice.handle('jaka będzie pogoda jutro', { access: ALBERT })).reply).toMatch(/nie ma dostępu/i);
    expect((await voice.handle('dobranoc', { access: ALBERT })).reply).toMatch(/Scen i automatyzacji/);
    expect(runAutomation).not.toHaveBeenCalled();
    // Pełny dostęp widzi pogodę normalnie.
    expect((await voice.handle('jaka będzie pogoda jutro')).ok).toBe(true);
  });
});

const hm = (ts: number) => `${new Date(ts).getHours()}:${String(new Date(ts).getMinutes()).padStart(2, '0')}`;
