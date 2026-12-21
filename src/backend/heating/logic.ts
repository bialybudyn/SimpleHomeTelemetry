/**
 * Czysta logika regulatora pieca (bez I/O): harmonogram, tryby, histereza, ochrony.
 */
import { fullTrvWindow, type HeatingController, type HeatingDayStat, type HeatingSchedulePoint, type HeatingTargetAssessment, type HeatingTargetSegment } from '../../app/models/heating.models';

const toMin = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map((x) => parseInt(x, 10));
  return (h || 0) * 60 + (m || 0);
};

const hhmm = (d: Date): string => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

const sortedDay = (schedule: HeatingSchedulePoint[][], day: number): HeatingSchedulePoint[] =>
  [...(schedule[day] ?? [])].sort((a, b) => toMin(a.time) - toMin(b.time));

/** Temperatura z harmonogramu w danej chwili (ostatni punkt przed `now`, także z poprzednich dni). */
export function scheduleTargetAt(schedule: HeatingSchedulePoint[][], now: Date): number | null {
  const cur = now.getHours() * 60 + now.getMinutes();
  for (let back = 0; back < 7; back++) {
    const day = (now.getDay() - back + 7) % 7;
    const points = sortedDay(schedule, day).filter((p) => back > 0 || toMin(p.time) <= cur);
    if (points.length > 0) return points[points.length - 1].temp;
  }
  return null;
}

/** Najbliższa zmiana temperatury w harmonogramie (pomija punkty z tą samą temperaturą). */
export function nextScheduleChange(schedule: HeatingSchedulePoint[][], now: Date): { at: Date; temp: number } | null {
  const current = scheduleTargetAt(schedule, now);
  const cur = now.getHours() * 60 + now.getMinutes();
  for (let ahead = 0; ahead <= 7; ahead++) {
    const day = (now.getDay() + ahead) % 7;
    for (const p of sortedDay(schedule, day)) {
      const m = toMin(p.time);
      if (ahead === 0 && m <= cur) continue;
      if (p.temp === current) continue;
      const at = new Date(now);
      at.setDate(at.getDate() + ahead);
      at.setHours(Math.floor(m / 60), m % 60, 0, 0);
      return { at, temp: p.temp };
    }
  }
  return null;
}

export function aggregateTemps(temps: number[], mode: 'avg' | 'min'): number | null {
  if (temps.length === 0) return null;
  const v = mode === 'min' ? Math.min(...temps) : temps.reduce((s, t) => s + t, 0) / temps.length;
  return Math.round(v * 10) / 10;
}

const active = (until: string | null, now: Date): boolean => !!until && Date.parse(until) > now.getTime();

/** Temperatura zadana wynikająca z trybu (bez okien, lata i wcześniejszego startu). */
export function baseTarget(c: HeatingController, now: Date): { target: number | null; reason: string; boost: boolean } {
  let target: number | null;
  let reason: string;
  if (active(c.vacationUntil, now)) {
    target = c.vacationTemp;
    reason = `urlop do ${new Date(c.vacationUntil!).toLocaleDateString('pl-PL')}`;
  } else if (c.mode === 'off') {
    target = null;
    reason = 'ogrzewanie wyłączone';
  } else if (c.mode === 'manual') {
    target = c.manualTemp;
    reason = 'temperatura ręczna';
  } else {
    target = scheduleTargetAt(c.schedule, now);
    reason = 'harmonogram';
  }
  if (active(c.boostUntil, now)) {
    return { target: (target ?? c.manualTemp) + c.boostDelta, reason: `boost do ${hhmm(new Date(c.boostUntil!))}`, boost: true };
  }
  return { target, reason, boost: false };
}

export interface DecisionInput {
  controller: HeatingController;
  now: Date;
  /** Temperatura z czujników (null = brak świeżego odczytu). */
  temp: number | null;
  /** Przekaźnik jest teraz załączony. */
  relayOn: boolean;
  outdoorTemp: number | null;
  windowOpen: boolean;
  trvDemand: boolean;
  /** Świeże odczyty z poszczególnych czujników (do pilnowania minimum w pomieszczeniu przy średniej). */
  rooms?: { name: string; temp: number }[];
  /** Tempo nagrzewania (°C/h) do wcześniejszego startu. */
  heatRate: number;
}

