import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Repozytorium, gdy instalacja nie zapisała własnego adresu (np. uruchomienie deweloperskie bez gita). */
export const DEFAULT_REPO = 'bialybudyn/SimpleHomeTelemetry';
const CHECK_CACHE_MS = 10 * 60_000;
const LOG_TAIL_LINES = 300;
/** Żądanie leży dłużej niż tyle, a aktualizator go nie podjął — usługa aktualizacji nie działa. */
const REQUEST_STALE_MS = 60_000;

/** Wersja zainstalowanego panelu (plik version.json zapisuje install.sh). */
export interface VersionInfo {
  version: string;
  commit: string | null;
  commit_date: string | null;
  branch: string | null;
  /** "właściciel/repozytorium" na GitHubie. */
  repo: string;
  built_at: string | null;
  /** Czy install.sh skonfigurował aktualizację z panelu (usługa simplehome-update). */
  updater: boolean;
  /** Skąd pochodzą dane: plik od instalatora, git w katalogu roboczym albo nic. */
  source: 'install' | 'git' | 'unknown';
}

export interface UpdateCommit {
  sha: string;
  message: string;
  author: string | null;
  date: string | null;
  url: string | null;
}

export interface UpdateCheck {
  checked_at: string;
  repo: string;
  branch: string;
  /** Najnowszy commit na gałęzi w repozytorium. */
  latest: UpdateCommit | null;
  /** Ile commitów brakuje zainstalowanej wersji (null = nie da się porównać). */
  behind_by: number | null;
  update_available: boolean;
  /** Commity do pobrania, od najnowszego (najwyżej 50). */
  commits: UpdateCommit[];
  error: string | null;
}

export interface UpdateRunStatus {
  state: 'idle' | 'requested' | 'running' | 'success' | 'failed';
  requested_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  exit_code: number | null;
  /** Żądanie czeka zbyt długo — usługa simplehome-update.path chyba nie działa. */
  stale: boolean;
  log: string;
}

type Fetch = typeof fetch;

export interface UpdateServiceOptions {
  /** Plik version.json zapisany przez install.sh obok zbudowanego panelu. */
  versionFile: string;
  /** Katalog danych: tam panel zostawia żądanie aktualizacji, a aktualizator log i status. */
  dataDir: string;
  /** Katalog z kodem do odczytu wersji z gita, gdy brak version.json (tryb deweloperski). */
  cwd?: string;
  fetch?: Fetch;
  now?: () => number;
}

/** Wyciąga "właściciel/repo" z adresu GitHuba (https albo ssh). */
export function parseGithubRepo(remote: string | null | undefined): string | null {
  if (!remote) return null;
  const m = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(remote.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

const SHA_RE = /^[0-9a-f]{7,40}$/i;
const REF_RE = /^[\w./-]{1,100}$/;

function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, ...args], { timeout: 5000 }, (err, stdout) => resolve(err ? null : stdout.trim() || null));
  });
}

/**
 * Wersja panelu i aktualizacja z GitHuba.
 *
 * Panel działa jako nieuprzywilejowany użytkownik, więc sam niczego nie instaluje: zostawia plik
 * `update.request` w katalogu danych, a usługa systemd `simplehome-update.path` (root) uruchamia
 * `git pull` i `install.sh` w katalogu repozytorium, z którego zainstalowano panel. Postęp trafia do
 * `update.log` i `update.status`, które panel tylko czyta.
 */
export class UpdateService {
  private versionCache: Promise<VersionInfo> | null = null;
  private lastCheck: { at: number; result: UpdateCheck } | null = null;
  private readonly fetchFn: Fetch;
  private readonly now: () => number;

