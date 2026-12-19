import type { Db } from './db';
import type { EventBus } from './events';
import type { ArmService } from './arm';
import type { Device } from '../app/models/telemetry.models';
import { cameraSensorActive, isOpenSensor } from '../app/models/telemetry.models';
import { ALARM_DEFAULTS, type AlarmConfig, type AlarmPhase, type AlarmStatus } from '../app/models/arm.models';

export const ALARM_CONFIG_KEY = 'alarm.config';
const LAST_ALARM_KEY = 'alarm.last';

export interface AlarmDeps {
  devices: () => Device[];
  /** Powiadomienie (panel + e-mail/Telegram/push). */
  notify: (level: 'critical' | 'warning' | 'info', subject: string, message: string) => void;
  /** Alarm dźwiękowy kamery (Sonoff — odstraszanie, Hanwha — wyjście alarmowe). */
  cameraAlarm: (cameraId: string, on: boolean) => Promise<unknown>;
  /** Komunikat na telewizorach. */
  announce?: (text: string) => void;
  /** Automatyzacje z wyzwalaczem „alarm”. */
  onAlarm?: (sensor: string) => void;
}

const clampInt = (v: unknown, min: number, max: number, def: number) => {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : def;
  return Math.min(max, Math.max(min, n));
};

/** Sprawdza i porządkuje konfigurację z panelu. */
export function normalizeAlarmConfig(input: unknown): AlarmConfig {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const seen = new Set<string>();
  const sensors = (Array.isArray(o['sensors']) ? o['sensors'] : [])
    .map((s) => (s && typeof s === 'object' ? (s as Record<string, unknown>) : {}))
    .filter((s) => typeof s['id'] === 'string' && s['id'] && s['id'].length <= 100 && !seen.has(s['id']) && seen.add(s['id']))
    .slice(0, 100)
    .map((s) => ({ id: s['id'] as string, delayed: s['delayed'] === true }));
  const cams = new Set<string>();
  const cameraIds = (Array.isArray(o['cameraIds']) ? o['cameraIds'] : []).filter(
    (c): c is string => typeof c === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(c) && !cams.has(c) && !!cams.add(c),
  );
  return {
    sensors,
    exitDelaySec: clampInt(o['exitDelaySec'], 0, 300, ALARM_DEFAULTS.exitDelaySec),
    entryDelaySec: clampInt(o['entryDelaySec'], 0, 300, ALARM_DEFAULTS.entryDelaySec),
    sirenSec: clampInt(o['sirenSec'], 10, 1800, ALARM_DEFAULTS.sirenSec),
    cameraIds,
    panelSiren: o['panelSiren'] !== false,
    announce: o['announce'] !== false,
  };
}

/**
 * Alarm domu: przy uzbrojonym domu otwarcie okna/drzwi albo ruch na wybranych czujnikach wywołuje
 * alarm — powiadomienie krytyczne, syrena w panelach, alarm dźwiękowy kamer, komunikat na TV
 * i automatyzacje z wyzwalaczem „alarm”. Po uzbrojeniu jest czas na wyjście; czujniki „opóźnione”
 * (drzwi wejściowe) dają czas na rozbrojenie po wejściu. Syrena trwa `sirenSec`, potem dom dalej czuwa.
 */
export class AlarmSystem {
  private phase: AlarmPhase = 'off';
  private until: number | null = null;
  private sensor: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly last = new Map<string, boolean>();
  private unsub: (() => void) | null = null;
  /** Kamery włączone przez ten alarm (do wyłączenia po syrenie / rozbrojeniu). */
  private camerasOn: string[] = [];

  constructor(
    private readonly db: Db,
    private readonly events: EventBus,
    private readonly arm: ArmService,
    private readonly deps: AlarmDeps,
    private readonly now: () => number = Date.now,
  ) {
    arm.onChange((s) => (s.armed ? this.beginExit() : this.disarmed()));
  }

  start(): void {
    if (this.unsub) return;
    for (const d of this.deps.devices()) this.last.set(d.ieee_address, cameraSensorActive(d));
    // Restart serwera przy uzbrojonym domu: od razu czuwa (bez ponownego odliczania)
    if (this.arm.armed()) this.setPhase('armed', null, null);
    this.unsub = this.events.subscribe((ev) => {
      if (ev['type'] === 'device_updated' && ev['device']) this.onDevice(ev['device'] as Device);
    });
  }

  stop(): void {
    this.unsub?.();
    this.unsub = null;
    this.clearTimer();
  }

  config(): AlarmConfig {
    return normalizeAlarmConfig(this.db.getSetting<unknown>(ALARM_CONFIG_KEY, ALARM_DEFAULTS));
  }

  saveConfig(input: unknown): AlarmConfig {
    const cfg = normalizeAlarmConfig(input);
    this.db.setSetting(ALARM_CONFIG_KEY, cfg);
    this.broadcast();
    return cfg;
  }