export interface Decision {
  target: number | null;
  demand: boolean;
  reason: string;
  summer: boolean;
  preheat: boolean;
  sensorFailure: boolean;
  /** Piec grzeje (także) dlatego, że to pomieszczenie spadło poniżej minimum, choć średnia wystarcza. */
  coldRoom?: { name: string; temp: number; floor: number } | null;
  /** Piec grzeje WYŁĄCZNIE na żądanie głowicy (nie z czujników/średniej). Wtedy średnia stoi — alarmy „awaria” są fałszywe. */
  trvOnly?: boolean;
}

/** Czy w tej chwili pojedyncze głowice mogą załączać piec (okno godzin). Brak wpisu = wolno. */
export function trvWindowOpenAt(window: boolean[][] | undefined, now: Date): boolean {
  return window?.[now.getDay()]?.[now.getHours()] !== false;
}

/** Termostat z histerezą: rusza przy (zadana − histereza), staje po osiągnięciu zadanej. */
export function thermostat(temp: number, setpoint: number, hysteresis: number, heating: boolean): boolean {
  return heating ? temp < setpoint : temp <= setpoint - hysteresis;
}

const fmt = (t: number): string => `${t.toLocaleString('pl-PL', { maximumFractionDigits: 1 })}°C`;

export function decide(i: DecisionInput): Decision {
  const c = i.controller;
  const base = baseTarget(c, i.now);
  let target = base.target;
  let reason = base.reason;
  let preheat = false;
  let summer = false;

  // Wcześniejszy start: zdąż nagrzać na najbliższy cieplejszy punkt harmonogramu
  if (c.optimumStart && c.mode === 'auto' && !base.boost && !active(c.vacationUntil, i.now) && i.temp !== null && target !== null) {
    const next = nextScheduleChange(c.schedule, i.now);
    if (next && next.temp > target && i.temp < next.temp) {
      const needMin = Math.min(c.maxPreheatMin, ((next.temp - i.temp) / Math.max(0.2, i.heatRate)) * 60);
      if (next.at.getTime() - i.now.getTime() <= needMin * 60_000) {
        target = next.temp;
        reason = `wcześniejszy start — ${fmt(next.temp)} na ${hhmm(next.at)}`;
        preheat = true;
      }
    }
  }

  // Tryb letni (boost go omija — użytkownik świadomie chce grzać)
  if (!base.boost && target !== null && c.summerCutoff !== null && i.outdoorTemp !== null && i.outdoorTemp >= c.summerCutoff) {
    target = null;
    summer = true;
    reason = `tryb letni — na zewnątrz ${fmt(i.outdoorTemp)}`;
  }

  if (target !== null && i.windowOpen) {
    target = null;
    reason = 'otwarte okno — grzanie wstrzymane';
  }

  // Okno godzin: poza nim wołanie pojedynczej głowicy nie załącza pieca (liczy się tylko średnia domu)
  const trvAllowed = !c.trvWindowEnabled || trvWindowOpenAt(c.trvWindow, i.now);
  const trvWanted = c.demandSource !== 'sensors' && target !== null && i.trvDemand && trvAllowed;

  if (i.temp === null) {
    // Bez temperatury: przy sterowaniu samymi głowicami to nie awaria
    if (c.demandSource === 'trv') {
      return { target, demand: trvWanted, reason: trvWanted ? 'głowice zgłaszają grzanie' : reason, summer, preheat, sensorFailure: false, trvOnly: trvWanted };
    }
    if (trvWanted) return { target, demand: true, reason: 'brak odczytu czujników — grzanie wg głowic', summer, preheat, sensorFailure: true, trvOnly: true };
    if (c.failsafe === 'duty' && target !== null) {
      const on = i.now.getMinutes() < (Math.max(0, Math.min(100, c.failsafeDutyPercent)) / 100) * 60;
      return { target, demand: on, reason: `brak odczytu czujników — tryb awaryjny ${c.failsafeDutyPercent}% godziny`, summer, preheat, sensorFailure: true };
    }
    return { target, demand: false, reason: 'brak odczytu czujników — piec wyłączony', summer, preheat, sensorFailure: true };
  }

  // Ochrona przed zamarzaniem działa zawsze (także w trybie wyłączonym, latem i przy otwartym oknie)
  if (thermostat(i.temp, c.frostTemp, c.hysteresis, i.relayOn) && (target === null || target < c.frostTemp)) {
    return { target: c.frostTemp, demand: true, reason: `ochrona przed zamarzaniem (${fmt(i.temp)})`, summer, preheat, sensorFailure: false };
  }

  if (target === null) return { target, demand: false, reason, summer, preheat, sensorFailure: false };

  const sensorWanted = c.demandSource !== 'trv' && thermostat(i.temp, target, c.hysteresis, i.relayOn);
  const cold = sensorWanted ? null : coldRoom(c, i, target);
  const demand = sensorWanted || !!cold || trvWanted;
  if (sensorWanted) reason = `${reason}: ${fmt(i.temp)} → ${fmt(target)}`;
  else if (cold) reason = `${reason}: średnio ${fmt(i.temp)}, ale ${cold.name} ma ${fmt(cold.temp)} (minimum ${fmt(cold.floor)})`;
  else if (trvWanted) reason = `${reason}: głowice zgłaszają grzanie`;
  else reason = `${reason}: ${fmt(i.temp)}, cel ${fmt(target)} osiągnięty`;
  return { target, demand, reason, summer, preheat, sensorFailure: false, coldRoom: cold, trvOnly: trvWanted && !sensorWanted && !cold };
}

