/**
 * Regulator pieca: co 30 s (i po każdej zmianie czujnika) liczy decyzję i steruje przekaźnikiem.
 * - ochrona przed taktowaniem (minimalny czas pracy i postoju),
 * - sygnał „żyję”: ON z on_time odnawiane przez panel — gdy panel padnie, przekaźnik sam się wyłączy,
 * - powiadomienia: martwe czujniki, za długa praca, brak wzrostu temperatury, ryzyko zamarznięcia,
 * - uczenie tempa nagrzewania (wcześniejszy start), synchronizacja nastaw głowic.
 * Konfiguracja w settings['heating.controllers'], wyuczone tempo w settings['heating.learned'].
 */
import type { Db } from '../db';
import type { EventBus } from '../events';
import type { Notifier } from '../notifications';
import type { DeviceRegistry } from '../registry';
import type { Device } from '../../app/models/telemetry.models';
import type { FireplaceMode, HeatingController, HeatingDayStat, HeatingStatus, HeatingTargetHistory } from '../../app/models/heating.models';
import { FIREPLACE_MAX_HOURS, FIREPLACE_OFF } from '../../app/models/heating.models';
import { aggregateSeries, aggregateTemps, assessTargets, decide, nextScheduleChange, splitOnTimeByDay, targetSegments, TARGET_OFF, updateHeatRate, trvTarget } from './logic';

const TICK_MS = 30_000;
/** Polecenie o tym samym stanie nie częściej niż co tyle (czekamy na potwierdzenie przekaźnika). */
const RESEND_MS = 60_000;
const OUTDOOR_REFRESH_MS = 15 * 60_000;
const DEFAULT_HEAT_RATE = 1;
/** Kominek: głowica, która nie przyjęła nastawy (albo ktoś ją zmienił), dostaje ją ponownie najwyżej co tyle. */
const FIREPLACE_RESEND_MS = 5 * 60_000;

export type OutdoorFetcher = () => Promise<number | null>;

interface Runtime {
  relayOn: boolean | null;
  relayChangedAt: number;
  lastCommand: 'ON' | 'OFF' | null;
  lastCommandAt: number;
  lastHeartbeatAt: number;
  windowOpenSince: Map<string, number>;
  session: { startAt: number; startTemp: number | null } | null;
  notified: Set<string>;
  trvSent: Map<string, number>;
  status: HeatingStatus | null;
  /** Od kiedy czekamy, aż przekaźnik potwierdzi załączenie. */
  onPendingSince: number;
  /** Przekaźnik nie reaguje na załączenie z on_time — wysyłamy zwykłe ON. */
  heartbeatUnsupported: boolean;
}

/** Po tylu ms bez potwierdzenia załączenia z on_time przechodzimy na zwykłe ON. */
const HEARTBEAT_PROBE_MS = 120_000;

const isOn = (dev: Device | undefined): boolean | null => {
  const s = String(dev?.state ?? '').toUpperCase();
  return s === 'ON' ? true : s === 'OFF' ? false : null;
};

const FIREPLACE_AUDIT = { ieee_address: 'heating', friendly_name: 'Kominek' };
const hhmm = (iso: string): string => new Date(iso).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });

export class HeatingService {
  private controllers: HeatingController[];
  private learned: Record<string, number>;
  private readonly rt = new Map<string, Runtime>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private unsub: (() => void) | null = null;
  private pending: ReturnType<typeof setTimeout> | null = null;
  private outdoor: { value: number | null; at: number } = { value: null, at: 0 };
  private chain: Promise<void> = Promise.resolve();
  private fireplaceState: FireplaceMode;
  private readonly fireplaceSent = new Map<string, number>();
  /** Ostatnio zapisana temperatura zadana (historia do wykresu i oceny dogrzania). */
  private readonly targetLogged = new Map<string, { value: number; ts: number }>();

  constructor(
    private readonly db: Db,
    private readonly registry: DeviceRegistry,
    private readonly notifier: Notifier,
    private readonly events: EventBus,
    private readonly fetchOutdoor: OutdoorFetcher,
    private readonly clock: () => Date = () => new Date(),
  ) {
    const list = this.db.getSetting<HeatingController[]>('heating.controllers', []);
    // Starsze zapisy nie mają nowszych pól
    this.controllers = Array.isArray(list) ? list.map((c) => ({ ...c, roomMinTemp: c.roomMinTemp ?? null })) : [];
    this.learned = this.db.getSetting<Record<string, number>>('heating.learned', {});
    this.fireplaceState = { ...FIREPLACE_OFF, ...this.db.getSetting<Partial<FireplaceMode>>('heating.fireplace', {}) };
  }

