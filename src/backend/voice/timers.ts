import { randomUUID } from 'node:crypto';
import { norm } from './parse';

/**
 * Czas w poleceniach głosowych („za 20 minut”, „za pół godziny”, „o siódmej trzydzieści”, „jutro o 7:30”)
 * oraz zaplanowane przypomnienia, minutniki i polecenia odłożone w czasie (zapisane w bazie, przeżywają restart).
 */

const UNITS: Record<string, number> = {
  zero: 0, jeden: 1, jedna: 1, jedno: 1, dwa: 2, dwie: 2, trzy: 3, cztery: 4, piec: 5, szesc: 6, siedem: 7, osiem: 8, dziewiec: 9,
  dziesiec: 10, jedenascie: 11, dwanascie: 12, trzynascie: 13, czternascie: 14, pietnascie: 15, szesnascie: 16, siedemnascie: 17,
  osiemnascie: 18, dziewietnascie: 19,
};
const TENS: Record<string, number> = {
  dwadziescia: 20, trzydziesci: 30, czterdziesci: 40, piecdziesiat: 50, szescdziesiat: 60, siedemdziesiat: 70, osiemdziesiat: 80, dziewiecdziesiat: 90,
};
/** Godziny porządkowo: „siódmej”, „dwudziestej drugiej”. */
const ORDINALS: [RegExp, number][] = [
  [/^pierwsz/, 1], [/^drug/, 2], [/^trzeci/, 3], [/^czwart/, 4], [/^piat/, 5], [/^szost/, 6], [/^siodm/, 7], [/^osm/, 8], [/^dziewiat/, 9],
  [/^dziesiat/, 10], [/^jedenast/, 11], [/^dwunast/, 12], [/^trzynast/, 13], [/^czternast/, 14], [/^pietnast/, 15], [/^szesnast/, 16],
  [/^siedemnast/, 17], [/^osiemnast/, 18], [/^dziewietnast/, 19], [/^dwudziest/, 20],
];

const clean = (w: string) => norm(w).replace(/[^a-z0-9:.,]/g, '');

/** Liczba zaczynająca się od słowa `i` (cyfry, słownie, „pół”, „półtorej”, „i pół”). */
function numberAt(w: string[], i: number): { value: number; next: number } | null {
  const t = w[i];
  if (t === undefined) return null;
  let v: number | null = null;
  let j = i + 1;
  if (/^\d+([.,]\d+)?$/.test(t)) v = Number(t.replace(',', '.'));
  else if (t === 'pol') v = 0.5;
  else if (t === 'poltorej' || t === 'poltora') v = 1.5;
  else if (t in TENS) {
    v = TENS[t];
    if (w[j] in UNITS && UNITS[w[j]] > 0 && UNITS[w[j]] < 10) v += UNITS[w[j++]];
  } else if (t in UNITS) v = UNITS[t];
  if (v === null) return null;
  if (w[j] === 'i' && w[j + 1] === 'pol') {
    v += 0.5;
    j += 2;
  }
  return { value: v, next: j };
}

const UNIT_SEC: [RegExp, number][] = [
  [/^sekund[aey]?$/, 1],
  [/^minut[aey]?$/, 60],
  [/^godzin[aey]?$/, 3600],
];
const unitOf = (t: string | undefined) => (t === undefined ? null : (UNIT_SEC.find(([re]) => re.test(t))?.[1] ?? null));

/** Czas trwania od słowa `i`: „20 minut”, „godzinę”, „pół godziny”, „2 godziny i 15 minut”. */
export function durationAt(w: string[], i: number): { seconds: number; next: number } | null {
  let total = 0;
  let j = i;
  let any = false;
  while (j < w.length) {
    const n = numberAt(w, j);
    const k = n ? n.next : j;
    const unit = unitOf(w[k]);
    if (unit === null) break;
    total += (n ? n.value : 1) * unit;
    any = true;
    j = k + 1;
    if (w[j] === 'i' && (numberAt(w, j + 1) || unitOf(w[j + 1]) !== null)) j++;
  }
  return any && total > 0 ? { seconds: Math.round(total), next: j } : null;
}

