import { afterEach, describe, expect, it } from 'vitest';
import { createBackend, type Backend } from '../context';
import { desiredState } from '../switch-links/service';
import { panelHandles } from '../../app/models/switch-link.models';

const button = {
  ieee_address: '0xbtn', type: 'EndDevice', friendly_name: 'Przycisk',
  definition: { model: 'SNZB-01P', vendor: 'SONOFF', exposes: [{ type: 'enum', property: 'action', access: 1, values: ['single', 'double', 'long'] }] },
};
const relay = (ieee: string, name: string, model: string) => ({
  ieee_address: ieee, type: 'Router', friendly_name: name,
  definition: { model, vendor: 'SONOFF', exposes: [{ type: 'switch', features: [{ type: 'binary', property: 'state', access: 7 }] }] },
});

describe('włącznik → sterownik dopuszkowy', () => {
  let b: Backend;
  afterEach(() => {
    b?.stop();
    b?.db.close();
  });

  it('stan docelowy dla trybów', () => {
    expect(desiredState('toggle', 'ON', null)).toBe('OFF');
    expect(desiredState('toggle', null, null)).toBe('ON');
    expect(desiredState('follow', 'ON', 'OFF')).toBe('OFF');
    expect(desiredState('follow', 'OFF', null, 'on')).toBe('ON');
    expect(desiredState('off', 'ON', null)).toBe('OFF');
  });

  it('po połączeniu w sieci Zigbee: nowy przycisk oddaje sieci tylko pojedyncze kliknięcie', () => {
    const bound = { zigbeeBound: true };
    expect(panelHandles({}, 'single', undefined)).toBe(true);
    expect(panelHandles(bound, 'long', [{ property: 'action' }])).toBe(false);
    expect(panelHandles(bound, 'long', [{ property: 'switch_actions' }])).toBe(true);
    expect(panelHandles(bound, 'single', [{ property: 'switch_actions' }])).toBe(false);
  });

  const setup = () => {
    b = createBackend(':memory:', { fetchOutdoor: async () => null });
    const msg = (topic: string, payload: unknown) => b.z2m.handleMessage(`zigbee2mqtt/${topic}`, Buffer.from(JSON.stringify(payload)));
    msg('bridge/devices', [button, relay('0xl', 'Lampa', 'ZBMINIL2'), relay('0xw', 'Włącznik', 'ZBM5-1C-80/86')]);
    const sent: string[] = [];
    b.z2m.sendCommand = async (dev, cmd) => {
      sent.push(`${dev.friendly_name}:${cmd['state']}`);
      // Urządzenie potwierdza zmianę
      setTimeout(() => msg(dev.friendly_name, { state: cmd['state'] }), 0);
      return { success: true, message: 'ok' };
    };
    b.start();
    return { msg, sent };
  };
  const tick = () => new Promise((r) => setTimeout(r, 20));

  it('przycisk: pojedyncze przełącza, długie wyłącza; ta sama akcja dwa razy działa dwa razy', async () => {
    const { msg, sent } = setup();
    msg('Lampa', { state: 'OFF' });
    b.switchLinks.create({
      id: 'l1', name: 'Lampa', enabled: true, sourceId: '0xbtn', targetIds: ['0xl'],
      rules: [{ trigger: { kind: 'action', action: 'single' }, mode: 'toggle' }, { trigger: { kind: 'action', action: 'long' }, mode: 'off' }],
    });
    msg('Przycisk', { action: 'single' });
    await tick();
    msg('Przycisk', { action: 'single' });
    await tick();
    msg('Przycisk', { action: 'single' });
    await tick();
    msg('Przycisk', { action: 'long' });
    await tick();
    expect(sent).toEqual(['Lampa:ON', 'Lampa:OFF', 'Lampa:ON', 'Lampa:OFF']);
  });

  it('lustro: włącznik i sterownik zawsze razem, bez pętli', async () => {
    const { msg, sent } = setup();
    msg('Lampa', { state: 'OFF' });
    msg('Włącznik', { state: 'OFF' });
    b.switchLinks.create({ id: 'l2', name: 'Lustro', enabled: true, sourceId: '0xw', targetIds: ['0xl'], rules: [{ trigger: { kind: 'state' }, mode: 'mirror' }] });
    msg('Włącznik', { state: 'ON' });
    await tick();
    msg('Lampa', { state: 'OFF' }); // ktoś wyłączył lampę ręcznie
    await tick();
    await tick();
    expect(sent).toEqual(['Lampa:ON', 'Włącznik:OFF']);
  });

  it('załączenie z on_time trafia do przekaźnika (sygnał „żyję” pieca)', () => {
    setup();
    const dev = b.registry.get('0xl')!;
    expect(b.z2m.buildSetPayload(dev, { state: 'ON', on_time: 900, power: 1 })).toEqual({ state: 'ON', on_time: 900 });
  });

  it('połączenie zapisane w sieci Zigbee (bind) nie jest obsługiwane drugi raz przez panel', async () => {
    const { msg, sent } = setup();
    b.switchLinks.create({ id: 'l3', name: 'Bind', enabled: true, sourceId: '0xbtn', targetIds: ['0xl'], zigbeeBound: true, rules: [{ trigger: { kind: 'action', action: 'single' }, mode: 'toggle' }] });
    msg('Przycisk', { action: 'single' });
    await tick();
    expect(sent).toEqual([]);
  });
});
