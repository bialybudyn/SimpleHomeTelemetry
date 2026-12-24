import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBackend, type Backend } from '../context';

/**
 * Alarmy czujników ruchu/otwarcia (niezależne od uzbrojenia) z harmonogramem:
 * poza oknem czuwania są wyciszone, w oknie i bez harmonogramu — działają.
 * Alarmy bezpieczeństwa (sabotaż, woda, dym) celowo NIE podlegają harmonogramowi.
 */
describe('Harmonogram alarmu czujnika (ruch/otwarcie)', () => {
  let b: Backend;

  afterEach(() => {
    b?.stop();
    b?.db.close();
    vi.useRealTimers();
  });

  /** Lokalne południe w poniedziałek — niezależne od strefy czasowej testu. */
  function atNoon(): void {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0));
    b = createBackend(':memory:');
  }

  it('ruch: bez harmonogramu alarmuje, poza oknem nie, w oknie tak', () => {
    atNoon();
    const alarm = vi.spyOn(b.notifier, 'alarm').mockImplementation(() => {});

    // Bez harmonogramu → alarm o każdej porze
    b.registry.upsert('0xm1', { friendly_name: 'Ruch salon', motion_alarm_enabled: true }, { silent: true });
    b.registry.applyState('0xm1', { occupancy: true });
    expect(alarm).toHaveBeenCalledWith(expect.objectContaining({ ieee_address: '0xm1' }), 'motion_detected', expect.any(String));

    // Harmonogram 20:00–23:00, teraz południe → poza oknem, bez alarmu
    b.registry.upsert('0xm2', { friendly_name: 'Ruch sień', motion_alarm_enabled: true, alarm_schedule: { kind: 'hours', from: '20:00', to: '23:00' } }, { silent: true });
    b.registry.applyState('0xm2', { occupancy: true });
    expect(alarm).not.toHaveBeenCalledWith(expect.objectContaining({ ieee_address: '0xm2' }), 'motion_detected', expect.any(String));

    // Harmonogram 08:00–18:00, teraz południe → w oknie, alarm
    b.registry.upsert('0xm3', { friendly_name: 'Ruch kuchnia', motion_alarm_enabled: true, alarm_schedule: { kind: 'hours', from: '08:00', to: '18:00' } }, { silent: true });
    b.registry.applyState('0xm3', { occupancy: true });
    expect(alarm).toHaveBeenCalledWith(expect.objectContaining({ ieee_address: '0xm3' }), 'motion_detected', expect.any(String));
  });

  it('otwarcie: harmonogram tak samo bramkuje contact_opened', () => {
    atNoon();
    const alarm = vi.spyOn(b.notifier, 'alarm').mockImplementation(() => {});

    b.registry.upsert('0xc1', { friendly_name: 'Drzwi tarasu', contact_alarm_enabled: true, alarm_schedule: { kind: 'hours', from: '08:00', to: '18:00' } }, { silent: true });
    b.registry.applyState('0xc1', { contact: false });
    expect(alarm).toHaveBeenCalledWith(expect.objectContaining({ ieee_address: '0xc1' }), 'contact_opened', expect.any(String));

    b.registry.upsert('0xc2', { friendly_name: 'Okno sypialni', contact_alarm_enabled: true, alarm_schedule: { kind: 'hours', from: '20:00', to: '23:00' } }, { silent: true });
    b.registry.applyState('0xc2', { contact: false });
    expect(alarm).not.toHaveBeenCalledWith(expect.objectContaining({ ieee_address: '0xc2' }), 'contact_opened', expect.any(String));
  });

  it('alarmy bezpieczeństwa (sabotaż) działają mimo harmonogramu poza oknem', () => {
    atNoon();
    const alarm = vi.spyOn(b.notifier, 'alarm').mockImplementation(() => {});

    b.registry.upsert('0xt', { friendly_name: 'Czujnik bramki', contact_alarm_enabled: true, alarm_schedule: { kind: 'hours', from: '20:00', to: '23:00' } }, { silent: true });
    b.registry.applyState('0xt', { contact: false, tamper: true });

    // Otwarcie poza oknem — wyciszone; sabotaż — zawsze, niezależnie od harmonogramu
    expect(alarm).not.toHaveBeenCalledWith(expect.anything(), 'contact_opened', expect.anything());
    expect(alarm).toHaveBeenCalledWith(expect.objectContaining({ ieee_address: '0xt' }), 'tamper', expect.any(String));
  });

  it('toPublic dodaje alarm_state dla harmonogramu, a bez harmonogramu null', () => {
    atNoon();
    b.registry.upsert('0xp1', { friendly_name: 'Z harmonogramem', motion_alarm_enabled: true, alarm_schedule: { kind: 'hours', from: '08:00', to: '18:00' } }, { silent: true });
    b.registry.upsert('0xp2', { friendly_name: 'Bez harmonogramu', motion_alarm_enabled: true }, { silent: true });

    expect(b.registry.toPublic(b.registry.get('0xp1')!).alarm_state).toMatchObject({ active: true });
    expect(b.registry.toPublic(b.registry.get('0xp2')!).alarm_state).toBeNull();
  });
});
