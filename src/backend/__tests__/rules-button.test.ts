import { afterEach, describe, expect, it } from 'vitest';
import { createBackend, type Backend } from '../context';
import type { Automation } from '../../app/models/automation.models';

const button = {
  ieee_address: '0xbtn', type: 'EndDevice', friendly_name: 'Przycisk',
  definition: { model: 'SNZB-01P', vendor: 'SONOFF', exposes: [{ type: 'enum', property: 'action', access: 1, values: ['single', 'double', 'long'] }] },
};

const rule = (id: string, action: string, subject: string): Automation => ({
  id, name: subject, enabled: true,
  trigger: { kind: 'button', deviceId: '0xbtn', action },
  conditions: { logic: 'AND', items: [] },
  actions: [{ kind: 'notification', level: 'info', subject, message: subject }],
});

describe('automatyzacje: wyzwalacz „kliknięcie przycisku”', () => {
  let b: Backend;
  afterEach(() => {
    b?.stop();
    b?.db.close();
  });

  it('każdy rodzaj kliknięcia uruchamia swoją automatyzację, także kilka razy z rzędu', async () => {
    b = createBackend(':memory:', { fetchOutdoor: async () => null });
    const msg = (topic: string, payload: unknown) => b.z2m.handleMessage(`zigbee2mqtt/${topic}`, Buffer.from(JSON.stringify(payload)));
    msg('bridge/devices', [button]);
    b.start();
    b.rules.create(rule('a1', 'single', 'Jedno'));
    b.rules.create(rule('a2', 'double', 'Dwa'));
    b.rules.create({ ...rule('a3', 'long', 'Długie'), cooldownSec: 0 });
    const tick = () => new Promise((r) => setTimeout(r, 20));
    const count = (s: string) => b.notifier.list().filter((n) => n.message === s).length;

    msg('Przycisk', { action: 'double' });
    await tick();
    expect([count('Jedno'), count('Dwa'), count('Długie')]).toEqual([0, 1, 0]);

    msg('Przycisk', { action: 'long' });
    await tick();
    msg('Przycisk', { action: 'long' });
    await tick();
    expect(count('Długie')).toBe(2);
    expect(b.rules.get('a3')?.lastResult).toContain('przycisk: długie przytrzymanie');

    // Domyślnie 1 s przerwy chroni przed zdublowaną wiadomością z Zigbee
    msg('Przycisk', { action: 'single' });
    await tick();
    msg('Przycisk', { action: 'single' });
    await tick();
    expect(count('Jedno')).toBe(1);
    await new Promise((r) => setTimeout(r, 1050));
    msg('Przycisk', { action: 'single' });
    await tick();
    expect(count('Jedno')).toBe(2);

    // Historia: każde kliknięcie osobno (także takie same z rzędu), kod 1 = pojedyncze, 4 = długie
    const clicks = b.db.sql.prepare("SELECT value FROM samples WHERE device = '0xbtn' AND key = 'click' ORDER BY ts").all() as { value: number }[];
    expect(clicks.map((c) => c.value)).toEqual([2, 4, 4, 1, 1, 1]);
    expect(b.registry.get('0xbtn')?.last_action).toBe('single');
  });
});