/**
 * Przy średniej z kilku czujników: najzimniejsze pomieszczenie poniżej dopuszczalnego minimum
 * (z tą samą histerezą co regulator). Minimum nie przekracza bieżącej temperatury zadanej.
 */
export function coldRoom(c: HeatingController, i: DecisionInput, target: number): { name: string; temp: number; floor: number } | null {
  const min = c.roomMinTemp ?? null;
  if (min === null || c.aggregate !== 'avg' || c.demandSource === 'trv' || !i.rooms || i.rooms.length < 2) return null;
  const floor = Math.min(min, target);
  const coldest = i.rooms.reduce((a, b) => (b.temp < a.temp ? b : a));
  return thermostat(coldest.temp, floor, c.hysteresis, i.relayOn) ? { ...coldest, floor } : null;
}

/**
 * Temperatura dla głowicy: z jej własnego harmonogramu (gdy ma i dom jest w trybie harmonogramu),
 * w przeciwnym razie ta sama co dla całego domu. Urlop, wyłączenie, otwarte okno, tryb letni
 * i ochrona przed zamarzaniem wygrywają z własnym harmonogramem.
 */
export function trvTarget(
  c: HeatingController,
  trvId: string,
  house: Decision,
  i: { now: Date; windowOpen: boolean; localTemp: number | null; heatRate: number },
): { target: number | null; own: boolean; preheat: boolean } {
  const own = c.trvSchedules?.[trvId];
  const base = baseTarget(c, i.now);
  const follows = !own || c.mode !== 'auto' || active(c.vacationUntil, i.now) || house.summer || i.windowOpen || house.target === null;
  if (follows) return { target: house.target, own: false, preheat: house.preheat };
  let target = scheduleTargetAt(own, i.now);
  if (target === null) return { target: house.target, own: false, preheat: house.preheat };
  if (base.boost) return { target: target + c.boostDelta, own: true, preheat: false };
  let preheat = false;
  if (c.optimumStart && i.localTemp !== null) {
    const next = nextScheduleChange(own, i.now);
    if (next && next.temp > target && i.localTemp < next.temp) {
      const needMin = Math.min(c.maxPreheatMin, ((next.temp - i.localTemp) / Math.max(0.2, i.heatRate)) * 60);
      if (next.at.getTime() - i.now.getTime() <= needMin * 60_000) {
        target = next.temp;
        preheat = true;
      }
    }
  }
  // Własny harmonogram może być chłodniejszy niż dom (np. sypialnia), ale nie poniżej ochrony przed zamarzaniem
  return { target: Math.max(target, c.frostTemp), own: true, preheat };
}

/** Uczenie tempa nagrzewania (średnia krocząca). Zwraca poprzednią wartość, gdy próbka jest niewiarygodna. */
export function updateHeatRate(prev: number, deltaTemp: number, hours: number): number {
  if (hours < 0.25 || deltaTemp < 0.2) return prev;
  const sample = Math.max(0.2, Math.min(6, deltaTemp / hours));
  return Math.round((prev * 0.7 + sample * 0.3) * 100) / 100;
}

const clamp = (v: unknown, min: number, max: number, fallback: number): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
};
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length < 100) : []);

