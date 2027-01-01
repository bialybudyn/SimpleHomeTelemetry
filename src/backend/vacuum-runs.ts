import type { Db } from './db';
import { DEFAULT_VACUUM_DP_MAP } from './drivers/tuya-vacuum';
import type { Device } from '../app/models/telemetry.models';
import { vacuumActivity, vacuumFaultText, type VacuumRun } from '../app/models/vacuum.models';

/** Robot stoi poza bazą dłużej niż tyle — uznajemy sprzątanie za przerwane. */
const STOPPED_MS = 30 * 60_000;
/** Tyle najdłużej może wracać do bazy (E30 szuka jej 30 min i dopiero wtedy staje). */
const RETURN_MS = 45 * 60_000;
/** Po tylu minutach stania poza bazą idzie powiadomienie (krótka pauza go nie wywołuje). */
const STRANDED_MS = 5 * 60_000;
/** W trakcie sprzątania robot odzywa się co kilkanaście sekund; taka cisza znaczy, że padł. */
const SILENT_MS = 20 * 60_000;
const TICK_MS = 60_000;
/** Limit nagrania surowych danych jednego sprzątania. */
const MAX_RAW = 20_000;

/** Metraż, jeśli ta wiadomość go zawiera (pole DP, z którego robot właśnie go podał). */
function areaOf(dev: Device, payload: unknown): number | null {
  if (!dev.vacuum_area || !payload || typeof payload !== 'object') return null;
  const dp = Object.entries(dev.tuya_dp_map ?? DEFAULT_VACUUM_DP_MAP).find(([, s]) => s.code === 'clean_area')?.[0];
  return dp && dp in payload ? dev.vacuum_area : null;
}

interface Active {
  id: number;
  started: number;
  /** Kiedy skończył sprzątać (ruszył do bazy albo stanął); null = wciąż sprząta. */
  cleaningEnd: number | null;
  /** Od kiedy stoi poza bazą; null = sprząta albo wraca. */
  standingSince: number | null;
  lastMessage: number;
  /** Powiadomienie o tym postoju już poszło. */
  notified: boolean;
  minutes: number | null;
  area: number | null;
  battery: number | null;
  fault: number;
  raw: [number, unknown][];
  rawDirty: boolean;
}

/**
 * Dziennik sprzątań robota. Robot sam nie pamięta historii, więc panel zapisuje każde sprzątanie:
 * od „sprząta” do powrotu do bazy. Obok zapisuje surowe dane z jazdy (`raw`), z których można
 * później odczytać trasę, jeśli dany model ją podaje.
 */
export class VacuumRuns {
  private readonly active = new Map<string, Active>();
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Robot stanął poza bazą (raz na postój). */
  onStranded?: (device: string, message: string) => void;

  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {
    const open = this.db.sql.prepare('SELECT id, device, started, minutes, area, battery_end, fault, raw FROM vacuum_runs WHERE ended IS NULL ORDER BY id').all() as unknown as {
      id: number; device: string; started: number; minutes: number | null; area: number | null; battery_end: number | null; fault: number; raw: string | null;
    }[];
    for (const r of open) {
      let raw: Active['raw'] = [];
      try {
        raw = r.raw ? (JSON.parse(r.raw) as Active['raw']) : [];
      } catch {
        // uszkodzone nagranie nie blokuje historii
      }
      this.active.set(r.device, { id: r.id, started: r.started, cleaningEnd: null, standingSince: null, lastMessage: this.now(), notified: false, minutes: r.minutes, area: r.area, battery: r.battery_end, fault: r.fault, raw, rawDirty: false });
    }
  }

