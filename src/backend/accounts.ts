import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import type { Db } from './db';
import { normalizeAccess, type AccountAccess } from '../app/models/access.models';

export type Role = 'admin' | 'user';

export interface Account {
  id: number;
  username: string;
  role: Role;
  created_at: number;
  last_login: number | null;
  /** Ograniczenie do pomieszczeń (null = pełny dostęp; administrator zawsze null). */
  access: AccountAccess | null;
}

export interface SessionInfo {
  id: string; // skrót tokenu (pierwsze znaki), do wylogowania konkretnej sesji
  created_at: number;
  last_seen: number;
  expires_at: number;
  user_agent: string | null;
  ip: string | null;
  current?: boolean;
}

export interface SessionMeta {
  remember: boolean;
  userAgent?: string | null;
  ip?: string | null;
}

/** Token API (dla aplikacji mobilnej, widżetów, skryptów) — logowanie nagłówkiem `Authorization: Bearer <token>`. */
export interface ApiTokenInfo {
  id: string; // skrót hasha (pierwsze znaki), do odwołania konkretnego tokenu
  name: string;
  prefix: string; // początek tokenu pokazany w UI, żeby rozpoznać który to
  created_at: number;
  last_used: number | null;
}

/** Każdy token zaczyna się tym prefiksem — łatwiej go rozpoznać (np. w logach) i odrzucić obce nagłówki bez dotykania bazy. */
export const TOKEN_PREFIX = 'sht_';

/** „Zapamiętaj mnie”: 90 dni, przedłużane przy używaniu. Bez — 12 h od ostatniej aktywności. */
export const LONG_SESSION_MS = 90 * 24 * 3600 * 1000;
export const SHORT_SESSION_MS = 12 * 3600 * 1000;
export const MIN_PASSWORD = 8;
const USERNAME_RE = /^[a-zA-Z0-9._-]{2,32}$/;

export class AccountError extends Error {}