  // --- tryb „Kominek” ---

  fireplace(): FireplaceMode {
    return this.fireplaceState;
  }

  /** Czy tryb kominka jest teraz włączony. */
  fireplaceOn(): boolean {
    return this.fireplaceActive();
  }

  private fireplaceActive(now = this.clock()): boolean {
    const f = this.fireplaceState;
    return f.active && !!f.until && Date.parse(f.until) > now.getTime();
  }

  /** Termostaty i głowice: wszystko, co ma nastawę temperatury. */
  private thermostats(): Device[] {
    return this.registry.all().filter((d) => !d.is_deleted && typeof d.current_heating_setpoint === 'number');
  }

  /**
   * Włącza (albo przedłuża / zmienia) tryb kominka. Nastawy sprzed włączenia zapamiętane przy
   * pierwszym włączeniu — przedłużenie ich nie nadpisuje.
   */
  startFireplace(opts: { temp: number; minutes: number; pauseBoiler?: boolean }): Promise<FireplaceMode> {
    return this.serial(async () => {
      const temp = Math.round(Number(opts.temp) * 2) / 2;
      const minutes = Math.round(Number(opts.minutes));
      if (!Number.isFinite(temp) || temp < 5 || temp > 30) throw new RangeError('Temperatura kominka: od 5 do 30°C.');
      if (!Number.isFinite(minutes) || minutes < 15 || minutes > FIREPLACE_MAX_HOURS * 60) throw new RangeError(`Czas kominka: od 15 min do ${FIREPLACE_MAX_HOURS} h.`);
      const now = this.clock();
      const prev = this.fireplaceActive(now) ? this.fireplaceState : null;
      const known = new Map((prev?.devices ?? []).map((d) => [d.id, d]));
      const devices = this.thermostats().map(
        (d) =>
          known.get(d.ieee_address) ?? {
            id: d.ieee_address,
            name: d.friendly_name,
            previousSetpoint: typeof d.current_heating_setpoint === 'number' ? d.current_heating_setpoint : null,
            previousMode: typeof d.system_mode === 'string' ? d.system_mode : null,
          },
      );
      if (devices.length === 0) throw new RangeError('Nie ma żadnych termostatów ani głowic z nastawą temperatury.');
      this.fireplaceState = {
        active: true,
        temp,
        until: new Date(now.getTime() + minutes * 60_000).toISOString(),
        startedAt: prev?.startedAt ?? now.toISOString(),
        pauseBoiler: opts.pauseBoiler ?? prev?.pauseBoiler ?? true,
        devices,
      };
      this.db.setSetting('heating.fireplace', this.fireplaceState);
      this.fireplaceSent.clear();
      await this.applyFireplace(now);
      this.registry.audit('control', FIREPLACE_AUDIT, `Kominek: ${temp}°C do ${hhmm(this.fireplaceState.until!)} na ${devices.length} termostatach${this.fireplaceState.pauseBoiler ? ', piec wstrzymany' : ''}`);
      for (const c of this.controllers) if (c.enabled) await this.evaluateNow(c);
      return this.fireplaceState;
    });
  }

  stopFireplace(): Promise<FireplaceMode> {
    return this.serial(async () => {
      await this.endFireplace('wyłączony ręcznie');
      for (const c of this.controllers) if (c.enabled) await this.evaluateNow(c);
      return this.fireplaceState;
    });
  }

