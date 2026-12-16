/**
 * Czysta logika silnika automatyzacji (bez I/O) — łatwa do testów jednostkowych.
 */
import type {
  AutomationOp,
  AutomationCondition,
  AutomationConditionGroup,
  AutomationTrigger,
  AutomationActiveWindow,
} from '../../app/models/automation.models';

function toBool(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  const s = String(v).toLowerCase();
  return s === 'true' || s === 'on' || s === '1' || s === 'yes';
}

function looseEqual(actual: unknown, value: unknown): boolean {
  if (typeof actual === 'boolean' || typeof value === 'boolean') return toBool(actual) === toBool(value);
  const na = Number(actual);
  const nv = Number(value);
  if (!Number.isNaN(na) && !Number.isNaN(nv) && actual !== '' && value !== '') return na === nv;
  return String(actual) === String(value);
}

/** Porównanie wartości operatorem. `changed` nie ma sensu w warunku-strażniku → false. */
export function compareOp(actual: unknown, op: AutomationOp, value: unknown): boolean {
  if (actual === undefined || actual === null) return false;
  switch (op) {
    case '==':
      return looseEqual(actual, value);
    case '!=':
      return !looseEqual(actual, value);
    case '<':
    case '<=':
    case '>':
    case '>=': {
      const a = Number(actual);
      const v = Number(value);
      if (Number.isNaN(a) || Number.isNaN(v)) return false;
      return op === '<' ? a < v : op === '<=' ? a <= v : op === '>' ? a > v : a >= v;
    }
    default:
      return false;
  }
}

export interface EvalContext {
  /** Bieżąca wartość atrybutu urządzenia (lub undefined, gdy brak urządzenia/atrybutu). */
  deviceAttr(deviceId: string, attribute: string): unknown;
  /** Bieżąca metryka falownika (lub null, gdy brak danych). */
  inverterMetric(metric: string): number | null;
  now: Date;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');
export function localHHMM(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map((x) => parseInt(x, 10));
  return (h || 0) * 60 + (m || 0);
}

/** Czy teraz mieści się w oknie [from, to] (obsługa przejścia przez północ). */
export function timeBetween(from: string, to: string, now: Date): boolean {
  const cur = now.getHours() * 60 + now.getMinutes();
  const f = toMinutes(from);
  const t = toMinutes(to);
  return f <= t ? cur >= f && cur <= t : cur >= f || cur <= t;
}

/** Czy wyzwalacz harmonogramu pasuje do bieżącej minuty i dnia tygodnia. */
export function scheduleMatches(trigger: Extract<AutomationTrigger, { kind: 'schedule' }>, now: Date): boolean {
  if (localHHMM(now) !== trigger.time) return false;
  return trigger.days.length === 0 || trigger.days.includes(now.getDay());
}

export function evalCondition(cond: AutomationCondition, ctx: EvalContext): boolean {
  switch (cond.kind) {
    case 'device_state':
      return compareOp(ctx.deviceAttr(cond.deviceId, cond.attribute), cond.op, cond.value);
    case 'inverter': {
      const v = ctx.inverterMetric(cond.metric);
      return v === null ? false : compareOp(v, cond.op, cond.value);
    }
    case 'time_between':
      return timeBetween(cond.from, cond.to, ctx.now);
    default:
      return false;
  }
}

/** Ewaluacja grupy warunków. Pusta grupa = spełniona (brak strażników). */
export function evalConditionGroup(group: AutomationConditionGroup | undefined, ctx: EvalContext): boolean {
  const items = group?.items ?? [];
  if (items.length === 0) return true;
  return group!.logic === 'OR' ? items.some((c) => evalCondition(c, ctx)) : items.every((c) => evalCondition(c, ctx));
}

/**
 * Czy automatyzacja może teraz zadziałać (harmonogram zadziałania).
 * Okno przez północ (np. 22:00–06:00): godziny po północy należą do dnia, w którym okno się zaczęło.
 * Koniec okna jest wyłączny (22:00–06:00 → do 05:59); from == to = cała doba.
 */
export function activeWindowAllows(w: AutomationActiveWindow | undefined, now: Date): boolean {
  if (!w || w.mode !== 'window') return true;
  const days = Array.isArray(w.days) ? w.days : [];
  const dayOk = (d: number) => days.length === 0 || days.includes(((d % 7) + 7) % 7);
  const cur = now.getHours() * 60 + now.getMinutes();
  const f = toMinutes(w.from);
  const t = toMinutes(w.to);
  if (f === t) return dayOk(now.getDay());
  if (f < t) return cur >= f && cur < t && dayOk(now.getDay());
  if (cur >= f) return dayOk(now.getDay());
  if (cur < t) return dayOk(now.getDay() - 1);
  return false;
}

