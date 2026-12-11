import { afterEach, describe, expect, it } from 'vitest';
import { createBackend, type Backend } from '../context';

const msg = (b: Backend, topic: string, payload: unknown) => b.z2m.handleMessage(`zigbee2mqtt/${topic}`, Buffer.from(JSON.stringify(payload)));

// Exposes jak w Zigbee2MQTT (zigbee-herdsman-converters: definicja ZBMINIR2 z białą etykietą MINI-ZBD oraz SNZB-02DR2)
const miniZbd = {
  ieee_address: '0xa1',
  type: 'Router',
  friendly_name: 'Brama garażowa',
  definition: {
    model: 'MINI-ZBD',
    vendor: 'SONOFF',
    exposes: [
      { type: 'switch', features: [{ type: 'binary', property: 'state', access: 7, value_on: 'ON', value_off: 'OFF' }] },
      { type: 'enum', property: 'power_on_behavior', access: 7, values: ['off', 'on', 'toggle', 'previous'] },
      { type: 'binary', property: 'network_indicator', access: 7, value_on: true, value_off: false },
      { type: 'binary', property: 'turbo_mode', access: 7, value_on: true, value_off: false },
      { type: 'binary', property: 'detach_relay_mode', access: 7, value_on: true, value_off: false },
      { type: 'enum', property: 'external_trigger_mode', access: 7, values: ['edge', 'pulse', 'following(off)', 'following(on)'] },
      {
        type: 'composite',
        property: 'inching_control_set',
        access: 2,
        features: [
          { type: 'binary', property: 'inching_control', access: 2, value_on: 'ENABLE', value_off: 'DISABLE' },
          { type: 'numeric', property: 'inching_time', access: 2, value_min: 0.5, value_max: 3599.5 },
          { type: 'binary', property: 'inching_mode', access: 2, value_on: 'ON', value_off: 'OFF' },
        ],
      },
      { type: 'enum', property: 'action', access: 1, values: ['single', 'double', 'long'] },
    ],
  },
};

const airGuard = {
  ieee_address: '0xa2',
  type: 'EndDevice',
  friendly_name: 'Piwnica',
  power_source: 'Battery',
  definition: {
    model: 'SNZB-02DR2',
    vendor: 'SONOFF',
    exposes: [
      { type: 'numeric', property: 'battery', access: 5 },
      { type: 'numeric', property: 'temperature', access: 5 },
      { type: 'numeric', property: 'humidity', access: 5 },
      { type: 'numeric', property: 'comfort_temperature_min', access: 7, value_min: -10, value_max: 60 },
      { type: 'numeric', property: 'comfort_temperature_max', access: 7, value_min: -10, value_max: 60 },
      { type: 'numeric', property: 'comfort_humidity_min', access: 7, value_min: 5, value_max: 95 },
      { type: 'numeric', property: 'comfort_humidity_max', access: 7, value_min: 5, value_max: 95 },
      { type: 'enum', property: 'temperature_units', access: 7, values: ['celsius', 'fahrenheit'] },
      { type: 'numeric', property: 'temperature_calibration', access: 7, value_min: -50, value_max: 50 },
      { type: 'numeric', property: 'humidity_calibration', access: 7, value_min: -50, value_max: 50 },
    ],
  },
};

describe('SONOFF MINI-ZBD i SNZB-02DR2', () => {
  let b: Backend;
  afterEach(() => {
    b?.stop();
    b?.db.close();
  });

  it('MINI-ZBD: przekaźnik, ustawienia i tryb impulsowy trafiają do /set', () => {
    b = createBackend(':memory:');
    msg(b, 'bridge/devices', [miniZbd]);
    const dev = b.registry.get('0xa1')!;
    expect(dev.category).toBe('switch');
    expect(dev.model).toBe('MINI-ZBD');

    const inching = { inching_control: 'ENABLE', inching_time: 1, inching_mode: 'OFF' };
    expect(
      b.z2m.buildSetPayload(dev, { external_trigger_mode: 'pulse', detach_relay_mode: true, inching_control_set: inching, action: 'single' }),
    ).toEqual({ external_trigger_mode: 'pulse', detach_relay_mode: true, inching_control_set: inching });

    msg(b, 'Brama garażowa', { state: 'ON', inching_control_set: inching, detach_relay_mode: true, external_trigger_mode: 'pulse' });
    const after = b.registry.get('0xa1')!;
    expect(after.state).toBe('ON');
    expect(after.raw_state?.['inching_control_set']).toEqual(inching);
    expect(after.raw_state?.['detach_relay_mode']).toBe(true);
  });

  it('SNZB-02DR2: czujnik temperatury z progami komfortu zapisywanymi w urządzeniu', () => {
    b = createBackend(':memory:');
    msg(b, 'bridge/devices', [airGuard]);
    const dev = b.registry.get('0xa2')!;
    expect(dev.category).toBe('sensor');

    msg(b, 'Piwnica', { temperature: 12.4, humidity: 71, battery: 100, comfort_temperature_min: 10, comfort_temperature_max: 14 });
    const after = b.registry.get('0xa2')!;
    expect(after.last_temperature).toBe(12.4);
    expect(after.last_humidity).toBe(71);
    expect(after.raw_state?.['comfort_temperature_max']).toBe(14);

    expect(b.z2m.buildSetPayload(after, { comfort_humidity_max: 75, temperature: 30, temp_alarm_enabled: true })).toEqual({ comfort_humidity_max: 75 });
  });
});
