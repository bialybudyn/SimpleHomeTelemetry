import type { Device } from './telemetry.models';

/** Co robot odkurzający teraz robi — wspólne dla kafelka i serwera. */
export type VacuumActivity = 'cleaning' | 'returning' | 'charging' | 'charged' | 'paused' | 'sleep' | 'idle';

export const VACUUM_ACTIVITY_LABELS: Record<VacuumActivity, string> = {
  cleaning: 'Sprząta',
  returning: 'Wraca do bazy',
  charging: 'W bazie, ładuje się',
  charged: 'W bazie, naładowany',
  paused: 'Wstrzymany',
  sleep: 'Uśpiony',
  idle: 'Czeka',
};

/**
 * Stan z DP „status”. Nazwy różnią się między modelami i wielkością liter (chmura: „charge_done”,
 * E30 lokalnie: „Standby”, „Charging_Base”), dlatego dopasowujemy po fragmencie.
 */
export function vacuumActivity(d: Pick<Device, 'vacuum_status' | 'state'>): VacuumActivity {
  const s = (d.vacuum_status ?? '').toLowerCase();
  if (/charge_?done|full/.test(s)) return 'charged';
  if (/goto_?charge|charge_?go|to_?charge|dock/.test(s)) return 'returning';
  if (/charg/.test(s)) return 'charging';
  if (/pause/.test(s)) return 'paused';
  if (/clean|sweep|mop|goto_?pos|pos_/.test(s)) return 'cleaning';
  if (d.state === 'ON') return 'cleaning';
  return /sleep/.test(s) ? 'sleep' : 'idle';
}

export const VACUUM_SUCTION_LABELS: Record<string, string> = {
  closed: 'Bez ssania',
  gentle: 'Delikatne',
  quiet: 'Ciche',
  normal: 'Normalne',
  strong: 'Mocne',
};

/** Tryby sprzątania pokazywane na kafelku (reszta z listy Tuya to stany pośrednie albo wymaga mapy). */
export const VACUUM_MODE_LABELS: Record<string, string> = {
  smart: 'Auto',
  wall_follow: 'Krawędzie',
  spiral: 'Punktowo',
};

/** Bity DP „fault” (układ standardowy Tuya dla robotów, potwierdzony dla Kyvol E30 w projekcie tuya-local). */
const FAULTS = ['szczotka boczna', 'szczotka główna', 'lewe koło', 'prawe koło', 'pojemnik na kurz', 'robot uniesiony', 'zderzak'];

export function vacuumFaultText(fault: number | null | undefined): string {
  if (!fault) return '';
  const names = FAULTS.filter((_, i) => fault & (1 << i));
  return names.length ? names.join(', ') : `kod ${fault}`;
}

/** Części z licznikiem zużycia, który zeruje się po wymianie. */
export const VACUUM_PARTS = ['edge_brush', 'roll_brush', 'filter'] as const;

/** Jedno zapisane sprzątanie. */
export interface VacuumRun {
  id: number;
  started: string;
  /** null = jeszcze trwa. */
  ended: string | null;
  minutes: number;
  /** Sprzątnięty metraż (m²); null, gdy robot go nie podał. */
  area: number | null;
  batteryUsed: number | null;
  /** done = wrócił do bazy, stopped = stanął poza bazą, fault = stanął z błędem, null = trwa. */
  result: 'done' | 'stopped' | 'fault' | null;
  fault: number;
}
