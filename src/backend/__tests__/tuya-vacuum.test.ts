import { describe, expect, it } from 'vitest';
import { commandToDps, effectiveDpMap, normalizeTuyaDps } from '../drivers/tuya-protocol';
import { vacuumCapabilities } from '../drivers/tuya-vacuum';
import { tuyaCategory } from '../drivers/tuya-cloud';
import { vacuumActivity, vacuumFaultText } from '../../app/models/vacuum.models';
import { parseCommand } from '../voice/parse';
import type { TuyaDpSpec } from '../../app/models/telemetry.models';

// Mapa z chmury i odczyt lokalny prawdziwego Kyvol E30 (2026-12-29)
const cloudMap: Record<string, TuyaDpSpec> = {
  '2': { code: 'power_go', type: 'Boolean', values: {} },
  '3': { code: 'mode', type: 'Enum', values: { range: ['standby', 'random', 'smart', 'wall_follow', 'mop', 'spiral', 'chargego', 'zone'] } },
  '5': { code: 'status', type: 'Enum', values: { range: ['standby', 'smart_clean', 'goto_charge', 'charging', 'charge_done', 'paused'] } },
  '6': { code: 'electricity_left', type: 'Integer', values: { unit: '%', min: 0, max: 100, scale: 0 } },
  '7': { code: 'edge_brush', type: 'Integer', values: { scale: 0 } },
  '8': { code: 'roll_brush', type: 'Integer', values: { scale: 0 } },
  '9': { code: 'filter', type: 'Integer', values: { scale: 0 } },
  '12': { code: 'reset_filter', type: 'Boolean', values: {} },
  '13': { code: 'seek', type: 'Boolean', values: {} },
  '14': { code: 'suction', type: 'Enum', values: { range: ['strong', 'normal', 'quiet', 'gentle', 'closed'] } },
  '17': { code: 'clean_time', type: 'Integer', values: { scale: 0 } },
};
const local = { '1': true, '2': false, '3': 'standby', '4': 'stop', '5': 'Standby', '6': 90, '7': 33, '8': 67, '9': 0, '13': false, '14': '3', '17': 0, '18': 0 };

describe('Tuya — robot odkurzający', () => {
  const map = effectiveDpMap({ category: 'vacuum', tuya_dp_map: cloudMap });

  it('kategoria „sd” z chmury to odkurzacz', () => {
    expect(tuyaCategory('sd')).toBe('vacuum');
  });

  it('odczyt E30: stan, bateria, części i siła ssania podana numerem', () => {
    const s = normalizeTuyaDps(local, map);
    expect(s).toMatchObject({
      state: 'OFF', vacuum_status: 'standby', battery: 90, vacuum_edge_brush: 33, vacuum_roll_brush: 67,
      vacuum_filter: 0, vacuum_suction: 'gentle', vacuum_fault: 0, vacuum_time: 0,
    });
    expect(s['fan_mode']).toBeUndefined();
    expect(normalizeTuyaDps({ '14': 'normal' }, map)['vacuum_suction']).toBe('normal');
  });

  it('polecenia kafelka i ON/OFF z automatyzacji', () => {
    expect(commandToDps({ vacuum_action: 'start' }, map)).toEqual({ '2': true });
    expect(commandToDps({ vacuum_action: 'pause' }, map)).toEqual({ '2': false });
    expect(commandToDps({ vacuum_action: 'dock' }, map)).toEqual({ '3': 'chargego' });
    expect(commandToDps({ vacuum_action: 'locate' }, map)).toEqual({ '13': true });
    expect(commandToDps({ vacuum_reset: 'filter' }, map)).toEqual({ '12': true });
    expect(commandToDps({ vacuum_reset: 'edge_brush' }, map)).toEqual({}); // robot bez tego kodu
    expect(commandToDps({ vacuum_reset: 'nieznane' }, map)).toEqual({});
    expect(commandToDps({ state: 'ON' }, map)).toEqual({ '2': true });
    expect(commandToDps({ state: 'OFF' }, map)).toEqual({ '3': 'chargego' });
    expect(commandToDps({ vacuum_mode: 'wall_follow' }, map)).toEqual({ '3': 'wall_follow' });
    expect(commandToDps({ vacuum_mode: 'nieznany' }, map)).toEqual({});
  });

  it('siłę ssania wysyła w tej postaci, w jakiej robot ją podaje', () => {
    expect(commandToDps({ vacuum_suction: 'strong' }, map, { dp_14: '3' })).toEqual({ '14': '0' });
    expect(commandToDps({ vacuum_suction: 'strong' }, map, { dp_14: 'gentle' })).toEqual({ '14': 'strong' });
  });

  it('bez mapy z chmury używa układu standardowego', () => {
    const std = effectiveDpMap({ category: 'vacuum', tuya_dp_map: null });
    expect(normalizeTuyaDps(local, std)).toMatchObject({ battery: 90, vacuum_suction: 'gentle' });
    expect(vacuumCapabilities(std)).toEqual({ modes: ['smart', 'wall_follow', 'spiral'], suction: ['strong', 'normal', 'quiet', 'gentle'], locate: true, reset: ['edge_brush', 'roll_brush', 'filter'] });
  });

  it('nazwy stanów różnych modeli i błędy', () => {
    const a = (vacuum_status: string, state = 'OFF') => vacuumActivity({ vacuum_status, state });
    expect(a('smart_clean', 'ON')).toBe('cleaning');
    expect(a('goto_charge', 'ON')).toBe('returning');
    expect(a('charging_base')).toBe('charging');
    expect(a('charge_done')).toBe('charged');
    expect(a('paused')).toBe('paused');
    expect(a('standby')).toBe('idle');
    expect(a('standby', 'ON')).toBe('cleaning');
    expect(vacuumFaultText(0)).toBe('');
    expect(vacuumFaultText(17)).toBe('szczotka boczna, pojemnik na kurz');
  });

  it('głos rozumie „odkurzacz”', () => {
    expect(parseCommand('włącz odkurzacz')).toMatchObject({ kind: 'power', on: true, types: ['vacuum'] });
  });
});