  /** Nastawa kominka na każdej głowicy; brakujące / zmienione — ponownie, najwyżej co FIREPLACE_RESEND_MS. */
  private async applyFireplace(now: Date): Promise<void> {
    const f = this.fireplaceState;
    for (const fd of f.devices) {
      const dev = this.registry.get(fd.id);
      const driver = dev ? this.registry.driverFor(dev) : undefined;
      if (!dev || !driver || dev.available === false) continue;
      const okSetpoint = dev.current_heating_setpoint === f.temp;
      const okMode = dev.system_mode !== 'off';
      if (okSetpoint && okMode) continue;
      if (now.getTime() - (this.fireplaceSent.get(fd.id) ?? 0) < FIREPLACE_RESEND_MS) continue;
      this.fireplaceSent.set(fd.id, now.getTime());
      const command: Record<string, unknown> = { current_heating_setpoint: f.temp };
      if (!okMode) command['system_mode'] = 'heat'; // wyłączona głowica nie wpuści ciepła z kominka
      const res = await driver.sendCommand(dev, command).catch((e: unknown) => ({ success: false, message: String(e) }));
      if (!res.success) this.registry.audit('warning', dev, `Kominek: ${JSON.stringify(command)} → ${res.message}`);
    }
  }

  /** Koniec kominka: głowice wracają do nastaw sprzed włączenia, regulatory przejmują sterowanie. */
  private async endFireplace(why: string): Promise<void> {
    const f = this.fireplaceState;
    if (!f.active) return;
    this.fireplaceState = { ...FIREPLACE_OFF, temp: f.temp, pauseBoiler: f.pauseBoiler };
    this.db.setSetting('heating.fireplace', this.fireplaceState);
    this.fireplaceSent.clear();
    for (const fd of f.devices) {
      const dev = this.registry.get(fd.id);
      const driver = dev ? this.registry.driverFor(dev) : undefined;
      if (!dev || !driver) continue;
      const command: Record<string, unknown> = {};
      if (fd.previousSetpoint !== null) command['current_heating_setpoint'] = fd.previousSetpoint;
      if (fd.previousMode === 'off') command['system_mode'] = 'off';
      if (Object.keys(command).length === 0) continue;
      const res = await driver.sendCommand(dev, command).catch((e: unknown) => ({ success: false, message: String(e) }));
      if (!res.success) this.registry.audit('warning', dev, `Kominek (powrót nastaw): ${JSON.stringify(command)} → ${res.message}`);
    }
    // Regulatory z synchronizacją głowic wyślą swoje nastawy od nowa
    for (const r of this.rt.values()) r.trvSent.clear();
    this.registry.audit('control', FIREPLACE_AUDIT, `Kominek: koniec (${why}) — termostaty wróciły do poprzednich nastaw`);
  }

  private async fireplaceTick(now: Date): Promise<void> {
    if (!this.fireplaceState.active) return;
    if (!this.fireplaceActive(now)) {
      await this.endFireplace('minął czas');
      this.notifier.system('heating', 'info', 'Kominek', 'Tryb kominka zakończony — termostaty wróciły do poprzednich nastaw.');
      return;
    }
    await this.applyFireplace(now);
  }

  // --- CRUD ---
  list(): HeatingController[] {
    return this.controllers;
  }
  get(id: string): HeatingController | undefined {
    return this.controllers.find((c) => c.id === id);
  }
  statuses(): HeatingStatus[] {
    return this.controllers.map((c) => this.runtime(c.id).status).filter((s): s is HeatingStatus => !!s);
  }
  create(c: HeatingController): HeatingController {
    this.controllers.push(c);
    this.persist();
    void this.evaluateAll();
    return c;
  }
  async update(id: string, patch: Partial<HeatingController>): Promise<HeatingController | undefined> {
    const c = this.get(id);
    if (!c) return undefined;
    const wasEnabled = c.enabled;
    const oldBoiler = c.boilerId;
    Object.assign(c, patch, { id });
    this.persist();
    // Wyłączony regulator nie zostawia pieca załączonego
    if (wasEnabled && !c.enabled) await this.switchOff(oldBoiler);
    else if (oldBoiler !== c.boilerId) await this.switchOff(oldBoiler);
    const rt = this.runtime(id);
    rt.notified.clear();
    rt.heartbeatUnsupported = false;
    rt.onPendingSince = 0;
    await this.evaluateAll();
    return c;
  }
  async remove(id: string): Promise<boolean> {
    const i = this.controllers.findIndex((c) => c.id === id);
    if (i < 0) return false;
    const [c] = this.controllers.splice(i, 1);
    this.persist();
    this.rt.delete(id);
    this.targetLogged.delete(id);
    this.db.sql.prepare('DELETE FROM samples WHERE device = ?').run(targetDevice(id));
    if (c.enabled) await this.switchOff(c.boilerId);
    return true;
  }

