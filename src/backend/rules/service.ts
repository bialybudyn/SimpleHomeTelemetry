/**
 * Silnik automatyzacji: wyzwalacz → warunki (AND/OR) → akcje.
 * - wyzwalacze stanu urządzenia: sterowane zdarzeniami z EventBus ('device_updated'),
 * - wyzwalacze harmonogramu / słońca / falownika: sprawdzane okresowym tickiem,
 * - detekcja zbocza (fire tylko na przejściu w stan aktywny) + cooldown chronią przed
 *   wielokrotnym odpaleniem i pętlą akcja→zdarzenie→wyzwalacz.
 * Reguły trzymane w pamięci, utrwalane w settings['automations'] (jak konfiguracja powiadomień).
 */
import type { Db } from '../db';
import type { EventBus } from '../events';
import type { Notifier } from '../notifications';
import type { DeviceRegistry } from '../registry';
import type { InverterLive } from '../../app/models/inverter.models';
import type { Automation, AutomationAction, AutomationLocation } from '../../app/models/automation.models';
import { APPROACH_RADIUS_M, BUTTON_ACTION_LABELS, DEFAULT_AUTOMATION_LOCATION, MAX_ACTION_DELAY_SEC } from '../../app/models/automation.models';
import { activeWindowAllows, compareOp, evalConditionGroup, scheduleMatches, type EvalContext } from './engine';
import { sunTimes } from './sun';
import { SceneRuns } from './scene-runs';
import type { WeatherAlert } from '../../app/models/weather-alerts.models';
import { cameraSensorActive, isOpenSensor, type Device } from '../../app/models/telemetry.models';
import { offsetLabel } from '../../app/models/snapshot-calibration.models';
import type { PresencePosition, PresenceTransition } from '../presence/service';
import { advanceZone, type ZoneState } from '../presence/zones';

const TICK_MS = 20_000;

/** Akcja z opóźnieniem czekająca na wykonanie. */
interface Delayed {
  timer: ReturnType<typeof setTimeout> | null;
  act: AutomationAction;
  run: () => void;
}

/** „60 s”, „5 min”, „1 h 30 min”. */
function formatDelay(sec: number): string {
  if (sec < 60) return `${sec} s`;
  if (sec < 3600) return sec % 60 ? `${Math.floor(sec / 60)} min ${sec % 60} s` : `${sec / 60} min`;
  const m = Math.round((sec % 3600) / 60);
  return `${Math.floor(sec / 3600)} h${m ? ` ${m} min` : ''}`;
}
const DEFAULT_COOLDOWN_SEC = 30;

