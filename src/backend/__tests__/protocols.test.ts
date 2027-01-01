import { describe, expect, it } from 'vitest';
import { applyFlatFields, buildGetPayload, categoryFromExposes, numericSamples, resolveTopic } from '../state-mapper';
import { buildSonoffRequests, decryptParams, encryptParams, normalizeSonoffParams, paramsFromTxt } from '../drivers/sonoff-protocol';
import { commandToDps, DEFAULT_PLUG_DP_MAP, dpMapFromCloud, dpMapFromSpecification, effectiveDpMap, fanCapabilities, normalizeTuyaDps } from '../drivers/tuya-protocol';
import type { Device, Z2mExpose } from '../../app/models/telemetry.models';

const plugExposes: Z2mExpose[] = [
  { type: 'switch', features: [{ type: 'binary', property: 'state', access: 7 }] },
  { type: 'numeric', property: 'power', access: 5 },
  { type: 'numeric', property: 'linkquality', access: 1 },
];

describe('state-mapper', () => {
  it('dopasowuje nazwy z ukośnikiem (najdłuższe dopasowanie)', () => {
    const names = ['salon', 'salon/termometr'];
    expect(resolveTopic('salon/termometr', names)).toEqual({ name: 'salon/termometr', rest: '' });
    expect(resolveTopic('salon/termometr/availability', names)).toEqual({ name: 'salon/termometr', rest: 'availability' });
    expect(resolveTopic('salon/set', names)).toEqual({ name: 'salon', rest: 'set' });
    expect(resolveTopic('kuchnia', names)).toBeNull();
  });

  it('/get zawiera tylko atrybuty z bitem GET', () => {
    expect(buildGetPayload(plugExposes)).toEqual({ state: '', power: '' });
    expect(buildGetPayload([{ type: 'numeric', property: 'temperature', access: 1 }])).toBeNull();
  });

  it('/get pyta tylko o atrybuty kafelka, nie o całą konfigurację urządzenia', () => {
    const trv: Z2mExpose[] = [
      { type: 'climate', features: [
        { type: 'numeric', property: 'local_temperature', access: 5 },
        { type: 'numeric', property: 'occupied_heating_setpoint', access: 7 },
      ] },
      { type: 'numeric', property: 'valve_opening_degree', access: 7 },
      { type: 'numeric', property: 'idle_steps', access: 5 },
      { type: 'text', property: 'weekly_schedule_monday', access: 7 },
    ];
    expect(buildGetPayload(trv)).toEqual({ local_temperature: '', occupied_heating_setpoint: '' });
  });

  it('kategoria z exposes', () => {
    expect(categoryFromExposes(plugExposes)).toBe('plug');
    expect(categoryFromExposes([{ type: 'climate', features: [] }])).toBe('climate');
    expect(categoryFromExposes([{ type: 'binary', property: 'contact', access: 1 }])).toBe('contact');
    expect(categoryFromExposes([{ type: 'numeric', property: 'temperature', access: 1 }])).toBe('sensor');
    expect(categoryFromExposes([{ type: 'enum', property: 'action', access: 1 }, { type: 'numeric', property: 'battery', access: 1 }])).toBe('button');
    // SONOFF SWV / SWV-BSP: ma „state”, ale to zawór wody, nie przekaźnik (nie może się łapać pod „zgaś światła”)
    const swv = [
      { type: 'numeric', property: 'flow', access: 1 },
      { type: 'numeric', property: 'battery', access: 5 },
      { type: 'switch', features: [{ type: 'binary', property: 'state', access: 7 }] },
      { type: 'enum', property: 'current_device_status', access: 1 },
      { type: 'composite', property: 'cyclic_timed_irrigation', access: 7, features: [] },
    ];
    expect(categoryFromExposes(swv as never)).toBe('valve');
  });

  it('mapuje stan na płaskie pola i próbki', () => {
    const dev = { ieee_address: 'x', friendly_name: 'x', model: '', last_seen: null, battery: null, linkquality: null, last_temperature: null, last_humidity: null } as Device;
    applyFlatFields(dev, { temperature: 21.5, humidity: 40, occupied_heating_setpoint: 22, state: 'ON', presence: true });
    expect(dev.last_temperature).toBe(21.5);
    expect(dev.last_humidity).toBe(40);
    expect(dev.current_heating_setpoint).toBe(22);
    expect(dev.occupancy).toBe(true);
    expect(numericSamples({ state: 'OFF', contact: true, temperature: 20, mode: 'auto', state_l2: 'ON' })).toEqual({
      state: 0,
      contact: 1,
      temperature: 20,
      state_l2: 1,
    });
  });
});

