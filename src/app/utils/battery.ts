import type { Device } from '../models/telemetry.models';
import { vacuumActivity } from '../models/vacuum.models';

/**
 * Czy słaba bateria wymaga działania domownika. Robot odkurzający sam wraca się naładować,
 * więc liczy się dopiero wtedy, gdy stoi poza bazą (nie sprząta, nie wraca i nie ładuje się).
 */
export function batteryNeedsAttention(d: Pick<Device, 'battery' | 'category' | 'vacuum_status' | 'state'>, limit: number): boolean {
  if (d.battery === undefined || d.battery === null || d.battery > limit) return false;
  return d.category !== 'vacuum' || ['idle', 'paused', 'sleep'].includes(vacuumActivity(d));
}

/** Co zrobić ze słabą baterią. */
export function batteryAdvice(d: Pick<Device, 'category'>): string {
  return d.category === 'vacuum' ? 'odstaw do bazy' : 'wymień baterię';
}