export class RulesService {
  private automations: Automation[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private unsub: (() => void) | null = null;

  private lastActive = new Map<string, boolean>(); // detekcja zbocza dla operatorów porównania
  private lastValue = new Map<string, unknown>(); // dla operatora 'changed'
  private lastFired = new Map<string, number>(); // cooldown
  private firedScheduleKey = new Map<string, string>(); // harmonogram: raz na minutę
  private firedSunKey = new Map<string, string>(); // słońce: raz na dobę
  private lastOccupancy = new Map<string, boolean>(); // czujniki ruchu: poprzedni stan (ieee → ruch)
  /** Akcje z opóźnieniem czekające na wykonanie (automatyzacja → zaplanowane akcje). */
  private delayed = new Map<string, Delayed[]>();
  /** Czy dom jest uzbrojony (automatyzacje „tylko gdy uzbrojony”); ustawia kontekst. */
  isArmed: () => boolean = () => false;
  /** Akcja „uzbrój / rozbrój dom”. */
  setArmed: ((armed: boolean, by: string) => string) | null = null;
  /** Akcja „całe piętro”. */
  floorPower: ((act: Extract<AutomationAction, { kind: 'floor_power' }>) => Promise<string>) | null = null;
  /** Akcja alarmu dźwiękowego kamery. */
  cctvAlarm: ((act: Extract<AutomationAction, { kind: 'cctv_alarm' }>) => Promise<string>) | null = null;
  /** Zdjęcie z kamery po dojechaniu na pozycję (akcja cctv_ptz ze snapshot); ustawia kontekst. */
  ptzSnapshot: ((cameraId: string, label: string, offsetMs?: number) => Promise<string>) | null = null;
  /** Zdjęcia z kamer na Telegram (akcja telegram_photo). */
  telegramPhoto: ((cameraIds: string[], caption: string, moment?: { at: number; offsets: Record<string, number> }) => Promise<string>) | null = null;
  /** Czy dana osoba (id konta jako tekst) albo „anyone” jest w domu — do warunku „obecność”. */
  presenceHome: ((who: string) => boolean) | null = null;
  private ptzReturn = new Map<string, { timer: ReturnType<typeof setTimeout>; act: Extract<AutomationAction, { kind: 'cctv_ptz' }> }>(); // powrót kamery do pozycji domowej

  /** Trwające sceny z automatycznym końcem. */
  readonly scenes: SceneRuns;

  constructor(
    private readonly db: Db,
    private readonly registry: DeviceRegistry,
    private readonly notifier: Notifier,
    private readonly events: EventBus,
    private readonly inverterLive: () => InverterLive | null,
    /** Polecenia obrotu kamer (akcja cctv_ptz). */
    private readonly cctvPtz?: (act: Extract<AutomationAction, { kind: 'cctv_ptz' }>) => Promise<string>,
    /** Komunikat głosowy na telewizorach (akcja announce). */
    private readonly announce?: (act: Extract<AutomationAction, { kind: 'announce' }>) => Promise<string>,
  ) {
    const arr = this.db.getSetting<Automation[]>('automations', []);
    this.automations = Array.isArray(arr) ? arr : [];
    this.scenes = new SceneRuns({
      db,
      registry,
      notifier,
      met: (until) => evalConditionGroup(until, this.ctx()),
      cancelDelayed: (id) => void this.cancelDelayed(id),
      onChange: () => this.events.broadcast({ type: 'automations_changed' }),
      onEnd: (id, reason) => {
        const a = this.get(id);
        if (a) this.finished(a, `koniec → ${reason}`);
      },
    });
  }

  private persist(): void {
    this.db.setSetting('automations', this.automations);
  }

  /** Lista się zmieniła (dodanie, edycja, usunięcie) — otwarte panele odświeżają przyciski scen. */
  private changed(): void {
    this.persist();
    this.events.broadcast({ type: 'automations_changed' });
  }

  // --- CRUD (używane przez trasy) ---
  list(): Automation[] {
    return this.automations;
  }
  get(id: string): Automation | undefined {
    return this.automations.find((a) => a.id === id);
  }
  create(a: Automation): Automation {
    this.automations.push(a);
    this.changed();
    return a;
  }
  update(id: string, patch: Partial<Automation>): Automation | undefined {
    const a = this.get(id);
    if (!a) return undefined;
    Object.assign(a, patch, { id });
    this.changed();
    this.lastActive.delete(id);
    this.lastValue.delete(id); // reguła zmieniona → czysta ponowna ewaluacja zbocza
    this.cancelDelayed(id);
    if (!a.enabled) void this.scenes.stop(id, 'scena wyłączona');
    return a;
  }
  remove(id: string): boolean {
    const i = this.automations.findIndex((a) => a.id === id);
    if (i < 0) return false;
    this.automations.splice(i, 1);
    this.changed();
    for (const m of [this.lastActive, this.lastValue, this.lastFired, this.firedScheduleKey, this.firedSunKey]) m.delete(id);
    this.clearPtzReturn(id);
    this.cancelDelayed(id);
    void this.scenes.stop(id, 'scena usunięta');
    return true;
  }
  getLocation(): AutomationLocation {
    return this.db.getSetting<AutomationLocation>('automations.location', DEFAULT_AUTOMATION_LOCATION);
  }

  // --- cykl życia ---
  start(): void {
    this.stop();
    // Stan czujników ruchu z rejestru: pierwszy ruch po restarcie też odpala
    for (const d of this.registry.all() as unknown as Record<string, unknown>[]) {
      if (typeof d['occupancy'] === 'boolean' || typeof d['contact'] === 'boolean') this.lastOccupancy.set(String(d['ieee_address']), cameraSensorActive(d as Pick<Device, 'occupancy' | 'contact'>));
    }
    this.unsub = this.events.subscribe((ev) => this.onEvent(ev));
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.unsub) this.unsub();
    this.unsub = null;
    for (const r of this.ptzReturn.values()) clearTimeout(r.timer);
    this.ptzReturn.clear();
    for (const id of [...this.delayed.keys()]) this.cancelDelayed(id);
  }

