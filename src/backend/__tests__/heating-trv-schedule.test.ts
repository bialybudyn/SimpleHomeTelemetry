import { describe, expect, it } from 'vitest';
import { decide, sanitizeController, trvTarget } from '../heating/logic';
import { newHeatingController, type HeatingController, type HeatingSchedulePoint } from '../../app/models/heating.models';

const week = (pts: HeatingSchedulePoint[]): HeatingSchedulePoint[][] => Array.from({ length: 7 }, () => pts.map((p) => ({ ...p })));
const house = week([{ time: '00:00', temp: 18 }, { time: '06:00', temp: 21 }, { time: '22:00', temp: 18 }]);
const bath = week([{ time: '00:00', temp: 18 }, { time: '05:30', temp: 24 }, { time: '09:00', temp: 20 }, { time: '22:00', temp: 18 }]);

const ctrl = (over: Partial<HeatingController> = {}): HeatingController => ({
  ...newHeatingController(),
  id: 'c',
  boilerId: 'b',
  sensorIds: ['s'],
  trvIds: ['bath', 'bed'],
  demandSource: 'both',
  syncTrvSetpoints: true,
  optimumStart: false,
  mode: 'auto',
  schedule: house,
  trvSchedules: { bath },
  ...over,
});
const at = (h: number, m = 0) => new Date(2026, 11, 14, h, m);
const run = (c: HeatingController, now: Date, extra: { windowOpen?: boolean; outdoor?: number; local?: number } = {}) => {
  const d = decide({ controller: c, now, temp: 20, relayOn: false, outdoorTemp: extra.outdoor ?? null, windowOpen: !!extra.windowOpen, trvDemand: false, heatRate: 1 });
  return (id: string) => trvTarget(c, id, d, { now, windowOpen: !!extra.windowOpen, localTemp: extra.local ?? null, heatRate: 1 });
};

describe('Ogrzewanie: własny harmonogram głowicy', () => {
  it('łazienka rano 24°C, reszta jak dom', () => {
    const t = run(ctrl(), at(7));
    expect(t('bath')).toMatchObject({ target: 24, own: true });
    expect(t('bed')).toMatchObject({ target: 21, own: false });
  });

  it('może być chłodniej niż dom, ale nie poniżej ochrony przed zamarzaniem', () => {
    const c = ctrl({ trvSchedules: { bed: week([{ time: '00:00', temp: 5 }]) }, frostTemp: 7 });
    expect(run(c, at(12))('bed')).toMatchObject({ target: 7, own: true });
  });

  it('boost dodaje się do własnego harmonogramu', () => {
    const c = ctrl({ boostUntil: new Date(at(8).getTime()).toISOString(), boostDelta: 1 });
    expect(run(c, at(7))('bath').target).toBe(25);
  });

  it('okno, tryb letni, wyłączenie i urlop wygrywają z własnym harmonogramem', () => {
    expect(run(ctrl(), at(7), { windowOpen: true })('bath')).toMatchObject({ target: null, own: false });
    expect(run(ctrl({ summerCutoff: 16 }), at(7), { outdoor: 20 })('bath')).toMatchObject({ target: null, own: false });
    expect(run(ctrl({ mode: 'off' }), at(7))('bath').own).toBe(false);
    expect(run(ctrl({ vacationUntil: at(23).toISOString(), vacationTemp: 15 }), at(7))('bath')).toMatchObject({ target: 15, own: false });
  });

  it('wcześniejszy start według własnego harmonogramu i temperatury głowicy', () => {
    const c = ctrl({ optimumStart: true, maxPreheatMin: 180 });
    // 5:00, w łazience 20°C, tempo 1°C/h → na 24°C o 5:30 trzeba ruszyć wcześniej
    expect(run(c, at(5), { local: 20 })('bath')).toMatchObject({ target: 24, preheat: true });
    expect(run(c, at(2), { local: 20 })('bath')).toMatchObject({ target: 18, preheat: false });
  });

  it('zapis: tylko głowice tego pieca, pusty harmonogram = powrót do wspólnego', () => {
    const base = ctrl();
    const v = sanitizeController({ ...base, trvSchedules: { bath, obca: bath, bed: week([]) } }, base);
    expect(v.ok).toBe(true);
    if (v.ok) expect(Object.keys(v.value.trvSchedules ?? {})).toEqual(['bath']);
  });
});
