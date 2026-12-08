import { ChangeDetectionStrategy, Component, OnDestroy, PLATFORM_ID, computed, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { MatIconModule } from '@angular/material/icon';
import { firstValueFrom } from 'rxjs';
import { formatEuropeanDateTime } from '../../utils/date-format';

interface VersionInfo {
  version: string;
  commit: string | null;
  commit_date: string | null;
  branch: string | null;
  repo: string;
  built_at: string | null;
  updater: boolean;
  source: 'install' | 'git' | 'unknown';
}

interface UpdateCommit {
  sha: string;
  message: string;
  author: string | null;
  date: string | null;
  url: string | null;
}

interface UpdateCheck {
  checked_at: string;
  repo: string;
  branch: string;
  latest: UpdateCommit | null;
  behind_by: number | null;
  update_available: boolean;
  commits: UpdateCommit[];
  error: string | null;
}

interface UpdateRunStatus {
  state: 'idle' | 'requested' | 'running' | 'success' | 'failed';
  requested_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  exit_code: number | null;
  stale: boolean;
  log: string;
}

/** Ustawienia serwera → Aktualizacja: wersja panelu, nowe zmiany na GitHubie i aktualizacja jednym kliknięciem. */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-update-manager',
  imports: [MatIconModule],
  template: `
    <div class="space-y-4">
      <!-- Zainstalowana wersja -->
      <div class="p-5 rounded-2xl bg-slate-900 border border-slate-800 space-y-4">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div class="text-xs font-mono text-cyan-400 flex items-center gap-1.5 mb-1">
              <mat-icon class="text-sm !w-4 !h-4">verified</mat-icon>
              Zainstalowana wersja
            </div>
            @if (version(); as v) {
              <div class="text-2xl font-bold text-white tracking-tight">
                v{{ v.version }}
                @if (v.commit) {
                  <span class="text-base font-mono text-slate-400">· {{ v.commit.slice(0, 7) }}</span>
                }
              </div>
            } @else {
              <div class="text-sm text-slate-400">Wczytywanie…</div>
            }
          </div>
          <button
            (click)="check(true)"
            [disabled]="checking() || running()"
            class="px-4 py-2 rounded-xl text-xs font-bold bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
          >
            <mat-icon class="text-sm !w-4 !h-4" [class.animate-spin]="checking()">sync</mat-icon>
            {{ checking() ? 'Sprawdzanie…' : 'Sprawdź aktualizacje' }}
          </button>
        </div>

        @if (version(); as v) {
          <dl class="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2 text-xs">
            <div class="flex justify-between gap-2 border-b border-slate-800/60 pb-1">
              <dt class="text-slate-400">Repozytorium</dt>
              <dd class="font-mono text-slate-200 truncate">{{ v.repo }}</dd>
            </div>
            <div class="flex justify-between gap-2 border-b border-slate-800/60 pb-1">
              <dt class="text-slate-400">Gałąź</dt>
              <dd class="font-mono text-slate-200">{{ v.branch || 'main' }}</dd>
            </div>
            <div class="flex justify-between gap-2 border-b border-slate-800/60 pb-1">
              <dt class="text-slate-400">Data zmian</dt>
              <dd class="font-mono text-slate-200">{{ v.commit_date ? fmt(v.commit_date) : '—' }}</dd>
            </div>
            <div class="flex justify-between gap-2 border-b border-slate-800/60 pb-1">
              <dt class="text-slate-400">Zbudowano</dt>
              <dd class="font-mono text-slate-200">{{ v.built_at ? fmt(v.built_at) : '—' }}</dd>
            </div>
          </dl>
          @if (v.source !== 'install') {
            <p class="text-[11px] text-amber-300/90 flex items-start gap-1.5">
              <mat-icon class="text-sm !w-4 !h-4 shrink-0">info</mat-icon>
              Panel nie został zainstalowany przez install.sh (np. tryb deweloperski) — aktualizacja z panelu jest niedostępna.
            </p>
          }
        }
      </div>

      <!-- Wynik sprawdzenia -->
      @if (checkResult(); as r) {
        <div class="p-5 rounded-2xl border space-y-3"
          [class.bg-emerald-950/30]="!r.error && !r.update_available" [class.border-emerald-800/60]="!r.error && !r.update_available"
          [class.bg-cyan-950/30]="!r.error && r.update_available" [class.border-cyan-700/60]="!r.error && r.update_available"
          [class.bg-rose-950/30]="!!r.error" [class.border-rose-800/60]="!!r.error">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-center gap-2">
              <mat-icon [class.text-emerald-400]="!r.error && !r.update_available" [class.text-cyan-300]="!r.error && r.update_available" [class.text-rose-400]="!!r.error">
                {{ r.error ? 'error' : r.update_available ? 'system_update' : 'check_circle' }}
              </mat-icon>
              <div>
                <div class="text-sm font-bold text-white">
                  @if (r.update_available) {
                    Dostępna aktualizacja{{ r.behind_by ? ' — ' + r.behind_by + ' ' + changesWord(r.behind_by) : '' }}
                  } @else if (r.error && !r.latest) {
                    Nie udało się sprawdzić aktualizacji
                  } @else {
                    Panel jest aktualny
                  }
                </div>
                <div class="text-[11px] text-slate-400">Sprawdzono {{ fmt(r.checked_at) }} · {{ r.repo }}@{{ r.branch }}</div>
              </div>
            </div>
            @if (r.update_available) {
              <button
                (click)="runUpdate()"
                [disabled]="running() || !version()?.updater"
                class="px-4 py-2 rounded-xl text-xs font-bold bg-cyan-600 hover:bg-cyan-500 text-white flex items-center gap-1.5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                [title]="version()?.updater ? 'Pobierz zmiany, zbuduj i zrestartuj panel' : 'Aktualizacja z panelu wymaga instalacji przez install.sh'"
              >
                <mat-icon class="text-sm !w-4 !h-4">download</mat-icon>
                Zaktualizuj teraz
              </button>
            }
          </div>
          @if (r.error) {
            <p class="text-xs text-rose-300">{{ r.error }}</p>
          }
          @if (r.commits.length > 0) {
            <div class="space-y-1.5 max-h-72 overflow-y-auto pr-1">
              <div class="text-[11px] font-bold uppercase tracking-wider text-slate-400">Co nowego</div>
              @for (c of r.commits; track c.sha) {
                <div class="flex items-start gap-2 text-xs p-2 rounded-lg bg-slate-950/60 border border-slate-800/80">
                  <span class="font-mono text-cyan-400 shrink-0">{{ c.sha.slice(0, 7) }}</span>
                  <span class="text-slate-200 flex-1 min-w-0">
                    @if (c.url) {
                      <a [href]="c.url" target="_blank" rel="noopener" class="hover:underline">{{ c.message }}</a>
                    } @else {
                      {{ c.message }}
                    }
                  </span>
                  @if (c.date) {
                    <span class="text-[10px] font-mono text-slate-500 shrink-0">{{ fmt(c.date) }}</span>
                  }
                </div>
              }
            </div>
          } @else if (r.update_available && r.latest) {
            <p class="text-xs text-slate-300">Najnowsza zmiana: <span class="font-mono text-cyan-400">{{ r.latest.sha.slice(0, 7) }}</span> {{ r.latest.message }}</p>
          }
        </div>
      }

      <!-- Przebieg aktualizacji -->
      @if (run(); as st) {
        @if (st.state !== 'idle' || st.log) {
          <div class="p-5 rounded-2xl bg-slate-900 border border-slate-800 space-y-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex items-center gap-2 text-sm font-bold text-white">
                <mat-icon class="!w-5 !h-5"
                  [class.animate-spin]="running()"
                  [class.text-cyan-400]="running()"
                  [class.text-emerald-400]="st.state === 'success'"
                  [class.text-rose-400]="st.state === 'failed' || st.stale">
                  {{ running() ? 'autorenew' : st.state === 'success' ? 'task_alt' : st.state === 'failed' || st.stale ? 'error' : 'history' }}
                </mat-icon>
                {{ runLabel() }}
              </div>
              <div class="text-[11px] font-mono text-slate-500">
                @if (st.started_at) { start {{ fmt(st.started_at) }} }
                @if (st.finished_at) { · koniec {{ fmt(st.finished_at) }} }
              </div>
            </div>
            @if (restarting()) {
              <p class="text-xs text-amber-300 flex items-center gap-1.5">
                <mat-icon class="text-sm !w-4 !h-4 animate-pulse">power_settings_new</mat-icon>
                Panel się restartuje — strona połączy się ponownie sama.
              </p>
            }
            @if (st.stale) {
              <p class="text-xs text-rose-300">
                Żądanie czeka ponad minutę, a aktualizacja nie wystartowała. Sprawdź na serwerze:
                <code class="font-mono bg-slate-950 px-1 rounded">systemctl status simplehome-update.path</code>
              </p>
            }
            @if (reloadSuggested()) {
              <button (click)="reload()" class="px-4 py-2 rounded-xl text-xs font-bold bg-emerald-700 hover:bg-emerald-600 text-white flex items-center gap-1.5 cursor-pointer">
                <mat-icon class="text-sm !w-4 !h-4">refresh</mat-icon>
                Odśwież stronę, aby wczytać nową wersję
              </button>
            }
            @if (st.log) {
              <pre class="text-[11px] leading-relaxed font-mono text-slate-300 bg-black/60 border border-slate-800 rounded-xl p-3 max-h-80 overflow-auto whitespace-pre-wrap break-all">{{ st.log }}</pre>
            }
          </div>
        }
      }

      @if (message(); as m) {
        <div class="px-4 py-2 rounded-xl text-sm" [class.bg-emerald-950]="m.ok" [class.text-emerald-300]="m.ok" [class.bg-rose-950]="!m.ok" [class.text-rose-300]="!m.ok">{{ m.text }}</div>
      }

      <!-- Jak to działa / ręcznie -->
      <details class="p-4 rounded-2xl bg-slate-900/60 border border-slate-800 text-xs text-slate-400">
        <summary class="cursor-pointer font-bold text-slate-300">Jak działa aktualizacja i jak zrobić ją ręcznie</summary>
        <div class="mt-3 space-y-2 leading-relaxed">
          <p>
            Panel działa bez uprawnień administratora, więc sam niczego nie instaluje. Po kliknięciu „Zaktualizuj teraz” zostawia
            żądanie w katalogu danych, a usługa systemowa <code class="font-mono text-slate-300">simplehome-update</code> (tworzy ją install.sh)
            wykonuje w katalogu repozytorium <code class="font-mono text-slate-300">git pull --ff-only</code> i <code class="font-mono text-slate-300">install.sh</code>.
            Panel restartuje się na końcu; ustawienia, urządzenia i historia zostają.
          </p>
          <p>Ręcznie, w katalogu repozytorium na serwerze:</p>
          <pre class="font-mono text-slate-300 bg-black/60 border border-slate-800 rounded-lg p-2">git pull && sudo ./install.sh</pre>
          <p>Instalacje sprzed tej wersji trzeba raz zaktualizować ręcznie — dopiero wtedy przycisk w panelu zacznie działać.</p>
        </div>
      </details>
    </div>
  `,
})
export class UpdateManager implements OnDestroy {
  private readonly http = inject(HttpClient);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));

  readonly version = signal<VersionInfo | null>(null);
  readonly checkResult = signal<UpdateCheck | null>(null);
  readonly checking = signal(false);
  readonly run = signal<UpdateRunStatus | null>(null);
  readonly restarting = signal(false);
  readonly reloadSuggested = signal(false);
  readonly message = signal<{ text: string; ok: boolean } | null>(null);

  /** Commit sprzed aktualizacji: gdy serwer wróci z innym, nowa wersja działa. */
  private commitBefore: string | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;

  readonly running = computed(() => {
    const st = this.run()?.state;
    return st === 'running' || (st === 'requested' && !this.run()?.stale) || this.restarting();
  });

  readonly runLabel = computed(() => {
    const st = this.run();
    if (!st) return '';
    if (this.restarting()) return 'Instalacja nowej wersji…';
    switch (st.state) {
      case 'requested':
        return st.stale ? 'Aktualizacja nie wystartowała' : 'Czekam na start aktualizacji…';
      case 'running':
        return 'Aktualizacja w toku…';
      case 'success':
        return 'Ostatnia aktualizacja zakończona powodzeniem';
      case 'failed':
        return `Ostatnia aktualizacja nieudana${st.exit_code !== null ? ` (kod ${st.exit_code})` : ''}`;
      default:
        return 'Dziennik ostatniej aktualizacji';
    }
  });

  constructor() {
    if (!this.browser) return;
    void this.loadVersion();
    void this.check(false);
    void this.loadStatus().then(() => {
      if (this.running()) this.startPolling();
    });
  }

  ngOnDestroy(): void {
    this.stopPolling();
  }

  fmt(iso: string): string {
    return formatEuropeanDateTime(iso);
  }

  changesWord(n: number): string {
    if (n === 1) return 'zmiana';
    const d = n % 10;
    const t = n % 100;
    return d >= 2 && d <= 4 && (t < 12 || t > 14) ? 'zmiany' : 'zmian';
  }

  async check(force: boolean): Promise<void> {
    this.checking.set(true);
    try {
      this.checkResult.set(await firstValueFrom(this.http.get<UpdateCheck>(`/api/system/update/check${force ? '?force=1' : ''}`)));
    } catch {
      this.flash('Nie udało się sprawdzić aktualizacji.', false);
    } finally {
      this.checking.set(false);
    }
  }

  async runUpdate(): Promise<void> {
    if (!confirm('Zaktualizować panel teraz? Serwer pobierze zmiany, zbuduje nową wersję (kilka minut) i zrestartuje panel.')) return;
    this.commitBefore = this.version()?.commit ?? null;
    this.reloadSuggested.set(false);
    try {
      const res = await firstValueFrom(this.http.post<{ success: boolean; message: string }>('/api/system/update/run', {}));
      this.flash(res.message, res.success);
    } catch (err) {
      const e = err as { error?: { message?: string } };
      this.flash(e?.error?.message || 'Nie udało się zlecić aktualizacji.', false);
      return;
    }
    await this.loadStatus();
    this.startPolling();
  }

  reload(): void {
    location.reload();
  }

  private async loadVersion(): Promise<VersionInfo | null> {
    try {
      const v = await firstValueFrom(this.http.get<VersionInfo>('/api/system/version'));
      this.version.set(v);
      return v;
    } catch {
      return null;
    }
  }

  private async loadStatus(): Promise<boolean> {
    try {
      this.run.set(await firstValueFrom(this.http.get<UpdateRunStatus>('/api/system/update/status')));
      return true;
    } catch {
      return false;
    }
  }

  private startPolling(): void {
    if (this.poll) return;
    this.poll = setInterval(() => void this.pollOnce(), 3000);
  }

  private stopPolling(): void {
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
  }

  private async pollOnce(): Promise<void> {
    const ok = await this.loadStatus();
    if (!ok) {
      // install.sh restartuje usługę — chwilę serwer nie odpowiada
      this.restarting.set(true);
      return;
    }
    const st = this.run()!;
    if (this.restarting() || st.state === 'success' || st.state === 'failed') {
      const v = await this.loadVersion();
      if (st.state === 'running' || st.state === 'requested') return;
      this.restarting.set(false);
      this.stopPolling();
      if (st.state === 'success') {
        const changed = !!v?.commit && v.commit !== this.commitBefore;
        this.reloadSuggested.set(changed);
        this.flash(changed ? 'Zaktualizowano panel do najnowszej wersji.' : 'Aktualizacja zakończona.', true);
        void this.check(true);
      } else {
        this.flash('Aktualizacja się nie powiodła — szczegóły w dzienniku poniżej.', false);
      }
    } else if (st.stale) {
      this.stopPolling();
    }
  }

  private flash(text: string, ok: boolean): void {
    this.message.set({ text, ok });
    setTimeout(() => {
      if (this.message()?.text === text) this.message.set(null);
    }, 10_000);
  }
}