  private clearPtzReturn(automationId: string): void {
    for (const [k, r] of this.ptzReturn) {
      if (k.startsWith(`${automationId}|`)) {
        clearTimeout(r.timer);
        this.ptzReturn.delete(k);
      }
    }
  }

  private ctx(now = new Date()): EvalContext {
    return {
      deviceAttr: (id, attr) => {
        const dev = this.registry.get(id) as Record<string, unknown> | undefined;
        return dev ? dev[attr] : undefined;
      },
      inverterMetric: (metric) => {
        const live = this.inverterLive() as Record<string, unknown> | null;
        const v = live ? live[metric] : null;
        return typeof v === 'number' ? v : null;
      },
      now,
      sun: (d) => {
        const loc = this.getLocation();
        return sunTimes(d, loc.lat, loc.lon);
      },
      presenceHome: (who) => this.presenceHome?.(who) ?? false,
    };
  }

  // --- wyzwalacze stanu urządzenia (zdarzeniowe) ---
  private onEvent(ev: Record<string, unknown>): void {
    if (ev['type'] === 'device_action') {
      const id = ev['device_ieee'];
      const action = ev['action'];
      for (const a of this.automations) {
        if (a.enabled && a.trigger.kind === 'button' && a.trigger.deviceId === id && a.trigger.action === action) {
          void this.fire(a, `przycisk: ${BUTTON_ACTION_LABELS[String(action)] ?? action}`);
        }
      }
      return;
    }
    if (ev['type'] !== 'device_updated') return;
    const dev = ev['device'] as Record<string, unknown> | undefined;
    const id = dev?.['ieee_address'] as string | undefined;
    if (!id) return;
    if (this.scenes.concerns(id)) void this.scenes.check();
    // Czujniki ruchu i otwarcia: odpal na przejściu brak ruchu → ruch / zamknięte → otwarte
    // (pierwszy odczyt po starcie nie odpala)
    if (typeof dev!['occupancy'] === 'boolean' || typeof dev!['contact'] === 'boolean') {
      const d = dev as Pick<Device, 'occupancy' | 'contact'>;
      const occ = cameraSensorActive(d);
      const prev = this.lastOccupancy.get(id);
      this.lastOccupancy.set(id, occ);
      if (occ) {
        const name = String(dev!['friendly_name'] ?? id);
        for (const a of this.automations) {
          if (!a.enabled || a.trigger.kind !== 'motion' || !a.trigger.deviceIds.includes(id)) continue;
          if (prev === false) void this.fire(a, `${isOpenSensor(d) ? 'otwarcie' : 'ruch'}: ${name}`);
          else {
            // ruch trwa — kamera jeszcze nie wraca, opóźnione akcje (np. zgaś światło) czekają dalej
            this.extendPtzReturn(a.id);
            this.extendDelayed(a.id);
          }
        }
      } else if (prev === true) {
        // czujnik wrócił do spoczynku (drzwi zamknięte / brak ruchu) — reguły z „anuluj przy powrocie”
        // odwołują czekającą akcję (dla kilku czujników liczy się każdy z nich z osobna)
        for (const a of this.automations) {
          if (!a.enabled || a.trigger.kind !== 'motion' || !a.trigger.deviceIds.includes(id)) continue;
          if (this.cancelOnRevertActive(a) && (this.cancelDelayed(a.id) || a.actions.some((x) => Number(x.delaySec ?? 0) > 0))) this.lastFired.delete(a.id);
        }
      }
    }
    for (const a of this.automations) {
      if (!a.enabled || a.trigger.kind !== 'device_state' || a.trigger.deviceId !== id) continue;
      if (this.triggerFires(a, dev![a.trigger.attribute])) void this.fire(a, `stan: ${a.trigger.attribute}`);
    }
  }

  /**
   * Czy przy powrocie stanu wyzwalacza anulować czekającą opóźnioną akcję. Gdy użytkownik nie
   * ustawił flagi: „stan urządzenia” i „falownik” anulują (drzwi się zamkną → komunikat odpada),
   * a „ruch lub otwarcie” nie — żeby opóźnione akcje pod uzbrojenie (np. zdjęcie na Telegram)
   * nie znikały po szybkim zamknięciu drzwi.
   */
  private cancelOnRevertActive(a: Automation): boolean {
    return a.cancelOnRevert ?? (a.trigger.kind === 'device_state' || a.trigger.kind === 'inverter');
  }