  constructor(private readonly opts: UpdateServiceOptions) {
    this.fetchFn = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  get requestFile(): string {
    return join(this.opts.dataDir, 'update.request');
  }

  version(): Promise<VersionInfo> {
    this.versionCache ??= this.readVersion();
    return this.versionCache;
  }

  private async readVersion(): Promise<VersionInfo> {
    try {
      const raw = JSON.parse(readFileSync(this.opts.versionFile, 'utf8')) as Record<string, unknown>;
      const str = (k: string) => (typeof raw[k] === 'string' && raw[k] ? (raw[k] as string) : null);
      return {
        version: str('version') ?? '0.0.0',
        commit: str('commit'),
        commit_date: str('commit_date'),
        branch: str('branch'),
        repo: parseGithubRepo(str('remote')) ?? DEFAULT_REPO,
        built_at: str('built_at'),
        updater: raw['updater'] === true,
        source: 'install',
      };
    } catch {
      // brak pliku: uruchomienie z repozytorium (npm start / dev)
    }
    const cwd = this.opts.cwd ?? process.cwd();
    let version = '0.0.0';
    try {
      version = (JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as { version?: string }).version ?? version;
    } catch {
      // brak package.json
    }
    const [commit, commitDate, branch, remote] = await Promise.all([
      git(cwd, ['rev-parse', 'HEAD']),
      git(cwd, ['log', '-1', '--format=%cI']),
      git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']),
      git(cwd, ['remote', 'get-url', 'origin']),
    ]);
    return {
      version,
      commit,
      commit_date: commitDate,
      branch: branch && branch !== 'HEAD' ? branch : null,
      repo: parseGithubRepo(remote) ?? DEFAULT_REPO,
      built_at: null,
      updater: false,
      source: commit ? 'git' : 'unknown',
    };
  }

  /** Porównuje zainstalowany commit z gałęzią na GitHubie (wynik trzymany 10 min). */
  async check(force = false): Promise<UpdateCheck> {
    if (!force && this.lastCheck && this.now() - this.lastCheck.at < CHECK_CACHE_MS) return this.lastCheck.result;
    const v = await this.version();
    const branch = v.branch && REF_RE.test(v.branch) ? v.branch : 'main';
    const result: UpdateCheck = {
      checked_at: new Date(this.now()).toISOString(),
      repo: v.repo,
      branch,
      latest: null,
      behind_by: null,
      update_available: false,
      commits: [],
      error: null,
    };
    try {
      const latest = await this.github<GhCommit>(`/repos/${v.repo}/commits/${encodeURIComponent(branch)}`);
      result.latest = toCommit(latest);
      if (v.commit && SHA_RE.test(v.commit)) {
        if (latest.sha === v.commit) {
          result.behind_by = 0;
        } else {
          const cmp = await this.github<GhCompare>(`/repos/${v.repo}/compare/${v.commit}...${encodeURIComponent(branch)}`);
          result.behind_by = cmp.ahead_by ?? null;
          result.commits = (cmp.commits ?? []).map(toCommit).reverse().slice(0, 50);
          if (cmp.status === 'diverged') {
            result.error = 'Zainstalowana wersja ma zmiany, których nie ma w repozytorium (gałęzie się rozeszły).';
          }
        }
      }
      result.update_available = result.behind_by !== null ? result.behind_by > 0 : !!result.latest && result.latest.sha !== v.commit;
    } catch (err) {
      result.error = err instanceof Error ? err.message : String(err);
    }
    this.lastCheck = { at: this.now(), result };
    return result;
  }

  private async github<T>(path: string): Promise<T> {
    const res = await this.fetchFn(`https://api.github.com${path}`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'SimpleHomeTelemetry-panel' },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 404) throw new Error('Nie znaleziono repozytorium, gałęzi lub zainstalowanego commitu na GitHubie.');
    if (res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')) {
      throw new Error('GitHub chwilowo ogranicza liczbę zapytań — spróbuj za kilka minut.');
    }
    if (res.status === 403) throw new Error('GitHub odmówił dostępu (HTTP 403) — sprawdź, czy serwer ma dostęp do api.github.com.');
    if (!res.ok) throw new Error(`GitHub odpowiedział błędem HTTP ${res.status}.`);
    return (await res.json()) as T;
  }

  /** Zleca aktualizację usłudze simplehome-update (root). */
  request(): { success: boolean; message: string } {
    const st = this.status();
    if (st.state === 'running' || (st.state === 'requested' && !st.stale)) {
      return { success: false, message: 'Aktualizacja już trwa.' };
    }
    writeFileSync(this.requestFile, JSON.stringify({ requested_at: new Date(this.now()).toISOString() }) + '\n');
    return { success: true, message: 'Zlecono aktualizację. Panel zrestartuje się po zbudowaniu nowej wersji.' };
  }

  status(): UpdateRunStatus {
    const out: UpdateRunStatus = {
      state: 'idle',
      requested_at: null,
      started_at: null,
      finished_at: null,
      exit_code: null,
      stale: false,
      log: '',
    };
    try {
      const s = JSON.parse(readFileSync(join(this.opts.dataDir, 'update.status'), 'utf8')) as Record<string, unknown>;
      if (s['state'] === 'running' || s['state'] === 'success' || s['state'] === 'failed') out.state = s['state'];
      out.started_at = typeof s['started_at'] === 'string' && s['started_at'] ? s['started_at'] : null;
      out.finished_at = typeof s['finished_at'] === 'string' && s['finished_at'] ? s['finished_at'] : null;
      out.exit_code = typeof s['exit_code'] === 'number' ? s['exit_code'] : null;
    } catch {
      // jeszcze nie aktualizowano z panelu
    }
    if (existsSync(this.requestFile)) {
      try {
        const r = JSON.parse(readFileSync(this.requestFile, 'utf8')) as { requested_at?: string };
        out.requested_at = r.requested_at ?? null;
      } catch {
        out.requested_at = null;
      }
      out.state = 'requested';
      const at = out.requested_at ? Date.parse(out.requested_at) : NaN;
      out.stale = Number.isFinite(at) && this.now() - at > REQUEST_STALE_MS;
    }
    try {
      const lines = readFileSync(join(this.opts.dataDir, 'update.log'), 'utf8').split('\n');
      // Kody kolorów z install.sh nie są potrzebne w przeglądarce
      // eslint-disable-next-line no-control-regex
      out.log = lines.slice(-LOG_TAIL_LINES).join('\n').replace(/\x1b\[[0-9;]*m/g, '');
    } catch {
      // brak logu
    }
    return out;
  }
}

interface GhCommit {
  sha: string;
  html_url?: string;
  commit?: { message?: string; author?: { name?: string; date?: string } };
}

interface GhCompare {
  status?: string;
  ahead_by?: number;
  commits?: GhCommit[];
}

function toCommit(c: GhCommit): UpdateCommit {
  return {
    sha: c.sha,
    message: (c.commit?.message ?? '').split('\n')[0].slice(0, 200),
    author: c.commit?.author?.name ?? null,
    date: c.commit?.author?.date ?? null,
    url: c.html_url ?? null,
  };
}
