import type { Db } from '../db';
import type { Notifier } from '../notifications';
import type { DeviceRegistry } from '../registry';
import type { Automation, SceneEnd, SceneRunInfo } from '../../app/models/automation.models';
import type { Device } from '../../app/models/telemetry.models';

const KEY = 'automations.running';
/** Tyle czujnik warunku może milczeć (np. restart Zigbee2MQTT), zanim scena skończy się bez niego. */
const LOST_MS = 10 * 60_000;
/** Ponowna próba wyłączenia nie częściej niż co tyle; urządzenie z pomiarem mocy zgłasza się co chwilę. */
const RETRY_MS = 15_000;
const ALERT_AFTER_TRIES = 3;
/** Polecenie przyjęte, a urządzenie wciąż zgłasza „włączone”: po tylu próbach odpuszczamy z alarmem. */
const MAX_CONFIRM_TRIES = 6;

interface OffCommand {
  deviceId: string;
  command: Record<string, unknown>;
  tries?: number;
  lastTry?: number;
  accepted?: boolean;
}

interface SceneRun extends SceneRunInfo {
  name: string;
  /** Kopia warunków z chwili startu — edycja sceny nie zmienia trwającej. */
  until: SceneEnd;
  off: OffCommand[];
}

interface Deps {
  db: Db;
  registry: DeviceRegistry;
  notifier: Notifier;
  /** Czy warunki końca są spełnione. */
  met: (until: SceneEnd) => boolean;
  /** Odwołuje akcje sceny, które jeszcze czekają na swoje opóźnienie. */
  cancelDelayed: (id: string) => void;
  /** Lista trwających scen się zmieniła (przyciski na Pulpicie). */
  onChange: () => void;
  onEnd: (id: string, reason: string) => void;
}

const num = (v: unknown): string => (typeof v === 'number' ? String(v).replace('.', ',') : String(v));

/**
 * Co wyłączyć na koniec: urządzenia, które scena włącza, a gdy tylko coś ustawia — grzanie, UV i inne
 * przełączniki wentylatora oraz nastawę głowicy (wraca do wartości sprzed sceny).
 */
export function offCommands(a: Pick<Automation, 'actions'>, device: (id: string) => Device | undefined): OffCommand[] {
  const out = new Map<string, Record<string, unknown>>();
  for (const act of a.actions) {
    if (act.kind !== 'device_command' || !act.deviceId) continue;
    const state = act.command['state'];
    if (state === 'OFF') {
      out.delete(act.deviceId);
      continue;
    }
    const cmd = { ...(out.get(act.deviceId) ?? {}) };
    if (state === 'ON') cmd['state'] = 'OFF';
    for (const [k, v] of Object.entries(act.command)) if (k.startsWith('fan_') && v === true) cmd[k] = false;
    const before = device(act.deviceId)?.current_heating_setpoint;
    if ('current_heating_setpoint' in act.command && typeof before === 'number') cmd['current_heating_setpoint'] = before;
    if (Object.keys(cmd).length) out.set(act.deviceId, cmd);
  }
  // Wyłączane urządzenie nie potrzebuje niczego więcej
  return [...out].map(([deviceId, command]) => ({ deviceId, command: command['state'] === 'OFF' ? { state: 'OFF' } : command }));
}

/**
 * Sceny „na żądanie” z automatycznym końcem: od naciśnięcia przycisku do spełnienia warunku
 * (np. temperatura z czujnika), limitu czasu albo ponownego naciśnięcia. Trwające sceny są w bazie,
 * więc restart panelu nie zostawia włączonego grzejnika.
 */
export class SceneRuns {
  private readonly runs: Map<string, SceneRun>;
  /** Urządzenia sceny widziane jako włączone — dopiero potem „wyłączone” znaczy: ktoś wyłączył ręcznie. */
  private readonly seenOn = new Map<string, Set<string>>();
  private readonly lostSince = new Map<string, number>();
  private readonly busy = new Set<string>();
  /** Sceny, których akcje jeszcze się wykonują: wyłączanie czeka, żeby późniejsze „włącz” go nie cofnęło. */
  private readonly starting = new Set<string>();

  constructor(private readonly d: Deps) {
    this.runs = new Map(Object.entries(d.db.getSetting<Record<string, SceneRun>>(KEY, {})));
  }

  list(): SceneRunInfo[] {
    return [...this.runs.values()].map(({ id, since, deadline, ending }) => ({ id, since, deadline, ...(ending ? { ending } : {}) }));
  }
  has(id: string): boolean {
    return this.runs.has(id);
  }

  /** Dlaczego nie ma sensu zaczynać (już ciepło, czujnik nie odpowiada); null = można. */
  blocked(until: SceneEnd): string | null {
    for (const c of until.items) {
      const dev = this.d.registry.get(c.deviceId);
      if (!dev || !this.d.registry.isOnline(dev)) return `${dev?.friendly_name ?? 'czujnik'} nie odpowiada`;
    }
    return this.d.met(until) && until.items.length ? `warunek już spełniony (${this.readings(until)})` : null;
  }

  begin(a: Automation): void {
    const now = Date.now();
    const until = structuredClone(a.until!);
    this.seenOn.delete(a.id);
    this.lostSince.delete(a.id);
    this.starting.add(a.id);
    this.runs.set(a.id, { id: a.id, name: a.name, since: now, deadline: now + until.maxMin * 60_000, until, off: offCommands(a, (id) => this.d.registry.get(id)) });
    this.save();
  }

