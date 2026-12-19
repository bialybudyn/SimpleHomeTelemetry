import type { Db } from './db';
import type { EventBus } from './events';
import type { ArmState } from '../app/models/arm.models';

export type { ArmState };

export const ARM_KEY = 'alarm.armed';

/**
 * Uzbrojenie domu (wyjście z domu): jeden przełącznik dla całego panelu. Automatyzacje z zaznaczonym
 * „tylko gdy dom uzbrojony” działają wyłącznie wtedy; uzbrojenie i rozbrojenie mogą też same
 * uruchamiać automatyzacje (np. włączyć syrenę w kamerze).
 */
export class ArmService {
  private readonly listeners: ((s: ArmState) => void)[] = [];

  constructor(
    private readonly db: Db,
    private readonly events: EventBus,
    private readonly now: () => number = Date.now,
  ) {}

  get(): ArmState {
    const s = this.db.getSetting<Partial<ArmState> | null>(ARM_KEY, null);
    return { armed: s?.armed === true, since: typeof s?.since === 'string' ? s.since : null, by: typeof s?.by === 'string' ? s.by : null };
  }

  armed(): boolean {
    return this.get().armed;
  }

  /** Zmienia stan; zwraca nowy. Ten sam stan drugi raz nic nie robi (bez ponownego odpalania automatyzacji). */
  set(armed: boolean, by: string): ArmState {
    const cur = this.get();
    if (cur.armed === armed) return cur;
    const next: ArmState = { armed, since: new Date(this.now()).toISOString(), by: by.slice(0, 60) };
    this.db.setSetting(ARM_KEY, next);
    this.events.broadcast({ type: 'arm_state', state: next });
    console.log(`[ALARM] Dom ${armed ? 'uzbrojony' : 'rozbrojony'} (${next.by}).`);
    for (const fn of this.listeners) {
      try {
        fn(next);
      } catch (err) {
        console.warn('[ALARM] Błąd obsługi zmiany uzbrojenia:', err);
      }
    }
    return next;
  }

  onChange(fn: (s: ArmState) => void): void {
    this.listeners.push(fn);
  }
}
