import { describe, expect, it } from 'vitest';
import { comfortLevel, impulseSeconds, readInching } from './zigbee-settings.defs';

describe('ustawienia Zigbee: tryb impulsowy i komfort', () => {
  it('impuls tylko gdy przekaźnik sam wyłącza się po załączeniu', () => {
    expect(impulseSeconds({})).toBeNull();
    expect(impulseSeconds({ inching_control_set: { inching_control: 'ENABLE', inching_time: 1.5, inching_mode: 'OFF' } })).toBe(1.5);
    // ON = załącz po czasie od wyłączenia: zwykłe przełączanie, nie impuls
    expect(impulseSeconds({ inching_control_set: { inching_control: 'ENABLE', inching_time: 2, inching_mode: 'ON' } })).toBeNull();
    expect(impulseSeconds({ inching_control_set: { inching_control: 'DISABLE', inching_time: 2, inching_mode: 'OFF' } })).toBeNull();
  });

  it('uzupełnia brakujące pola trybu impulsowego', () => {
    expect(readInching({ inching_control_set: { inching_control: 'ENABLE' } })).toEqual({ inching_control: 'ENABLE', inching_time: 1, inching_mode: 'OFF' });
  });

  it('ocenia komfort jak ikony na wyświetlaczu', () => {
    expect(comfortLevel(9.9, 10, 14)).toBe('low');
    expect(comfortLevel(12, 10, 14)).toBe('ok');
    expect(comfortLevel(14.1, 10, 14)).toBe('high');
    expect(comfortLevel(null, 10, 14)).toBeNull();
    expect(comfortLevel(12, undefined, 14)).toBeNull();
  });
});