  start(): void {
    this.stop();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const run of this.active.values()) this.flush(run);
  }

  /** Wiadomość z robota; `dev` ma już uwzględniony nowy stan. */
  onMessage(dev: Device, payload: unknown): void {
    if (dev.category !== 'vacuum') return;
    const t = this.now();
    const id = dev.ieee_address;
    const activity = vacuumActivity(dev);
    let run = this.active.get(id);
    if (!run) {
      if (activity !== 'cleaning') return;
      const res = this.db.sql
        .prepare('INSERT INTO vacuum_runs (device, started, battery_start, fault) VALUES (?, ?, ?, 0)')
        .run(id, t, dev.battery ?? null);
      run = { id: Number(res.lastInsertRowid), started: t, cleaningEnd: null, standingSince: null, lastMessage: t, notified: false, minutes: null, area: null, battery: dev.battery ?? null, fault: 0, raw: [], rawDirty: false };
      this.active.set(id, run);
    }
    run.lastMessage = t;
    if (run.raw.length < MAX_RAW) {
      run.raw.push([Math.round((t - run.started) / 100) / 10, payload]);
      run.rawDirty = true;
    }
    if (dev.battery != null && activity !== 'charging' && activity !== 'charged') run.battery = dev.battery;
    if (dev.vacuum_fault) run.fault |= dev.vacuum_fault;
    // Metraż tylko z wiadomości, która go niesie — w stanie wisi jeszcze ten z poprzedniego sprzątania
    const freshArea = areaOf(dev, payload);

    if (activity === 'cleaning') {
      run.cleaningEnd = null;
      run.standingSince = null;
      run.notified = false;
      // Licznik minut robota; na początku bywa w nim jeszcze czas z poprzedniego razu
      if (dev.vacuum_time && dev.vacuum_time <= (t - run.started) / 60_000 + 2) run.minutes = dev.vacuum_time;
      if (freshArea) run.area = freshArea;
      return;
    }
    run.cleaningEnd ??= t;
    if (activity === 'charging' || activity === 'charged') this.close(id, run, 'done');
    else if (activity === 'returning') run.standingSince = null;
    else run.standingSince ??= t;
  }

  private tick(): void {
    const t = this.now();
    for (const [device, run] of this.active) {
      const standing = run.standingSince !== null ? t - run.standingSince : 0;
      const lost = run.cleaningEnd !== null && run.standingSince === null && t - run.cleaningEnd > RETURN_MS;
      if (standing >= STRANDED_MS || lost) this.notifyStranded(device, run, 'Odstaw go do bazy.');
      else if (run.cleaningEnd === null && t - run.lastMessage >= SILENT_MS) this.notifyStranded(device, run, 'Zamilkł w trakcie sprzątania.');
      if (standing > STOPPED_MS || lost) this.close(device, run, run.fault ? 'fault' : 'stopped');
      else this.flush(run);
    }
  }

  private notifyStranded(device: string, run: Active, text: string): void {
    if (run.notified) return;
    run.notified = true;
    const parts = [text];
    if (run.battery != null) parts.push(`Bateria: ${run.battery}%.`);
    if (run.fault) parts.push(`Sprawdź: ${vacuumFaultText(run.fault)}.`);
    this.onStranded?.(device, parts.join(' '));
  }

  private flush(run: Active): void {
    if (!run.rawDirty) return;
    run.rawDirty = false;
    this.db.sql.prepare('UPDATE vacuum_runs SET minutes = ?, area = ?, battery_end = ?, fault = ?, raw = ? WHERE id = ?').run(run.minutes, run.area, run.battery, run.fault, JSON.stringify(run.raw), run.id);
  }

  private close(device: string, run: Active, result: 'done' | 'stopped' | 'fault'): void {
    run.rawDirty = true;
    this.flush(run);
    this.db.sql.prepare('UPDATE vacuum_runs SET ended = ?, result = ? WHERE id = ?').run(run.cleaningEnd ?? this.now(), result, run.id);
    this.active.delete(device);
  }

  list(device: string, limit = 60): VacuumRun[] {
    const rows = this.db.sql
      .prepare('SELECT id, started, ended, minutes, area, battery_start, battery_end, result, fault FROM vacuum_runs WHERE device = ? ORDER BY started DESC LIMIT ?')
      .all(device, limit) as unknown as { id: number; started: number; ended: number | null; minutes: number | null; area: number | null; battery_start: number | null; battery_end: number | null; result: VacuumRun['result']; fault: number }[];
    return rows.map((r) => ({
      id: r.id,
      started: new Date(r.started).toISOString(),
      ended: r.ended ? new Date(r.ended).toISOString() : null,
      minutes: r.minutes ?? Math.max(1, Math.round(((r.ended ?? this.now()) - r.started) / 60_000)),
      area: r.area,
      batteryUsed: r.battery_start != null && r.battery_end != null ? Math.max(0, r.battery_start - r.battery_end) : null,
      result: r.ended ? r.result : null,
      fault: r.fault,
    }));
  }
}