  /** Detekcja zbocza: odpala tylko na przejściu w stan aktywny (lub na zmianie dla 'changed'). */
  private triggerFires(a: Automation, actual: unknown): boolean {
    const t = a.trigger;
    if (t.kind !== 'device_state' && t.kind !== 'inverter') return false;
    if (t.op === 'changed') {
      const prev = this.lastValue.get(a.id);
      this.lastValue.set(a.id, actual);
      return prev !== undefined && prev !== actual && actual !== undefined && actual !== null;
    }
    const active = compareOp(actual, t.op, (t as { value?: unknown }).value);
    const was = this.lastActive.get(a.id) ?? false;
    this.lastActive.set(a.id, active);
    // Wyzwalacz przestał być spełniony (drzwi znów zamknięte) — jeśli reguła anuluje przy powrocie,
    // zaplanowane akcje odpadają, a ponowne spełnienie odpala ją od razu (bez odstępu między odpaleniami)
    if (!active && was && this.cancelOnRevertActive(a) && (this.cancelDelayed(a.id) || a.actions.some((x) => Number(x.delaySec ?? 0) > 0))) this.lastFired.delete(a.id);
    return active && !was;
  }

  // --- wyzwalacze czasu / słońca / falownika (tick) ---
  private tick(): void {
    void this.scenes.check();
    const now = new Date();
    for (const a of this.automations) {
      if (!a.enabled) continue;
      const t = a.trigger;
      if (t.kind === 'schedule') {
        if (scheduleMatches(t, now)) {
          const key = `${now.toDateString()} ${t.time}`;
          if (this.firedScheduleKey.get(a.id) !== key) {
            this.firedScheduleKey.set(a.id, key);
            void this.fire(a, `harmonogram ${t.time}`);
          }
        }
      } else if (t.kind === 'sun') {
        const loc = this.getLocation();
        const base = t.event === 'sunrise' ? sunTimes(now, loc.lat, loc.lon).sunrise : sunTimes(now, loc.lat, loc.lon).sunset;
        if (base) {
          const target = base.getTime() + t.offsetMin * 60_000;
          const dayKey = now.toDateString();
          if (now.getTime() >= target && now.getTime() < target + TICK_MS + 60_000 && this.firedSunKey.get(a.id) !== dayKey) {
            this.firedSunKey.set(a.id, dayKey);
            void this.fire(a, t.event === 'sunrise' ? 'wschód słońca' : 'zachód słońca');
          }
        }
      } else if (t.kind === 'inverter') {
        if (this.triggerFires(a, this.ctx(now).inverterMetric(t.metric))) void this.fire(a, `falownik: ${t.metric}`);
      }
    }
  }

  // --- ostrzeżenia IMGW ---
  /** Dostawca wstawki {ostrzezenia} (aktualne ostrzeżenia dla powiatu). */
  warningsText: (() => string) | null = null;

  onWeatherAlert(w: WeatherAlert, sentence: string): void {
    const norm = (s: string) => s.toLocaleLowerCase('pl-PL');
    for (const a of this.automations) {
      const t = a.trigger;
      if (!a.enabled || t.kind !== 'weather_warning' || w.level < t.minLevel) continue;
      if (t.match && !norm(w.event).includes(norm(t.match))) continue;
      void this.fire(a, `ostrzeżenie IMGW: ${w.event} (${w.level}°)`, {
        ostrzezenie: sentence,
        zjawisko: w.event,
        stopien: String(w.level),
        od: w.from.slice(0, 16),
        do: w.to.slice(0, 16),
        tresc: w.text,
      });
    }
  }

  /** Alarm burzowy (raz na burzę): automatyzacje z wyzwalaczem „burza w pobliżu”. */
  onStorm(km: number, sentence: string): void {
    for (const a of this.automations) {
      if (!a.enabled || a.trigger.kind !== 'storm_near') continue;
      void this.fire(a, `burza ${km} km od domu`, { odleglosc: String(Math.round(km)), burza: sentence });
    }
  }

