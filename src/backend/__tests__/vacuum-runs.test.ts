import { describe, expect, it } from 'vitest';
import { Db } from '../db';
import { VacuumRuns } from '../vacuum-runs';
import type { Device } from '../../app/models/telemetry.models';

const MIN = 60_000;
const T0 = Date.parse('2026-12-29T10:00:00Z');

function setup() {
  const db = new Db(':memory:');
  let t = T0;
  const runs = new VacuumRuns(db, () => t);
  const dev = { ieee_address: 'tuya_v', category: 'vacuum', state: 'OFF', vacuum_status: 'charging_base', battery: 99, vacuum_time: 0 } as unknown as Device;
  const at = (min: number, patch: Partial<Device>, payload: unknown = {}, target = runs) => {
    t = T0 + min * MIN;
    Object.assign(dev, patch);
    target.onMessage(dev, payload);
  };
  return { db, runs, dev, at, setTime: (min: number) => (t = T0 + min * MIN), now: () => t };
}

describe('Dziennik sprzątań robota', () => {
  it('zapisuje sprzątanie od startu do powrotu do bazy', () => {
    const { runs, at } = setup();
    at(0, {});
    expect(runs.list('tuya_v')).toHaveLength(0);
    at(1, { state: 'ON', vacuum_status: 'smart_clean', vacuum_time: 55, vacuum_area: 29 }); // licznik jeszcze z poprzedniego razu
    expect(runs.list('tuya_v')[0]).toMatchObject({ ended: null, result: null, area: null });
    at(31, { vacuum_time: 30, battery: 70 });
    at(41, { vacuum_time: 40, battery: 62, vacuum_area: 31.4 }, { '16': 314 });
    at(41, { state: 'OFF', vacuum_status: 'goto_charge' });
    at(44, { vacuum_status: 'charging_base', battery: 61 });
    const list = runs.list('tuya_v');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ minutes: 40, area: 31.4, batteryUsed: 37, result: 'done', started: '2026-12-29T10:01:00.000Z', ended: '2026-12-29T10:41:00.000Z' });
  });

  it('pauza nie dzieli sprzątania, a porzucony robot zamyka je jako przerwane', () => {
    const { runs, at, setTime } = setup();
    at(0, { state: 'ON', vacuum_status: 'smart_clean' });
    at(5, { state: 'OFF', vacuum_status: 'paused' });
    at(8, { state: 'ON', vacuum_status: 'smart_clean' });
    at(20, { state: 'OFF', vacuum_status: 'standby', vacuum_fault: 4 });
    setTime(60);
    (runs as unknown as { tick(): void }).tick();
    const list = runs.list('tuya_v');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ result: 'fault', fault: 4, minutes: 20, ended: '2026-12-29T10:20:00.000Z' });
  });

  it('restart panelu w trakcie kontynuuje to samo sprzątanie i nagranie surowych danych', () => {
    const { db, runs, at, now } = setup();
    at(0, { state: 'ON', vacuum_status: 'smart_clean' }, { '5': 'smart_clean' });
    runs.stop();
    const again = new VacuumRuns(db, now);
    at(10, { state: 'OFF', vacuum_status: 'charging_base' }, { '102': 'abc' }, again);
    expect(again.list('tuya_v')).toHaveLength(1);
    const raw = db.sql.prepare('SELECT raw FROM vacuum_runs').get() as { raw: string };
    expect(JSON.parse(raw.raw)).toEqual([[0, { '5': 'smart_clean' }], [600, { '102': 'abc' }]]);
  });
});
