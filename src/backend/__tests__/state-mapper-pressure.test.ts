import { describe, expect, it } from 'vitest';
import { applyFlatFields, numericSamples } from '../state-mapper';
import type { Device } from '../../app/models/telemetry.models';

/** AirGuard TH Pressure (Sonoff SNZB-02M): ciśnienie z Zigbee2MQTT trafia do last_pressure. */
describe('mapowanie ciśnienia (AirGuard TH Pressure)', () => {
  it('pressure → last_pressure, obok temperatury i wilgotności', () => {
    const dev = { last_temperature: null, last_humidity: null, last_pressure: null } as unknown as Device;
    applyFlatFields(dev, { temperature: 21.9, humidity: 50.3, pressure: 996.1 });
    expect(dev.last_temperature).toBe(21.9);
    expect(dev.last_humidity).toBe(50.3);
    expect(dev.last_pressure).toBe(996.1);
  });

  it('ciśnienie trafia też do próbek liczbowych (historia)', () => {
    const samples = numericSamples({ temperature: 21.9, pressure: 996.1 });
    expect(samples['pressure']).toBe(996.1);
  });
});