  /** Dom uzbrojony / rozbrojony: automatyzacje z takim wyzwalaczem. */
  onArm(armed: boolean): void {
    for (const a of this.automations) {
      if (!a.enabled || a.trigger.kind !== 'arm' || a.trigger.armed !== armed) continue;
      void this.fire(a, armed ? 'dom uzbrojony' : 'dom rozbrojony');
    }
  }

  /** Alarm wywołany: automatyzacje z wyzwalaczem „alarm”. */
  onAlarm(sensor: string): void {
    for (const a of this.automations) {
      if (!a.enabled || a.trigger.kind !== 'alarm') continue;
      void this.fire(a, `alarm: ${sensor}`);
    }
  }

  /** Zmiana obecności domownika: automatyzacje z wyzwalaczem „obecność”. */
  onPresence(t: PresenceTransition): void {
    for (const a of this.automations) {
      if (!a.enabled || a.trigger.kind !== 'presence') continue;
      const trig = a.trigger;
      if (trig.event === 'approach') continue; // osobno, z odczytów GPS (onPosition)
      const wantArrive = trig.event === 'arrive';
      // Za krótka albo nieznana nieobecność (np. skok GPS) — to nie był powrót do domu
      if (wantArrive && trig.minAwayMin && (t.awayMs ?? 0) < trig.minAwayMin * 60_000) continue;
      if (trig.who === 'anyone') {
        // „ktokolwiek”: odpala tylko przy przełączeniu zajętości domu (pusty↔zajęty)
        if (t.houseFlipped && t.home === wantArrive) void this.fire(a, wantArrive ? 'ktoś wrócił do domu' : 'dom opustoszał');
      } else if (Number(trig.who) === t.accountId && t.home === wantArrive) {
        void this.fire(a, `${t.name}: ${wantArrive ? 'w domu' : 'poza domem'}`);
      }
    }
  }

  // --- podjazd pod dom (strefa GPS) ---

  private static readonly ZONES_KEY = 'automations.zones';
  private zones: Map<string, ZoneState> | null = null;

  /** Stan stref przeżywa restart: inaczej po aktualizacji panelu w trakcie wyjazdu powrót by nie zadziałał. */
  private zoneMap(): Map<string, ZoneState> {
    this.zones ??= new Map(Object.entries(this.db.getSetting<Record<string, ZoneState>>(RulesService.ZONES_KEY, {})));
    return this.zones;
  }

  private approachRules(accountId: number): { a: Automation; radius: number; minAwayMin: number }[] {
    const out: { a: Automation; radius: number; minAwayMin: number }[] = [];
    for (const a of this.automations) {
      const t = a.trigger;
      if (!a.enabled || t.kind !== 'presence' || t.event !== 'approach') continue;
      if (t.who !== 'anyone' && Number(t.who) !== accountId) continue;
      out.push({ a, radius: t.radiusM ?? APPROACH_RADIUS_M.default, minAwayMin: t.minAwayMin ?? 0 });
    }
    return out;
  }

  /** Najdalsza strefa podjazdu tej osoby — od niej zależy, jak często telefon podaje pozycję. */
  approachRadius(accountId: number): number | null {
    const r = this.approachRules(accountId).map((x) => x.radius);
    return r.length ? Math.max(...r) : null;
  }

  onPosition(p: PresencePosition): void {
    const rules = this.approachRules(p.accountId);
    if (!rules.length) return;
    const zones = this.zoneMap();
    const now = Date.now();
    let changed = false;
    for (const { a, radius, minAwayMin } of rules) {
      const key = `${a.id}:${p.accountId}:${radius}`;
      const z = zones.get(key) ?? { outsideSince: null, lastTs: 0 };
      const before = z.outsideSince;
      const entry = advanceZone(z, p.fixes, radius, now);
      zones.set(key, z);
      if (z.outsideSince !== before) changed = true;
      if (!entry) continue;
      const min = Math.round(entry.outsideMs / 60_000);
      const ok = entry.fresh && entry.outsideMs >= minAwayMin * 60_000;
      console.log(`[PODJAZD] ${a.name}: konto ${p.accountId} w strefie ${radius} m po ${min} min poza nią (wymagane ${minAwayMin}) — ${ok ? 'uruchamiam' : entry.fresh ? 'za krótko, pomijam' : 'odczyt spóźniony, pomijam'}`);
      if (ok) void this.fire(a, `${p.name} podjeżdża pod dom`);
    }
    if (!changed) return;
    const alive = new Set(this.automations.map((a) => a.id));
    for (const key of zones.keys()) if (!alive.has(key.split(':')[0])) zones.delete(key);
    this.db.setSetting(RulesService.ZONES_KEY, Object.fromEntries(zones));
  }

