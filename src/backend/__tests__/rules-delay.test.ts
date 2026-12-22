import { afterEach, describe, expect, it } from 'vitest';
import { createBackend, type Backend } from '../context';
import type { Automation } from '../../app/models/automation.models';

const door = {
  ieee_address: '0xdoor', type: 'EndDevice', friendly_name: 'Drzwi Wejściowe',
  definition: { model: 'SNZB-04', vendor: 'SONOFF', exposes: [{ type: 'binary', property: 'contact', access: 1, value_on: true, value_off: false }] },
};
const pir = {
  ieee_address: '0xpir', type: 'EndDevice', friendly_name: 'Czujnik ganek',
  definition: { model: 'SNZB-03', vendor: 'SONOFF', exposes: [{ type: 'binary', property: 'occupancy', access: 1, value_on: true, value_off: false }] },
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('automatyzacje: akcja z opóźnieniem', () => {
  let b: Backend;
  afterEach(() => {
    b?.stop();
    b?.db.close();
  });

  function setup() {
    b = createBackend(':memory:', { fetchOutdoor: async () => null });
    const msg = (topic: string, payload: unknown) => b.z2m.handleMessage(`zigbee2mqtt/${topic}`, Buffer.from(JSON.stringify(payload)));
    msg('bridge/devices', [door, pir]);
    msg('Drzwi Wejściowe', { contact: false });
    msg('Czujnik ganek', { occupancy: false });
    b.start();
    const count = (s: string) => b.notifier.list().filter((n) => n.message === s).length;
    return { msg, count };
  }

  it('zamknięcie drzwi → akcja po opóźnieniu; ponowne otwarcie anuluje, kolejne zamknięcie liczy od nowa', async () => {
    const { msg, count } = setup();
    const a: Automation = {
      id: 'd1', name: 'Zgaś po zamknięciu', enabled: true,
      trigger: { kind: 'device_state', deviceId: '0xdoor', attribute: 'contact', op: '==', value: true },
      conditions: { logic: 'AND', items: [] },
      actions: [
        { kind: 'notification', level: 'info', subject: 'Od razu', message: 'Od razu' },
        { kind: 'notification', level: 'info', subject: 'Gaszę', message: 'Gaszę', delaySec: 0.15 },
      ],
    };
    b.rules.create(a);

    msg('Drzwi Wejściowe', { contact: true });
    await wait(20);
    expect([count('Od razu'), count('Gaszę')]).toEqual([1, 0]);
    expect(b.rules.pendingDelayed('d1')).toBe(1);
    expect(b.rules.get('d1')?.lastResult).toContain('za 0.15 s: powiadomienie "Gaszę"');
    await wait(200);
    expect(count('Gaszę')).toBe(1);
    expect(b.rules.get('d1')?.lastResult).toContain('po 0.15 s');

    // zamknięte, po chwili znów otwarte: gaszenie odpada
    await wait(50);
    msg('Drzwi Wejściowe', { contact: false });
    await wait(20);
    msg('Drzwi Wejściowe', { contact: true }); // odstęp między odpaleniami (30 s) jeszcze trwa — mimo to odpala
    await wait(20);
    expect(count('Od razu')).toBe(2);
    msg('Drzwi Wejściowe', { contact: false });
    await wait(20);
    expect(b.rules.pendingDelayed('d1')).toBe(0);
    await wait(200);
    expect(count('Gaszę')).toBe(1);

    // zamknięte i zostaje zamknięte — gasi
    msg('Drzwi Wejściowe', { contact: true });
    await wait(250);
    expect(count('Gaszę')).toBe(2);
  });

  it('ruch: trwający ruch przesuwa opóźnioną akcję', async () => {
    const { msg, count } = setup();
    b.rules.create({
      id: 'm1', name: 'Ruch → światło', enabled: true,
      trigger: { kind: 'motion', deviceIds: ['0xpir'] },
      conditions: { logic: 'AND', items: [] },
      actions: [{ kind: 'notification', level: 'info', subject: 'Zgaś', message: 'Zgaś', delaySec: 0.15 }],
    });
    msg('Czujnik ganek', { occupancy: true });
    await wait(100);
    msg('Czujnik ganek', { occupancy: true, battery: 90 }); // ruch nadal trwa
    await wait(100);
    expect(count('Zgaś')).toBe(0);
    await wait(120);
    expect(count('Zgaś')).toBe(1);
  });

  it('ruch: „anuluj przy powrocie” włączony → ustanie ruchu odwołuje opóźnioną akcję', async () => {
    const { msg, count } = setup();
    b.rules.create({
      id: 'mr', name: 'Ruch anuluj', enabled: true,
      trigger: { kind: 'motion', deviceIds: ['0xpir'] },
      conditions: { logic: 'AND', items: [] },
      actions: [{ kind: 'notification', level: 'info', subject: 'Alarm', message: 'Alarm', delaySec: 0.2 }],
      cancelOnRevert: true,
    });
    msg('Czujnik ganek', { occupancy: true });
    await wait(20);
    expect(b.rules.pendingDelayed('mr')).toBe(1);
    msg('Czujnik ganek', { occupancy: false }); // ruch ustał przed opóźnieniem
    await wait(20);
    expect(b.rules.pendingDelayed('mr')).toBe(0);
    await wait(250);
    expect(count('Alarm')).toBe(0);
  });

  it('ruch: domyślnie (bez flagi) ustanie ruchu NIE odwołuje opóźnionej akcji', async () => {
    const { msg, count } = setup();
    b.rules.create({
      id: 'md', name: 'Ruch domyślnie', enabled: true,
      trigger: { kind: 'motion', deviceIds: ['0xpir'] },
      conditions: { logic: 'AND', items: [] },
      actions: [{ kind: 'notification', level: 'info', subject: 'Foto', message: 'Foto', delaySec: 0.2 }],
    });
    msg('Czujnik ganek', { occupancy: true });
    await wait(20);
    msg('Czujnik ganek', { occupancy: false });
    await wait(250);
    expect(count('Foto')).toBe(1);
  });

  it('stan urządzenia: „anuluj przy powrocie” wyłączony → akcja mimo powrotu stanu', async () => {
    const { msg, count } = setup();
    b.rules.create({
      id: 'dk', name: 'Drzwi bez anulowania', enabled: true,
      trigger: { kind: 'device_state', deviceId: '0xdoor', attribute: 'contact', op: '==', value: true },
      conditions: { logic: 'AND', items: [] },
      actions: [{ kind: 'notification', level: 'info', subject: 'Zrób', message: 'Zrób', delaySec: 0.2 }],
      cancelOnRevert: false,
    });
    msg('Drzwi Wejściowe', { contact: true }); // wyzwalacz: zamknięte
    await wait(20);
    expect(b.rules.pendingDelayed('dk')).toBe(1);
    msg('Drzwi Wejściowe', { contact: false }); // stan wrócił — ale flaga wyłączona
    await wait(20);
    expect(b.rules.pendingDelayed('dk')).toBe(1);
    await wait(250);
    expect(count('Zrób')).toBe(1);
  });

  it('usunięcie automatyzacji anuluje czekające akcje', async () => {
    const { msg, count } = setup();
    b.rules.create({
      id: 'd2', name: 'x', enabled: true,
      trigger: { kind: 'device_state', deviceId: '0xdoor', attribute: 'contact', op: '==', value: true },
      conditions: { logic: 'AND', items: [] },
      actions: [{ kind: 'notification', level: 'info', subject: 'Później', message: 'Później', delaySec: 0.1 }],
    });
    msg('Drzwi Wejściowe', { contact: true });
    await wait(20);
    b.rules.remove('d2');
    await wait(150);
    expect(count('Później')).toBe(0);
  });
});