/** Siatka okna godzin głowic 7×24 z danych UI (brak/uszkodzone komórki = godzina dozwolona). */
function trvWindowFrom(raw: unknown): boolean[][] {
  if (!Array.isArray(raw)) return fullTrvWindow();
  return fullTrvWindow().map((day, d) => {
    const row = Array.isArray(raw[d]) ? (raw[d] as unknown[]) : [];
    return day.map((_, h) => row[h] !== false);
  });
}
const iso = (v: unknown): string | null => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);

/** Walidacja i uzupełnienie konfiguracji z żądania (dane z UI — nie ufamy im). */
export function sanitizeController(body: unknown, defaults: HeatingController): { ok: true; value: Omit<HeatingController, 'id'> } | { ok: false; error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const name = typeof b['name'] === 'string' ? b['name'].trim().slice(0, 80) : '';
  if (!name) return { ok: false, error: 'Podaj nazwę.' };
  const boilerId = typeof b['boilerId'] === 'string' ? b['boilerId'] : '';
  if (!boilerId) return { ok: false, error: 'Wybierz przekaźnik pieca.' };
  const demandSource = ['sensors', 'trv', 'both'].includes(String(b['demandSource'])) ? (b['demandSource'] as HeatingController['demandSource']) : defaults.demandSource;
  const sensorIds = ids(b['sensorIds']);
  const trvIds = ids(b['trvIds']);
  if (demandSource !== 'trv' && sensorIds.length === 0) return { ok: false, error: 'Wybierz co najmniej jeden czujnik temperatury.' };
  if (demandSource !== 'sensors' && trvIds.length === 0) return { ok: false, error: 'Wybierz co najmniej jedną głowicę.' };
  const temp = (v: unknown, fb: number) => clamp(v, 5, 30, fb);

  const week = (raw: unknown[]): HeatingSchedulePoint[][] => {
    const out: HeatingSchedulePoint[][] = [];
    for (let d = 0; d < 7; d++) {
      const day = Array.isArray(raw[d]) ? (raw[d] as unknown[]) : [];
      const points = day
        .map((p) => p as Record<string, unknown>)
        .filter((p) => typeof p?.['time'] === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(p['time'] as string))
        .map((p) => ({ time: p['time'] as string, temp: temp(p['temp'], 20) }))
        .sort((x, y) => x.time.localeCompare(y.time))
        .slice(0, 12);
      out.push(points);
    }
    return out;
  };
  const schedule = week(Array.isArray(b['schedule']) ? (b['schedule'] as unknown[]) : defaults.schedule);
  if (schedule.every((d) => d.length === 0)) return { ok: false, error: 'Harmonogram jest pusty.' };
  // Własne harmonogramy tylko dla głowic tego pieca; pusty = głowica wraca do wspólnego
  const rawTrv = (b['trvSchedules'] && typeof b['trvSchedules'] === 'object' ? b['trvSchedules'] : defaults.trvSchedules ?? {}) as Record<string, unknown>;
  const trvSchedules: Record<string, HeatingSchedulePoint[][]> = {};
  for (const id of trvIds) {
    if (!Array.isArray(rawTrv[id])) continue;
    const w = week(rawTrv[id] as unknown[]);
    if (w.some((d) => d.length > 0)) trvSchedules[id] = w;
  }

  const p = (b['presets'] ?? {}) as Record<string, unknown>;
  const mode = ['auto', 'manual', 'off', 'vacation'].includes(String(b['mode'])) ? (b['mode'] as HeatingController['mode']) : defaults.mode;
  const outdoor = typeof b['outdoorSensorId'] === 'string' && b['outdoorSensorId'] ? (b['outdoorSensorId'] as string) : null;
  return {
    ok: true,
    value: {
      name,
      enabled: b['enabled'] !== false,
      boilerId,
      sensorIds,
      aggregate: b['aggregate'] === 'min' ? 'min' : 'avg',
      roomMinTemp: b['roomMinTemp'] === null || b['roomMinTemp'] === undefined || b['roomMinTemp'] === '' ? null : clamp(b['roomMinTemp'], 5, 30, 18),
      hysteresis: clamp(b['hysteresis'], 0.1, 2, defaults.hysteresis),
      mode,
      manualTemp: temp(b['manualTemp'], defaults.manualTemp),
      schedule,
      presets: { comfort: temp(p['comfort'], 21), eco: temp(p['eco'], 18), night: temp(p['night'], 17) },
      boostUntil: iso(b['boostUntil']),
      boostDelta: clamp(b['boostDelta'], 0.5, 5, defaults.boostDelta),
      boostMinutes: clamp(b['boostMinutes'], 10, 360, defaults.boostMinutes),
      vacationUntil: iso(b['vacationUntil']),
      vacationTemp: temp(b['vacationTemp'], defaults.vacationTemp),
      frostTemp: clamp(b['frostTemp'], 3, 12, defaults.frostTemp),
      minOnSec: clamp(b['minOnSec'], 0, 1800, defaults.minOnSec),
      minOffSec: clamp(b['minOffSec'], 0, 1800, defaults.minOffSec),
      maxRunMin: clamp(b['maxRunMin'], 30, 1440, defaults.maxRunMin),
      sensorTimeoutMin: clamp(b['sensorTimeoutMin'], 10, 360, defaults.sensorTimeoutMin),
      failsafe: b['failsafe'] === 'duty' ? 'duty' : 'off',
      failsafeDutyPercent: clamp(b['failsafeDutyPercent'], 5, 80, defaults.failsafeDutyPercent),
      heartbeat: b['heartbeat'] !== false,
      heartbeatMin: clamp(b['heartbeatMin'], 5, 60, defaults.heartbeatMin),
      noRiseAlertMin: clamp(b['noRiseAlertMin'], 0, 600, defaults.noRiseAlertMin),
      windowSensorIds: ids(b['windowSensorIds']),
      windowDelaySec: clamp(b['windowDelaySec'], 0, 1800, defaults.windowDelaySec),
      trvIds,
      demandSource,
      syncTrvSetpoints: b['syncTrvSetpoints'] === true,
      trvSchedules,
      trvWindowEnabled: b['trvWindowEnabled'] === true,
      trvWindow: trvWindowFrom(b['trvWindow']),
      summerCutoff: b['summerCutoff'] === null || b['summerCutoff'] === '' ? null : clamp(b['summerCutoff'], 5, 30, 16),
      outdoorSensorId: outdoor,
      optimumStart: b['optimumStart'] !== false,
      maxPreheatMin: clamp(b['maxPreheatMin'], 15, 360, defaults.maxPreheatMin),
      boilerKw: clamp(b['boilerKw'], 1, 100, defaults.boilerKw),
      pricePerKwh: clamp(b['pricePerKwh'], 0, 10, defaults.pricePerKwh),
    },
  };
}