  status(): AlarmStatus {
    const last = this.db.getSetting<{ at: string; sensor: string } | null>(LAST_ALARM_KEY, null);
    return {
      phase: this.phase,
      until: this.until ? new Date(this.until).toISOString() : null,
      sensor: this.sensor,
      lastAlarm: last && typeof last.at === 'string' ? last : null,
      open: this.openSensors().map((d) => d.friendly_name),
    };
  }

  /** Wyciszenie syreny bez rozbrajania (dom dalej czuwa). */
  silence(): AlarmStatus {
    if (this.phase === 'alarm') this.endSiren('wyciszono');
    return this.status();
  }

  private openSensors(): Device[] {
    const ids = new Set(this.config().sensors.map((s) => s.id));
    return this.deps.devices().filter((d) => ids.has(d.ieee_address) && isOpenSensor(d) && d.contact === false);
  }

  private label(d: Device): string {
    return `${d.friendly_name}: ${isOpenSensor(d) ? 'otwarcie' : 'ruch'}`;
  }

  private beginExit(): void {
    const cfg = this.config();
    const open = this.openSensors();
    if (open.length) this.deps.notify('warning', 'Uzbrojono z otwartymi oknami/drzwiami', `Otwarte: ${open.map((d) => d.friendly_name).join(', ')}. Te czujniki zadziałają dopiero po zamknięciu i ponownym otwarciu.`);
    if (!cfg.sensors.length) {
      this.setPhase('armed', null, null);
      return;
    }
    if (cfg.exitDelaySec > 0) {
      this.setPhase('exit', this.now() + cfg.exitDelaySec * 1000, null);
      this.schedule(cfg.exitDelaySec * 1000, () => this.setPhase('armed', null, null));
    } else this.setPhase('armed', null, null);
  }

  private disarmed(): void {
    this.clearTimer();
    this.camerasOff();
    this.setPhase('off', null, null);
  }

  private onDevice(d: Device): void {
    const active = cameraSensorActive(d);
    const prev = this.last.get(d.ieee_address);
    this.last.set(d.ieee_address, active);
    if (!active || prev === true) return;
    // Nowy czujnik bez historii: tylko świeża wiadomość, nie stan zapamiętany przez mostek
    if (prev === undefined) {
      const seen = d.last_seen ? Date.parse(d.last_seen) : NaN;
      if (!Number.isFinite(seen) || this.now() - seen > 10_000) return;
    }
    if (this.phase !== 'armed' && this.phase !== 'entry') return;
    const cfg = this.config();
    const s = cfg.sensors.find((x) => x.id === d.ieee_address);
    if (!s) return;
    const label = this.label(d);
    if (this.phase === 'armed' && s.delayed && cfg.entryDelaySec > 0) {
      console.log(`[ALARM] Wejście: ${label} — ${cfg.entryDelaySec} s na rozbrojenie.`);
      this.setPhase('entry', this.now() + cfg.entryDelaySec * 1000, label);
      this.schedule(cfg.entryDelaySec * 1000, () => this.trigger(label));
      return;
    }
    // okno przy uzbrojonym domu albo drugi czujnik w czasie wejścia: od razu
    if (this.phase === 'entry' && s.delayed) return;
    this.trigger(label);
  }

  private trigger(label: string): void {
    const cfg = this.config();
    this.clearTimer();
    const at = this.now();
    this.db.setSetting(LAST_ALARM_KEY, { at: new Date(at).toISOString(), sensor: label });
    this.setPhase('alarm', at + cfg.sirenSec * 1000, label);
    console.warn(`[ALARM] ALARM: ${label}`);
    this.deps.notify('critical', 'ALARM', `ALARM w domu — ${label}. Dom był uzbrojony.`);
    if (cfg.announce) this.deps.announce?.(`Uwaga! Alarm! ${label}.`);
    this.camerasOn = [...cfg.cameraIds];
    for (const id of cfg.cameraIds) {
      void this.deps.cameraAlarm(id, true).catch((err) => console.warn(`[ALARM] Alarm kamery ${id}: ${err instanceof Error ? err.message : err}`));
    }
    try {
      this.deps.onAlarm?.(label);
    } catch (err) {
      console.warn('[ALARM] Automatyzacje alarmu:', err);
    }
    this.schedule(cfg.sirenSec * 1000, () => this.endSiren('koniec czasu syreny'));
  }

  private endSiren(why: string): void {
    this.clearTimer();
    this.camerasOff();
    console.log(`[ALARM] Syrena wyłączona (${why}); dom dalej uzbrojony.`);
    this.setPhase(this.arm.armed() ? 'armed' : 'off', null, null);
  }

  private camerasOff(): void {
    for (const id of this.camerasOn.splice(0)) {
      void this.deps.cameraAlarm(id, false).catch(() => undefined);
    }
  }

  private setPhase(phase: AlarmPhase, until: number | null, sensor: string | null): void {
    this.phase = phase;
    this.until = until;
    this.sensor = sensor;
    this.broadcast();
  }

  private broadcast(): void {
    this.events.broadcast({ type: 'alarm_status', status: this.status(), panelSiren: this.config().panelSiren });
  }

  private schedule(ms: number, fn: () => void): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      fn();
    }, ms);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