  /** Podstawia {wstawki} w tekście (nieznane zostają bez zmian). */
  expand(text: string, vars: Record<string, string> = {}): string {
    const now = new Date();
    return text.replace(/\{([a-z]+)\}/g, (m, k: string) => {
      if (k in vars) return vars[k];
      if (k === 'godzina') return now.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
      if (k === 'data') return now.toLocaleDateString('pl-PL', { weekday: 'long', day: 'numeric', month: 'long' });
      if (k === 'ostrzezenia') return this.warningsText?.() ?? 'Ostrzeżenia IMGW są niedostępne.';
      return m;
    });
  }

  // --- odpalenie: cooldown → warunki → akcje ---
  async fire(a: Automation, reason: string, vars: Record<string, string> = {}): Promise<void> {
    const now = Date.now();
    // Przycisk i ostrzeżenie: każde zdarzenie ma działać — domyślnie tylko 1 s (Zigbee czasem dubluje wiadomość)
    const cd = (a.cooldownSec ?? (a.trigger.kind === 'button' || a.trigger.kind === 'weather_warning' || a.trigger.kind === 'storm_near' || a.trigger.kind === 'arm' ? 1 : DEFAULT_COOLDOWN_SEC)) * 1000;
    if (now - (this.lastFired.get(a.id) ?? 0) < cd) {
      // w odstępie między odpaleniami: odliczanie opóźnionych akcji zaczyna się od nowa
      this.extendDelayed(a.id);
      return;
    }
    if (!activeWindowAllows(a.active, new Date(now))) return;
    if (a.armedOnly && !this.isArmed()) return;
    if (!evalConditionGroup(a.conditions, this.ctx())) return;
    this.lastFired.set(a.id, now);
    const { result, skipped } = await this.execute(a, vars, reason, []);
    this.finished(a, `${reason} → ${skipped ?? result}`);
  }

  private finished(a: Automation, result: string): void {
    a.lastRun = new Date().toISOString();
    a.lastResult = result;
    this.persist();
    this.events.broadcast({ type: 'automation_ran', id: a.id, name: a.name, result, timestamp: a.lastRun });
  }

  /** Akcje, a przy scenie z automatycznym końcem także pilnowanie tego końca. */
  private async execute(a: Automation, vars: Record<string, string>, reason: string, failed: string[]): Promise<{ result: string; skipped?: string }> {
    if (!a.until) return { result: await this.runActions(a, vars, reason, failed) };
    const skipped = this.scenes.has(a.id) ? 'już trwa' : this.scenes.blocked(a.until);
    if (skipped) return { result: '', skipped };
    // Najpierw zapis, potem akcje: panel zatrzymany w tej chwili i tak potem wyłączy urządzenia
    this.scenes.begin(a);
    try {
      return { result: await this.runActions(a, vars, reason, failed) };
    } finally {
      await this.scenes.started(a.id, failed.length >= a.actions.length);
    }
  }

  /** Wykonuje akcje po kolei; `failed` (gdy podane) zbiera opisy tych, które się nie udały. */
  private async runActions(a: Automation, vars: Record<string, string> = {}, reason = 'ręcznie', failed: string[] = []): Promise<string> {
    const parts: string[] = [];
    // kolejne odpalenie zastępuje to, co jeszcze czekało
    this.cancelDelayed(a.id);
    const firedAt = Date.now();
    for (const act of a.actions) {
      const delay = Math.min(Number(act.delaySec ?? 0), MAX_ACTION_DELAY_SEC);
      if (delay > 0) {
        this.scheduleDelayed(a, act, vars, reason);
        parts.push(`za ${formatDelay(delay)}: ${this.describe(act)}`);
        continue;
      }
      try {
        parts.push(await this.runAction(act, vars, a.id, firedAt));
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        failed.push(msg);
        parts.push(`błąd: ${msg}`);
      }
    }
    return parts.join('; ') || 'brak akcji';
  }

