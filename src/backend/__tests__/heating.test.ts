import { afterEach, describe, expect, it } from 'vitest';
import { createBackend, type Backend } from '../context';
import { HeatingService } from '../heating/service';
import { decide, nextScheduleChange, sanitizeController, scheduleTargetAt, splitOnTimeByDay, thermostat, trvWindowOpenAt, updateHeatRate } from '../heating/logic';
import { fullTrvWindow, newHeatingController, type HeatingController } from '../../app/models/heating.models';

const at = (iso: string) => new Date(iso);
const ctrl = (p: Partial<HeatingController> = {}): HeatingController => ({ ...newHeatingController(), id: 'h1', boilerId: 'b', sensorIds: ['s'], ...p });

describe('piec: logika', () => {
  it('harmonogram: bieżąca temperatura, także sprzed północy, i najbliższa zmiana', () => {
    const c = ctrl();
    // środa 2026-12-09
    expect(scheduleTargetAt(c.schedule, at('2026-12-09T06:00:00'))).toBe(21);
    expect(scheduleTargetAt(c.schedule, at('2026-12-09T09:00:00'))).toBe(18);
    expect(scheduleTargetAt(c.schedule, at('2026-12-09T23:00:00'))).toBe(17);
    // pusty dzień → ostatni punkt z poprzedniego dnia
    const s = c.schedule.map((d) => d.map((x) => ({ ...x })));
    s[3] = [];
    expect(scheduleTargetAt(s, at('2026-12-09T12:00:00'))).toBe(17);
    const next = nextScheduleChange(c.schedule, at('2026-12-09T04:00:00'))!;
    expect(next.temp).toBe(21);
    expect(next.at.getHours()).toBe(5);
    expect(next.at.getMinutes()).toBe(30);
  });

  it('termostat z histerezą', () => {
    expect(thermostat(20.8, 21, 0.3, false)).toBe(false);
    expect(thermostat(20.7, 21, 0.3, false)).toBe(true);
    expect(thermostat(20.9, 21, 0.3, true)).toBe(true);
    expect(thermostat(21, 21, 0.3, true)).toBe(false);
  });

  const base = { now: at('2026-12-09T12:00:00'), relayOn: false, outdoorTemp: null, windowOpen: false, trvDemand: false, heatRate: 1 };

  it('tryby, okno, lato, ochrona przed zamarzaniem i awaria czujników', () => {
    const manual = ctrl({ mode: 'manual', manualTemp: 21 });
    expect(decide({ ...base, controller: manual, temp: 20 }).demand).toBe(true);
    expect(decide({ ...base, controller: manual, temp: 20, windowOpen: true })).toMatchObject({ demand: false, target: null });
    expect(decide({ ...base, controller: manual, temp: 20, outdoorTemp: 18 })).toMatchObject({ demand: false, summer: true });
    // boost omija tryb letni
    const boost = ctrl({ mode: 'manual', manualTemp: 21, boostUntil: at('2026-12-09T13:00:00').toISOString() });
    expect(decide({ ...base, controller: boost, temp: 21.5, outdoorTemp: 18 })).toMatchObject({ demand: true, target: 22 });
    // wyłączony, ale zimno → ochrona przed zamarzaniem
    expect(decide({ ...base, controller: ctrl({ mode: 'off' }), temp: 6 })).toMatchObject({ demand: true, target: 7 });
    expect(decide({ ...base, controller: ctrl({ mode: 'off' }), temp: 10 }).demand).toBe(false);
    // urlop
    const vac = ctrl({ mode: 'vacation', vacationUntil: at('2026-12-20T00:00:00').toISOString(), vacationTemp: 12 });
    expect(decide({ ...base, controller: vac, temp: 15 })).toMatchObject({ demand: false, target: 12 });
    // brak czujników
    expect(decide({ ...base, controller: manual, temp: null })).toMatchObject({ demand: false, sensorFailure: true });
    const duty = ctrl({ mode: 'manual', failsafe: 'duty', failsafeDutyPercent: 30 });
    expect(decide({ ...base, controller: duty, temp: null, now: at('2026-12-09T12:10:00') }).demand).toBe(true);
    expect(decide({ ...base, controller: duty, temp: null, now: at('2026-12-09T12:30:00') }).demand).toBe(false);
  });

  it('głowice TRV jako źródło zapotrzebowania', () => {
    const both = ctrl({ mode: 'manual', manualTemp: 21, demandSource: 'both', trvIds: ['t'] });
    expect(decide({ ...base, controller: both, temp: 22, trvDemand: true }).demand).toBe(true);
    const trv = ctrl({ mode: 'manual', manualTemp: 21, demandSource: 'trv', trvIds: ['t'], sensorIds: [] });
    expect(decide({ ...base, controller: trv, temp: null, trvDemand: true })).toMatchObject({ demand: true, sensorFailure: false });
    expect(decide({ ...base, controller: trv, temp: null, trvDemand: true, windowOpen: true }).demand).toBe(false);
  });

  it('okno godzin głowic + flaga trvOnly (fałszywe alarmy awarii)', () => {
    // środa 2026-12-09 12:00 → getDay()=3, godzina 12
    const now = base.now;
    const closed = fullTrvWindow();
    closed[3][12] = false;
    expect(trvWindowOpenAt(fullTrvWindow(), now)).toBe(true);
    expect(trvWindowOpenAt(closed, now)).toBe(false);
    expect(trvWindowOpenAt(undefined, now)).toBe(true);

    const both = ctrl({ mode: 'manual', manualTemp: 21, demandSource: 'both', trvIds: ['t'] });
    // głowica woła, czujnik zaspokojony (22 > 21): piec rusza tylko z głowicy → trvOnly
    expect(decide({ ...base, controller: both, temp: 22, trvDemand: true })).toMatchObject({ demand: true, trvOnly: true });

    // okno zamknięte o tej godzinie: wołanie głowicy ignorowane, piec stoi
    const windowed = ctrl({ ...both, trvWindowEnabled: true, trvWindow: closed });
    expect(decide({ ...base, controller: windowed, temp: 22, trvDemand: true }).demand).toBe(false);
    // ale średnia/harmonogram działa niezależnie od okna: 20 < 21 → grzej (nie trvOnly)
    expect(decide({ ...base, controller: windowed, temp: 20, trvDemand: true })).toMatchObject({ demand: true, trvOnly: false });

    // okno otwarte o tej godzinie: wołanie głowicy honorowane
    const open = ctrl({ ...both, trvWindowEnabled: true, trvWindow: fullTrvWindow() });
    expect(decide({ ...base, controller: open, temp: 22, trvDemand: true })).toMatchObject({ demand: true, trvOnly: true });
  });

  it('walidacja okna godzin głowic', () => {
    const def = newHeatingController();
    const d = sanitizeController(ctrl({ demandSource: 'both', trvIds: ['t'] }), def);
    expect(d.ok).toBe(true);
    if (d.ok) {
      expect(d.value.trvWindowEnabled).toBe(false);
      expect(d.value.trvWindow.length).toBe(7);
      expect(d.value.trvWindow.every((row) => row.length === 24)).toBe(true);
    }
    // niepełne dane z UI → brakujące komórki dozwolone (true), jawne false zachowane
    const partial = ctrl({ demandSource: 'both', trvIds: ['t'], trvWindowEnabled: true, trvWindow: [[false]] as unknown as boolean[][] });
    const p = sanitizeController(partial, def);
    expect(p.ok).toBe(true);
    if (p.ok) {
      expect(p.value.trvWindowEnabled).toBe(true);
      expect(p.value.trvWindow[0][0]).toBe(false);
      expect(p.value.trvWindow[0][1]).toBe(true);
      expect(p.value.trvWindow[1][0]).toBe(true);
    }
  });

  it('średnia z czujników: minimum w pojedynczym pomieszczeniu', () => {
    const rooms = [
      { name: 'Salon', temp: 20.5 },
      { name: 'Sypialnia', temp: 16 },
      { name: 'Kuchnia', temp: 20.5 },
    ];
    const c = ctrl({ mode: 'manual', manualTemp: 19, sensorIds: ['a', 'b', 'c'], roomMinTemp: 18 });
    // średnia 19°C = cel, ale sypialnia 16°C < 18°C → grzej
    const d = decide({ ...base, controller: c, temp: 19, rooms });
    expect(d.demand).toBe(true);
    expect(d.reason).toContain('Sypialnia');
    // bez progu — średnia wystarcza
    expect(decide({ ...base, controller: ctrl({ ...c, roomMinTemp: null }), temp: 19, rooms }).demand).toBe(false);
    // tryb „najzimniejsze pomieszczenie” ignoruje próg (sam z siebie pilnuje minimum)
    expect(decide({ ...base, controller: ctrl({ ...c, aggregate: 'min' }), temp: 19, rooms }).demand).toBe(false);
    // histereza: grzeje, aż pokój dojdzie do 18°C, a rusza dopiero przy 18 − 0,3
    const warmer = [{ name: 'A', temp: 21 }, { name: 'B', temp: 17.8 }];
    expect(decide({ ...base, controller: c, temp: 19.4, rooms: warmer, relayOn: false }).demand).toBe(false);
    expect(decide({ ...base, controller: c, temp: 19.4, rooms: warmer, relayOn: true }).demand).toBe(true);
    // minimum nie przekracza celu: noc 16°C, pokój 16,5°C → nie grzej
    const night = ctrl({ ...c, manualTemp: 16 });
    expect(decide({ ...base, controller: night, temp: 18, rooms: [{ name: 'A', temp: 19.5 }, { name: 'B', temp: 16.5 }] }).demand).toBe(false);
    // tryb letni / okno: bez grzania
    expect(decide({ ...base, controller: c, temp: 19, rooms, windowOpen: true }).demand).toBe(false);
    expect(sanitizeController({ ...c, roomMinTemp: 40 }, newHeatingController())).toMatchObject({ ok: true, value: { roomMinTemp: 30 } });
    expect(sanitizeController({ ...c, roomMinTemp: null }, newHeatingController())).toMatchObject({ ok: true, value: { roomMinTemp: null } });
  });

  it('wcześniejszy start wg tempa nagrzewania', () => {
    const c = ctrl({ optimumStart: true });
    // 05:00, za 30 min komfort 21°C, jest 20°C, tempo 1°C/h → potrzeba 60 min → już grzej
    const d = decide({ ...base, controller: c, temp: 20, now: at('2026-12-09T05:00:00') });
    expect(d).toMatchObject({ preheat: true, target: 21, demand: true });
    // szybkie nagrzewanie (4°C/h) → 15 min wystarczy, jeszcze nie
    expect(decide({ ...base, controller: c, temp: 20, heatRate: 4, now: at('2026-12-09T05:00:00') }).preheat).toBe(false);
    expect(updateHeatRate(1, 1, 0.5)).toBe(1.3);
    expect(updateHeatRate(1, 0.05, 1)).toBe(1);
  });

  it('czas pracy dzień po dniu', () => {
    const d0 = at('2026-12-08T00:00:00').getTime();
    const d1 = at('2026-12-09T00:00:00').getTime();
    const H = 3600_000;
    const rows = [
      { ts: d0 + 10 * H, value: 1 },
      { ts: d0 + 11 * H, value: 0 },
      { ts: d1 - H, value: 1 }, // przez północ
      { ts: d1 + H, value: 0 },
    ];
    const out = splitOnTimeByDay(rows, false, [d0, d1], d1 + 12 * H);
    expect(out[0]).toMatchObject({ onMs: 2 * H, starts: 2 });
    expect(out[1]).toMatchObject({ onMs: H, starts: 0 });
  });

  it('walidacja konfiguracji', () => {
    const def = newHeatingController();
    expect(sanitizeController({ name: 'Piec', boilerId: '' }, def).ok).toBe(false);
    expect(sanitizeController({ name: 'Piec', boilerId: 'b', sensorIds: [] }, def).ok).toBe(false);
    const v = sanitizeController({ name: 'Piec', boilerId: 'b', sensorIds: ['s'], hysteresis: 9, schedule: def.schedule }, def);
    expect(v.ok && v.value.hysteresis).toBe(2);
  });
});