  heatRate(id: string): number {
    return this.learned[id] ?? DEFAULT_HEAT_RATE;
  }

  /** Statystyki pracy pieca z historii stanu przekaźnika, dzień po dniu. */
  dailyStats(id: string, days: number): HeatingDayStat[] {
    const c = this.get(id);
    if (!c) return [];
    const now = this.clock();
    const dayStarts: number[] = [];
    for (let back = days - 1; back >= 0; back--) {
      const d = new Date(now);
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() - back);
      dayStarts.push(d.getTime());
    }
    const from = dayStarts[0];
    const rows = this.db.sql
      .prepare("SELECT ts, value FROM samples WHERE device = ? AND key = 'state' AND ts >= ? ORDER BY ts")
      .all(c.boilerId, from) as { ts: number; value: number }[];
    const before = this.db.sql
      .prepare("SELECT value FROM samples WHERE device = ? AND key = 'state' AND ts < ? ORDER BY ts DESC LIMIT 1")
      .get(c.boilerId, from) as { value: number } | undefined;
    return splitOnTimeByDay(rows, before ? before.value >= 0.5 : null, dayStarts, now.getTime());
  }

  /** Zapis temperatury zadanej: przy zmianie, a co 15 min dla pewności (luki po restarcie). */
  private logTarget(id: string, target: number | null, nowMs: number): void {
    const value = target === null ? TARGET_OFF : target;
    const last = this.targetLogged.get(id);
    if (last && last.value === value && nowMs - last.ts < 15 * 60_000) return;
    this.targetLogged.set(id, { value, ts: nowMs });
    this.db.sql.prepare('INSERT INTO samples (device, key, ts, value) VALUES (?, ?, ?, ?)').run(targetDevice(id), 'target', nowMs, value);
  }

  /** Historia temperatury zadanej, temperatury sterującej i ocena dogrzania. */
  targetHistory(id: string, hours: number): HeatingTargetHistory | null {
    const c = this.get(id);
    if (!c) return null;
    const to = this.clock().getTime();
    const from = to - hours * 3600_000;
    const recorded = this.db.sql
      .prepare("SELECT ts, value FROM samples WHERE device = ? AND key = 'target' AND ts >= ? ORDER BY ts")
      .all(targetDevice(id), from) as { ts: number; value: number }[];
    const before = this.db.sql
      .prepare("SELECT ts, value FROM samples WHERE device = ? AND key = 'target' AND ts < ? ORDER BY ts DESC LIMIT 1")
      .get(targetDevice(id), from) as { ts: number; value: number } | undefined;
    const timeoutMs = c.sensorTimeoutMin * 60_000;
    const sensorRows = c.sensorIds.map(
      (sid) =>
        this.db.sql
          .prepare("SELECT ts, value FROM samples WHERE device = ? AND key = 'temperature' AND ts >= ? ORDER BY ts")
          .all(sid, from - timeoutMs) as { ts: number; value: number }[],
    );
    const segments = targetSegments(recorded, c, from, to, before ?? null);
    const temps = aggregateSeries(sensorRows, c.aggregate, from, to, timeoutMs);
    const report = assessTargets(segments, temps, to).filter((a) => a.to >= to - 24 * 3600_000);
    return { segments, temps, report, hysteresis: c.hysteresis };
  }

  // --- cykl życia ---
  start(): void {
    this.stop();
    this.unsub = this.events.subscribe((ev) => this.onEvent(ev));
    this.timer = setInterval(() => void this.evaluateAll(), TICK_MS);
    this.timer.unref?.();
    void this.evaluateAll();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.pending) clearTimeout(this.pending);
    this.timer = null;
    this.pending = null;
    this.unsub?.();
    this.unsub = null;
  }

  private persist(): void {
    this.db.setSetting('heating.controllers', this.controllers);
  }

  private runtime(id: string): Runtime {
    let r = this.rt.get(id);
    if (!r) {
      r = {
        relayOn: null,
        relayChangedAt: 0,
        lastCommand: null,
        lastCommandAt: 0,
        lastHeartbeatAt: 0,
        windowOpenSince: new Map(),
        session: null,
        notified: new Set(),
        trvSent: new Map(),
        status: null,
        onPendingSince: 0,
        heartbeatUnsupported: false,
      };
      this.rt.set(id, r);
    }
    return r;
  }

  private onEvent(ev: Record<string, unknown>): void {
    if (ev['type'] !== 'device_updated') return;
    const id = (ev['device'] as Record<string, unknown> | undefined)?.['ieee_address'];
    if (typeof id !== 'string') return;
    const relevant = this.controllers.some(
      (c) =>
        c.enabled &&
        (c.boilerId === id || c.sensorIds.includes(id) || c.windowSensorIds.includes(id) || c.trvIds.includes(id) || c.outdoorSensorId === id),
    );
    if (!relevant || this.pending) return;
    // Kilka zdarzeń naraz (np. odczyt kilku czujników) → jedna ewaluacja
    this.pending = setTimeout(() => {
      this.pending = null;
      void this.evaluateAll();
    }, 1000);
    this.pending.unref?.();
  }

  private async outdoorTemp(c: HeatingController): Promise<number | null> {
    if (c.outdoorSensorId) {
      const t = this.registry.get(c.outdoorSensorId)?.last_temperature;
      return typeof t === 'number' ? t : null;
    }
    if (c.summerCutoff === null) return null;
    const now = this.clock().getTime();
    if (now - this.outdoor.at > OUTDOOR_REFRESH_MS) {
      this.outdoor.at = now;
      try {
        this.outdoor.value = await this.fetchOutdoor();
      } catch {
        // Bez prognozy tryb letni po prostu nie działa
      }
    }
    return this.outdoor.value;
  }

  /** Ewaluacje idą po kolei — równoległe mogłyby wysłać sprzeczne polecenia na podstawie starszych danych. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn);
    this.chain = p.then(
      () => undefined,
      () => undefined,
    );
    return p;
  }

  evaluateAll(): Promise<void> {
    return this.serial(async () => {
      await this.fireplaceTick(this.clock());
      for (const c of this.controllers) {
        if (c.enabled) await this.evaluateNow(c);
      }
    });
  }

  /** Jedna ewaluacja regulatora (publiczna dla testów). */
  evaluate(c: HeatingController): Promise<HeatingStatus> {
    return this.serial(() => this.evaluateNow(c));
  }

  private async evaluateNow(c: HeatingController): Promise<HeatingStatus> {
    // Najpierw jedyne oczekiwanie na sieć, potem odczyt stanu urządzeń — decyzja na świeżych danych
    const outdoorTemp = await this.outdoorTemp(c);
    const now = this.clock();
    const nowMs = now.getTime();
    const r = this.runtime(c.id);
    this.expireModes(c, now);

    // Czujniki: świeże odczyty
    const sensors = c.sensorIds.map((id) => {
      const d = this.registry.get(id);
      const seen = d?.last_seen ? Date.parse(d.last_seen) : 0;
      const stale = !d || d.available === false || typeof d.last_temperature !== 'number' || nowMs - seen > c.sensorTimeoutMin * 60_000;
      return { id, name: d?.friendly_name ?? id, temp: typeof d?.last_temperature === 'number' ? d.last_temperature : null, stale };
    });
    const temp = aggregateTemps(sensors.filter((s) => !s.stale).map((s) => s.temp as number), c.aggregate);

    // Okna: otwarte dłużej niż zwłoka
    const windowOpen: string[] = [];
    for (const id of c.windowSensorIds) {
      const d = this.registry.get(id);
      if (d?.contact === false) {
        if (!r.windowOpenSince.has(id)) r.windowOpenSince.set(id, nowMs);
        if (nowMs - r.windowOpenSince.get(id)! >= c.windowDelaySec * 1000) windowOpen.push(d.friendly_name);
      } else {
        r.windowOpenSince.delete(id);
      }
    }

    const trvDemand = c.trvIds
      .map((id) => this.registry.get(id))
      .filter((d): d is Device => !!d && d.available !== false && d.running_state === 'heat')
      .map((d) => d.friendly_name);

    // Przekaźnik: śledzimy zmiany stanu (do min. czasu pracy/postoju, sesji grzania i statystyk)
    const boiler = this.registry.get(c.boilerId);
    const relayOn = isOn(boiler);
    if (relayOn !== null && relayOn !== r.relayOn) {
      if (r.relayOn !== null) r.relayChangedAt = nowMs;
      this.onRelayChange(c, r, relayOn, temp, nowMs);
      r.relayOn = relayOn;
    }

    let d = decide({
      controller: c,
      now,
      temp,
      relayOn: relayOn === true,
      outdoorTemp,
      windowOpen: windowOpen.length > 0,
      trvDemand: trvDemand.length > 0,
      rooms: sensors.filter((s) => !s.stale).map((s) => ({ name: s.name, temp: s.temp as number })),
      heatRate: this.heatRate(c.id),
    });

    const fireplace = this.fireplaceActive(now);
    // Kominek grzeje wodę: piec stoi (poza ochroną przed zamarzaniem), głowice mają nastawę kominka
    if (fireplace && this.fireplaceState.pauseBoiler && !d.reason.startsWith('ochrona przed zamarzaniem')) {
      d = { ...d, demand: false, reason: `kominek do ${hhmm(this.fireplaceState.until!)} — piec wstrzymany` };
    }
    const waitingSec = await this.applyDecision(c, r, d.demand, relayOn, nowMs);
    this.reportColdRoom(c, r, d.demand ? d.coldRoom ?? null : null, temp);
    const trvTargets = c.trvIds.map((id) => {
      const dev = this.registry.get(id);
      const t = trvTarget(c, id, d, {
        now,
        windowOpen: windowOpen.length > 0,
        localTemp: typeof dev?.local_temperature === 'number' ? dev.local_temperature : null,
        heatRate: this.heatRate(c.id),
      });
      return { id, name: dev?.friendly_name ?? id, ...t };
    });
    if (!fireplace) await this.syncTrvs(c, r, trvTargets);
    this.checkAlerts(c, r, { temp, relayOn, sensorFailure: d.sensorFailure, nowMs, anySensors: c.sensorIds.length > 0, trvOnly: d.trvOnly === true });

    const next = c.mode === 'auto' && !c.vacationUntil ? nextScheduleChange(c.schedule, now) : null;
    const status: HeatingStatus = {
      id: c.id,
      currentTemp: temp,
      sensors,
      targetTemp: d.target,
      reason: waitingSec > 0 ? `${d.reason} (ochrona przed taktowaniem: jeszcze ${waitingSec} s)` : d.reason,
      demand: d.demand,
      relayOn,
      relaySince: r.relayChangedAt ? new Date(r.relayChangedAt).toISOString() : null,
      waitingSec,
      windowOpen,
      trvDemand,
      trvOnly: d.trvOnly === true,
      outdoorTemp,
      summer: d.summer,
      preheat: d.preheat,
      sensorFailure: d.sensorFailure,
      nextChange: next ? { at: next.at.toISOString(), temp: next.temp } : null,
      heatRate: this.heatRate(c.id),
      boostUntil: c.boostUntil,
      trvTargets,
      updatedAt: now.toISOString(),
    };
    r.status = status;
    this.logTarget(c.id, c.enabled ? d.target : null, nowMs);
    return status;
  }

  /** Koniec urlopu i boostu: wracamy do harmonogramu. */
  private expireModes(c: HeatingController, now: Date): void {
    let changed = false;
    if (c.boostUntil && Date.parse(c.boostUntil) <= now.getTime()) {
      c.boostUntil = null;
      changed = true;
    }
    if (c.vacationUntil && Date.parse(c.vacationUntil) <= now.getTime()) {
      c.vacationUntil = null;
      if (c.mode === 'vacation') c.mode = 'auto';
      changed = true;
    }
    if (changed) this.persist();
  }

  private onRelayChange(c: HeatingController, r: Runtime, on: boolean, temp: number | null, nowMs: number): void {
    if (on) {
      r.session = { startAt: nowMs, startTemp: temp };
      return;
    }
    // Koniec grzania: uczymy się tempa nagrzewania
    const s = r.session;
    r.session = null;
    r.notified.delete('max_run');
    r.notified.delete('no_rise');
    if (s && s.startTemp !== null && temp !== null) {
      const next = updateHeatRate(this.heatRate(c.id), temp - s.startTemp, (nowMs - s.startAt) / 3600_000);
      if (next !== this.heatRate(c.id)) {
        this.learned[c.id] = next;
        this.db.setSetting('heating.learned', this.learned);
      }
    }
  }

  /** Steruje przekaźnikiem; zwraca, ile sekund decyzja czeka na ochronę przed taktowaniem. */
  private async applyDecision(c: HeatingController, r: Runtime, demand: boolean, relayOn: boolean | null, nowMs: number): Promise<number> {
    const sinceChange = nowMs - r.relayChangedAt;
    if (relayOn === true) r.onPendingSince = 0;
    if (demand && relayOn !== true) {
      // Załączenie z on_time nie przyniosło skutku — firmware go nie obsługuje
      if (c.heartbeat && !r.heartbeatUnsupported && r.onPendingSince && nowMs - r.onPendingSince > HEARTBEAT_PROBE_MS) {
        r.heartbeatUnsupported = true;
        r.lastCommandAt = 0;
        // Zapamiętane na stałe: sygnał „żyję” wyłączony w ustawieniach pieca (widać to w panelu, można włączyć z powrotem)
        c.heartbeat = false;
        this.persist();
        this.alert(c, r, 'heartbeat', 'warning', 'Przekaźnik nie obsługuje załączania z on_time (sygnał „żyję”). Panel wyłączył tę opcję w ustawieniach pieca i załącza go zwykłym poleceniem — piec działa normalnie, to ostrzeżenie już nie wróci.');
      }
      const wait = Math.ceil((c.minOffSec * 1000 - sinceChange) / 1000);
      if (relayOn === false && r.relayChangedAt > 0 && wait > 0) return wait;
      if (r.lastCommand !== 'ON' || nowMs - r.lastCommandAt >= RESEND_MS) await this.send(c, r, 'ON', nowMs);
      return 0;
    }
    if (!demand && relayOn !== false) {
      const wait = Math.ceil((c.minOnSec * 1000 - sinceChange) / 1000);
      if (relayOn === true && r.relayChangedAt > 0 && wait > 0) {
        // Sygnał „żyję” trzeba odnawiać także w trakcie odczekiwania
        if (c.heartbeat && nowMs - r.lastHeartbeatAt >= (c.heartbeatMin * 60_000) / 3) await this.send(c, r, 'ON', nowMs);
        return wait;
      }
      if (r.lastCommand !== 'OFF' || nowMs - r.lastCommandAt >= RESEND_MS) await this.send(c, r, 'OFF', nowMs);
      return 0;
    }
    if (demand && relayOn === true && c.heartbeat && nowMs - r.lastHeartbeatAt >= (c.heartbeatMin * 60_000) / 3) {
      await this.send(c, r, 'ON', nowMs);
    }
    return 0;
  }

  private async send(c: HeatingController, r: Runtime, state: 'ON' | 'OFF', nowMs: number): Promise<void> {
    const dev = this.registry.get(c.boilerId);
    const driver = dev ? this.registry.driverFor(dev) : undefined;
    r.lastCommand = state;
    r.lastCommandAt = nowMs;
    if (!dev || !driver) return;
    const command: Record<string, unknown> = { state };
    if (state === 'ON' && r.onPendingSince === 0 && dev.state !== 'ON') r.onPendingSince = nowMs;
    if (state === 'OFF') r.onPendingSince = 0;
    if (state === 'ON' && c.heartbeat && !r.heartbeatUnsupported) {
      command['on_time'] = c.heartbeatMin * 60;
      r.lastHeartbeatAt = nowMs;
    }
    const res = await driver.sendCommand(dev, command);
    if (!res.success) this.registry.audit('warning', dev, `Piec „${c.name}”: ${JSON.stringify(command)} → ${res.message}`);
  }

  private async switchOff(boilerId: string): Promise<void> {
    const dev = this.registry.get(boilerId);
    const driver = dev ? this.registry.driverFor(dev) : undefined;
    if (dev && driver && isOn(dev) !== false) await driver.sendCommand(dev, { state: 'OFF' });
  }

  /** Nastawy głowic: wspólna temperatura (gdy syncTrvSetpoints) albo z własnego harmonogramu głowicy. */
  private async syncTrvs(c: HeatingController, r: Runtime, targets: { id: string; target: number | null; own: boolean }[]): Promise<void> {
    for (const { id, target, own } of targets) {
      if (!own && !c.syncTrvSetpoints && !c.trvSchedules?.[id]) continue;
      const sp = Math.round((target ?? c.frostTemp) * 2) / 2;
      const dev = this.registry.get(id);
      const driver = dev ? this.registry.driverFor(dev) : undefined;
      if (!dev || !driver || dev.available === false) continue;
      if (r.trvSent.get(id) === sp) continue;
      r.trvSent.set(id, sp);
      if (dev.current_heating_setpoint === sp) continue;
      await driver.sendCommand(dev, { current_heating_setpoint: sp });
    }
  }

  private alert(c: HeatingController, r: Runtime, key: string, level: 'info' | 'warning' | 'critical', message: string): void {
    if (r.notified.has(key)) return;
    r.notified.add(key);
    this.notifier.system('heating', level, `Piec: ${c.name}`, message);
  }

  /**
   * Raport: piec grzeje, bo jedno pomieszczenie spadło poniżej minimum, choć średnia wystarcza.
   * Raz na epizod (aż pokój się nagrzeje); osobno dla każdego pomieszczenia.
   */
  private reportColdRoom(c: HeatingController, r: Runtime, cold: { name: string; temp: number; floor: number } | null, avg: number | null): void {
    const key = cold ? `cold_room:${cold.name}` : null;
    for (const k of r.notified) if (k.startsWith('cold_room:') && k !== key) r.notified.delete(k);
    if (!cold || !key) return;
    const f = (t: number) => `${t.toLocaleString('pl-PL', { maximumFractionDigits: 1 })}°C`;
    this.alert(c, r, key, 'info',
      `Piec włączony przez pojedynczy czujnik: ${cold.name} ma ${f(cold.temp)}, poniżej minimum ${f(cold.floor)}` +
      (avg !== null ? `, choć średnia to ${f(avg)}.` : '.'));
  }

  private checkAlerts(
    c: HeatingController,
    r: Runtime,
    s: { temp: number | null; relayOn: boolean | null; sensorFailure: boolean; nowMs: number; anySensors: boolean; trvOnly: boolean },
  ): void {
    if (s.sensorFailure) {
      this.alert(c, r, 'sensors', 'warning', c.failsafe === 'duty'
        ? `Brak odczytu z czujników temperatury. Piec pracuje w trybie awaryjnym (${c.failsafeDutyPercent}% każdej godziny).`
        : 'Brak odczytu z czujników temperatury. Piec wyłączony do czasu powrotu odczytów.');
    } else {
      r.notified.delete('sensors');
    }

    if (s.temp !== null && s.temp < c.frostTemp) {
      this.alert(c, r, 'frost', 'critical', `Temperatura spadła do ${s.temp}°C — poniżej progu ochrony przed zamarzaniem (${c.frostTemp}°C).`);
    } else if (s.temp !== null && s.temp >= c.frostTemp + 1) {
      r.notified.delete('frost');
    }

    // Przy grzaniu tylko na żądanie głowicy średnia z czujników stoi (piec grzeje jeden pokój),
    // więc alarmy „pracuje bez przerwy” i „temperatura nie rośnie” byłyby fałszywe — pomijamy je.
    if (s.relayOn === true && r.session && !s.trvOnly) {
      const runMin = (s.nowMs - r.session.startAt) / 60_000;
      if (runMin >= c.maxRunMin) {
        this.alert(c, r, 'max_run', 'warning', `Piec pracuje bez przerwy od ${Math.round(runMin)} min. Sprawdź kocioł i czujniki.`);
      }
      if (c.noRiseAlertMin > 0 && runMin >= c.noRiseAlertMin && s.temp !== null && r.session.startTemp !== null && s.temp - r.session.startTemp < 0.2) {
        this.alert(c, r, 'no_rise', 'warning', `Piec grzeje od ${Math.round(runMin)} min, a temperatura nie rośnie (${r.session.startTemp}°C → ${s.temp}°C). Kocioł może być w stanie awarii.`);
      }
    } else if (s.trvOnly) {
      // Przełączenie na grzanie wg głowicy kasuje wcześniejsze ostrzeżenia, by prawdziwa awaria mogła znów powiadomić
      r.notified.delete('max_run');
      r.notified.delete('no_rise');
    }
  }
}

/** Urządzenie w tabeli samples, pod którym zapisujemy temperaturę zadaną regulatora. */
function targetDevice(id: string): string {
  return `heating:${id}`;
}