/** Godzina od słowa `i`: „siódmej”, „siódmej trzydzieści”, „dwudziestej drugiej”, „7:30”, „7 30”. */
function clockAt(w: string[], i: number): { h: number; m: number; next: number } | null {
  const t = w[i];
  if (t === undefined) return null;
  const hm = /^(\d{1,2})[:.](\d{2})$/.exec(t);
  if (hm) return Number(hm[1]) < 24 && Number(hm[2]) < 60 ? { h: Number(hm[1]), m: Number(hm[2]), next: i + 1 } : null;
  let h: number | null = null;
  let j = i + 1;
  const ord = ORDINALS.find(([re]) => re.test(t));
  if (ord) {
    h = ord[1];
    if (h === 20) {
      const o2 = w[j] !== undefined ? ORDINALS.find(([re]) => re.test(w[j])) : undefined;
      if (o2 && o2[1] <= 3) {
        h += o2[1];
        j++;
      }
    }
  } else if (/^\d{1,2}$/.test(t) && Number(t) < 24) h = Number(t);
  if (h === null) return null;
  // „o 2 stopnie” to nie godzina
  if (!ord && /^(stop|procent|raz)/.test(w[j] ?? '')) return null;
  let m = 0;
  const mm = numberAt(w, j);
  if (mm && Number.isInteger(mm.value) && mm.value < 60 && !unitOf(w[mm.next]) && !/^(stop|procent)/.test(w[mm.next] ?? '')) {
    m = mm.value;
    j = mm.next;
  }
  return { h, m, next: j };
}

export interface TimeSpec {
  /** Kiedy (ms od epoki). */
  at: number;
  /** Do odpowiedzi: „za 20 minut”, „o 7:30”, „jutro o 7:30”. */
  label: string;
  /** Słowa tekstu bez określenia czasu. */
  rest: string[];
}

/** Określenie czasu w tekście (pierwsze: „za …” albo „o …”). */
export function findTime(text: string, now: Date): TimeSpec | null {
  const raw = text.split(/\s+/).filter(Boolean);
  const w = raw.map(clean);
  const tomorrowIdx = w.indexOf('jutro');
  for (let i = 0; i < w.length; i++) {
    if (w[i] === 'za') {
      const d = durationAt(w, i + 1);
      if (!d) continue;
      return { at: now.getTime() + d.seconds * 1000, label: `za ${formatDuration(d.seconds)}`, rest: [...raw.slice(0, i), ...raw.slice(d.next)] };
    }
    if (w[i] === 'o' || w[i] === 'na') {
      const c = clockAt(w, i + 1);
      if (!c) continue;
      // „na” tylko z godziną porządkowo („na siódmą”) — „na 21 stopni” to nie godzina
      if (w[i] === 'na' && !ORDINALS.some(([re]) => re.test(w[i + 1]))) continue;
      const at = new Date(now);
      at.setHours(c.h, c.m, 0, 0);
      let tomorrow = tomorrowIdx >= 0;
      if (!tomorrow && at.getTime() <= now.getTime()) tomorrow = true;
      if (tomorrow) at.setDate(at.getDate() + 1);
      const hhmm = `${c.h}:${String(c.m).padStart(2, '0')}`;
      const label = tomorrow && at.getDate() !== now.getDate() && tomorrowIdx >= 0 ? `jutro o ${hhmm}` : `o ${hhmm}`;
      const drop = new Set<number>();
      for (let k = i; k < c.next; k++) drop.add(k);
      if (tomorrowIdx >= 0) drop.add(tomorrowIdx);
      return { at: at.getTime(), label, rest: raw.filter((_, k) => !drop.has(k)) };
    }
  }
  return null;
}

