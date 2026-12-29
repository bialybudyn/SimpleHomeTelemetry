import { describe, expect, it } from 'vitest';
import { firmwareResult, firmwareVersion, readFirmware } from './firmware';

const fw = (state: string, installed: number, extra = {}) => readFirmware({ update: { state, installed_version: installed, latest_version: 4353, ...extra } });

describe('aktualizacja oprogramowania Zigbee', () => {
  it('odczytuje stan z pola update', () => {
    expect(fw('updating', 4100, { progress: 12.5, remaining: 600 })).toMatchObject({ state: 'updating', progress: 12.5, remaining: 600 });
    expect(readFirmware({})).toBeNull();
    expect(readFirmware({ update: { state: 'cos' } })).toBeNull();
  });

  it('pokazuje wersję SONOFF tak jak producent, a innych marek bez zgadywania', () => {
    expect(firmwareVersion(4353, 'SONOFF')).toBe('1.1.1');
    expect(firmwareVersion(4110, 'SONOFF')).toBe('1.0.14');
    expect(firmwareVersion(4353, 'IKEA')).toBe('4353');
    expect(firmwareVersion(null)).toBe('?');
  });

  it('udana tylko wtedy, gdy zmienił się numer wersji', () => {
    expect(firmwareResult(fw('updating', 4100), fw('idle', 4353), 'SONOFF')).toEqual({ ok: true, text: 'Zaktualizowano do wersji 1.1.1.' });
    expect(firmwareResult(fw('updating', 4100), fw('idle', 4100))?.ok).toBe(false);
    expect(firmwareResult(fw('updating', 4100), fw('available', 4100))?.ok).toBe(false);
    expect(firmwareResult(fw('updating', 4100), fw('updating', 4100))).toBeNull();
    expect(firmwareResult(fw('available', 4100), fw('idle', 4353))).toBeNull();
  });
});
