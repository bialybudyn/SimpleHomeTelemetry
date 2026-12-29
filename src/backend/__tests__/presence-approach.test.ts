import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { createBackend, type Backend } from '../context';
import { rulesRouter } from '../routes/rules';
import { advanceZone, zonePosition } from '../presence/zones';
import type { Automation } from '../../app/models/automation.models';

const MIN = 60_000;
const HOME = { lat: 52, lon: 21 };
/** Punkt `m` metrów na północ od domu. */
const at = (m: number, accuracyM = 10) => ({ lat: HOME.lat + m / 111_195, lon: HOME.lon, accuracyM, sharing: true });

describe('strefa i niedokładność GPS', () => {
  it('rozstrzyga tylko odczyt, który mieści się razem z błędem', () => {
    expect(zonePosition({ distanceM: 80, accuracyM: 400 }, 50)).toBeNull();
    expect(zonePosition({ distanceM: 20, accuracyM: 30 }, 50)).toBe('in');
    expect(zonePosition({ distanceM: 900, accuracyM: 30 }, 500)).toBe('out');
    expect(zonePosition({ distanceM: 300, accuracyM: 2000 }, 500)).toBeNull();
    expect(zonePosition({ distanceM: 120, accuracyM: null }, 50)).toBe('out');
  });

  it('przejazd przez strefę bez zatrzymania w zaległych odczytach nie jest wjazdem', () => {
    const z = { outsideSince: 0, lastTs: 0 };
    const f = (ts: number, distanceM: number) => ({ ts, distanceM, accuracyM: 5 });
    expect(advanceZone(z, [f(10, 300), f(20, 2000)], 500, 20)).toBeNull();
    expect(z.outsideSince).toBe(20);
  });
});