const plural = (n: number, one: string, few: string, many: string) =>
  n === 1 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many;

/** „20 minut”, „1 minutę”, „pół godziny”, „2 godziny 15 minut”, „30 sekund”. */
export function formatDuration(sec: number): string {
  if (sec === 1800) return 'pół godziny';
  if (sec === 5400) return 'półtorej godziny';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const parts: string[] = [];
  if (h) parts.push(h === 1 ? 'godzinę' : `${h} ${plural(h, 'godzinę', 'godziny', 'godzin')}`);
  if (m) parts.push(m === 1 && !h ? 'minutę' : `${m} ${plural(m, 'minutę', 'minuty', 'minut')}`);
  if (s && !h) parts.push(`${s} ${plural(s, 'sekundę', 'sekundy', 'sekund')}`);
  return parts.join(' ') || '0 sekund';
}

// --- zaplanowane ---

export type VoiceTimerKind = 'remind' | 'timer' | 'command';

export interface VoiceTimer {
  id: string;
  kind: VoiceTimerKind;
  at: number;
  /** Przypomnienie: treść; minutnik: opis („10 minut”); polecenie: tekst polecenia. */
  text: string;
  created: number;
}

export interface TimerStore {
  load: () => VoiceTimer[];
  save: (list: VoiceTimer[]) => void;
}

export const MAX_TIMERS = 50;
/** Najdalej na tydzień naprzód. */
export const MAX_AHEAD_MS = 7 * 24 * 3600_000;
/** Po restarcie: spóźnione do godziny — wykonać od razu; starsze — porzucić. */
const LATE_MS = 3600_000;

export class VoiceTimers {
  private list: VoiceTimer[] = [];
  private handles = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly store: TimerStore,
    private readonly fire: (t: VoiceTimer) => void,
    private readonly now: () => number = Date.now,
  ) {}

  start(): void {
    const t = this.now();
    this.list = this.store.load().filter((x) => x && typeof x.at === 'number' && x.at > t - LATE_MS);
    this.save();
    for (const x of this.list) this.arm(x);
  }

  stop(): void {
    for (const h of this.handles.values()) clearTimeout(h);
    this.handles.clear();
  }

  all(): VoiceTimer[] {
    return [...this.list].sort((a, b) => a.at - b.at);
  }

  add(kind: VoiceTimerKind, at: number, text: string): VoiceTimer {
    if (this.list.length >= MAX_TIMERS) throw new Error(`Za dużo zaplanowanych (najwyżej ${MAX_TIMERS}).`);
    if (at - this.now() > MAX_AHEAD_MS) throw new Error('Najdalej na tydzień naprzód.');
    const t: VoiceTimer = { id: randomUUID(), kind, at, text: text.slice(0, 200), created: this.now() };
    this.list.push(t);
    this.save();
    this.arm(t);
    return t;
  }

  /** Usuwa zaplanowane danego rodzaju (albo wszystkie); zwraca usunięte. */
  cancel(kinds?: VoiceTimerKind[]): VoiceTimer[] {
    const gone = this.list.filter((x) => !kinds || kinds.includes(x.kind));
    for (const g of gone) {
      clearTimeout(this.handles.get(g.id));
      this.handles.delete(g.id);
    }
    this.list = this.list.filter((x) => !gone.includes(x));
    this.save();
    return gone;
  }

  private arm(t: VoiceTimer): void {
    const ms = Math.max(0, t.at - this.now());
    this.handles.set(
      t.id,
      setTimeout(() => {
        this.handles.delete(t.id);
        this.list = this.list.filter((x) => x.id !== t.id);
        this.save();
        try {
          this.fire(t);
        } catch (err) {
          console.warn(`[GŁOS] Zaplanowane „${t.text}” nieudane: ${err instanceof Error ? err.message : String(err)}`);
        }
      }, ms),
    );
  }

  private save(): void {
    this.store.save(this.list);
  }
}
