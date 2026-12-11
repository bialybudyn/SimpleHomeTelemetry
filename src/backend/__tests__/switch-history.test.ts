import { afterEach, describe, expect, it } from 'vitest';
import { Db } from '../db';
import { History } from '../history';

const MIN = 60_000;

describe('Historia przełącznika (ZBMINIL2 i podobne)', () => {
  let db: Db;
  afterEach(() => db?.close());

  it('liczy załączenia, czas włączenia i ostatnią zmianę, bez temperatury', () => {
    db = new Db(':memory:');
    const h = new History(db);
    const now = Date.now();
    const t0 = now - 24 * 60 * MIN;
    h.record('sw', { state: 0, linkquality: 120 }, t0 - 30 * MIN); // przed zakresem: wyłączony
    h.record('sw', { state: 1 }, t0 + 60 * MIN); // ON na 2 h
    h.record('sw', { state: 0 }, t0 + 180 * MIN);
    h.record('sw', { state: 1 }, now - 30 * MIN); // ON do teraz (30 min)
    h.record('sw', { linkquality: 110 }, now - 10 * MIN);

    const { stats, points } = h.query('sw', '24h', false, now);
    expect(stats.switch_on_count).toBe(2);
    expect(stats.on_time_ms).toBe(150 * MIN);
    expect(stats.last_state_change).toBe(new Date(now - 30 * MIN).toISOString());
    expect(stats.switch_since).toBe(new Date(t0).toISOString());
    expect(stats.avg_temp).toBeUndefined();
    expect(stats.avg_hum).toBeUndefined();
    expect(points.filter((p) => p.state !== null).map((p) => p.state)).toEqual(['ON', 'OFF', 'ON']);
  });

  it('czujnik bez stanu nie dostaje statystyk przełącznika', () => {
    db = new Db(':memory:');
    const h = new History(db);
    h.record('t', { temperature: 21 });
    expect(h.query('t', '24h', false).stats.switch_on_count).toBeUndefined();
  });
});
