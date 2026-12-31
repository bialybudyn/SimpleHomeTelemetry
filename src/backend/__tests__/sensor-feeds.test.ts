import { afterEach, describe, expect, it } from 'vitest';
import { createBackend, type Backend } from '../context';
import { REFRESH_MS, STALE_MS, SensorFeedService } from '../sensor-feeds/service';

const sensor = (ieee: string, name: string) => ({
  ieee_address: ieee, type: 'EndDevice', friendly_name: name,
  definition: { model: 'SNZB-02', vendor: 'SONOFF', exposes: [
    { type: 'numeric', property: 'temperature', access: 1 },
    { type: 'numeric', property: 'humidity', access: 1 },
  ] },
});
const trv = {
  ieee_address: '0xtrv', type: 'EndDevice', friendly_name: 'Głowica',
  definition: { model: 'TRVZB', vendor: 'SONOFF', exposes: [
    { type: 'climate', features: [{ type: 'numeric', property: 'local_temperature', access: 5 }] },
    { type: 'enum', property: 'temperature_sensor_select', access: 7, values: ['local_temperature', 'remote_temperature', 'remote_source_offline'] },
    { type: 'numeric', property: 'external_temperature_input', access: 7 },
  ] },
};
const display = {
  ieee_address: '0xlcd', type: 'EndDevice', friendly_name: 'Ekran',
  definition: { model: 'SNZB-02DR2', vendor: 'SONOFF', exposes: [
    { type: 'numeric', property: 'temperature', access: 5 },
    { type: 'enum', property: 'temperature_sensor_select', access: 7, values: ['internal', 'external'] },
    { type: 'numeric', property: 'external_temperature', access: 3 },
    { type: 'numeric', property: 'external_humidity', access: 3 },
  ] },
};