  /** Akcje sceny wykonane. Gdy żadna nie wyszła i nic się nie włączyło, nie ma czego pilnować. */
  async started(id: string, allFailed: boolean): Promise<void> {
    this.starting.delete(id);
    const run = this.runs.get(id);
    if (!run) return;
    if (allFailed && !run.ending && !run.off.some((o) => this.d.registry.get(o.deviceId)?.state === 'ON')) this.drop(run);
    else if (run.ending) await this.switchOff(run);
  }

  async stop(id: string, reason: string): Promise<boolean> {
    const run = this.runs.get(id);
    if (!run) return false;
    await this.end(run, reason);
    return true;
  }

  /** Czy zmiana tego urządzenia może zakończyć którąś scenę. */
  concerns(deviceId: string): boolean {
    for (const r of this.runs.values()) if (r.until.items.some((c) => c.deviceId === deviceId) || r.off.some((o) => o.deviceId === deviceId)) return true;
    return false;
  }

  async check(): Promise<void> {
    await Promise.all([...this.runs.values()].map((r) => this.checkOne(r)));
  }

  private async checkOne(run: SceneRun): Promise<void> {
    if (run.ending) return this.switchOff(run);
    const now = Date.now();
    const { items, maxMin } = run.until;
    if (items.length && this.d.met(run.until)) return this.end(run, `warunek spełniony (${this.readings(run.until)})`);
    if (now >= run.deadline) return this.end(run, `minął limit ${maxMin} min`, items.length > 0);
    if (this.switchedOffByHand(run)) {
      run.off = [];
      return this.end(run, 'wyłączono ręcznie');
    }
    if (!this.unreachable(run.until)) this.lostSince.delete(run.id);
    else {
      const since = this.lostSince.get(run.id) ?? now;
      this.lostSince.set(run.id, since);
      if (now - since >= LOST_MS) return this.end(run, 'czujnik nie odpowiada', true);
    }
  }

  private unreachable(until: SceneEnd): boolean {
    const lost = until.items.map((c) => {
      const dev = this.d.registry.get(c.deviceId);
      return !dev || !this.d.registry.isOnline(dev);
    });
    return lost.length > 0 && (until.logic === 'OR' ? lost.every(Boolean) : lost.some(Boolean));
  }

  private switchedOffByHand(run: SceneRun): boolean {
    const seen = this.seenOn.get(run.id) ?? new Set<string>();
    this.seenOn.set(run.id, seen);
    for (const o of run.off) if (this.d.registry.get(o.deviceId)?.state === 'ON') seen.add(o.deviceId);
    return run.off.length > 0 && run.off.every((o) => o.command['state'] === 'OFF' && seen.has(o.deviceId) && this.d.registry.get(o.deviceId)?.state === 'OFF');
  }

  private async end(run: SceneRun, reason: string, warn = false): Promise<void> {
    if (run.ending) return;
    run.ending = reason;
    this.d.cancelDelayed(run.id);
    this.save();
    if (warn) this.d.notifier.system('automation', 'warning', run.name, `Scena zakończona: ${reason}.`);
    await this.switchOff(run);
  }

  private async switchOff(run: SceneRun): Promise<void> {
    if (this.busy.has(run.id) || this.starting.has(run.id)) return;
    this.busy.add(run.id);
    try {
      const left: OffCommand[] = [];
      for (const o of run.off) if (!(await this.sendOff(run, o))) left.push(o);
      run.off = left;
      if (left.length) this.d.db.setSetting(KEY, Object.fromEntries(this.runs));
      else this.drop(run);
    } finally {
      this.busy.delete(run.id);
    }
  }

  /** true = załatwione: urządzenie wyłączone, usunięte albo odpuszczone po wielu próbach. */
  private async sendOff(run: SceneRun, o: OffCommand): Promise<boolean> {
    const dev = this.d.registry.get(o.deviceId);
    const driver = dev && this.d.registry.driverFor(dev);
    if (!dev || dev.is_deleted || !driver) return true;
    const power = o.command['state'] === 'OFF';
    // Telewizor traktuje „wyłącz” jak przycisk pilota, więc wyłączonego nie ruszamy
    if (power && dev.state === 'OFF' && (o.accepted || dev.driver === 'tv')) return true;
    const now = Date.now();
    if (o.lastTry && now - o.lastTry < RETRY_MS) return false;
    o.lastTry = now;
    o.tries = (o.tries ?? 0) + 1;
    const res = await driver.sendCommand(dev, o.command).catch((e: unknown) => ({ success: false, message: e instanceof Error ? e.message : String(e) }));
    o.accepted = res.success;
    if (res.success && (!power || this.d.registry.get(o.deviceId)?.state !== 'ON')) return true;
    if (o.tries === ALERT_AFTER_TRIES) {
      this.d.notifier.system('automation', 'critical', `${dev.friendly_name}: nie udało się wyłączyć`, `Scena „${run.name}” się skończyła, a urządzenie może nadal działać. Panel próbuje dalej. Sprawdź je albo wyłącz ręcznie.`);
    }
    return res.success && o.tries >= MAX_CONFIRM_TRIES;
  }

  private drop(run: SceneRun): void {
    this.runs.delete(run.id);
    this.seenOn.delete(run.id);
    this.lostSince.delete(run.id);
    this.save();
    if (run.ending) this.d.onEnd(run.id, run.ending);
  }

  private save(): void {
    this.d.db.setSetting(KEY, Object.fromEntries(this.runs));
    this.d.onChange();
  }

  private readings(until: SceneEnd): string {
    return until.items
      .map((c) => {
        const dev = this.d.registry.get(c.deviceId) as unknown as Record<string, unknown> | undefined;
        return `${dev?.['friendly_name'] ?? c.deviceId}: ${num(dev?.[c.attribute] ?? '—')}`;
      })
      .join(', ');
  }
}