const relay = {
  ieee_address: '0xb', type: 'Router', friendly_name: 'Piec',
  definition: { model: 'MINI-ZBD', vendor: 'SONOFF', exposes: [{ type: 'switch', features: [{ type: 'binary', property: 'state', access: 7 }] }] },
};
const sensor = (ieee: string, name: string) => ({
  ieee_address: ieee, type: 'EndDevice', friendly_name: name,
  definition: { model: 'SNZB-02DR2', vendor: 'SONOFF', exposes: [{ type: 'numeric', property: 'temperature', access: 5 }] },
});

describe('piec: serwis', () => {
  let b: Backend;
  afterEach(() => {
    b?.stop();
    b?.db.close();
  });

  const setup = () => {
    b = createBackend(':memory:', { fetchOutdoor: async () => 5 });
    const msg = (topic: string, payload: unknown) => b.z2m.handleMessage(`zigbee2mqtt/${topic}`, Buffer.from(JSON.stringify(payload)));
    msg('bridge/devices', [relay, sensor('0xs1', 'Salon'), sensor('0xs2', 'Sypialnia')]);
    const sent: Record<string, unknown>[] = [];
    b.z2m.sendCommand = async (_dev, cmd) => {
      sent.push(cmd);
      return { success: true, message: 'ok' };
    };
    let now = new Date();
    const svc = new HeatingService(b.db, b.registry, b.notifier, b.events, async () => 5, () => now);
    const c = svc.create({ ...newHeatingController(), id: 'h1', boilerId: '0xb', sensorIds: ['0xs1', '0xs2'], mode: 'manual', manualTemp: 21, minOnSec: 300, minOffSec: 300 });
    return { msg, sent, svc, c, advance: (ms: number) => (now = new Date(now.getTime() + ms)) };
  };

  it('załącza piec z sygnałem „żyję”, trzyma minimalny czas pracy i wyłącza po nagrzaniu', async () => {
    const { msg, sent, svc, c, advance } = setup();
    msg('Piec', { state: 'OFF' });
    msg('Salon', { temperature: 19.5 });
    msg('Sypialnia', { temperature: 20.1 });
    let st = await svc.evaluate(c);
    expect(st.currentTemp).toBe(19.8);
    expect(st.demand).toBe(true);
    expect(sent.at(-1)).toEqual({ state: 'ON', on_time: 900 });

    msg('Piec', { state: 'ON' });
    msg('Salon', { temperature: 21.5 });
    msg('Sypialnia', { temperature: 21.5 });
    advance(60_000);
    st = await svc.evaluate(c);
    expect(st.demand).toBe(false);
    expect(st.waitingSec).toBeGreaterThan(0); // minimalny czas pracy
    expect(sent.at(-1)).toEqual({ state: 'ON', on_time: 900 });

    advance(5 * 60_000);
    st = await svc.evaluate(c);
    expect(sent.at(-1)).toEqual({ state: 'OFF' });
  });

  it('minimum w pomieszczeniu: piec rusza mimo średniej i raportuje to raz na epizod', async () => {
    const { msg, sent, svc, c, advance } = setup();
    await svc.update(c.id, { manualTemp: 20, roomMinTemp: 18 });
    msg('Piec', { state: 'OFF' });
    msg('Salon', { temperature: 24 });
    msg('Sypialnia', { temperature: 16 });
    let st = await svc.evaluate(c);
    expect(st.currentTemp).toBe(20);
    expect(st.demand).toBe(true);
    expect(st.reason).toContain('Sypialnia');
    expect(sent.at(-1)).toMatchObject({ state: 'ON' });
    await svc.evaluate(c);
    const report = () => b.notifier.list().filter((n) => n.message.includes('pojedynczy czujnik'));
    expect(report()).toHaveLength(1);
    expect(report()[0].message).toContain('Sypialnia ma 16°C, poniżej minimum 18°C, choć średnia to 20°C');

    // pokój się nagrzał → koniec epizodu; kolejny spadek raportuje się znowu
    msg('Piec', { state: 'ON' });
    msg('Sypialnia', { temperature: 18.2 });
    advance(10 * 60_000);
    st = await svc.evaluate(c);
    expect(st.demand).toBe(false);
    msg('Piec', { state: 'OFF' });
    msg('Sypialnia', { temperature: 17.5 });
    advance(10 * 60_000);
    await svc.evaluate(c);
    expect(report()).toHaveLength(2);
  });

  it('martwe czujniki: wyłącza piec i wysyła powiadomienie raz', async () => {
    const { msg, sent, svc, c, advance } = setup();
    msg('Piec', { state: 'ON' });
    msg('Salon', { temperature: 18 });
    msg('Sypialnia', { temperature: 18 });
    await svc.evaluate(c);
    advance(60 * 60_000);
    const st = await svc.evaluate(c);
    expect(st.sensorFailure).toBe(true);
    expect(sent.at(-1)).toEqual({ state: 'OFF' });
    await svc.evaluate(c);
    const alerts = b.notifier.list().filter((n) => n.message.includes('Brak odczytu z czujników'));
    expect(alerts).toHaveLength(1);
  });

  it('przekaźnik bez obsługi on_time: po 2 min przejście na zwykłe ON i powiadomienie', async () => {
    const { msg, sent, svc, c, advance } = setup();
    msg('Piec', { state: 'OFF' });
    msg('Salon', { temperature: 18 });
    msg('Sypialnia', { temperature: 18 });
    await svc.evaluate(c);
    expect(sent.at(-1)).toEqual({ state: 'ON', on_time: 900 });
    advance(3 * 60_000);
    msg('Salon', { temperature: 18 });
    msg('Sypialnia', { temperature: 18 });
    await svc.evaluate(c);
    expect(sent.at(-1)).toEqual({ state: 'ON' });
    expect(b.notifier.list().some((n) => n.message.includes('on_time'))).toBe(true);
    // Zapamiętane na stałe: opcja wyłączona w zapisanych ustawieniach (przetrwa restart i zmiany trybu)
    expect(svc.list().find((x) => x.id === c.id)?.heartbeat).toBe(false);
    await svc.update(c.id, { mode: 'manual', manualTemp: 22 });
    advance(3 * 60_000);
    msg('Salon', { temperature: 18 });
    await svc.evaluate(svc.list().find((x) => x.id === c.id)!);
    expect(sent.at(-1)).toEqual({ state: 'ON' });
    expect(b.notifier.list().filter((n) => n.message.includes('on_time'))).toHaveLength(1);
  });

  it('wyłączenie regulatora wyłącza załączony piec', async () => {
    const { msg, sent, svc, c } = setup();
    msg('Piec', { state: 'ON' });
    await svc.update(c.id, { enabled: false });
    expect(sent.at(-1)).toEqual({ state: 'OFF' });
  });
});