  /** Krótki opis akcji do wyniku („Oświetlenie Ganek: wyłącz”). */
  private describe(act: AutomationAction): string {
    if (act.kind === 'device_command') {
      const name = this.registry.get(act.deviceId)?.friendly_name ?? act.deviceId;
      const st = act.command['state'];
      return st === 'ON' ? `${name}: włącz` : st === 'OFF' ? `${name}: wyłącz` : name;
    }
    if (act.kind === 'notification') return `powiadomienie "${act.subject}"`;
    if (act.kind === 'announce') return 'komunikat na telewizorze';
    return 'obrót kamery';
  }

  private scheduleDelayed(a: Automation, act: AutomationAction, vars: Record<string, string>, reason: string): void {
    const list = this.delayed.get(a.id) ?? [];
    const entry: Delayed = { timer: null, act, run: () => undefined };
    const run = () => {
      const rest = (this.delayed.get(a.id) ?? []).filter((x) => x !== entry);
      if (rest.length) this.delayed.set(a.id, rest);
      else this.delayed.delete(a.id);
      void this.runAction(act, vars, a.id)
        .catch((e: unknown) => `błąd: ${e instanceof Error ? e.message : String(e)}`)
        .then((res) => {
          const cur = this.get(a.id);
          if (!cur) return;
          cur.lastRun = new Date().toISOString();
          cur.lastResult = `${reason} → po ${formatDelay(Number(act.delaySec))}: ${res}`;
          this.persist();
          this.events.broadcast({ type: 'automation_ran', id: cur.id, name: cur.name, result: cur.lastResult, timestamp: cur.lastRun });
        });
    };
    entry.run = run;
    entry.timer = setTimeout(run, Math.min(Number(act.delaySec), MAX_ACTION_DELAY_SEC) * 1000);
    entry.timer.unref?.();
    list.push(entry);
    this.delayed.set(a.id, list);
  }

  /** Anuluje akcje czekające na wykonanie; true, gdy jakieś były. */
  private cancelDelayed(automationId: string): boolean {
    const list = this.delayed.get(automationId);
    if (!list?.length) return false;
    for (const x of list) if (x.timer) clearTimeout(x.timer);
    this.delayed.delete(automationId);
    return true;
  }

  /** Odliczanie od nowa (ruch trwa, kolejne odpalenie w odstępie między odpaleniami). */
  private extendDelayed(automationId: string): void {
    for (const x of this.delayed.get(automationId) ?? []) {
      if (x.timer) clearTimeout(x.timer);
      x.timer = setTimeout(x.run, Math.min(Number(x.act.delaySec), MAX_ACTION_DELAY_SEC) * 1000);
      x.timer.unref?.();
    }
  }

  /** Czy automatyzacja ma akcje czekające na wykonanie (do podglądu i testów). */
  pendingDelayed(automationId: string): number {
    return this.delayed.get(automationId)?.length ?? 0;
  }