describe('odczyt czujnika → głowica / ekran', () => {
  let b: Backend;
  afterEach(() => {
    b?.stop();
    b?.db.close();
  });

  const setup = () => {
    b = createBackend(':memory:', { fetchOutdoor: async () => null });
    const msg = (topic: string, payload: unknown) => b.z2m.handleMessage(`zigbee2mqtt/${topic}`, Buffer.from(JSON.stringify(payload)));
    msg('bridge/devices', [sensor('0xs', 'Salon'), sensor('0xout', 'Zewnątrz'), trv, display]);
    const sent: { to: string; cmd: Record<string, unknown> }[] = [];
    b.z2m.sendCommand = async (dev, cmd) => {
      sent.push({ to: dev.friendly_name, cmd });
      // Urządzenie potwierdza wybór źródła
      if (cmd['temperature_sensor_select']) setTimeout(() => msg(dev.friendly_name, { temperature_sensor_select: cmd['temperature_sensor_select'] }), 0);
      return { success: true, message: 'ok' };
    };
    let now = Date.now();
    const feeds = new SensorFeedService(b.db, b.registry, b.events, () => now);
    return { msg, sent, feeds, advance: (ms: number) => (now += ms) };
  };
  const tick = () => new Promise((r) => setTimeout(r, 20));

  it('głowica dostaje odczyt czujnika i przełącza się na niego; bez zmiany nie dostaje nic do odświeżenia', async () => {
    const { msg, sent, feeds, advance } = setup();
    msg('Salon', { temperature: 19.84, humidity: 51 });
    await feeds.set('0xtrv', '0xs');
    expect(sent.at(-1)).toEqual({ to: 'Głowica', cmd: { external_temperature_input: 19.8, temperature_sensor_select: 'remote_temperature' } });
    await tick();

    // Ten sam odczyt: nic; nowy odczyt: od razu, już bez przełączania źródła
    msg('Salon', { temperature: 19.84 });
    await feeds.onEvent({ type: 'device_updated', device: { ieee_address: '0xs' } });
    expect(sent).toHaveLength(1);
    msg('Salon', { temperature: 20.3 });
    await feeds.onEvent({ type: 'device_updated', device: { ieee_address: '0xs' } });
    expect(sent.at(-1)).toEqual({ to: 'Głowica', cmd: { external_temperature_input: 20.3 } });

    // Po 10 min ta sama wartość jeszcze raz (głowica nie może uznać źródła za martwe)
    advance(REFRESH_MS + 1000);
    msg('Salon', { temperature: 20.3 }); // czujnik żyje
    await feeds.tick();
    expect(sent).toHaveLength(3);
  });

  it('czujnik zamilkł: głowica wraca do własnego pomiaru, a po powrocie czujnika znowu do niego', async () => {
    const { msg, sent, feeds, advance } = setup();
    msg('Salon', { temperature: 21 });
    await feeds.set('0xtrv', '0xs');
    await tick();
    advance(STALE_MS + 1000);
    await feeds.tick();
    expect(sent.at(-1)?.cmd).toEqual({ temperature_sensor_select: 'local_temperature' });
    expect(feeds.list()[0].fallback).toBe(true);
    await feeds.tick();
    expect(sent).toHaveLength(2); // tylko raz

    advance(-(STALE_MS + 1000)); // zegar z powrotem do „teraz” — czujnik zgłasza się na nowo
    msg('Salon', { temperature: 21.5 });
    await feeds.onEvent({ type: 'device_updated', device: { ieee_address: '0xs' } });
    expect(sent.at(-1)?.cmd).toEqual({ external_temperature_input: 21.5, temperature_sensor_select: 'remote_temperature' });
    expect(feeds.list()[0].fallback).toBe(false);
  });

  it('ekran SNZB-02DR2 pokazuje temperaturę i wilgotność innego czujnika; wyłączenie wraca do własnego pomiaru', async () => {
    const { msg, sent, feeds } = setup();
    msg('Zewnątrz', { temperature: -3.27, humidity: 88.6 });
    await feeds.set('0xlcd', '0xout');
    expect(sent.at(-1)).toEqual({ to: 'Ekran', cmd: { external_temperature: -3.3, external_humidity: 89, temperature_sensor_select: 'external' } });
    await feeds.set('0xlcd', null);
    expect(sent.at(-1)).toEqual({ to: 'Ekran', cmd: { temperature_sensor_select: 'internal' } });
    expect(feeds.list()).toHaveLength(0);
  });

  it('ekran po aktualizacji do 1.0.5: nowe pola, dwa czujniki, zwalnianie miejsc', async () => {
    const { msg, sent, feeds, advance } = setup();
    msg('Zewnątrz', { temperature: -3.27 });
    msg('Salon', { temperature: 21, humidity: 45 });
    await feeds.set('0xlcd', '0xout');
    await expect(feeds.set('0xlcd', '0xs', 2)).rejects.toThrow('tylko jeden');

    // Aktualizacja podmienia listę pól; zapamiętane przypisanie działa dalej
    const props = ['source_1_temperature', 'source_1_humidity', 'source_2_temperature', 'source_2_humidity', 'remote_source_status'];
    const updated = { ...display, definition: { ...display.definition, exposes: [{ type: 'numeric', property: 'temperature', access: 5 }, ...props.map((property) => ({ type: 'numeric', property, access: 7 }))] } };
    msg('bridge/devices', [sensor('0xs', 'Salon'), sensor('0xout', 'Zewnątrz'), trv, updated]);
    advance(REFRESH_MS + 1000);
    await feeds.tick();
    expect(sent.at(-1)?.cmd).toEqual({ source_1_temperature: -3.3 });

    await feeds.set('0xlcd', '0xs', 2);
    expect(sent.at(-1)?.cmd).toEqual({ source_2_temperature: 21, source_2_humidity: 45 });
    expect(feeds.list()).toHaveLength(2);
    const n = sent.length;
    await feeds.tick();
    expect(sent).toHaveLength(n); // bez zmian nie budzimy ekranu

    await feeds.set('0xlcd', null, 2);
    expect(sent.at(-1)?.cmd).toEqual({ source_2_temperature_state: 'unbound', source_2_humidity_state: 'unbound' });
    await feeds.set('0xlcd', null);
    expect(sent.at(-1)?.cmd).toEqual({ remote_source_status: 'unbound' });
  });

  it('odrzuca urządzenia, które nie przyjmują odczytu, i źródła bez temperatury', async () => {
    const { msg, feeds } = setup();
    msg('Salon', { temperature: 20 });
    await expect(feeds.set('0xs', '0xout')).rejects.toThrow('nie przyjmuje');
    await expect(feeds.set('0xtrv', '0xlcd')).rejects.toThrow('mierzy temperaturę');
    await expect(feeds.set('0xtrv', '0xtrv')).rejects.toThrow('mierzy temperaturę');
  });
});
