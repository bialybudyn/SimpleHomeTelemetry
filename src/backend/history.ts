import type { Db } from './db';
import type { HistoryStats, TelemetryPoint } from '../app/models/telemetry.models';

/** Każda próbka to osobne zdarzenie (kliknięcie) — bez pomijania powtórzeń. */
const ALWAYS_KEYS = new Set(['click']);
const HOUR = 3600_000;
/** Ta sama wartość nie jest zapisywana częściej niż co tyle ms (oszczędza miejsce). */
const SAME_VALUE_INTERVAL = 5 * 60_000;

export const RANGE_MS: Record<string, number> = {
  '1h': HOUR,
  '6h': 6 * HOUR,
  '24h': 24 * HOUR,
  '7d': 7 * 24 * HOUR,
  '30d': 30 * 24 * HOUR,
  '90d': 90 * 24 * HOUR,
  '360d': 360 * 24 * HOUR,
  '720d': 720 * 24 * HOUR,
};

/** Klucze atrybutów zdarzeniowych — dla nich zwracamy surowe zmiany, a nie średnie. */
const EVENT_KEYS = new Set(['contact', 'occupancy', 'presence', 'water_leak', 'smoke', 'state', 'click']);

/**
 * Historia telemetrii: surowe próbki (krótka retencja) + agregaty godzinowe (długa retencja).
 */
export class History {
  private last = new Map<string, { ts: number; value: number }>();

  constructor(private readonly db: Db) {}

  record(device: string, samples: Record<string, number>, ts = Date.now()): void {
    const insertSample = this.db.sql.prepare('INSERT INTO samples (device, key, ts, value) VALUES (?, ?, ?, ?)');
    const upsertHourly = this.db.sql.prepare(`
      INSERT INTO hourly (device, key, hour, sum, min, max, count) VALUES (?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT(device, key, hour) DO UPDATE SET
        sum = sum + excluded.sum,
        min = MIN(min, excluded.min),
        max = MAX(max, excluded.max),
        count = count + 1
    `);
    const hour = Math.floor(ts / HOUR) * HOUR;
    for (const [key, value] of Object.entries(samples)) {
      const cacheKey = `${device}\u0000${key}`;
      const prev = this.last.get(cacheKey);
      // Agregat godzinowy dostaje każdą próbkę — pomijanie powtórzeń zawyżało średnią na rzecz
      // wartości zmiennych (np. krótkie skoki mocy przy długim, stałym 0 W)
      upsertHourly.run(device, key, hour, value, value, value);
      // Zdarzenia (kliknięcia przycisku) zapisujemy zawsze — dwa „pojedyncze” z rzędu to dwa kliknięcia
      if (!ALWAYS_KEYS.has(key) && prev && prev.value === value && ts - prev.ts < SAME_VALUE_INTERVAL) continue;
      this.last.set(cacheKey, { ts, value });
      insertSample.run(device, key, ts, value);
    }
  }

  /** Usuwa stare dane zgodnie z retencją. */
  prune(rawRetentionDays: number, hourlyRetentionDays: number, now = Date.now()): void {
    this.db.sql.prepare('DELETE FROM samples WHERE ts < ?').run(now - rawRetentionDays * 24 * HOUR);
    this.db.sql.prepare('DELETE FROM hourly WHERE hour < ?').run(now - hourlyRetentionDays * 24 * HOUR);
  }

  deleteDevice(device: string): void {
    this.db.sql.prepare('DELETE FROM samples WHERE device = ?').run(device);
    this.db.sql.prepare('DELETE FROM hourly WHERE device = ?').run(device);
    this.db.sql.prepare('DELETE FROM vacuum_runs WHERE device = ?').run(device);
    for (const k of this.last.keys()) if (k.startsWith(`${device}\u0000`)) this.last.delete(k);
  }

  renameDevice(from: string, to: string): void {
    this.db.sql.prepare('UPDATE samples SET device = ? WHERE device = ?').run(to, from);
    this.db.sql.prepare('UPDATE OR REPLACE hourly SET device = ? WHERE device = ?').run(to, from);
  }

  clear(): void {
    this.db.sql.exec('DELETE FROM samples; DELETE FROM hourly; DELETE FROM vacuum_runs;');
    this.last.clear();
  }

