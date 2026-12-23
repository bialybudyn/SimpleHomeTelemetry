import type { Db } from './db';
import type { EventBus } from './events';
import type { ArmService } from './arm';
import type { Device } from '../app/models/telemetry.models';
import { cameraSensorActive, isOpenSensor } from '../app/models/telemetry.models';
import { ALARM_DEFAULTS, effectiveAlarmSensors, type AlarmConfig, type AlarmPhase, type AlarmSensor, type AlarmStatus } from '../app/models/arm.models';
import { hashPassword, verifyPassword } from './accounts';

export const ALARM_CONFIG_KEY = 'alarm.config';
const LAST_ALARM_KEY = 'alarm.last';
const PIN_KEY = 'alarm.pin';
/** Po tylu błędnych PIN-ach blokada. */
export const PIN_MAX_FAILS = 5;
export const PIN_LOCK_MS = 5 * 60_000;

/** Zły / brakujący PIN albo blokada (status HTTP w `status`). */
export class AlarmPinError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 409 | 429,
  ) {
    super(message);
  }
}

export interface AlarmDeps {
  devices: () => Device[];
  /** Powiadomienie (panel + e-mail/Telegram/push). `alarm` = marker pełnoekranowego, głośnego alarmu w apce. */
  notify: (level: 'critical' | 'warning' | 'info', subject: string, message: string, opts?: { alarm?: boolean }) => void;
  /** Alarm dźwiękowy kamery (Sonoff — odstraszanie, Hanwha — wyjście alarmowe). */
  cameraAlarm: (cameraId: string, on: boolean) => Promise<unknown>;
  /** Komunikat na telewizorach. */
  announce?: (text: string) => void;
  /** Automatyzacje z wyzwalaczem „alarm”. */
  onAlarm?: (sensor: string) => void;
  /** Seria zdjęć z kamer (zdarzenie w uzbrojonym domu); critical = trwa alarm. */
  photos?: (cameraIds: string[], label: string, critical: boolean) => void;
  /** Włączone kamery (do „zdjęcia ze wszystkich kamer”). */
  cameras?: () => string[];
  /** Włączone kamery z alarmem dźwiękowym (do „wszystkie kamery z alarmem”). */
  alarmCameras?: () => string[];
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
    .map((s) => ({ id: s['id'] as string, delayed: s['delayed'] === true, fullscreen: s['fullscreen'] !== false }));
  const ex = new Set<string>();
  const excluded = (Array.isArray(o['excluded']) ? o['excluded'] : []).filter(
    (c): c is string => typeof c === 'string' && !!c && c.length <= 100 && !ex.has(c) && !!ex.add(c),
  ).slice(0, 200);
  const cams = new Set<string>();
  const cameraIds = (Array.isArray(o['cameraIds']) ? o['cameraIds'] : []).filter(
    (c): c is string => typeof c === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(c) && !cams.has(c) && !!cams.add(c),
  );
  const pcams = new Set<string>();
  const photoCameraIds = (Array.isArray(o['photoCameraIds']) ? o['photoCameraIds'] : []).filter(
    (c): c is string => typeof c === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(c) && !pcams.has(c) && !!pcams.add(c),
  );
  return {
    allContacts: o['allContacts'] !== false,
    excluded,
    sensors,
    exitDelaySec: clampInt(o['exitDelaySec'], 0, 300, ALARM_DEFAULTS.exitDelaySec),
    entryDelaySec: clampInt(o['entryDelaySec'], 0, 300, ALARM_DEFAULTS.entryDelaySec),
    sirenSec: clampInt(o['sirenSec'], 10, 1800, ALARM_DEFAULTS.sirenSec),
    cameraIds,
    allAlarmCameras: o['allAlarmCameras'] === true,
    panelSiren: o['panelSiren'] !== false,
    announce: o['announce'] !== false,
    photos: o['photos'] !== false,
    photoAllCameras: o['photoAllCameras'] !== false,
    photoCameraIds,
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
  /** Poprzedni stan sabotażu (tamper) per czujnik — do wykrycia zbocza fałsz→prawda. */
  private readonly lastTamper = new Map<string, boolean>();
  private unsub: (() => void) | null = null;
  /** Kamery włączone przez ten alarm (do wyłączenia po syrenie / rozbrojeniu). */
  private camerasOn: string[] = [];
  /** Kamery, którym alarm dźwiękowy włączyła automatyzacja — rozbrojenie też je wycisza. */
  private readonly externalOn = new Set<string>();
  private pinFails = 0;
  private lockedUntil = 0;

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
    for (const d of this.deps.devices()) {
      this.last.set(d.ieee_address, cameraSensorActive(d));
      this.lastTamper.set(d.ieee_address, d.tamper_alarm === true);
    }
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
    // Przy uzbrojonym domu nie da się po cichu wyłączyć czujników
    if (this.phase !== 'off') throw new AlarmPinError('Rozbrój dom, żeby zmienić ustawienia alarmu.', 409);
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
      pin: this.hasPin(),
      lockedUntil: this.lockedUntil > this.now() ? new Date(this.lockedUntil).toISOString() : null,
    };
  }

  /** Wyciszenie syreny bez rozbrajania (dom dalej czuwa); z PIN-em, gdy ustawiony. */
  async silence(pin?: unknown): Promise<AlarmStatus> {
    await this.authorize(pin);
    if (this.phase === 'alarm') this.endSiren('wyciszono');
    return this.status();
  }

  hasPin(): boolean {
    return !!this.db.getSetting<string | null>(PIN_KEY, null);
  }

  /**
   * Sprawdza PIN przed rozbrojeniem / wyciszeniem. Bez ustawionego PIN-u przepuszcza.
   * Po {@link PIN_MAX_FAILS} błędach blokada na {@link PIN_LOCK_MS} i powiadomienie.
   */
  async authorize(pin: unknown): Promise<void> {
    const stored = this.db.getSetting<string | null>(PIN_KEY, null);
    if (!stored) return;
    if (this.lockedUntil > this.now()) {
      const min = Math.ceil((this.lockedUntil - this.now()) / 60_000);
      throw new AlarmPinError(`Za dużo błędnych PIN-ów. Spróbuj za ${min} min.`, 429);
    }
    if (typeof pin !== 'string' || !pin) throw new AlarmPinError('Podaj PIN alarmu.', 403);
    if (await verifyPassword(pin, stored)) {
      this.pinFails = 0;
      return;
    }
    this.pinFails++;
    if (this.pinFails >= PIN_MAX_FAILS) {
      this.pinFails = 0;
      this.lockedUntil = this.now() + PIN_LOCK_MS;
      this.deps.notify(this.phase === 'off' ? 'warning' : 'critical', 'Alarm: błędny PIN', `${PIN_MAX_FAILS} razy błędny PIN alarmu — rozbrajanie zablokowane na ${PIN_LOCK_MS / 60_000} min.`);
      this.broadcast();
      throw new AlarmPinError(`Błędny PIN. Rozbrajanie zablokowane na ${PIN_LOCK_MS / 60_000} min.`, 429);
    }
    throw new AlarmPinError(`Błędny PIN (zostało prób: ${PIN_MAX_FAILS - this.pinFails}).`, 403);
  }

  /** Ustawia, zmienia albo (pusty) usuwa PIN; gdy PIN już jest — wymaga obecnego. */
  async setPin(next: unknown, current: unknown): Promise<boolean> {
    if (typeof next !== 'string' || (next !== '' && !/^\d{4,8}$/.test(next))) throw new AlarmPinError('PIN to od 4 do 8 cyfr.', 400);
    if (this.hasPin()) await this.authorize(current);
    if (next) this.db.setSetting(PIN_KEY, await hashPassword(next));
    else this.db.setSetting(PIN_KEY, null);
    console.log(`[ALARM] PIN ${next ? 'ustawiony' : 'usunięty'}.`);
    this.broadcast();
    return !!next;
  }

  /** Administrator: zapomniany PIN (konto administratora panelu zamiast PIN-u). */
  resetPin(): void {
    this.db.setSetting(PIN_KEY, null);
    this.pinFails = 0;
    this.lockedUntil = 0;
    this.deps.notify('warning', 'Alarm: PIN usunięty', 'Administrator usunął PIN alarmu.');
    this.broadcast();
  }

  /** Czujniki uzbrajające dom (ręcznie wybrane + wszystkie czujniki otwarcia). */
  activeSensors(): AlarmSensor[] {
    return effectiveAlarmSensors(this.config(), this.deps.devices());
  }

  private openSensors(): Device[] {
    const ids = new Set(this.activeSensors().map((s) => s.id));
    return this.deps.devices().filter((d) => ids.has(d.ieee_address) && isOpenSensor(d) && d.contact === false);
  }

  private label(d: Device): string {
    return `${d.friendly_name}: ${isOpenSensor(d) ? 'otwarcie' : 'ruch'}`;
  }

  private beginExit(): void {
    const cfg = this.config();
    const open = this.openSensors();
    if (open.length) this.deps.notify('warning', 'Uzbrojono z otwartymi oknami/drzwiami', `Otwarte: ${open.map((d) => d.friendly_name).join(', ')}. Te czujniki zadziałają dopiero po zamknięciu i ponownym otwarciu.`);
    if (!this.activeSensors().length) {
      this.setPhase('armed', null, null);
      return;
    }
    if (cfg.exitDelaySec > 0) {
      this.setPhase('exit', this.now() + cfg.exitDelaySec * 1000, null);
      this.schedule(cfg.exitDelaySec * 1000, () => this.setPhase('armed', null, null));
    } else this.setPhase('armed', null, null);
  }

  /** Kamery do zdjęć według ustawień (tylko włączone). */
  photoCameras(cfg = this.config()): string[] {
    if (!cfg.photos) return [];
    const all = this.deps.cameras?.() ?? [];
    return cfg.photoAllCameras ? [...all] : cfg.photoCameraIds.filter((id) => all.includes(id));
  }

  /** Czy przy uzbrojonym domu słuchać wykryć tej kamery (dla zdjęć). */
  wantsCamera(cameraId: string): boolean {
    return this.arm.armed() && this.photoCameras().includes(cameraId);
  }

  /** Kamera sama wykryła ruch / osobę: przy uzbrojonym domu seria zdjęć z niej. */
  cameraDetected(cameraId: string, label: string): void {
    if (this.phase !== 'armed' && this.phase !== 'entry' && this.phase !== 'alarm') return;
    if (!this.photoCameras().includes(cameraId)) return;
    this.deps.photos?.([cameraId], label, this.phase === 'alarm');
  }

  /** Automatyzacja włączyła/wyłączyła alarm dźwiękowy kamery — rozbrojenie domu go wyłączy. */
  noteCameraAlarm(cameraId: string, on: boolean): void {
    if (on) this.externalOn.add(cameraId);
    else this.externalOn.delete(cameraId);
  }

  private disarmed(): void {
    this.clearTimer();
    this.camerasOff();
    for (const id of [...this.externalOn]) {
      this.externalOn.delete(id);
      void this.deps.cameraAlarm(id, false).catch(() => undefined);
    }
    this.setPhase('off', null, null);
  }

  private onDevice(d: Device): void {
    this.checkTamper(d);
    const active = cameraSensorActive(d);
    const prev = this.last.get(d.ieee_address);
    this.last.set(d.ieee_address, active);
    if (!active || prev === true) return;
    // Nowy czujnik bez historii: tylko świeża wiadomość, nie stan zapamiętany przez mostek
    if (prev === undefined) {
      const seen = d.last_seen ? Date.parse(d.last_seen) : NaN;
      if (!Number.isFinite(seen) || this.now() - seen > 10_000) return;
    }
    if (this.phase !== 'armed' && this.phase !== 'entry' && this.phase !== 'alarm') return;
    const cfg = this.config();
    const s = this.activeSensors().find((x) => x.id === d.ieee_address);
    if (!s) return;
    const label = this.label(d);
    try {
      this.react(cfg, s, label);
    } finally {
      // zdjęcia z kamery przypisanej do czujnika i kamer z ustawień — także w czasie syreny
      const cams = this.photoCameras(cfg);
      if (cfg.photos && d.motion_camera_id && !cams.includes(d.motion_camera_id)) cams.unshift(d.motion_camera_id);
      if (cams.length) this.deps.photos?.(cams, label, this.phase === 'alarm');
    }
  }

  /** Sabotaż (tamper) czujnika uzbrajającego dom → alarm od razu, bez zwłoki na wejście. */
  private checkTamper(d: Device): void {
    const tampered = d.tamper_alarm === true;
    const prev = this.lastTamper.get(d.ieee_address);
    this.lastTamper.set(d.ieee_address, tampered);
    if (!tampered || prev === true) return; // tylko zbocze fałsz/brak → prawda (restart z tamperem nie odpala)
    if (prev === undefined) {
      // Nowy wpis bez historii: tylko świeża wiadomość, nie stan zapamiętany przez mostek
      const seen = d.last_seen ? Date.parse(d.last_seen) : NaN;
      if (!Number.isFinite(seen) || this.now() - seen > 10_000) return;
    }
    if (this.phase !== 'armed' && this.phase !== 'entry') return; // w 'alarm' syrena już wyje
    // tylko czujniki objęte alarmem; sabotaż pozostałych zostaje samym powiadomieniem
    if (!this.activeSensors().some((x) => x.id === d.ieee_address)) return;
    const label = `${d.friendly_name}: sabotaż`;
    console.warn(`[ALARM] Sabotaż przy uzbrojonym domu: ${d.friendly_name}`);
    const fullscreen = this.activeSensors().find((x) => x.id === d.ieee_address)?.fullscreen !== false;
    this.trigger(label, fullscreen);
  }

  private react(cfg: AlarmConfig, s: AlarmSensor, label: string): void {
    if (this.phase === 'alarm') return; // syrena już wyje
    if (this.phase === 'armed' && s.delayed && cfg.entryDelaySec > 0) {
      console.log(`[ALARM] Wejście: ${label} — ${cfg.entryDelaySec} s na rozbrojenie.`);
      this.setPhase('entry', this.now() + cfg.entryDelaySec * 1000, label);
      this.schedule(cfg.entryDelaySec * 1000, () => this.trigger(label, s.fullscreen));
      return;
    }
    // okno przy uzbrojonym domu albo drugi czujnik w czasie wejścia: od razu
    if (this.phase === 'entry' && s.delayed) return;
    this.trigger(label, s.fullscreen);
  }

  private trigger(label: string, fullscreen = true): void {
    const cfg = this.config();
    this.clearTimer();
    const at = this.now();
    this.db.setSetting(LAST_ALARM_KEY, { at: new Date(at).toISOString(), sensor: label });
    this.setPhase('alarm', at + cfg.sirenSec * 1000, label);
    console.warn(`[ALARM] ALARM: ${label}`);
    // Marker `alarm` = pełny ekran + głośny dźwięk w apce; per-czujnik można go wyłączyć (wtedy zwykłe powiadomienie krytyczne).
    this.deps.notify('critical', 'ALARM', `ALARM w domu — ${label}. Dom był uzbrojony.`, { alarm: fullscreen });
    if (cfg.announce) this.deps.announce?.(`Uwaga! Alarm! ${label}.`);
    const sirens = cfg.allAlarmCameras ? (this.deps.alarmCameras?.() ?? []) : cfg.cameraIds;
    this.camerasOn = [...sirens];
    for (const id of sirens) {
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
