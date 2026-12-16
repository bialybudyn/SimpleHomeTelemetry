import { describe, expect, it, vi } from 'vitest';
import { buildGrammar, inflections, parseCommand, wordMatch, wordsToNumbers, tokens } from '../voice/parse';
import { VoiceService, type VoiceDeps } from '../voice/service';
import type { Device } from '../../app/models/telemetry.models';
import { newHeatingController } from '../../app/models/heating.models';

const dev = (id: string, name: string, category: Device['category'], extra: Record<string, unknown> = {}): Device =>
  ({ ieee_address: id, friendly_name: name, model: '', category, last_seen: null, battery: null, linkquality: null, ...extra }) as Device;

const DEVICES: Device[] = [
  dev('salon', 'Salon', 'switch', { state: 'OFF' }),
  dev('jadalnia', 'Jadalnia', 'switch', { state: 'ON' }),
  dev('lazienka', 'Łazienka Góra', 'switch', { state: 'OFF' }),
  dev('ganek', 'Ganek', 'switch', { state: 'OFF' }),
  dev('piec', 'Piec', 'switch', { state: 'OFF' }),
  dev('g1', 'Gniazdko1', 'plug', { state: 'OFF', power: 3 }),
  dev('g2', 'Gniazdko2', 'plug', { state: 'ON', power: 120 }),
  dev('akw', 'Akwarium', 'plug', { state: 'ON', power: 15 }),
  dev('lampki', 'Lampki Albert', 'plug', { state: 'OFF', room: 'Pokój Alberta' }),
  dev('tvs', 'Telewizor w salonie', 'tv', { state: 'ON', room: 'Salon' }),
  dev('tvlg', 'Telewizor LG', 'tv', { state: 'OFF', room: 'Sypialnia' }),
  dev('cs', 'Czujnik C Salon', 'sensor', { temperature: 21.4, humidity: 45, room: 'Salon' }),
  dev('csyp', 'Czujnik C Sypialnia', 'sensor', { temperature: 19.2, humidity: 50 }),
  dev('tsyp', 'Termostat Sypialnia', 'climate', { current_heating_setpoint: 20, local_temperature: 19.5, battery: 24, system_mode: 'heat', raw_state: { running_state: 'heat', open_window: 'OFF' } }),
  dev('tlaz', 'Termostat łazienka', 'climate', { current_heating_setpoint: 24, local_temperature: 24, battery: 100, system_mode: 'heat', raw_state: { running_state: 'idle', open_window: 'ON' } }),
  dev('dw', 'Drzwi Wejściowe', 'contact', { contact: true }),
  dev('dt', 'Drzwi Taras', 'contact', { contact: false }),
  dev('rk', 'Czujnik Ruchu Korytarz', 'occupancy', { occupancy: true }),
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
    automations: () => [{ id: 'a1', name: 'Dobranoc' } as never, { id: 'a2', name: 'Ruch kamera' } as never],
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
  };
  deps.ptz = ptz;
  return { voice: new VoiceService(deps), send, update, startFireplace, runAutomation, ptz };
}
const ptzRunning: { value: string | null } = { value: null };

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

describe('VoiceService', () => {
  it('światło w salonie → przekaźnik Salon (nie telewizor ani czujnik)', async () => {
    const { voice, send } = setup();
    const r = await voice.handle('włącz światło w salonie');
    expect(r.ok).toBe(true);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ ieee_address: 'salon' }), { state: 'ON' });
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

  it('przekaźnik pieca nie jest przełączany jak światło', async () => {
    const { voice, send, update } = setup();
    await voice.handle('wyłącz piec');
    expect(send).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith('h1', expect.objectContaining({ mode: 'off' }));
  });

  it('ogrzewanie na 21,5 → tryb ręczny; głowica z harmonogramem odmawia', async () => {
    const { voice, update, send } = setup();
    const r = await voice.handle('ustaw ogrzewanie na dwadzieścia jeden i pół');
    expect(r.ok).toBe(true);
    expect(update).toHaveBeenCalledWith('h1', expect.objectContaining({ mode: 'manual', manualTemp: 21.5 }));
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
    await voice.handle('włącz kominek na dwie godziny');
    expect(startFireplace).toHaveBeenCalledWith({ temp: 22, minutes: 120 });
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
    expect(runAutomation).not.toHaveBeenCalled();
    expect(await voice.grammar()).toEqual(expect.arrayContaining(['kuchnię', 'schody', 'kamerę']));
  });
});