const dayKey = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/**
 * Czas pracy i liczba startów pieca w kolejnych dniach, z próbek stanu przekaźnika (1 = ON).
 * `before` to stan sprzed pierwszego dnia (null = nieznany), `dayStarts` to północe kolejnych dni.
 */
export function splitOnTimeByDay(rows: { ts: number; value: number }[], before: boolean | null, dayStarts: number[], now: number): HeatingDayStat[] {
  const out = dayStarts.map((start) => ({ day: dayKey(start), onMs: 0, starts: 0 }));
  const bucket = (ts: number): number => {
    let i = dayStarts.length - 1;
    while (i > 0 && ts < dayStarts[i]) i--;
    return i;
  };
  const addOn = (from: number, to: number) => {
    for (let i = bucket(from); i < dayStarts.length && from < to; i++) {
      const end = Math.min(to, i + 1 < dayStarts.length ? dayStarts[i + 1] : now);
      if (end > from) out[i].onMs += end - from;
      from = end;
    }
  };
  let on = before;
  let cursor = dayStarts[0];
  for (const r of rows) {
    const v = r.value >= 0.5;
    if (on === true) addOn(cursor, r.ts);
    if (v && on === false) out[bucket(r.ts)].starts++;
    on = v;
    cursor = r.ts;
  }
  if (on === true) addOn(cursor, now);
  return out;
}

// --- historia temperatury zadanej i ocena dogrzania ---

/** Wartość zapisywana w historii, gdy nie ma temperatury zadanej (piec wyłączony). */
export const TARGET_OFF = -100;
const SEGMENT_STEP_MS = 5 * 60_000;
/** Tolerancja „doszła do zadanej” (°C) — dokładność czujników i zaokrąglenia. */
export const REACHED_TOLERANCE = 0.1;

/** Temperatura zadana szacowana z ustawień (bez boostu i okien) — dla czasu sprzed zapisu historii. */
function estimatedTarget(c: HeatingController, at: Date): number | null {
  if (c.mode === 'off') return null;
  if (c.mode === 'manual') return c.manualTemp;
  if (c.mode === 'vacation') return c.vacationTemp;
  return scheduleTargetAt(c.schedule, at);
}

