import { describe, expect, it } from 'vitest';
import { deviceMatches, normalizeSearch } from './device-search';
import type { Device } from '../models/telemetry.models';

const dev = (p: Partial<Device>): Device => ({ ieee_address: '0x1', friendly_name: 'X', model: 'M', ...p }) as Device;

describe('szukajka urządzeń na Pulpicie', () => {
  it('bez polskich znaków i wielkości liter', () => {
    expect(normalizeSearch('Łazienka ŻÓŁTA')).toBe('lazienka zolta');
    expect(deviceMatches(dev({ friendly_name: 'Termometr Łazienka' }), 'lazienka')).toBe(true);
  });
  it('po typie po polsku, modelu i IP; wszystkie słowa muszą pasować', () => {
    const plug = dev({ friendly_name: 'Pralka', category: 'plug', model: 'S60ZBTPF', protocol: 'wifi', ip_address: '10.0.0.51' });
    expect(deviceMatches(plug, 'gniazdko')).toBe(true);
    expect(deviceMatches(plug, 's60zb')).toBe(true);
    expect(deviceMatches(plug, '10.0.0.51')).toBe(true);
    expect(deviceMatches(plug, 'pralka wifi')).toBe(true);
    expect(deviceMatches(plug, 'pralka zigbee')).toBe(false);
    expect(deviceMatches(dev({ friendly_name: 'Czujnik Ruchu Góra', category: 'occupancy' }), 'ruch gora')).toBe(true);
    expect(deviceMatches(plug, '  ')).toBe(true);
  });
});