describe('automatyzacja „podjazd pod dom”', () => {
  let b: Backend;
  let dad: { id: number };
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-29T17:00:00') });
    b = createBackend(':memory:', { fetchOutdoor: async () => null });
    dad = await b.accounts.create('tata', 'dlugie-haslo-123', 'admin');
    b.presence.setConfig({ homeLat: HOME.lat, homeLon: HOME.lon, homeRadiusM: 50 });
  });
  afterEach(() => {
    vi.useRealTimers();
    b.stop();
    b.db.close();
  });

  const pass = (min: number) => vi.setSystemTime(Date.now() + min * MIN);
  const report = (m: number, acc = 10, extra = {}) => b.presence.report(dad.id, { ...at(m, acc), ...extra });
  const fired = async (msg = 'swiatlo') => {
    await new Promise((r) => setTimeout(r, 5));
    return b.notifier.list().filter((n) => n.message === msg).length;
  };
  const rule = (trigger: object, extra: Partial<Automation> = {}): Automation => ({
    id: 'pod', name: 'podjazd', enabled: true, cooldownSec: 0,
    trigger: { kind: 'presence', who: dad.id, ...trigger } as Automation['trigger'],
    conditions: { logic: 'AND', items: [] },
    actions: [{ kind: 'notification', level: 'info', subject: 'x', message: 'swiatlo' }],
    ...extra,
  });
  const approach = { event: 'approach', radiusM: 500, minAwayMin: 15 };

  it('odpala raz przy powrocie po dłuższej nieobecności, jeszcze przed domem', async () => {
    b.rules.create(rule(approach));
    report(5);
    pass(5); report(900);
    pass(60); report(6000);
    pass(10); report(1200);
    expect(await fired()).toBe(0);
    pass(1); report(420);
    expect(await fired()).toBe(1);
    pass(1); report(10);
    expect(await fired()).toBe(1);
  });

  it('błąd GPS i krótkie wyjście nie zapalają światła', async () => {
    b.rules.create(rule(approach));
    report(5);
    pass(30); report(3000, 20); // skok GPS „na dokładno”
    pass(2); report(5);
    pass(30); report(800, 1500); // odczyt niedokładny
    pass(30); report(5);
    expect(await fired()).toBe(0);
  });

  it('poza ustawionymi godzinami nie działa', async () => {
    b.rules.create(rule(approach, { active: { mode: 'window', from: '20:00', to: '23:00', days: [] } }));
    report(5); pass(5); report(3000); pass(60); report(300);
    expect(await fired()).toBe(0);
  });

  it('zaległe odczyty liczą czas nieobecności, a stary wjazd nie zapala światła', async () => {
    b.rules.create(rule(approach));
    report(5);
    pass(120);
    // telefon nie miał łączności: wyjazd 100 min temu, teraz wjeżdża
    b.presence.report(dad.id, { ...at(400), backlog: [{ ...at(5000), ageSec: 100 * 60 }, { ...at(1500), ageSec: 60 }] });
    expect(await fired()).toBe(1);
    pass(120);
    // dojechał 40 min temu, a łączność wróciła dopiero teraz
    b.presence.report(dad.id, { ...at(5), backlog: [{ ...at(5000), ageSec: 100 * 60 }, { ...at(5), ageSec: 40 * 60 }] });
    expect(await fired()).toBe(1);
  });

  it('„przyjście” też respektuje minimalną nieobecność', async () => {
    b.rules.create(rule({ event: 'arrive', minAwayMin: 15 }));
    report(5);
    expect(await fired()).toBe(0); // pierwszy znany stan to nie powrót
    pass(5); report(900); pass(2); report(5);
    expect(await fired()).toBe(0);
    pass(5); report(900); pass(20); report(5);
    expect(await fired()).toBe(1);
  });

  it('restart serwera nie udaje przyjścia i nie gubi trwającego wyjazdu', async () => {
    const { PresenceService } = await import('../presence/service');
    const { RulesService } = await import('../rules/service');
    b.rules.create(rule(approach));
    report(5); pass(5); report(4000);
    const seen: unknown[] = [];
    const p2 = new PresenceService(b.db, b.events, b.accounts);
    const r2 = new RulesService(b.db, b.registry, b.notifier, b.events, () => null);
    p2.onTransition = (t) => seen.push(t);
    p2.onPosition = (p) => r2.onPosition(p);
    expect(p2.isHome(String(dad.id))).toBe(false);
    pass(40);
    p2.report(dad.id, at(300));
    expect(await fired()).toBe(1);
    p2.report(dad.id, at(5));
    const p3 = new PresenceService(b.db, b.events, b.accounts);
    p3.onTransition = (t) => seen.push(t);
    p3.report(dad.id, at(5));
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(b.db.getSetting('presence.state', {}))).not.toContain('lat');
  });

  it('częstość GPS: gęsto tylko w drodze i tylko przy ustawionej automatyzacji', () => {
    report(3000);
    expect(b.presence.trackingHint(dad.id).intervalSec).toBe(90);
    b.rules.create(rule(approach));
    expect(b.presence.trackingHint(dad.id).intervalSec).toBeLessThan(40);
    report(1000);
    expect(b.presence.trackingHint(dad.id).intervalSec).toBe(10);
    pass(6); report(1000);
    expect(b.presence.trackingHint(dad.id).intervalSec).toBe(90);
    report(5);
    expect(b.presence.trackingHint(dad.id).intervalSec).toBe(90);
  });

  it('API zapisuje wyzwalacz obecności i odrzuca błędne wartości', async () => {
    vi.useRealTimers();
    const app = express().use(express.json()).use(rulesRouter(b));
    const srv = app.listen(0);
    try {
      const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/automations`;
      const post = async (trigger: object) => {
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(rule(trigger)) });
        return { status: r.status, body: (await r.json()) as { automation?: Automation } };
      };
      const ok = await post(approach);
      expect(ok.status).toBe(200);
      expect(ok.body.automation?.trigger).toEqual({ kind: 'presence', who: dad.id, ...approach });
      expect((await post({ event: 'leave', minAwayMin: 5, radiusM: 5 })).body.automation?.trigger).toEqual({ kind: 'presence', who: dad.id, event: 'leave' });
      expect((await post({ event: 'approach', radiusM: 20 })).status).toBe(400);
      expect((await post({ event: 'approach', minAwayMin: -1 })).status).toBe(400);
      expect((await post({ event: 'inne' })).status).toBe(400);
    } finally {
      srv.close();
    }
  });
});