/**
 * Odcinki stałej temperatury zadanej w [from, to]: z zapisanej historii, a przed pierwszym zapisem
 * odtworzone z bieżących ustawień (oznaczone estimated).
 */
export function targetSegments(
  recorded: { ts: number; value: number }[],
  c: HeatingController,
  from: number,
  to: number,
  before: { ts: number; value: number } | null = null,
): HeatingTargetSegment[] {
  const pts: { ts: number; target: number | null; estimated: boolean }[] = [];
  const firstRec = before ? from : recorded[0]?.ts ?? to;
  // Co minutę od pełnej minuty — zmiany harmonogramu wypadają dokładnie o swojej godzinie
  if (from < firstRec) pts.push({ ts: from, target: estimatedTarget(c, new Date(from)), estimated: true });
  for (let t = Math.ceil(from / 60_000) * 60_000; t < firstRec; t += 60_000) pts.push({ ts: t, target: estimatedTarget(c, new Date(t)), estimated: true });
  if (before) pts.push({ ts: from, target: before.value <= TARGET_OFF ? null : before.value, estimated: false });
  for (const r of recorded) if (r.ts >= from && r.ts <= to) pts.push({ ts: r.ts, target: r.value <= TARGET_OFF ? null : r.value, estimated: false });
  const out: HeatingTargetSegment[] = [];
  for (const p of pts) {
    const last = out.at(-1);
    // Ta sama zadana ciągnie odcinek dalej (także na styku odtworzonej i zapisanej historii)
    if (last && last.target === p.target) continue;
    if (last) last.to = p.ts;
    out.push({ from: p.ts, to, target: p.target, estimated: p.estimated });
  }
  return out.filter((s) => s.to > s.from);
}

/**
 * Temperatura sterująca co 5 min z historii czujników (jak regulator: średnia albo minimum
 * świeżych odczytów; odczyt starszy niż timeout się nie liczy).
 */
export function aggregateSeries(
  sensors: { ts: number; value: number }[][],
  mode: 'avg' | 'min',
  from: number,
  to: number,
  timeoutMs: number,
): { ts: number; value: number }[] {
  const idx = sensors.map(() => 0);
  const out: { ts: number; value: number }[] = [];
  const start = Math.ceil(from / SEGMENT_STEP_MS) * SEGMENT_STEP_MS;
  for (let t = start; t <= to; t += SEGMENT_STEP_MS) {
    const vals: number[] = [];
    sensors.forEach((rows, i) => {
      while (idx[i] + 1 < rows.length && rows[idx[i] + 1].ts <= t) idx[i]++;
      const r = rows[idx[i]];
      if (r && r.ts <= t && t - r.ts <= timeoutMs) vals.push(r.value);
    });
    const v = aggregateTemps(vals, mode);
    if (v !== null) out.push({ ts: t, value: v });
  }
  return out;
}

/** Ocena odcinków (najnowszy pierwszy): czy i kiedy temperatura doszła do zadanej. */
export function assessTargets(
  segments: HeatingTargetSegment[],
  temps: { ts: number; value: number }[],
  now: number,
  minDurationMs = 10 * 60_000,
): HeatingTargetAssessment[] {
  const out: HeatingTargetAssessment[] = [];
  for (const s of segments) {
    if (s.target === null) continue;
    const ongoing = s.to >= now - SEGMENT_STEP_MS;
    if (!ongoing && s.to - s.from < minDurationMs) continue;
    const inSeg = temps.filter((p) => p.ts >= s.from && p.ts <= s.to);
    const startTemp = inSeg[0]?.value ?? null;
    const goal = s.target - REACHED_TOLERANCE;
    const alreadyWarm = startTemp !== null && startTemp >= goal;
    const reached = inSeg.find((p) => p.value >= goal);
    out.push({
      from: s.from,
      to: s.to,
      target: s.target,
      estimated: s.estimated,
      ongoing,
      startTemp,
      lastTemp: inSeg.at(-1)?.value ?? null,
      minTemp: inSeg.length ? Math.min(...inSeg.map((p) => p.value)) : null,
      maxTemp: inSeg.length ? Math.max(...inSeg.map((p) => p.value)) : null,
      reachedAt: reached ? reached.ts : null,
      alreadyWarm,
    });
  }
  return out.reverse();
}
