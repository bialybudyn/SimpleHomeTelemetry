import { describe, expect, it } from 'vitest';
import { featuresOutdated, firmwareFinishing, firmwareResult, firmwareVersion, firmwareVisible, readFirmware } from './firmware';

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

  it('głowica bez potwierdzenia: wgrane to nie „przerwana”, a sukces wychodzi przy następnym zgłoszeniu', () => {
    const last = fw('updating', 5124, { progress: 98.96, remaining: 21 });
    expect(firmwareFinishing(last)).toBe(true);
    expect(firmwareFinishing(fw('updating', 5124, { progress: 50, remaining: 800 }))).toBe(false);
    expect(firmwareResult(last, fw('scheduled', 5124))).toBeNull();
    expect(firmwareResult(fw('updating', 5124, { progress: 50, remaining: 800 }), fw('scheduled', 5124))?.ok).toBe(false);
    expect(firmwareResult(fw('scheduled', 5124), fw('idle', 5129), 'SONOFF')).toEqual({ ok: true, text: 'Zaktualizowano do wersji 1.4.9.' });
    expect(firmwareResult(fw('scheduled', 5124), fw('available', 5124))).toBeNull();
  });

  it('stare niepowodzenie znika, gdy urządzenie ma najnowszą wersję', () => {
    const firmware_result = { ok: false, text: 'Aktualizacja przerwana', at: new Date().toISOString() };
    const raw = (state: string, installed: number) => ({ update: { state, installed_version: installed, latest_version: 5129 } });
    expect(firmwareVisible({ raw_state: raw('idle', 5129), firmware_result })).toBe(false);
    expect(firmwareVisible({ raw_state: raw('idle', 5124), firmware_result })).toBe(true);
  });

  it('nowe funkcje do odczytania: wersja w urządzeniu nowsza niż znana Zigbee2MQTT', () => {
    const d = (state: string, build: string | null, model = 'SNZB-01P') => ({ vendor: 'SONOFF', model, software_build: build, raw_state: { update: { state, installed_version: 8706, latest_version: 8706 } } });
    expect(featuresOutdated(d('idle', '2.2.0'))).toBe(true);
    expect(featuresOutdated(d('idle', '2.2.2'))).toBe(false);
    expect(featuresOutdated(d('updating', '2.2.0'))).toBe(false);
    expect(featuresOutdated(d('idle', null))).toBe(false);
    expect(featuresOutdated(d('idle', '2.2.0', 'TRVZB'))).toBe(false); // głowicom nic to nie zmienia
  });
});