  private async runAction(act: AutomationAction, vars: Record<string, string> = {}, automationId = '', at = Date.now()): Promise<string> {
    if (act.kind === 'notification') {
      const subject = this.expand(act.subject, vars);
      this.notifier.system('automation', act.level, subject, this.expand(act.message, vars));
      return `powiadomienie "${subject}"`;
    }
    if (act.kind === 'cctv_ptz') {
      if (!this.cctvPtz) return 'obrót kamer niedostępny';
      const res = await this.cctvPtz(act);
      this.schedulePtzReturn(automationId, act);
      let out = act.op === 'preset' && act.returnAfterSec ? `${res} (powrót za ${act.returnAfterSec} s)` : res;
      if (act.op === 'preset' && act.snapshot && this.ptzSnapshot) {
        // zdjęcie dopiero po dojechaniu — nie wstrzymuje kolejnych akcji
        const name = this.get(automationId)?.name ?? 'Automatyzacja';
        void this.ptzSnapshot(act.cameraId, act.snapshotOffsetMs === undefined ? `${name} (po obrocie)` : name, act.snapshotOffsetMs).catch((e: unknown) => console.warn(`[AUTOMATYZACJE] Zdjęcie po obrocie nieudane: ${e instanceof Error ? e.message : String(e)}`));
        out += act.snapshotOffsetMs === undefined ? ', zdjęcie po dojechaniu' : `, zdjęcie ${offsetLabel(act.snapshotOffsetMs)}`;
      }
      return out;
    }
    if (act.kind === 'arm') {
      if (!this.setArmed) return 'uzbrajanie niedostępne';
      const name = this.get(automationId)?.name ?? 'automatyzacja';
      return this.setArmed(act.armed === true, `automatyzacja „${name}”`);
    }
    if (act.kind === 'floor_power') {
      if (!this.floorPower) return 'piętra niedostępne';
      return this.floorPower(act);
    }
    if (act.kind === 'telegram_photo') {
      if (!this.telegramPhoto) return 'Telegram niedostępny';
      const caption = this.expand(act.caption ?? '', vars);
      const offsets = act.offsets;
      if (!offsets) return this.telegramPhoto(act.cameraIds, caption);
      const sent = this.telegramPhoto(act.cameraIds, caption, { at, offsets });
      const last = Math.max(...Object.values(offsets));
      if (last <= 1000) return sent;
      // zdjęcie dopiero za chwilę — kolejne akcje nie czekają
      void sent.catch((e: unknown) => console.warn(`[AUTOMATYZACJE] Zdjęcie na Telegram nieudane: ${e instanceof Error ? e.message : String(e)}`));
      return `zdjęcie na Telegram ${offsetLabel(last)}`;
    }
    if (act.kind === 'cctv_alarm') {
      if (!this.cctvAlarm) return 'alarm kamer niedostępny';
      return this.cctvAlarm(act);
    }
    if (act.kind === 'announce') {
      if (!this.announce) return 'komunikaty głosowe niedostępne';
      return this.announce({ ...act, text: this.expand(act.text, vars) });
    }
    const dev = this.registry.get(act.deviceId);
    if (!dev) throw new Error(act.deviceId ? `urządzenie ${act.deviceId} nieznane` : 'nie wybrano urządzenia');
    const driver = this.registry.driverFor(dev);
    if (!driver) throw new Error(`brak sterownika dla ${dev.friendly_name}`);
    const res = await driver.sendCommand(dev, act.command);
    if (!res.success) throw new Error(`${dev.friendly_name}: ${res.message}`);
    return `${dev.friendly_name}: ${res.message}`;
  }

  /**
   * Powrót kamery do pozycji domowej N s po ostatnim odpaleniu: każdy kolejny ruch przesuwa termin,
   * więc kamera patrzy w stronę ruchu, dopóki ruch trwa.
   */
  private schedulePtzReturn(automationId: string, act: Extract<AutomationAction, { kind: 'cctv_ptz' }>): void {
    const key = `${automationId}|${act.cameraId}`;
    const old = this.ptzReturn.get(key);
    if (old) clearTimeout(old.timer);
    this.ptzReturn.delete(key);
    const sec = Number(act.returnAfterSec ?? 0);
    if (act.op !== 'preset' || !(sec > 0) || !this.cctvPtz) return;
    const timer = setTimeout(() => {
      this.ptzReturn.delete(key);
      void this.cctvPtz!({ kind: 'cctv_ptz', cameraId: act.cameraId, op: 'home' }).catch(() => undefined);
    }, Math.min(sec, 24 * 3600) * 1000);
    timer.unref?.();
    this.ptzReturn.set(key, { timer, act });
  }

  /** Przesuwa zaplanowane powroty kamer tej automatyzacji (ruch nadal wykrywany). */
  private extendPtzReturn(automationId: string): void {
    for (const [k, r] of [...this.ptzReturn]) {
      if (k.startsWith(`${automationId}|`)) this.schedulePtzReturn(automationId, r.act);
    }
  }

  /** Ręczne uruchomienie (test z UI): pomija wyzwalacz, warunki i cooldown — odpala same akcje. */
  async runNow(id: string): Promise<{ success: boolean; result: string; failed: string[]; skipped?: string }> {
    const a = this.get(id);
    if (!a) return { success: false, result: 'nie znaleziono', failed: [] };
    const failed: string[] = [];
    const { result, skipped } = await this.execute(a, {}, 'ręcznie', failed);
    this.finished(a, `ręcznie → ${skipped ?? result}`);
    return { success: true, result, failed, ...(skipped ? { skipped } : {}) };
  }
}
