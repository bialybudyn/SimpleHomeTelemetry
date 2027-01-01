import type { Backend } from '../context';
import type { Role } from '../accounts';
import { restrictedSeesDevice } from '../access';
import { canUse, type AccountAccess } from '../../app/models/access.models';
import type { Device } from '../../app/models/telemetry.models';
import type { Automation } from '../../app/models/automation.models';
import { BUTTON_ACTION_LABELS, SCENE_ICONS } from '../../app/models/automation.models';
import { fanFields } from '../../app/utils/fan';
import { isDinRelay } from '../voice/service';
import { validateAutomation } from '../routes/rules';
import type { DraftStore } from './drafts';

/**
 * Funkcje domu dla AI — wspólne dla asystenta w panelu i wtyczki do aplikacji Claude.
 * Tylko odczyt i szkice automatyzacji: żadna funkcja nie przełącza urządzeń ani nie zmienia ustawień.
 * Każda sprawdza uprawnienia konta, które pyta.
 */

export interface AiCaller {
  role: Role;
  access: AccountAccess | null;
  source: 'panel' | 'plugin';
}

type Input = Record<string, unknown>;
export interface AiTool {
  name: string;
  description: string;
  input_schema: { type: 'object'; properties: Record<string, unknown>; required?: string[]; additionalProperties: false };
}
interface ToolDef extends AiTool {
  allowed: (c: AiCaller) => boolean;
  run: (input: Input, c: AiCaller) => unknown;
}
/** Błąd, którego treść wolno pokazać modelowi (złe parametry, brak dostępu). */
export class AiToolError extends Error {}

export type AiToolDeps = Pick<
  Backend,
  'db' | 'registry' | 'history' | 'rooms' | 'rules' | 'heating' | 'inverter' | 'arm' | 'alarm' | 'weatherAlerts' | 'cctv' | 'vacuumRuns' | 'accounts' | 'presence'
>;

const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** Najdłuższa odpowiedź funkcji (znaki) — dłuższa kosztuje, a nie pomaga. */
const MAX_RESULT = 14_000;
/** Odczyty, które coś mówią o domu; reszta (sygnał, kalibracje, napięcia zaworów) to szum. */
const USEFUL = /^(state(_l\d)?|temperature|local_temperature|last_temperature|last_humidity|last_pressure|humidity|pressure|illuminance|power|energy|energy_today|current|voltage|contact|occupancy|water_leak|smoke|smoke_alarm|battery|current_heating_setpoint|occupied_heating_setpoint|system_mode|running_state|valve_opening_degree|flow|daily_irrigation_volume|current_device_status|fan_(speed|mode|heat|target_temp|uv|oscillation)|vacuum_(status|mode|area|time|fault)|tv_(power|app_title)|click|target)$/;
/** Zdarzenia: w historii liczy się każda zmiana, a nie średnia. */
const EVENT = /^(state(_l\d)?|contact|occupancy|presence|water_leak|smoke|click)$/;

