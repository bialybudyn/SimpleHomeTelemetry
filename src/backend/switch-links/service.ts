/**
 * Połączenia włącznik → sterownik dopuszkowy.
 * - przycisk bezprzewodowy (np. SNZB-01P): zdarzenie `device_action` (single / double / long),
 * - włącznik z własnym stanem (przekaźnik, włącznik ścienny): zmiana `state` z `device_updated`,
 * - tryb „lustro”: zmiana dowolnego z urządzeń ustawia pozostałe.
 * Zmiany wywołane przez sam panel nie są rozsyłane dalej (ochrona przed pętlą).
 * Gdy połączenie zapisano w sieci Zigbee (bind), kliknięcia obsługuje sama sieć (patrz `panelHandles`).
 */
import type { Db } from '../db';
import type { EventBus } from '../events';
import type { DeviceRegistry } from '../registry';
import { panelHandles, type SwitchLink, type SwitchLinkMode } from '../../app/models/switch-link.models';

/** Przez tyle ms zmiana stanu zgodna z poleceniem panelu jest uznawana za skutek tego polecenia. */
const ECHO_MS = 6000;

type OnOff = 'ON' | 'OFF';

const stateOf = (v: unknown): OnOff | null => {
  const s = String(v ?? '').toUpperCase();
  return s === 'ON' ? 'ON' : s === 'OFF' ? 'OFF' : null;
};

/** Stan docelowy sterownika dla danego trybu (null = nic nie rób). */
export function desiredState(mode: SwitchLinkMode, current: OnOff | null, sourceState: OnOff | null, action?: string): OnOff | null {
  switch (mode) {
    case 'on':
      return 'ON';
    case 'off':
      return 'OFF';
    case 'toggle':
      return current === 'ON' ? 'OFF' : 'ON';
    case 'follow':
    case 'mirror': {
      if (sourceState) return sourceState;
      // Pilot z akcjami on/off (bez własnego stanu)
      if (action === 'on' || action === 'off') return action.toUpperCase() as OnOff;
      return current === 'ON' ? 'OFF' : 'ON';
    }
  }
}

export class SwitchLinkService {
  private links: SwitchLink[];
  private unsub: (() => void) | null = null;
  private readonly lastState = new Map<string, OnOff>();
  private readonly expected = new Map<string, { state: OnOff; until: number }>();

  constructor(
    private readonly db: Db,
    private readonly registry: DeviceRegistry,
    private readonly events: EventBus,
  ) {
    const list = this.db.getSetting<SwitchLink[]>('switch_links', []);
    this.links = Array.isArray(list) ? list : [];
  }

  list(): SwitchLink[] {
    return this.links;
  }
  get(id: string): SwitchLink | undefined {
    return this.links.find((l) => l.id === id);
  }
  create(l: SwitchLink): SwitchLink {
    this.links.push(l);
    this.persist();
    return l;
  }
  update(id: string, patch: Partial<SwitchLink>): SwitchLink | undefined {
    const l = this.get(id);
    if (!l) return undefined;
    Object.assign(l, patch, { id });
    this.persist();
    return l;
  }
  remove(id: string): SwitchLink | undefined {
    const i = this.links.findIndex((l) => l.id === id);
    if (i < 0) return undefined;
    const [l] = this.links.splice(i, 1);
    this.persist();
    return l;
  }
  persist(): void {
    this.db.setSetting('switch_links', this.links);
  }

  start(): void {
    this.stop();
    for (const d of this.registry.all()) {
      const s = stateOf(d.state);
      if (s) this.lastState.set(d.ieee_address, s);
    }
    this.unsub = this.events.subscribe((ev) => void this.onEvent(ev));
  }
  stop(): void {
    this.unsub?.();
    this.unsub = null;
  }

  /** Obsługa zdarzeń (publiczna dla testów). */
  async onEvent(ev: Record<string, unknown>): Promise<void> {
    if (ev['type'] === 'device_action') {
      const id = ev['device_ieee'];
      const action = ev['action'];
      if (typeof id !== 'string' || typeof action !== 'string') return;
      for (const l of this.links) {
        if (!l.enabled || l.sourceId !== id || !panelHandles(l, action, this.registry.get(id)?.exposes)) continue;
        for (const rule of l.rules) {
          if (rule.trigger.kind === 'action' && rule.trigger.action === action) await this.apply(l, rule.mode, l.targetIds, null, action);
        }
      }
      return;
    }
    if (ev['type'] !== 'device_updated') return;
    const dev = ev['device'] as Record<string, unknown> | undefined;
    const id = dev?.['ieee_address'];
    if (typeof id !== 'string') return;
    const now = stateOf(dev!['state']);
    if (!now) return;
    const prev = this.lastState.get(id);
    this.lastState.set(id, now);
    if (!prev || prev === now) return;

    // Zmiana wywołana przez nasze polecenie — nie rozsyłamy jej dalej
    const exp = this.expected.get(id);
    if (exp && exp.until > Date.now() && exp.state === now) {
      this.expected.delete(id);
      return;
    }

    for (const l of this.links) {
      if (!l.enabled) continue;
      for (const rule of l.rules) {
        if (rule.trigger.kind !== 'state') continue;
        if (l.sourceId === id) {
          await this.apply(l, rule.mode, l.targetIds, now);
        } else if (rule.mode === 'mirror' && l.targetIds.includes(id)) {
          await this.apply(l, 'mirror', [l.sourceId, ...l.targetIds.filter((t) => t !== id)], now);
        }
      }
    }
  }

  private async apply(l: SwitchLink, mode: SwitchLinkMode, targets: string[], sourceState: OnOff | null, action?: string): Promise<void> {
    const results: string[] = [];
    for (const tid of targets) {
      const dev = this.registry.get(tid);
      const driver = dev ? this.registry.driverFor(dev) : undefined;
      if (!dev || !driver) {
        results.push(`${tid}: nieznane urządzenie`);
        continue;
      }
      const current = stateOf(dev.state);
      const want = desiredState(mode, current, sourceState, action);
      if (!want || want === current) continue;
      this.expected.set(tid, { state: want, until: Date.now() + ECHO_MS });
      const res = await driver.sendCommand(dev, { state: want });
      results.push(`${dev.friendly_name} → ${want === 'ON' ? 'włącz' : 'wyłącz'}${res.success ? '' : ` (${res.message})`}`);
    }
    if (results.length === 0) return;
    l.lastRun = new Date().toISOString();
    l.lastResult = results.join('; ');
    this.persist();
    this.events.broadcast({ type: 'automation_ran', id: l.id, name: l.name, result: l.lastResult, timestamp: l.lastRun });
  }
}