function scrypt(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCb(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, saltB64, keyB64] = stored.split('$');
  if (alg !== 'scrypt' || !saltB64 || !keyB64) return false;
  const expected = Buffer.from(keyB64, 'base64');
  const key = await scrypt(password, Buffer.from(saltB64, 'base64'));
  return key.length === expected.length && timingSafeEqual(key, expected);
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

// Porównanie z hasłem nieistniejącego konta też liczy scrypt — czas odpowiedzi nie zdradza loginów
const DUMMY_HASH = `scrypt$${Buffer.alloc(16).toString('base64')}$${Buffer.alloc(64).toString('base64')}`;

interface UserRow {
  id: number;
  username: string;
  hash: string;
  role: Role;
  created_at: number;
  last_login: number | null;
  access: string | null;
}

interface SessionRow {
  token_hash: string;
  user_id: number;
  created_at: number;
  last_seen: number;
  expires_at: number;
  long: number;
  user_agent: string | null;
  ip: string | null;
}

function parseAccess(raw: string | null): AccountAccess | null {
  if (!raw) return null;
  try {
    return normalizeAccess(JSON.parse(raw));
  } catch {
    return null;
  }
}

const toAccount = (r: UserRow): Account => ({
  id: r.id,
  username: r.username,
  role: r.role,
  created_at: r.created_at,
  last_login: r.last_login,
  access: r.role === 'admin' ? null : parseAccess(r.access),
});

/** Konta panelu i sesje logowania (SQLite). Tokeny sesji trzymane wyłącznie jako skrót SHA-256. */
export class AccountStore {
  constructor(
    private readonly db: Db,
    private readonly clock: () => number = Date.now,
  ) {
    db.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        hash TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_login INTEGER
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        long INTEGER NOT NULL,
        user_agent TEXT,
        ip TEXT
      );
      CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);
      CREATE TABLE IF NOT EXISTS api_tokens (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        prefix TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used INTEGER
      );
      CREATE INDEX IF NOT EXISTS api_tokens_user ON api_tokens (user_id);
    `);
    const cols = db.sql.prepare('PRAGMA table_info(users)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'access')) db.sql.exec('ALTER TABLE users ADD COLUMN access TEXT');
  }

  /** Logowanie jest włączone, gdy istnieje choć jedno konto. */
  get enabled(): boolean {
    return this.count() > 0;
  }

  count(): number {
    return (this.db.sql.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
  }

  list(): Account[] {
    return (this.db.sql.prepare('SELECT * FROM users ORDER BY username COLLATE NOCASE').all() as unknown as UserRow[]).map(toAccount);
  }

  get(id: number): Account | null {
    const r = this.db.sql.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
    return r ? toAccount(r) : null;
  }

  private adminCount(): number {
    return (this.db.sql.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get() as { n: number }).n;
  }

  async create(username: string, password: string, role: Role, access: AccountAccess | null = null): Promise<Account> {
    const name = (username ?? '').trim();
    if (!USERNAME_RE.test(name)) throw new AccountError('Login: 2–32 znaki, litery, cyfry, kropka, myślnik lub podkreślnik.');
    checkPassword(password);
    if (role !== 'admin' && role !== 'user') throw new AccountError('Nieznana rola.');
    if (this.db.sql.prepare('SELECT 1 FROM users WHERE username = ?').get(name)) throw new AccountError('Konto o tym loginie już istnieje.');
    // Pierwsze konto zawsze jest administratorem — inaczej nikt nie mógłby zarządzać kontami
    const effectiveRole: Role = this.count() === 0 ? 'admin' : role;
    const hash = await hashPassword(password);
    const stored = effectiveRole === 'admin' || !access ? null : JSON.stringify(normalizeAccess(access));
    const info = this.db.sql
      .prepare('INSERT INTO users (username, hash, role, created_at, access) VALUES (?, ?, ?, ?, ?)')
      .run(name, hash, effectiveRole, this.clock(), stored);
    return this.get(Number(info.lastInsertRowid))!;
  }

  async setPassword(id: number, password: string, keepSessionToken?: string): Promise<void> {
    checkPassword(password);
    if (!this.get(id)) throw new AccountError('Nie ma takiego konta.');
    this.db.sql.prepare('UPDATE users SET hash = ? WHERE id = ?').run(await hashPassword(password), id);
    // Zmiana hasła wylogowuje wszystkie inne urządzenia
    this.revokeUserSessions(id, keepSessionToken);
  }

  setRole(id: number, role: Role): Account {
    const acc = this.get(id);
    if (!acc) throw new AccountError('Nie ma takiego konta.');
    if (role !== 'admin' && role !== 'user') throw new AccountError('Nieznana rola.');
    if (acc.role === 'admin' && role !== 'admin' && this.adminCount() <= 1) {
      throw new AccountError('To jedyny administrator — najpierw nadaj uprawnienia innemu kontu.');
    }
    // Administrator ma zawsze pełny dostęp — ograniczenie znika przy nadaniu roli
    if (role === 'admin') this.db.sql.prepare('UPDATE users SET role = ?, access = NULL WHERE id = ?').run(role, id);
    else this.db.sql.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id);
    return this.get(id)!;
  }

  /** Ograniczenie konta do pomieszczeń i działów (null = pełny dostęp). */
  setAccess(id: number, access: AccountAccess | null): Account {
    const acc = this.get(id);
    if (!acc) throw new AccountError('Nie ma takiego konta.');
    if (access && acc.role === 'admin') throw new AccountError('Administrator ma zawsze pełny dostęp — najpierw zmień rolę na użytkownika.');
    this.db.sql.prepare('UPDATE users SET access = ? WHERE id = ?').run(access ? JSON.stringify(normalizeAccess(access)) : null, id);
    return this.get(id)!;
  }

  /** Zmienia login konta (unikalny, bez rozróżniania wielkości liter). Nie wylogowuje — sesje trzymają się po id konta. */
  setUsername(id: number, username: string): Account {
    const name = (username ?? '').trim();
    if (!USERNAME_RE.test(name)) throw new AccountError('Login: 2–32 znaki, litery, cyfry, kropka, myślnik lub podkreślnik.');
    if (!this.get(id)) throw new AccountError('Nie ma takiego konta.');
    // Zajętość sprawdzamy z pominięciem własnego konta — pozwala zmienić samą wielkość liter (np. „jan” → „Jan”).
    if (this.db.sql.prepare('SELECT 1 FROM users WHERE username = ? AND id != ?').get(name, id)) {
      throw new AccountError('Konto o tym loginie już istnieje.');
    }
    this.db.sql.prepare('UPDATE users SET username = ? WHERE id = ?').run(name, id);
    return this.get(id)!;
  }

  remove(id: number): void {
    const acc = this.get(id);
    if (!acc) throw new AccountError('Nie ma takiego konta.');
    if (acc.role === 'admin' && this.adminCount() <= 1) throw new AccountError('Nie można usunąć jedynego administratora.');
    this.db.sql.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    this.db.sql.prepare('DELETE FROM api_tokens WHERE user_id = ?').run(id);
    this.db.sql.prepare('DELETE FROM users WHERE id = ?').run(id);
  }

  /** Sprawdza login i hasło; null przy błędzie (bez zdradzania, która część była zła). */
  async verify(username: string, password: string): Promise<Account | null> {
    const row = this.db.sql.prepare('SELECT * FROM users WHERE username = ?').get((username ?? '').trim()) as UserRow | undefined;
    const ok = await verifyPassword(password ?? '', row?.hash ?? DUMMY_HASH);
    return row && ok ? toAccount(row) : null;
  }

  createSession(userId: number, meta: SessionMeta): { token: string; expiresAt: number } {
    const now = this.clock();
    const token = randomBytes(32).toString('base64url');
    const expiresAt = now + (meta.remember ? LONG_SESSION_MS : SHORT_SESSION_MS);
    this.db.sql
      .prepare('INSERT INTO sessions (token_hash, user_id, created_at, last_seen, expires_at, long, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(sha256(token), userId, now, now, expiresAt, meta.remember ? 1 : 0, (meta.userAgent ?? '').slice(0, 200) || null, meta.ip ?? null);
    this.db.sql.prepare('UPDATE users SET last_login = ? WHERE id = ?').run(now, userId);
    this.pruneExpired();
    return { token, expiresAt };
  }

  /** Konto dla tokenu sesji; przedłuża sesję (zapis najwyżej raz na minutę). */
  sessionUser(token: string | undefined | null): Account | null {
    if (!token) return null;
    const h = sha256(token);
    const s = this.db.sql.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(h) as SessionRow | undefined;
    if (!s) return null;
    const now = this.clock();
    if (s.expires_at <= now) {
      this.db.sql.prepare('DELETE FROM sessions WHERE token_hash = ?').run(h);
      return null;
    }
    const acc = this.get(s.user_id);
    if (!acc) return null;
    if (now - s.last_seen > 60_000) {
      const ttl = s.long ? LONG_SESSION_MS : SHORT_SESSION_MS;
      this.db.sql.prepare('UPDATE sessions SET last_seen = ?, expires_at = ? WHERE token_hash = ?').run(now, now + ttl, h);
    }
    return acc;
  }

  sessionIsLong(token: string): boolean {
    const s = this.db.sql.prepare('SELECT long FROM sessions WHERE token_hash = ?').get(sha256(token)) as { long: number } | undefined;
    return !!s?.long;
  }

  revokeSession(token: string): void {
    this.db.sql.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  }

  revokeUserSessions(userId: number, exceptToken?: string): void {
    if (exceptToken) {
      this.db.sql.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(userId, sha256(exceptToken));
    } else {
      this.db.sql.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    }
  }

  sessions(userId: number, currentToken?: string): SessionInfo[] {
    const cur = currentToken ? sha256(currentToken) : '';
    const rows = this.db.sql
      .prepare('SELECT * FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY last_seen DESC')
      .all(userId, this.clock()) as unknown as SessionRow[];
    return rows.map((s) => ({
      id: s.token_hash.slice(0, 16),
      created_at: s.created_at,
      last_seen: s.last_seen,
      expires_at: s.expires_at,
      user_agent: s.user_agent,
      ip: s.ip,
      current: s.token_hash === cur,
    }));
  }

  revokeSessionById(userId: number, id: string): boolean {
    if (!/^[0-9a-f]{16}$/.test(id)) return false;
    const info = this.db.sql.prepare("DELETE FROM sessions WHERE user_id = ? AND substr(token_hash, 1, 16) = ?").run(userId, id);
    return Number(info.changes) > 0;
  }

  private pruneExpired(): void {
    this.db.sql.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(this.clock());
  }

  /** Tworzy token API dla konta. Pełny token zwracany jest tylko tu — w bazie zostaje wyłącznie jego skrót SHA-256. */
  createToken(userId: number, name: string): { token: string; info: ApiTokenInfo } {
    if (!this.get(userId)) throw new AccountError('Nie ma takiego konta.');
    const label = (name ?? '').trim().slice(0, 64) || 'Token';
    const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
    const prefix = token.slice(0, 12);
    const now = this.clock();
    this.db.sql
      .prepare('INSERT INTO api_tokens (token_hash, user_id, name, prefix, created_at, last_used) VALUES (?, ?, ?, ?, ?, NULL)')
      .run(sha256(token), userId, label, prefix, now);
    return { token, info: { id: sha256(token).slice(0, 16), name: label, prefix, created_at: now, last_used: null } };
  }

  listTokens(userId: number): ApiTokenInfo[] {
    const rows = this.db.sql
      .prepare('SELECT token_hash, name, prefix, created_at, last_used FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC')
      .all(userId) as unknown as { token_hash: string; name: string; prefix: string; created_at: number; last_used: number | null }[];
    return rows.map((r) => ({ id: r.token_hash.slice(0, 16), name: r.name, prefix: r.prefix, created_at: r.created_at, last_used: r.last_used }));
  }

  revokeToken(userId: number, id: string): boolean {
    if (!/^[0-9a-f]{16}$/.test(id)) return false;
    const info = this.db.sql.prepare('DELETE FROM api_tokens WHERE user_id = ? AND substr(token_hash, 1, 16) = ?').run(userId, id);
    return Number(info.changes) > 0;
  }

  /** Konto dla tokenu Bearer; null gdy brak/niepoprawny. Odświeża „ostatnio użyty” najwyżej raz na minutę. */
  tokenUser(token: string | undefined | null): Account | null {
    if (!token || !token.startsWith(TOKEN_PREFIX)) return null;
    const h = sha256(token);
    const row = this.db.sql.prepare('SELECT user_id, last_used FROM api_tokens WHERE token_hash = ?').get(h) as { user_id: number; last_used: number | null } | undefined;
    if (!row) return null;
    const acc = this.get(row.user_id);
    if (!acc) return null;
    const now = this.clock();
    if (!row.last_used || now - row.last_used > 60_000) {
      this.db.sql.prepare('UPDATE api_tokens SET last_used = ? WHERE token_hash = ?').run(now, h);
    }
    return acc;
  }

  /**
   * Pierwsze uruchomienie po aktualizacji: konto administratora z dotychczasowych
   * PANEL_USER/PANEL_PASSWORD, żeby logowanie działało od razu tymi samymi danymi.
   */
  async seedFromEnv(user: string, password: string): Promise<Account | null> {
    if (this.count() > 0 || !password) return null;
    const name = USERNAME_RE.test(user) ? user : 'admin';
    const hash = await hashPassword(password);
    this.db.sql.prepare('INSERT INTO users (username, hash, role, created_at) VALUES (?, ?, ?, ?)').run(name, hash, 'admin', this.clock());
    return this.list()[0] ?? null;
  }
}

function checkPassword(password: string): void {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
    throw new AccountError(`Hasło musi mieć co najmniej ${MIN_PASSWORD} znaków.`);
  }
  if (password.length > 200) throw new AccountError('Hasło jest za długie.');
}

/** Blokada po serii błędnych logowań z jednego adresu: 5 prób, potem 1 min, 2 min, … do 15 min. */
export class LoginThrottle {
  private readonly state = new Map<string, { fails: number; until: number; strikes: number }>();
  constructor(private readonly clock: () => number = Date.now) {}

  /** Sekundy do odblokowania (0 = można próbować). */
  blockedFor(key: string): number {
    const s = this.state.get(key);
    if (!s) return 0;
    const left = s.until - this.clock();
    return left > 0 ? Math.ceil(left / 1000) : 0;
  }

  fail(key: string): void {
    const s = this.state.get(key) ?? { fails: 0, until: 0, strikes: 0 };
    s.fails++;
    if (s.fails >= 5) {
      s.strikes++;
      s.fails = 0;
      s.until = this.clock() + Math.min(15 * 60_000, 60_000 * 2 ** (s.strikes - 1));
    }
    this.state.set(key, s);
    if (this.state.size > 1000) this.state.delete(this.state.keys().next().value!);
  }

  success(key: string): void {
    this.state.delete(key);
  }
}
