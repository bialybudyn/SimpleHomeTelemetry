import { describe, expect, it } from 'vitest';
import { buildDeviceGuides } from '../help/device-guide';
import { deviceDewPoint, dewPoint, pointDewPoint } from './dew-point';

describe('punkt rosy', () => {
  it('liczy z temperatury i wilgotności', () => {
    expect(dewPoint(21.7, 49.9)).toBe(10.8); // tyle samo zgłosił SNZB-02M przy tym odczycie
    expect(dewPoint(20, 100)).toBe(20);
    expect(dewPoint(0, 50)).toBeCloseTo(-9.2, 1);
  });

  it('bez temperatury, wilgotności albo z błędnym odczytem nie zgaduje', () => {
    expect(dewPoint(21, null)).toBeNull();
    expect(dewPoint(undefined, 50)).toBeNull();
    expect(dewPoint(21, 0)).toBeNull();
    expect(dewPoint(21, 101)).toBeNull();
  });

  it('własny odczyt czujnika ma pierwszeństwo przed wyliczeniem', () => {
    expect(deviceDewPoint({ last_temperature: 21.7, last_humidity: 49.9, raw_state: { dew_point: 10.5 } })).toBe(10.5);
    expect(deviceDewPoint({ last_temperature: 21.7, last_humidity: 49.9, raw_state: {} })).toBe(10.8);
    expect(pointDewPoint({ temperature: 21.7, humidity: 49.9 })).toBe(10.8);
  });

  it('instrukcja wymienia go przy czujniku z wilgotnością, a przy samym termometrze nie', () => {
    const num = (property: string) => ({ type: 'numeric', name: property, property, access: 1 });
    const guide = (model: string, props: string[]) =>
      buildDeviceGuides([{ friendly_name: model, model, category: 'sensor', driver: 'zigbee2mqtt', exposes: props.map(num), raw_state: {} }])[0].reads.map((r) => r.label);
    expect(guide('SNZB-02', ['temperature', 'humidity'])).toContain('Punkt rosy');
    expect(guide('SNZB-02LD', ['temperature'])).not.toContain('Punkt rosy');
  });
});
