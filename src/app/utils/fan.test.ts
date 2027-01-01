import { describe, expect, it } from 'vitest';
import { fanFields, fanFieldValue, withFanField, withoutFanFields } from './fan';
import { commandToDps, effectiveDpMap, fanCapabilities } from '../../backend/drivers/tuya-protocol';
import type { Device } from '../models/telemetry.models';

const map = effectiveDpMap({ tuya_dp_map: null, tuya_product_name: '019HUFM-(Heating/Cooling) Air Purifying Fan-UV' });
const mars = { category: 'fan', fan_caps: fanCapabilities(map) } as Pick<Device, 'category' | 'fan_caps'>;

describe('ustawienia wentylatora w automatyzacji', () => {
  it('pokazuje tylko to, co wentylator ma', () => {
    const fields = fanFields(mars);
    expect(fields.map((f) => f.attr)).toEqual(['fan_speed', 'fan_mode', 'fan_heat', 'fan_target_temp', 'fan_uv', 'fan_oscillation']);
    expect(fields[0].options).toHaveLength(9);
    expect(fields[1].options.map((o) => o.label)).toEqual(['normalny', 'naturalny', 'sen', 'mocny']);
    expect(fanFields({ category: 'plug' } as Device)).toEqual([]);
    expect(fanFields({ category: 'fan', fan_caps: null } as Device)).toEqual([]);
    expect(fanFields(undefined)).toEqual([]);
  });

  it('każda opcja do wyboru daje polecenie, które urządzenie rozumie', () => {
    for (const f of fanFields(mars)) for (const o of f.options) expect(Object.keys(commandToDps({ [f.attr]: o.value }, map)), `${f.attr}=${o.value}`).toHaveLength(1);
    expect(commandToDps({ state: 'ON', fan_speed: 6, fan_mode: 'sleep', fan_heat: true, fan_target_temp: 23, fan_uv: false }, map)).toEqual({ '1': true, '2': '6', '3': 'sleep', '103': true, '9': 23, '107': false });
  });

  it('ustawia i czyści pola, a starą nastawę głowicy zamienia na temperaturę wentylatora', () => {
    expect(withFanField({ state: 'ON' }, 'fan_uv', false)).toEqual({ state: 'ON', fan_uv: false });
    expect(withFanField({ state: 'ON', fan_uv: false }, 'fan_uv', undefined)).toEqual({ state: 'ON' });
    expect(fanFieldValue({ current_heating_setpoint: 21 }, 'fan_target_temp')).toBe(21);
    expect(withFanField({ current_heating_setpoint: 21 }, 'fan_target_temp', 22)).toEqual({ fan_target_temp: 22 });
  });

  it('po zmianie urządzenia nie zostają ustawienia wentylatora', () => {
    expect(withoutFanFields({ state: 'OFF', fan_speed: 3 })).toEqual({ state: 'OFF' });
    expect(withoutFanFields({ fan_speed: 3 })).toEqual({ state: 'ON' });
    expect(withoutFanFields({ current_heating_setpoint: 21 })).toEqual({ current_heating_setpoint: 21 });
  });
});