describe('piec: tryb Kominek', () => {
  let b: Backend;
  afterEach(() => {
    b?.stop();
    b?.db.close();
  });

  const trv = (ieee: string, name: string) => ({
    ieee_address: ieee, type: 'EndDevice', friendly_name: name,
    definition: { model: 'TRVZB', vendor: 'SONOFF', exposes: [{ type: 'climate', features: [
      { type: 'numeric', property: 'occupied_heating_setpoint', access: 7 },
      { type: 'enum', property: 'system_mode', access: 7, values: ['off', 'heat'] },
      { type: 'numeric', property: 'local_temperature', access: 5 },
    ] }] },
  });

  it('wszystkie głowice na temperaturę kominka, piec stoi, po czasie powrót nastaw', async () => {
    b = createBackend(':memory:', { fetchOutdoor: async () => 5 });
    const msg = (topic: string, payload: unknown) => b.z2m.handleMessage(`zigbee2mqtt/${topic}`, Buffer.from(JSON.stringify(payload)));
    msg('bridge/devices', [relay, sensor('0xs1', 'Salon'), trv('0xt1', 'Termostat Salon'), trv('0xt2', 'Termostat Sypialnia')]);
    const sent: string[] = [];
    b.z2m.sendCommand = async (dev, cmd) => {
      sent.push(`${dev.friendly_name} ${JSON.stringify(cmd)}`);
      return { success: true, message: 'ok' };
    };
    const t0 = Date.now();
    let now = new Date(t0);
    const svc = new HeatingService(b.db, b.registry, b.notifier, b.events, async () => 5, () => now);
    const c = svc.create({ ...newHeatingController(), id: 'h1', boilerId: '0xb', sensorIds: ['0xs1'], mode: 'manual', manualTemp: 21, minOnSec: 0, minOffSec: 0, heartbeat: false, sensorTimeoutMin: 600 });
    const until = new Date(t0 + 2 * 3600_000);
    const hhmm = until.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
    msg('Piec', { state: 'OFF' });
    msg('Salon', { temperature: 19 });
    msg('Termostat Salon', { occupied_heating_setpoint: 19, system_mode: 'heat' });
    msg('Termostat Sypialnia', { occupied_heating_setpoint: 17, system_mode: 'off' });

    await expect(svc.startFireplace({ temp: 40, minutes: 60 })).rejects.toThrow('od 5 do 30');
    sent.length = 0;
    const f = await svc.startFireplace({ temp: 23.5, minutes: 120 });
    expect(f.until).toBe(until.toISOString());
    expect(sent).toEqual([
      'Termostat Salon {"current_heating_setpoint":23.5}',
      'Termostat Sypialnia {"current_heating_setpoint":23.5,"system_mode":"heat"}',
    ]);
    // Zimno w salonie, ale kominek grzeje — piec nie rusza
    const st = await svc.evaluate(c);
    expect(st.demand).toBe(false);
    expect(st.reason).toContain(`kominek do ${hhmm}`);
    expect(sent.some((s) => s.startsWith('Piec') && s.includes('"ON"'))).toBe(false);

    // Przedłużenie nie gubi nastaw sprzed kominka
    msg('Termostat Salon', { occupied_heating_setpoint: 23.5, system_mode: 'heat' });
    msg('Termostat Sypialnia', { occupied_heating_setpoint: 23.5, system_mode: 'heat' });
    await svc.startFireplace({ temp: 23.5, minutes: 180 });
    expect(svc.fireplace().devices.map((d) => [d.previousSetpoint, d.previousMode])).toEqual([[19, 'heat'], [17, 'off']]);

    // Koniec czasu: powrót nastaw i trybu, piec znów grzeje wg regulatora
    sent.length = 0;
    now = new Date(t0 + 3 * 3600_000 + 60_000);
    await svc.evaluateAll();
    expect(svc.fireplace().active).toBe(false);
    expect(sent).toContain('Termostat Salon {"current_heating_setpoint":19}');
    expect(sent).toContain('Termostat Sypialnia {"current_heating_setpoint":17,"system_mode":"off"}');
    expect(sent).toContain('Piec {"state":"ON"}');
    expect(b.notifier.list().some((n) => n.message.includes('Tryb kominka zakończony'))).toBe(true);
  });
});