  /**
   * Zwraca historię w formacie oczekiwanym przez frontend (TelemetryPoint[] + statystyki).
   * Zakresy do 7 dni korzystają z surowych próbek, dłuższe z agregatów godzinowych.
   */
  query(device: string, range: string, eventSensor: boolean, now = Date.now()) {
    const span = RANGE_MS[range] ?? RANGE_MS['24h'];
    const from = now - span;
    const useRaw = span <= RANGE_MS['7d'] || eventSensor;
    const targetPoints = 150;
    const bucket = Math.max(useRaw ? 60_000 : HOUR, Math.ceil(span / targetPoints));

    type Row = { key: string; ts: number; value: number; min?: number; max?: number; n?: number };
    let rows: Row[];
    if (useRaw) {
      rows = this.db.sql
        .prepare('SELECT key, ts, value FROM samples WHERE device = ? AND ts >= ? ORDER BY ts')
        .all(device, from) as Row[];
    } else {
      rows = this.db.sql
        .prepare('SELECT key, hour AS ts, sum / count AS value, min, max, count AS n FROM hourly WHERE device = ? AND hour >= ? ORDER BY hour')
        .all(device, from) as Row[];
    }

    // Grupowanie w kubełki czasowe; zdarzenia (kontakt, ruch, stan) bez uśredniania
    const buckets = new Map<number, Map<string, { sum: number; n: number; last: number }>>();
    const events: { ts: number; key: string; value: number }[] = [];
    const stats = new Map<string, { min: number; max: number; sum: number; n: number }>();

    for (const r of rows) {
      const s = stats.get(r.key) ?? { min: Infinity, max: -Infinity, sum: 0, n: 0 };
      s.min = Math.min(s.min, r.min ?? r.value);
      s.max = Math.max(s.max, r.max ?? r.value);
      // Agregat godzinowy waży tyle, ile próbek zawiera — średnia i liczba próbek są wtedy prawdziwe
      const weight = r.n ?? 1;
      s.sum += r.value * weight;
      s.n += weight;
      stats.set(r.key, s);

      if (EVENT_KEYS.has(r.key) && useRaw) {
        events.push({ ts: r.ts, key: r.key, value: r.value });
        continue;
      }
      const b = Math.floor(r.ts / bucket) * bucket;
      const m = buckets.get(b) ?? new Map();
      const agg = m.get(r.key) ?? { sum: 0, n: 0, last: r.value };
      agg.sum += r.value;
      agg.n++;
      agg.last = r.value;
      m.set(r.key, agg);
      buckets.set(b, m);
    }

    const points: TelemetryPoint[] = [];
    let id = 1;
    for (const [ts, m] of [...buckets.entries()].sort((a, b) => a[0] - b[0])) {
      const values: Record<string, number> = {};
      for (const [k, a] of m) values[k] = Math.round((a.sum / a.n) * 100) / 100;
      points.push(toPoint(id++, device, ts, values));
    }
    for (const e of events) {
      points.push(toPoint(id++, device, e.ts, { [e.key]: e.value }));
    }
    points.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

    const result = buildStats(stats, events);
    if (stats.has('state')) Object.assign(result, this.switchStats(device, from, now));
    return { points, stats: result };
  }

  /**
   * Przełączniki i gniazdka: liczba załączeń, czas włączenia i ostatnia zmiana stanu.
   * Liczone z surowych próbek stanu ważonych czasem (stan sprzed zakresu bierzemy z ostatniej
   * wcześniejszej próbki). Starszych niż retencja surowych próbek już nie ma — wtedy `switch_since` jest późniejsze niż początek zakresu.
   */
  switchStats(device: string, from: number, now = Date.now()): Partial<HistoryStats> {
    const rows = this.db.sql
      .prepare("SELECT ts, value FROM samples WHERE device = ? AND key = 'state' AND ts >= ? ORDER BY ts")
      .all(device, from) as { ts: number; value: number }[];
    const before = this.db.sql
      .prepare("SELECT ts, value FROM samples WHERE device = ? AND key = 'state' AND ts < ? ORDER BY ts DESC LIMIT 1")
      .get(device, from) as { ts: number; value: number } | undefined;
    if (rows.length === 0 && !before) return {};

    let on = before ? before.value >= 0.5 : null;
    let since = before ? from : rows[0].ts;
    let cursor = since;
    let onTime = 0;
    let onCount = 0;
    let lastChange: number | undefined;
    for (const r of rows) {
      const v = r.value >= 0.5;
      if (on === true) onTime += r.ts - cursor;
      if (on !== null && v !== on) {
        lastChange = r.ts;
        if (v) onCount++;
      }
      on = v;
      cursor = r.ts;
    }
    if (on === true) onTime += now - cursor;
    const span = Math.max(1, now - since);
    return {
      switch_on_count: onCount,
      on_time_ms: onTime,
      on_ratio: Math.round((onTime / span) * 1000) / 1000,
      switch_since: new Date(since).toISOString(),
      last_state_change: lastChange ? new Date(lastChange).toISOString() : undefined,
    };
  }