const pad = (n: number) => String(n).padStart(2, '0');
export function localTime(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
const round = (n: number, p = 2) => Math.round(n * 10 ** p) / 10 ** p;

function time(v: unknown, fallback: number): number {
  if (v === undefined || v === null || v === '') return fallback;
  const s = String(v).trim();
  if (!/^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?$/.test(s)) throw new AiToolError(`Zły czas „${s.slice(0, 30)}”. Użyj RRRR-MM-DD GG:MM.`);
  const t = new Date(s.length === 10 ? `${s}T00:00` : s.replace(' ', 'T')).getTime();
  if (!Number.isFinite(t)) throw new AiToolError('Nie ma takiej daty.');
  return t;
}
function span(i: Input, defaultMs: number): { from: number; to: number } {
  const to = Math.min(time(i['to'], Date.now()), Date.now());
  const from = time(i['from'], to - defaultMs);
  if (from >= to) throw new AiToolError('Początek musi być wcześniej niż koniec i w przeszłości.');
  return { from, to };
}
const text = (v: unknown) => (typeof v === 'string' ? v.trim().toLocaleLowerCase('pl-PL') : '');

const FROM_TO = {
  from: { type: 'string', description: 'Początek, czas lokalny RRRR-MM-DD GG:MM' },
  to: { type: 'string', description: 'Koniec, czas lokalny RRRR-MM-DD GG:MM; brak = teraz' },
};

export class HouseTools {
  private readonly defs: ToolDef[];

  constructor(
    private readonly b: AiToolDeps,
    private readonly drafts: DraftStore,
  ) {
    const full = (c: AiCaller) => !c.access;
    this.defs = [
      {
        name: 'house_overview',
        description: 'Stan domu teraz: pomieszczenia, urządzenia niedostępne, energia, ogrzewanie, alarm, ostrzeżenia. Dobry pierwszy krok przy ogólnym pytaniu.',
        input_schema: { type: 'object', properties: {}, additionalProperties: false },
        allowed: () => true,
        run: (_i, c) => this.overview(c),
      },
      {
        name: 'list_devices',
        description: 'Urządzenia z bieżącymi odczytami. Podaje id potrzebne innym funkcjom. contact=false znaczy otwarte, contact=true zamknięte.',
        input_schema: {
          type: 'object',
          properties: {
            room: { type: 'string', description: 'Tylko to pomieszczenie' },
            query: { type: 'string', description: 'Fragment nazwy, modelu albo kategorii (climate, plug, switch, fan, contact, occupancy, vacuum, tv…)' },
          },
          additionalProperties: false,
        },
        allowed: () => true,
        run: (i, c) => this.listDevices(i, c),
      },
      {
        name: 'device_history',
        description: 'Historia jednego urządzenia. Liczby: minimum, maksimum, średnia i przebieg w równych odcinkach. Zdarzenia (włączenie, otwarcie, ruch): lista zmian i łączny czas stanu 1. Dokładne dane z 30 dni, starsze jako średnie godzinowe.',
        input_schema: {
          type: 'object',
          properties: { device_id: { type: 'string' }, ...FROM_TO, keys: { type: 'array', items: { type: 'string' }, description: 'Tylko te odczyty, np. ["power"]; brak = wszystkie ważne' } },
          required: ['device_id'],
          additionalProperties: false,
        },
        allowed: () => true,
        run: (i, c) => this.deviceHistory(i, c),
      },
      {
        name: 'energy_report',
        description: 'Prąd w domu: produkcja paneli, zużycie, pobór i oddawanie do sieci, magazyn. Zawsze liczniki dzienne (kWh); przy zakresie do 3 dni także moce co godzinę (W). Do tego zużycie poszczególnych gniazdek z pomiarem (kWh na dzień).',
        input_schema: { type: 'object', properties: { ...FROM_TO }, additionalProperties: false },
        allowed: (c) => canUse(c.access, 'energy'),
        run: (i, c) => this.energy(i, c),
      },
      {
        name: 'heating_report',
        description: 'Ogrzewanie: cel, temperatura, powód bieżącej decyzji pieca, praca pieca w wybranym czasie (włączenia, minuty) i zmiany temperatury zadanej.',
        input_schema: { type: 'object', properties: { ...FROM_TO }, additionalProperties: false },
        allowed: (c) => canUse(c.access, 'heating'),
        run: (i) => this.heatingReport(i),
      },
      {
        name: 'events',
        description: 'Dziennik domu: sterowanie, automatyzacje, polecenia głosowe, powiadomienia, wykrycia kamer (pogrupowane) i sprzątania odkurzacza. Odpowiada na „co się działo” i „kto/co to włączyło”.',
        input_schema: {
          type: 'object',
          properties: {
            ...FROM_TO,
            query: { type: 'string', description: 'Tylko wpisy z tym tekstem (nazwa urządzenia, słowo)' },
            sources: { type: 'array', items: { type: 'string', enum: ['log', 'notifications', 'cameras', 'vacuum'] }, description: 'Brak = wszystkie' },
          },
          additionalProperties: false,
        },
        allowed: () => true,
        run: (i, c) => this.events(i, c),
      },
      {
        name: 'list_automations',
        description: 'Istniejące automatyzacje i sceny z pełną definicją i ostatnim wynikiem.',
        input_schema: { type: 'object', properties: { query: { type: 'string', description: 'Fragment nazwy' } }, additionalProperties: false },
        allowed: full,
        run: (i) => this.automations(i),
      },
      {
        name: 'automation_guide',
        description: 'Format automatyzacji, dozwolone odczyty i polecenia, kamery i osoby. Wywołaj przed draft_automation.',
        input_schema: { type: 'object', properties: {}, additionalProperties: false },
        allowed: full,
        run: () => this.guide(),
      },
      {
        name: 'draft_automation',
        description: 'Zapisuje SZKIC automatyzacji albo sceny. Szkic nie działa, dopóki użytkownik nie sprawdzi go i nie zapisze w zakładce Automatyzacje. Piec, głowice, przekaźniki na szynie DIN i rozbrajanie alarmu są niedozwolone.',
        input_schema: {
          type: 'object',
          properties: {
            automation: { type: 'object', description: 'Definicja w formacie z automation_guide' },
            note: { type: 'string', description: 'Jedno krótkie zdanie po polsku: co to robi' },
          },
          required: ['automation', 'note'],
          additionalProperties: false,
        },
        allowed: full,
        run: (i, c) => this.draft(i, c),
      },
    ];
  }

  list(c: AiCaller): AiTool[] {
    return this.defs.filter((d) => d.allowed(c)).map(({ name, description, input_schema }) => ({ name, description, input_schema }));
  }

  /** Wynik funkcji jako tekst dla modelu. */
  call(name: string, input: unknown, c: AiCaller): string {
    const def = this.defs.find((d) => d.name === name);
    if (!def || !def.allowed(c)) throw new AiToolError('To konto nie ma dostępu do tej funkcji.');
    const out = JSON.stringify(def.run(input && typeof input === 'object' ? (input as Input) : {}, c));
    return out.length > MAX_RESULT ? `${out.slice(0, MAX_RESULT)}… [UCIĘTO: wynik za długi, zawęź czas albo zapytanie]` : out;
  }

  // --- urządzenia ---
  private sees(c: AiCaller, d: Device | undefined): d is Device {
    return !!d && !d.is_deleted && (c.role === 'admin' || d.category !== 'climate') && restrictedSeesDevice(c.access, d);
  }
  private visible(c: AiCaller): Device[] {
    return this.b.registry.all().filter((d) => this.sees(c, d));
  }
  private device(c: AiCaller, v: unknown): Device {
    const d = this.b.registry.get(String(v ?? ''));
    if (!this.sees(c, d)) throw new AiToolError('Nie ma takiego urządzenia. Weź id z list_devices.');
    return d;
  }

  private readings(d: Device): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const src of [d.raw_state ?? {}, d as unknown as Record<string, unknown>]) {
      for (const [k, v] of Object.entries(src)) {
        if (!USEFUL.test(k) || v === null || v === undefined || typeof v === 'object') continue;
        out[k] = typeof v === 'number' ? round(v) : v;
      }
    }
    return out;
  }

  private listDevices(i: Input, c: AiCaller) {
    const room = text(i['room']);
    const q = text(i['query']);
    const found = this.visible(c).filter(
      (d) => (!room || text(d.room) === room) && (!q || [d.friendly_name, d.model, d.category, d.room].some((x) => text(x).includes(q))),
    );
    return found.map((d) => ({
      id: d.ieee_address,
      name: d.friendly_name,
      room: d.room ?? null,
      category: d.category ?? null,
      online: this.b.registry.isOnline(d),
      ...this.readings(d),
    }));
  }

  private overview(c: AiCaller) {
    const devices = this.visible(c);
    const live = canUse(c.access, 'energy') ? this.b.inverter.live : null;
    return {
      now: localTime(Date.now()),
      rooms: c.access ? c.access.rooms : this.b.rooms.list(),
      devices: devices.length,
      offline: devices.filter((d) => !this.b.registry.isOnline(d)).map((d) => ({ name: d.friendly_name, last_seen: d.last_seen ? localTime(Date.parse(d.last_seen)) : null })),
      ...(canUse(c.access, 'alarm') ? { alarm_armed: this.b.arm.get().armed } : {}),
      ...(live ? { energy_now_w: { solar: live.pv_power, house: live.load_power, grid: live.grid_power, battery: live.battery_power }, battery_percent: live.battery_soc, energy_note: 'grid: + pobór, − oddawanie; battery: + rozładowanie, − ładowanie' } : {}),
      ...(canUse(c.access, 'heating') ? { heating: this.heatingNow() } : {}),
      ...(canUse(c.access, 'weather') ? { weather_warnings: this.b.weatherAlerts.active().map((a) => ({ event: a.event, level: a.level, from: a.from, to: a.to })) } : {}),
      ...(c.access ? {} : { running_scenes: this.b.rules.scenes.list().map((r) => this.b.rules.get(r.id)?.name ?? r.id) }),
    };
  }

  // --- historia ---
  private deviceHistory(i: Input, c: AiCaller) {
    const d = this.device(c, i['device_id']);
    const { from, to } = span(i, DAY);
    const keys = Array.isArray(i['keys']) ? i['keys'].map(String) : null;
    return { device: d.friendly_name, from: localTime(from), to: localTime(to), ...this.series(d.ieee_address, from, to, keys) };
  }

  private series(id: string, from: number, to: number, keys: string[] | null) {
    const wanted = (k: string) => (keys?.length ? keys.includes(k) : USEFUL.test(k));
    const raw = this.b.db.sql.prepare('SELECT key, ts, value FROM samples WHERE device = ? AND ts >= ? AND ts <= ? ORDER BY ts').all(id, from, to) as { key: string; ts: number; value: number }[];
    const oldest = (this.b.db.sql.prepare('SELECT MIN(ts) AS t FROM samples WHERE device = ?').get(id) as { t: number | null }).t ?? Infinity;
    const hourly = from < oldest - HOUR
      ? (this.b.db.sql.prepare('SELECT key, hour AS ts, sum / count AS value, min, max FROM hourly WHERE device = ? AND hour >= ? AND hour < ? ORDER BY hour').all(id, from, Math.min(to, oldest)) as { key: string; ts: number; value: number; min: number; max: number }[])
      : [];
    const numbers: Record<string, unknown> = {};
    const events: Record<string, unknown> = {};
    for (const key of new Set([...hourly, ...raw].map((r) => r.key).filter(wanted))) {
      const rows = raw.filter((r) => r.key === key);
      if (EVENT.test(key)) events[key] = this.changes(id, key, rows, from, to);
      else numbers[key] = buckets([...hourly.filter((r) => r.key === key), ...rows], from, to);
    }
    if (!Object.keys(numbers).length && !Object.keys(events).length) return { note: 'Brak zapisanych odczytów w tym czasie.' };
    return { numbers, events };
  }

  /** Zmiany stanu i łączny czas wartości 1; stan sprzed okna bierzemy z ostatniej wcześniejszej próbki. */
  private changes(id: string, key: string, rows: { ts: number; value: number }[], from: number, to: number) {
    if (key === 'click') return { clicks: rows.slice(-60).map((r) => localTime(r.ts)) };
    const before = this.b.db.sql.prepare('SELECT value FROM samples WHERE device = ? AND key = ? AND ts < ? ORDER BY ts DESC LIMIT 1').get(id, key, from) as { value: number } | undefined;
    let state = before?.value ?? null;
    let since = from;
    let onMs = 0;
    const list: string[] = [];
    for (const r of rows) {
      if (r.value === state) continue;
      if (state === 1) onMs += r.ts - since;
      state = r.value;
      since = r.ts;
      list.push(`${localTime(r.ts)} → ${r.value}`);
    }
    if (state === 1) onMs += to - since;
    return { at_start: before?.value ?? null, changes: list.length, minutes_in_state_1: Math.round(onMs / 60_000), last_changes: list.slice(-60) };
  }

  // --- prąd ---
  private energy(i: Input, c: AiCaller) {
    const { from, to } = span(i, 7 * DAY);
    const day = (ts: number) => localTime(ts).slice(0, 10);
    const days = Math.ceil((Date.now() - from) / DAY) + 1;
    const daily = this.b.inverter.store.daily(Math.min(days, 400)).filter((x) => x.day >= day(from) && x.day <= day(to));
    const plugs = this.visible(c)
      .filter((d) => typeof d.power === 'number' || typeof d.energy === 'number')
      .map((d) => ({ name: d.friendly_name, kwh: Object.fromEntries(this.b.history.dailyEnergy(d.ieee_address, Math.min(days, 90)).filter((x) => x.day >= day(from) && x.day <= day(to)).map((x) => [x.day, round(x.energy)])) }))
      .filter((p) => Object.keys(p.kwh).length);
    const hours = new Map<string, { n: number; solar: number; house: number; grid: number; battery: number; soc: number }>();
    if (to - from <= 3 * DAY + HOUR) {
      for (const p of this.b.inverter.store.historyCustom(from, to).points) {
        const k = `${localTime(Date.parse(p.timestamp)).slice(0, 13)}:00`;
        const h = hours.get(k) ?? { n: 0, solar: 0, house: 0, grid: 0, battery: 0, soc: 0 };
        h.n++;
        h.solar += p.pv_power ?? 0;
        h.house += p.load_power ?? 0;
        h.grid += p.grid_power ?? 0;
        h.battery += p.battery_power ?? 0;
        h.soc += p.battery_soc ?? 0;
        hours.set(k, h);
      }
    }
    return {
      daily_kwh: daily.map((x) => ({ day: x.day, solar: x.pv, house: x.load, from_grid: x.grid_import, to_grid: x.grid_export, battery_charge: x.battery_charge, battery_discharge: x.battery_discharge })),
      ...(hours.size ? { hourly_w: [...hours].map(([h, v]) => [h, Math.round(v.solar / v.n), Math.round(v.house / v.n), Math.round(v.grid / v.n), Math.round(v.battery / v.n), Math.round(v.soc / v.n)]), hourly_columns: ['godzina', 'panele', 'dom', 'sieć (+ pobór, − oddawanie)', 'magazyn (+ rozładowanie, − ładowanie)', 'magazyn %'] } : {}),
      metered_devices: plugs,
      note: 'Zmierzone są tylko gniazdka z licznikiem. Reszty zużycia domu nie da się przypisać do urządzeń. Dzisiejszy dzień jest niepełny.',
    };
  }

  // --- ogrzewanie ---
  private heatingNow() {
    return this.b.heating.statuses().map((s) => ({
      name: this.b.heating.get(s.id)?.name ?? 'Piec',
      temperature: s.currentTemp,
      target: s.targetTemp,
      burning: s.relayOn ?? s.demand,
      reason: s.reason,
      outdoor: s.outdoorTemp,
      sensor_failure: s.sensorFailure,
    }));
  }

  private heatingReport(i: Input) {
    const { from, to } = span(i, DAY);
    return {
      now: this.heatingNow(),
      history: this.b.heating.list().map((h) => ({
        name: h.name,
        boiler_relay: this.changes(h.boilerId, 'state', this.b.db.sql.prepare("SELECT ts, value FROM samples WHERE device = ? AND key = 'state' AND ts >= ? AND ts <= ? ORDER BY ts").all(h.boilerId, from, to) as { ts: number; value: number }[], from, to),
        target: (this.b.heating.targetHistory(h.id, Math.min(720, Math.ceil((Date.now() - from) / HOUR)))?.segments ?? []).slice(-40),
      })),
      note: 'boiler_relay: 1 = piec dostaje sygnał grzania.',
    };
  }

  // --- dziennik ---
  private events(i: Input, c: AiCaller) {
    const { from, to } = span(i, DAY);
    const q = text(i['query']);
    const src = Array.isArray(i['sources']) && i['sources'].length ? new Set(i['sources'].map(String)) : null;
    const on = (s: string) => !src || src.has(s);
    const hit = (...v: unknown[]) => !q || v.some((x) => text(x).includes(q));
    const byId = (id: string | null) => !c.access && c.role === 'admin' ? true : this.b.registry.get(id ?? '') ? this.sees(c, this.b.registry.get(id ?? '')) : !c.access;
    const out: Record<string, unknown> = { from: localTime(from), to: localTime(to) };
    if (on('log')) {
      const rows = this.b.db.sql.prepare('SELECT ts, device, device_name, message FROM audit_log WHERE ts >= ? AND ts <= ? ORDER BY id DESC LIMIT 3000').all(from, to) as { ts: number; device: string | null; device_name: string | null; message: string }[];
      const found = rows.filter((r) => byId(r.device) && hit(r.device_name, r.message));
      out['log'] = found.slice(0, 90).map((r) => `${localTime(r.ts)} ${r.device_name ?? ''}: ${r.message.slice(0, 180)}`);
      if (found.length > 90) out['log_note'] = `Pokazano 90 najnowszych z ${found.length}. Zawęź czas albo podaj query.`;
    }
    if (on('notifications')) {
      const rows = this.b.db.sql.prepare('SELECT ts, device, type, level, message FROM notifications WHERE ts >= ? AND ts <= ? ORDER BY id DESC LIMIT 500').all(from, to) as { ts: number; device: string | null; type: string; level: string; message: string }[];
      out['notifications'] = rows
        // Kalendarz jest prywatny dla konta — nie trafia do AI
        .filter((r) => r.type !== 'calendar' && byId(r.device) && hit(r.message, r.type))
        .slice(0, 40)
        .map((r) => `${localTime(r.ts)} [${r.level}] ${r.message.slice(0, 200)}`);
    }
    if (on('cameras') && canUse(c.access, 'cctv')) {
      const names = new Map(this.b.cctv.cameras().map((x) => [x.id, x.name]));
      const rows = this.b.db.sql.prepare("SELECT camera_id, kind, ts FROM cctv_events WHERE ts >= ? AND ts <= ? AND kind IN ('motion', 'person') ORDER BY ts LIMIT 5000").all(from, to) as { camera_id: string; kind: string; ts: number }[];
      type Visit = { camera: string; start: number; end: number; motion: number; person: number };
      const latest = new Map<string, Visit>();
      const visits: Visit[] = [];
      for (const r of rows) {
        const camera = names.get(r.camera_id);
        if (!camera || !hit(camera, r.kind === 'person' ? 'osoba' : 'ruch')) continue;
        const last = latest.get(camera);
        const v: Visit = last && r.ts - last.end < 10 * 60_000 ? last : { camera, start: r.ts, end: r.ts, motion: 0, person: 0 };
        if (v !== last) {
          visits.push(v);
          latest.set(camera, v);
        }
        v.end = r.ts;
        if (r.kind === 'person') v.person++;
        else v.motion++;
      }
      out['cameras'] = visits.slice(-60).map((v) => `${localTime(v.start)}–${localTime(v.end).slice(11)} ${v.camera}: ruch ${v.motion}, osoba ${v.person}`);
    }
    if (on('vacuum')) {
      out['vacuum'] = this.visible(c)
        .filter((d) => d.category === 'vacuum')
        .flatMap((d) => this.b.vacuumRuns.list(d.ieee_address).map((r) => ({ name: d.friendly_name, ...r })));
    }
    return out;
  }

  // --- automatyzacje ---
  private automations(i: Input) {
    const q = text(i['query']);
    return { automations: this.b.rules.list().filter((a) => !q || text(a.name).includes(q)), waiting_drafts: this.drafts.list().map((d) => ({ name: d.automation.name, note: d.note })) };
  }

  /** Dlaczego AI nie może sterować tym urządzeniem; null = może trafić do szkicu. */
  private locked(d: Device): string | null {
    if (this.b.heating.list().some((h) => h.boilerId === d.ieee_address)) return 'przekaźnik pieca';
    if (d.category === 'climate') return 'głowica albo termostat';
    if (isDinRelay(d)) return 'przekaźnik na szynie DIN';
    return null;
  }

  private guide() {
    const devices = this.b.registry.all().filter((d) => !d.is_deleted);
    const switchable = devices.filter((d) => ['plug', 'switch', 'fan', 'valve', 'vacuum', 'tv'].includes(d.category ?? '') && !this.locked(d));
    return {
      format: {
        name: 'nazwa', enabled: true, room: 'pomieszczenie albo null', cooldownSec: 30,
        trigger: 'jeden obiekt z triggers', conditions: { logic: 'AND|OR', items: ['obiekty z conditions'] }, actions: ['obiekty z actions, każdy może mieć delaySec'],
        active: 'opcjonalnie {mode:"window",from:"22:00",to:"06:00",days:[1,2]} — kiedy wolno zadziałać',
        scene: 'null albo {icon} — przycisk na Pulpicie', until: 'tylko ze scene: {logic:"OR",items:[warunki device_state],maxMin:120} — automatyczny koniec, panel sam wyłącza to, co scena włączyła',
        armedOnly: 'true = tylko przy uzbrojonym domu',
      },
      days: '0=niedziela … 6=sobota; [] = codziennie',
      triggers: [
        { kind: 'device_state', deviceId: 'id', attribute: 'odczyt', op: '< <= > >= == != changed', value: 20 },
        { kind: 'motion', deviceIds: ['id czujników ruchu lub otwarcia'] },
        { kind: 'button', deviceId: 'id', action: Object.keys(BUTTON_ACTION_LABELS).join('|') },
        { kind: 'schedule', time: '07:00', days: [] },
        { kind: 'sun', event: 'sunrise|sunset', offsetMin: 0 },
        { kind: 'inverter', metric: 'pv_power|battery_soc|load_power|grid_power|battery_power', op: '>', value: 1000 },
        { kind: 'presence', who: 'anyone albo id osoby', event: 'arrive|leave|approach', minAwayMin: 15, radiusM: 500 },
        { kind: 'weather_warning', minLevel: 1, match: '' }, { kind: 'storm_near' }, { kind: 'arm', armed: true }, { kind: 'alarm' },
        { kind: 'manual', uwaga: 'scena: tylko przycisk lub głos' },
      ],
      conditions: [
        { kind: 'device_state', deviceId: 'id', attribute: 'odczyt', op: '==', value: true },
        { kind: 'time_between', from: '22:00', to: '06:00' }, { kind: 'sun', is: 'dark|light', offsetMin: 0 },
        { kind: 'presence', who: 'anyone', state: 'home|away' }, { kind: 'inverter', metric: 'battery_soc', op: '>', value: 50 },
      ],
      actions: [
        { kind: 'device_command', deviceId: 'id', command: { state: 'ON|OFF' } },
        { kind: 'notification', level: 'info|warning|critical', subject: 'tytuł', message: 'treść' },
        { kind: 'announce', text: 'komunikat głosowy na telewizorach' },
        { kind: 'floor_power', floor: 'piętro', on: false, what: 'lights|all' },
        { kind: 'telegram_photo', cameraIds: ['id'], caption: '' }, { kind: 'arm', armed: true },
      ],
      attributes: {
        last_temperature: '°C (także termostaty i czujniki)', last_humidity: '%', illuminance: 'lx', power: 'W', battery: '%',
        state: '"ON" albo "OFF"', contact: 'false = otwarte, true = zamknięte', occupancy: 'true = ruch', water_leak: 'true = zalanie',
      },
      floors: this.b.rooms.floors().map((f) => f.name),
      rooms: this.b.rooms.list(),
      controllable: switchable.map((d) => ({
        id: d.ieee_address, name: d.friendly_name, room: d.room ?? null,
        ...(d.category === 'fan' ? { command_fields: Object.fromEntries(fanFields(this.b.registry.toPublic(d)).map((f) => [f.attr, f.options.length > 8 ? `${f.options[0].value}–${f.options.at(-1)!.value}` : f.options.map((o) => o.value)])) } : {}),
      })),
      sensors: devices.filter((d) => !switchable.includes(d) && !this.locked(d)).map((d) => ({ id: d.ieee_address, name: d.friendly_name, room: d.room ?? null, category: d.category ?? null })),
      cameras: this.b.cctv.cameras().map((x) => ({ id: x.id, name: x.name })),
      people: this.b.accounts.list().map((a) => ({ id: a.id, name: a.username })),
      scene_icons: SCENE_ICONS.map((s) => `${s.icon} (${s.label})`),
      tips: 'Grzejnik albo wentylator włączany scenę: zawsze dodaj until z czujnikiem temperatury i limitem czasu. Wybierz czujnik, który jest w tym samym pomieszczeniu i jest online.',
    };
  }

  private draft(i: Input, c: AiCaller) {
    const v = validateAutomation(structuredClone(i['automation']));
    if (!v.ok) throw new AiToolError(v.error);
    this.checkDraft(v.value);
    const d = this.drafts.add(v.value, String(i['note'] ?? ''), c.source);
    return { draft_id: d.id, name: d.automation.name, status: 'Szkic zapisany, jeszcze NIE działa. Użytkownik otworzy go w zakładce Automatyzacje → Szkice AI, sprawdzi i zapisze.' };
  }

  /** Ponad zwykłą walidację: urządzenia muszą istnieć, a sprawy bezpieczeństwa zostają człowiekowi. */
  private checkDraft(a: Omit<Automation, 'id'>): void {
    const need = (id: unknown): Device => {
      const d = this.b.registry.get(String(id ?? ''));
      if (!d || d.is_deleted) throw new AiToolError(`Nie ma urządzenia „${String(id).slice(0, 60)}”. Weź id z automation_guide.`);
      return d;
    };
    const t = a.trigger;
    if (t.kind === 'device_state' || t.kind === 'button') need(t.deviceId);
    if (t.kind === 'motion') t.deviceIds.forEach(need);
    for (const x of [...(a.conditions.items ?? []), ...(a.until?.items ?? [])]) if (x.kind === 'device_state') need(x.deviceId);
    const ALLOWED = new Set(['device_command', 'notification', 'announce', 'floor_power', 'telegram_photo', 'arm']);
    for (const act of a.actions) {
      if (!ALLOWED.has(act?.kind)) throw new AiToolError(`Akcji „${String(act?.kind)}” nie ma wśród dozwolonych w automation_guide.`);
      if (act.kind === 'arm' && !act.armed) throw new AiToolError('Rozbrajania alarmu nie wolno dodać w szkicu od AI.');
      if (act.kind !== 'device_command') continue;
      const d = need(act.deviceId);
      const why = this.locked(d);
      if (why) throw new AiToolError(`„${d.friendly_name}” to ${why} — tego nie wolno sterować w szkicu od AI.`);
      const cmd = act.command;
      if (!cmd || typeof cmd !== 'object' || !Object.keys(cmd).length) throw new AiToolError(`Podaj polecenie dla „${d.friendly_name}”.`);
      const fields = new Set(['state', ...fanFields(this.b.registry.toPublic(d)).map((f) => f.attr)]);
      const bad = Object.keys(cmd).find((k) => !fields.has(k));
      if (bad) throw new AiToolError(`„${d.friendly_name}” nie ma polecenia „${bad}”. Dozwolone: ${[...fields].join(', ')}.`);
      if ('state' in cmd && cmd['state'] !== 'ON' && cmd['state'] !== 'OFF') throw new AiToolError('state musi być "ON" albo "OFF".');
    }
  }
}

/** Liczby: statystyki całego okna i najwyżej 48 równych odcinków ze średnią. */
function buckets(rows: { ts: number; value: number; min?: number; max?: number }[], from: number, to: number) {
  const size = Math.max(5 * 60_000, Math.ceil((to - from) / 48 / 60_000) * 60_000);
  const b = new Map<number, { sum: number; n: number }>();
  let min = Infinity;
  let max = -Infinity;
  let maxAt = from;
  let sum = 0;
  for (const r of rows) {
    min = Math.min(min, r.min ?? r.value);
    if ((r.max ?? r.value) > max) {
      max = r.max ?? r.value;
      maxAt = r.ts;
    }
    sum += r.value;
    const k = from + Math.floor((r.ts - from) / size) * size;
    const x = b.get(k) ?? { sum: 0, n: 0 };
    x.sum += r.value;
    x.n++;
    b.set(k, x);
  }
  return {
    min: round(min), max: round(max), max_at: localTime(maxAt), avg_of_samples: round(sum / rows.length), samples: rows.length,
    points: [...b].map(([k, x]) => `${localTime(k).slice(5)}=${round(x.sum / x.n)}`).join(' '),
  };
}
