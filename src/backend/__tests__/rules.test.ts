import { describe, expect, it } from 'vitest';
import { compareOp, evalConditionGroup, scheduleMatches, timeBetween, localHHMM, type EvalContext } from '../rules/engine';
import { sunTimes } from '../rules/sun';
import type { AutomationConditionGroup } from '../../app/models/automation.models';

describe('rules/engine compareOp', () => {
  it('porównuje liczby', () => {
    expect(compareOp(18, '<', 20)).toBe(true);
    expect(compareOp(20, '<', 20)).toBe(false);
    expect(compareOp(21, '>=', 21)).toBe(true);
    expect(compareOp('500', '>', 300)).toBe(true); // string liczbowy
  });
  it('porównuje równość stanu i booleanów', () => {
    expect(compareOp('ON', '==', 'ON')).toBe(true);
    expect(compareOp('OFF', '!=', 'ON')).toBe(true);
    expect(compareOp(true, '==', 'true')).toBe(true);
    expect(compareOp(false, '==', 'ON')).toBe(false);
  });
  it('null/undefined nigdy nie spełnia', () => {
    expect(compareOp(undefined, '>', 0)).toBe(false);
    expect(compareOp(null, '==', 0)).toBe(false);
  });
  it('changed nie ma sensu jako porównanie', () => {
    expect(compareOp(5, 'changed', 5)).toBe(false);
  });
});

const ctx = (attrs: Record<string, unknown>, inv: Record<string, number> = {}, now = new Date('2026-06-01T12:00:00')): EvalContext => ({
  deviceAttr: (_id, a) => attrs[a],
  inverterMetric: (m) => (m in inv ? inv[m] : null),
  now,
});

describe('rules/engine evalConditionGroup (AND/OR)', () => {
  it('pusta grupa = spełniona', () => {
    expect(evalConditionGroup({ logic: 'AND', items: [] }, ctx({}))).toBe(true);
    expect(evalConditionGroup(undefined, ctx({}))).toBe(true);
  });
  it('AND wymaga wszystkich', () => {
    const g: AutomationConditionGroup = {
      logic: 'AND',
      items: [
        { kind: 'device_state', deviceId: 'd', attribute: 'last_temperature', op: '<', value: 20 },
        { kind: 'inverter', metric: 'pv_power', op: '>', value: 1000 },
      ],
    };
    expect(evalConditionGroup(g, ctx({ last_temperature: 18 }, { pv_power: 1500 }))).toBe(true);
    expect(evalConditionGroup(g, ctx({ last_temperature: 22 }, { pv_power: 1500 }))).toBe(false);
  });
  it('OR wymaga choć jednego', () => {
    const g: AutomationConditionGroup = {
      logic: 'OR',
      items: [
        { kind: 'device_state', deviceId: 'd', attribute: 'contact', op: '==', value: false },
        { kind: 'time_between', from: '22:00', to: '06:00' },
      ],
    };
    expect(evalConditionGroup(g, ctx({ contact: true }, {}, new Date('2026-06-01T23:30:00')))).toBe(true); // noc
    expect(evalConditionGroup(g, ctx({ contact: false }, {}, new Date('2026-06-01T12:00:00')))).toBe(true); // otwarte
    expect(evalConditionGroup(g, ctx({ contact: true }, {}, new Date('2026-06-01T12:00:00')))).toBe(false);
  });
});

describe('rules/engine time', () => {
  it('okno czasu przez północ', () => {
    expect(timeBetween('22:00', '06:00', new Date('2026-06-01T23:30'))).toBe(true);
    expect(timeBetween('22:00', '06:00', new Date('2026-06-01T05:00'))).toBe(true);
    expect(timeBetween('22:00', '06:00', new Date('2026-06-01T12:00'))).toBe(false);
    expect(timeBetween('08:00', '16:00', new Date('2026-06-01T12:00'))).toBe(true);
  });
  it('harmonogram dopasowuje minutę i dzień', () => {
    const mon = new Date('2026-06-01T07:30:00'); // poniedziałek = 1
    expect(scheduleMatches({ kind: 'schedule', time: localHHMM(mon), days: [] }, mon)).toBe(true);
    expect(scheduleMatches({ kind: 'schedule', time: localHHMM(mon), days: [1] }, mon)).toBe(true);
    expect(scheduleMatches({ kind: 'schedule', time: localHHMM(mon), days: [2, 3] }, mon)).toBe(false);
    expect(scheduleMatches({ kind: 'schedule', time: '09:99', days: [] }, mon)).toBe(false);
  });
});

describe('rules/sun', () => {
  it('liczy wschód przed zachodem dla Warszawy w czerwcu', () => {
    const { sunrise, sunset } = sunTimes(new Date('2026-06-21T12:00:00Z'), 52.23, 21.01);
    expect(sunrise).not.toBeNull();
    expect(sunset).not.toBeNull();
    expect(sunrise!.getTime()).toBeLessThan(sunset!.getTime());
    // dzień ma sens: różnica rzędu kilkunastu godzin w przesileniu letnim
    const hours = (sunset!.getTime() - sunrise!.getTime()) / 3_600_000;
    expect(hours).toBeGreaterThan(14);
    expect(hours).toBeLessThan(18);
  });
});
