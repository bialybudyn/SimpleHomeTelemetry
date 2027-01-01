import { describe, expect, it } from 'vitest';
import { batteryAdvice, batteryNeedsAttention } from './battery';

const robot = (vacuum_status: string, battery: number) => ({ category: 'vacuum' as const, vacuum_status, battery, state: 'OFF' as const });

describe('słaba bateria', () => {
  it('czujnik: od progu w dół, bez odczytu nie ostrzega', () => {
    expect(batteryNeedsAttention({ category: 'contact', battery: 15 }, 15)).toBe(true);
    expect(batteryNeedsAttention({ category: 'contact', battery: 16 }, 15)).toBe(false);
    expect(batteryNeedsAttention({ category: 'contact', battery: null }, 15)).toBe(false);
  });

  it('odkurzacz: tylko gdy stoi poza bazą', () => {
    expect(batteryNeedsAttention(robot('standby', 5), 15)).toBe(true);
    expect(batteryNeedsAttention(robot('charging_base', 5), 15)).toBe(false);
    expect(batteryNeedsAttention(robot('goto_charge', 5), 15)).toBe(false);
    expect(batteryNeedsAttention(robot('standby', 80), 15)).toBe(false);
  });

  it('podpowiada właściwą czynność', () => {
    expect(batteryAdvice({ category: 'vacuum' })).toBe('odstaw do bazy');
    expect(batteryAdvice({ category: 'contact' })).toBe('wymień baterię');
  });
});
