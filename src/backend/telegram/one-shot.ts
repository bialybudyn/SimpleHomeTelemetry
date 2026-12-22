/**
 * Jednorazowe zlecenia z czatu Telegram: „włącz ganek o 18:00”, „syrena Taras o 22:30”.
 * W odróżnieniu od automatyzacji (stałe reguły) zadanie znika po wykonaniu.
 * Utrwalane w ustawieniach, więc przeżywają restart — po starcie re-arm przyszłych,
 * a te zaległe (przegapione o < graceMs) odpalają się raz, starsze są kasowane.
 */

export type OneShotAction =
  | { kind: 'power'; deviceId: string; on: boolean }
  | { kind: 'siren'; cameraId: string; on: boolean };

export interface OneShotJob {
  id: string;
  /** Czas wykonania (ms epoch). */
  at: number;
  /** Czytelny opis do potwierdzeń, np. „Oświetlenie Ganek: włącz”. */
  label: string;
  action: OneShotAction;
}

export interface OneShotDeps {
  load: () => OneShotJob[];
  save: (jobs: OneShotJob[]) => void;
  /** Wykonuje akcję, zwraca krótki wynik do wiadomości. */
  exec: (action: OneShotAction) => Promise<string>;
  /** Wiadomość na czat właściciela po wykonaniu (albo błędzie). */
  notify: (text: string) => void;
  now?: () => number;
  /** Ile po terminie jeszcze odpalić przegapione po restarcie. Domyślnie 2 min. */
  graceMs?: number;
}

export class OneShotScheduler {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly now: () => number;
  private readonly graceMs: number;

  constructor(private readonly deps: OneShotDeps) {
    this.now = deps.now ?? Date.now;
    this.graceMs = deps.graceMs ?? 120_000;
  }

  /** Po starcie serwera: odpal zaległe, uzbrój przyszłe, wyczyść przeterminowane. */
  start(): void {
    const now = this.now();
    const keep: OneShotJob[] = [];
    const due: OneShotJob[] = [];
    for (const job of this.deps.load()) {
      if (job.at > now) keep.push(job);
      else if (now - job.at <= this.graceMs) due.push(job);
      // starsze niż grace — porzucone (nie budzimy świateł po wielu godzinach)
    }
    this.deps.save(keep);
    for (const job of keep) this.arm(job);
    for (const job of due) void this.fire(job, true);
  }

  stop(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  /** Dokłada zlecenie; zwraca jego id. */
  add(at: number, label: string, action: OneShotAction): OneShotJob {
    const job: OneShotJob = { id: `os_${this.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`, at, label, action };
    this.deps.save([...this.deps.load(), job]);
    if (at <= this.now()) void this.fire(job, false);
    else this.arm(job);
    return job;
  }

  /** Zaplanowane zlecenia na przyszłość (do /plan). */
  pending(): OneShotJob[] {
    const now = this.now();
    return this.deps.load().filter((j) => j.at > now).sort((a, b) => a.at - b.at);
  }

  /** Kasuje jedno zlecenie po id; true jeśli istniało. */
  cancel(id: string): boolean {
    const jobs = this.deps.load();
    const left = jobs.filter((j) => j.id !== id);
    if (left.length === jobs.length) return false;
    this.deps.save(left);
    const t = this.timers.get(id);
    if (t) clearTimeout(t);
    this.timers.delete(id);
    return true;
  }

  /** Kasuje wszystkie przyszłe; zwraca ile skasowano. */
  cancelAll(): number {
    const pend = this.pending();
    this.deps.save(this.deps.load().filter((j) => j.at <= this.now()));
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    return pend.length;
  }

  private arm(job: OneShotJob): void {
    const delay = Math.max(0, job.at - this.now());
    const t = setTimeout(() => void this.fire(job, false), delay);
    t.unref?.();
    this.timers.set(job.id, t);
  }

  private async fire(job: OneShotJob, missed: boolean): Promise<void> {
    this.timers.delete(job.id);
    // usuń z utrwalonych (po terminie — nie powtarzamy)
    this.deps.save(this.deps.load().filter((j) => j.id !== job.id));
    const when = missed ? ' (po restarcie, z opóźnieniem)' : '';
    try {
      const res = await this.deps.exec(job.action);
      this.deps.notify(`⏰ ${job.label}${when}: ${res}`);
    } catch (e) {
      this.deps.notify(`⏰ ${job.label}${when}: błąd — ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