  /**
   * Zużycie energii w kolejnych dniach (czas lokalny serwera) z agregatów godzinowych.
   * Najpewniejszy jest licznik narastający `total_energy`: dzień = przyrost licznika, niezależnie od tego,
   * o której urządzenie zeruje swój licznik dzienny. Bez niego bierzemy maksimum `energy_today` z dnia.
   */
  dailyEnergy(device: string, days: number, now = Date.now()): { day: string; energy: number }[] {
    const from = now - (days + 1) * 24 * HOUR;
    const rows = this.db.sql
      .prepare(
        "SELECT key, hour AS ts, min, max FROM hourly WHERE device = ? AND key IN ('total_energy', 'energy_today') AND hour >= ? ORDER BY hour",
      )
      .all(device, from) as { key: string; ts: number; min: number; max: number }[];
    const key = rows.some((r) => r.key === 'total_energy') ? 'total_energy' : 'energy_today';
    const perDay = new Map<string, { min: number; max: number }>();
    for (const r of rows) {
      if (r.key !== key) continue;
      const day = localDay(r.ts);
      const d = perDay.get(day) ?? { min: Infinity, max: -Infinity };
      d.min = Math.min(d.min, r.min);
      d.max = Math.max(d.max, r.max);
      perDay.set(day, d);
    }
    const out: { day: string; energy: number }[] = [];
    let prevMax: number | null = null;
    for (const [day, d] of [...perDay.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      let energy = d.max;
      if (key === 'total_energy') {
        // Po wyzerowaniu licznika (np. reset urządzenia) przyrost liczymy tylko w obrębie dnia
        energy = prevMax !== null && d.max >= prevMax ? d.max - prevMax : d.max - d.min;
        prevMax = d.max;
      }
      out.push({ day, energy: Math.round(energy * 1000) / 1000 });
    }
    return out.filter((d) => d.day > localDay(now - days * 24 * HOUR));
  }
}

/** Data YYYY-MM-DD w strefie czasowej serwera. */
function localDay(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function pick(values: Record<string, number>, ...keys: string[]): number | null {
  for (const k of keys) if (values[k] !== undefined) return values[k];
  return null;
}

function toPoint(id: number, device: string, ts: number, values: Record<string, number>): TelemetryPoint {
  const bool = (k: string) => (values[k] === undefined ? null : values[k] >= 0.5);
  const state = values['state'];
  return {
    id,
    device_ieee: device,
    timestamp: new Date(ts).toISOString(),
    temperature: pick(values, 'temperature', 'local_temperature'),
    humidity: pick(values, 'humidity'),
    battery: pick(values, 'battery'),
    linkquality: pick(values, 'linkquality'),
    power: pick(values, 'power'),
    voltage: pick(values, 'voltage'),
    current: pick(values, 'current'),
    energy: pick(values, 'energy'),
    setpoint: pick(values, 'occupied_heating_setpoint', 'current_heating_setpoint'),
    state: state === undefined ? null : state >= 0.5 ? 'ON' : 'OFF',
    contact: bool('contact'),
    occupancy: values['occupancy'] !== undefined ? bool('occupancy') : bool('presence'),
    water_leak: bool('water_leak'),
    values,
  } as TelemetryPoint;
}

function buildStats(
  stats: Map<string, { min: number; max: number; sum: number; n: number }>,
  events: { ts: number; key: string; value: number }[],
): HistoryStats {
  const r1 = (v: number) => Math.round(v * 10) / 10;
  const t = stats.get('temperature') ?? stats.get('local_temperature');
  const h = stats.get('humidity');
  const p = stats.get('power');
  const count = [...stats.values()].reduce((acc, s) => Math.max(acc, s.n), 0);
  let lastEvent: string | undefined;
  let motion = 0;
  let open = 0;
  let leak = 0;
  for (const e of events) {
    if ((e.key === 'occupancy' || e.key === 'presence') && e.value === 1) motion++;
    else if (e.key === 'contact' && e.value === 0) open++;
    else if (e.key === 'water_leak' && e.value === 1) leak++;
    else continue;
    lastEvent = new Date(e.ts).toISOString();
  }
  if (count === 0) return {};
  return {
    count,
    min_temp: t ? r1(t.min) : undefined,
    max_temp: t ? r1(t.max) : undefined,
    avg_temp: t ? r1(t.sum / t.n) : undefined,
    min_hum: h ? r1(h.min) : undefined,
    max_hum: h ? r1(h.max) : undefined,
    avg_hum: h ? r1(h.sum / h.n) : undefined,
    avg_power: p ? r1(p.sum / p.n) : undefined,
    max_power: p ? r1(p.max) : undefined,
    motion_count: motion,
    open_count: open,
    leak_count: leak,
    last_event_time: lastEvent,
  };
}