describe('Sonoff eWeLink LAN', () => {
  const key = '12345678-90ab-cdef-1234-567890abcdef';

  it('szyfruje i odszyfrowuje parametry (AES-128-CBC, klucz MD5(devicekey))', () => {
    const enc = encryptParams({ switch: 'on' }, key);
    expect(decryptParams(enc.data, enc.iv, key)).toEqual({ switch: 'on' });
  });

  it('odczytuje stan z rekordu TXT mDNS (dane podzielone na data1..data4)', () => {
    const enc = encryptParams({ switch: 'off', voltage: 23012, power: 1250, current: 54 }, key);
    const txt = { id: '1000abcdef', encrypt: 'true', iv: enc.iv, data1: enc.data.slice(0, 10), data2: enc.data.slice(10) };
    const params = paramsFromTxt(txt, key)!;
    expect(normalizeSonoffParams(params)).toEqual({ state: 'OFF', voltage: 230.12, power: 12.5, current: 0.54 });
    expect(paramsFromTxt(txt, null)).toBeNull();
  });

  it('tryb DIY: dane jawne', () => {
    expect(paramsFromTxt({ encrypt: 'false', data1: '{"switch":"on"}' })).toEqual({ switch: 'on' });
  });

  it('kanały wielokanałowe i polecenia', () => {
    expect(normalizeSonoffParams({ switches: [{ outlet: 0, switch: 'on' }, { outlet: 1, switch: 'off' }] })).toEqual({
      state: 'ON',
      state_l1: 'ON',
      state_l2: 'OFF',
    });
    expect(buildSonoffRequests({ state: 'ON' }, false)).toEqual([{ cmd: 'switch', params: { switch: 'on' } }]);
    expect(buildSonoffRequests({ state: 'OFF' }, true)).toEqual([{ cmd: 'switches', params: { switches: [{ outlet: 0, switch: 'off' }], operSide: 1 } }]);
    expect(buildSonoffRequests({ power_on_behavior: 'previous' }, false)).toEqual([{ cmd: 'startup', params: { startup: 'stay' } }]);
  });
});

