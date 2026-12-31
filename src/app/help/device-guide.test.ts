import { describe, expect, it } from 'vitest';
import { buildDeviceGuides, guideKey } from './device-guide';
import type { Device } from '../models/telemetry.models';

const dev = (p: Partial<Device>) => ({ friendly_name: 'X', driver: 'zigbee2mqtt', category: 'sensor', ...p }) as Device;
const e = (property: string, access: number, extra = {}) => ({ type: 'numeric', property, access, ...extra });

describe('baza wiedzy o urządzeniach', () => {
  it('jedna pozycja na model, z podziałem na odczyty i ustawienia oraz zakresem z urządzenia', () => {
    const exposes = [e('temperature', 1), e('temperature_calibration', 7, { value_min: -50, value_max: 50, unit: '°C' })];
    const g = buildDeviceGuides([dev({ friendly_name: 'Taras', model: 'SNZB-02LD', exposes }), dev({ friendly_name: 'Garaż', model: 'SNZB-02LD', exposes })]);
    expect(g).toHaveLength(1);
    expect(g[0].devices).toEqual(['Garaż', 'Taras']);
    expect(g[0].key).toBe(guideKey(dev({ model: 'SNZB-02LD' })));
    expect(g[0].reads.map((r) => r.label)).toEqual(['Temperatura']);
    expect(g[0].settings).toMatchObject([{ label: 'Korekta temperatury', range: 'od −50 do 50 °C' }]);
  });

  it('rozróżnia napięcie baterii i sieci', () => {
    const g = buildDeviceGuides([
      dev({ model: 'SNZB-03', category: 'occupancy', exposes: [e('voltage', 5, { unit: 'mV' })] }),
      dev({ model: 'BASIC-ZB1GSP', category: 'plug', exposes: [e('voltage', 5, { unit: 'V' })] }),
    ]);
    expect(g.find((x) => x.model === 'SNZB-03')!.reads[0].label).toBe('Napięcie baterii');
    expect(g.find((x) => x.model === 'BASIC-ZB1GSP')!.reads[0].label).toBe('Napięcie w sieci');
  });

  it('nieznane pole trafia do „bez opisu”, a harmonogram głowicy jest jedną pozycją', () => {
    const [g] = buildDeviceGuides([dev({ model: 'TRVZB', category: 'climate', exposes: [e('weekly_schedule_monday', 3), e('weekly_schedule_sunday', 3), e('cos_nowego', 7)] })]);
    expect(g.settings.map((s) => s.label)).toEqual(['Harmonogram tygodniowy']);
    expect(g.missing).toEqual([{ label: 'Nowe pola bez opisu', text: 'cos_nowego' }]);
  });

  it('urządzenia Wi-Fi: z zgłoszonego stanu, bez surowych DP i bez funkcji, których nie mają', () => {
    const [fan] = buildDeviceGuides([dev({ driver: 'tuya', category: 'fan', model: 'Fan', raw_state: { state: 'ON', dp_1: true, fan_speed: 3, fan_uv: false }, fan_caps: { features: ['fan_beep'] } as never })]);
    expect(fan.settings.map((s) => s.label)).toEqual(['Włączanie i wyłączanie', 'Bieg nawiewu']);
    expect(fan.missing).toEqual([]);
    const [plug] = buildDeviceGuides([dev({ driver: 'sonoff', category: 'plug', model: 'S60TPF', raw_state: { power: 5, network_indicator: true } })]);
    expect(plug.settings).toEqual([]);
  });
});