describe('Tuya DP', () => {
  it('normalizuje DP gniazdka ze skalą', () => {
    const state = normalizeTuyaDps({ '1': true, '18': 540, '19': 1250, '20': 2301, '17': 1234 }, DEFAULT_PLUG_DP_MAP);
    expect(state).toMatchObject({ state: 'ON', current: 0.54, power: 125, voltage: 230.1, energy: 1.234, dp_1: true });
  });

  it('mapa DP z chmury i polecenia wentylatora', () => {
    const map = dpMapFromCloud([
      { dpId: 1, statusCode: 'switch', valueType: 'Boolean', valueDesc: '{}' },
      { dpId: 3, statusCode: 'fan_speed', valueType: 'Integer', valueDesc: '{"min":1,"max":12,"scale":0}' },
      { dpId: 8, statusCode: 'switch_horizontal', valueType: 'Boolean', valueDesc: '{}' },
      { dpId: 2, statusCode: 'mode', valueType: 'Enum', valueDesc: '{"range":["normal","sleep"]}' },
    ]);
    expect(normalizeTuyaDps({ '1': true, '3': 5, '8': false, '2': 'sleep' }, map)).toMatchObject({
      state: 'ON',
      fan_speed: 5,
      fan_oscillation: false,
      fan_mode: 'sleep',
    });
    expect(commandToDps({ state: 'OFF', fan_speed: 7, fan_oscillation: true, fan_mode: 'normal' }, map)).toEqual({
      '1': false,
      '3': 7,
      '8': true,
      '2': 'normal',
    });
  });

  it('bez mapy: surowe dp_<id> i dps', () => {
    expect(commandToDps({ dp_101: true, dps: { '5': 2 } }, null)).toEqual({ '101': true, '5': 2 });
    expect(commandToDps({ fan_speed: 3 }, null)).toEqual({});
  });

  it('bez mapy (także pustej {}): włącznik na DP 1', () => {
    for (const map of [null, undefined, {}]) {
      expect(commandToDps({ state: 'ON' }, map)).toEqual({ '1': true });
      expect(commandToDps({ state: 'OFF', fan_speed: 3 }, map)).toEqual({ '1': false });
      expect(normalizeTuyaDps({ '1': true, '2': '4' }, map)).toEqual({ dp_1: true, dp_2: '4', state: 'ON' });
    }
    // DP 1 nie-Boolean nie udaje włącznika
    expect(normalizeTuyaDps({ '1': '3' }, {})).toEqual({ dp_1: '3' });
  });

  it('mapa DP ze specyfikacji (functions + status z dp_id)', () => {
    const map = dpMapFromSpecification({
      category: 'fs',
      functions: [
        { code: 'switch', dp_id: 1, type: 'Boolean', values: '{}' },
        { code: 'fan_speed_enum', dp_id: 2, type: 'Enum', values: '{"range":["1","2","3","4"]}' },
      ],
      status: [
        { code: 'switch', dp_id: 1, type: 'Boolean', values: '{}' },
        { code: 'temp_current', dp_id: 10, type: 'Integer', values: '{"scale":0,"unit":"℃"}' },
        { code: 'bez_dp', type: 'Boolean' },
      ],
    });
    expect(map).toEqual({
      '1': { code: 'switch', type: 'Boolean', values: {} },
      '2': { code: 'fan_speed_enum', type: 'Enum', values: { range: ['1', '2', '3', '4'] } },
      '10': { code: 'temp_current', type: 'Integer', values: { scale: 0, unit: '℃' } },
    });
    expect(normalizeTuyaDps({ '1': false, '2': '4', '10': 19 }, map)).toMatchObject({ state: 'OFF', fan_speed: '4', temperature: 19 });
    expect(commandToDps({ fan_speed: 3, state: 'ON' }, map)).toEqual({ '2': '3', '1': true });
    expect(dpMapFromSpecification(undefined)).toEqual({});
  });

  it('wbudowany profil produktu bez mapy z chmury (wentylator 019HUFM)', () => {
    const dev = { tuya_dp_map: null, tuya_product_name: '019HUFM-(Heating/Cooling) Air Purifying Fan-UV' };
    const map = effectiveDpMap(dev);
    expect(normalizeTuyaDps({ '1': true, '2': '4', '3': 'sleep', '8': true, '107': false, '10': 19 }, map)).toMatchObject({
      state: 'ON',
      fan_speed: '4',
      fan_mode: 'sleep',
      fan_oscillation: true,
      fan_uv: false,
      temperature: 19,
    });
    // Bieg 12 z kafelka -> najwyższy dostępny (9)
    expect(commandToDps({ fan_speed: 12, state: 'ON' }, map)).toEqual({ '2': '9', '1': true });
    expect(commandToDps({ fan_speed: 5 }, map)).toEqual({ '2': '5' });
    expect(commandToDps({ fan_uv: true }, map)).toEqual({ '107': true });
    expect(commandToDps({ fan_oscillation: false }, map)).toEqual({ '8': false });
    // Zapisana mapa ma pierwszeństwo, nieznany produkt -> brak mapy
    expect(effectiveDpMap({ ...dev, tuya_dp_map: { '5': { code: 'switch' } } })).toEqual({ '5': { code: 'switch' } });
    expect(effectiveDpMap({ tuya_dp_map: {}, tuya_product_name: 'inny' })).toBeNull();
  });

  it('grzanie, temperatura, tryby i funkcje kafelka (019HUFM)', () => {
    const map = effectiveDpMap({ tuya_dp_map: null, tuya_product_name: '019HUFM-(Heating/Cooling) Air Purifying Fan-UV' });
    expect(normalizeTuyaDps({ '9': 25, '103': true, '102': false, '12': 60 }, map)).toMatchObject({
      fan_target_temp: 25,
      fan_heat: true,
      fan_beep: false,
      fan_timer_left: 60,
    });
    expect(commandToDps({ fan_target_temp: 26, fan_heat: false, fan_mode: 'heavy', fan_beep: true }, map)).toEqual({
      '9': 26,
      '103': false,
      '3': 'heavy',
      '102': true,
    });
    // Automatyzacje zapisywały temperaturę wentylatora jak nastawę głowicy
    expect(commandToDps({ current_heating_setpoint: 21 }, map)).toEqual({ '9': 21 });
    const caps = fanCapabilities(map);
    expect(caps?.speed_max).toBe(9);
    expect(caps?.modes).toEqual(['close', 'fresh', 'sleep', 'heavy']);
    expect(caps?.features).toEqual(expect.arrayContaining(['fan_oscillation', 'fan_uv', 'fan_heat', 'fan_target_temp', 'fan_beep']));
    expect(caps?.features).not.toContain('fan_ionizer');
    expect(fanCapabilities(null)).toBeUndefined();
  });
});
