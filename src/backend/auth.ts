import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { AccountError, LoginThrottle, MIN_PASSWORD, type Account, type AccountStore, type Role } from './accounts';
import { filterEvent, restrictedAllows } from './access';
import { canUse, normalizeAccess, type AccountAccess } from '../app/models/access.models';
import type { Device } from '../app/models/telemetry.models';
import type { EventFilter } from './events';

/**
 * Logowanie do panelu: konta w bazie, sesja w ciasteczku HttpOnly.
 * Strona /login to zwykły formularz HTML (bez Angulara), więc działa też w zainstalowanej
 * aplikacji PWA, gdzie okienko logowania HTTP Basic potrafi się nie pokazać.
 * Nagłówek Basic jest dalej akceptowany dla skryptów i integracji (curl, Home Assistant).
 */

export const SESSION_COOKIE = 'sh_session';

declare module 'express-serve-static-core' {
  interface Request {
    account?: Account;
    sessionToken?: string;
  }
}

/** Ścieżki dostępne bez logowania: strona logowania i statyczne pliki PWA (manifest, ikony, fonty). */
const PUBLIC_EXACT = new Set(['/login', '/manifest.webmanifest', '/sw.js', '/favicon.ico', '/simplehome-ca.crt', '/api/auth/login', '/api/health', '/api/net/lan-ips', '/api/app/latest', '/api/app/download']);
// /api/uptime/push/<token>: zgłoszenia monitorów push (Dostępność) z innych urządzeń, bez logowania
const PUBLIC_PREFIX = ['/icons/', '/fonts/', '/api/uptime/push/'];

/** Ścieżki tylko dla administratora (kopie zapasowe zawierają klucze urządzeń). */
const ADMIN_ONLY: { method?: string; prefix: string }[] = [
  { prefix: '/api/auth/users' },
  { prefix: '/api/backup/' },
  { prefix: '/api/reset-data' },
  { method: 'POST', prefix: '/api/system/update/' },
  { method: 'DELETE', prefix: '/api/alarm/pin' },
];

export function isPublicPath(path: string): boolean {
  return PUBLIC_EXACT.has(path) || PUBLIC_PREFIX.some((p) => path.startsWith(p));
}

export function isAdminOnly(method: string, path: string): boolean {
  return ADMIN_ONLY.some((r) => (!r.method || r.method === method) && (path === r.prefix || path.startsWith(r.prefix)));
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      out[k] = part.slice(i + 1).trim();
    }
  }
  return out;
}

/** Bezpieczny adres powrotu po zalogowaniu: tylko ścieżka w obrębie panelu. */
export function safeNext(next: unknown): string {
  if (typeof next !== 'string' || !next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return '/';
  if (next.startsWith('/login') || next.startsWith('/api/')) return '/';
  return next;
}

export function clientIp(req: IncomingMessage): string {
  return (req.socket.remoteAddress || 'unknown').replace(/^::ffff:/, '');
}

export class PanelAuth {
  readonly throttle = new LoginThrottle();
  // Udane logowania nagłówkiem Basic — żeby nie liczyć scrypt przy każdym zapytaniu skryptu
  private readonly basicCache = new Map<string, { id: number; until: number }>();
  /** Start serwera (np. założenie konta z PANEL_PASSWORD) — do tego czasu nikogo nie wpuszczamy bez sprawdzenia. */
  ready: Promise<unknown> = Promise.resolve();
  /** Urządzenie po identyfikatorze — do sprawdzania pomieszczeń kont ograniczonych. */
  device: (id: string) => Pick<Device, 'room'> | null | undefined = () => null;

  constructor(
    readonly accounts: AccountStore,
    private readonly opts: { secureCookies: boolean },
  ) {}

  get enabled(): boolean {
    return this.accounts.enabled;
  }

  /** Konto z ciasteczka sesji albo z nagłówka Basic; null gdy brak/niepoprawne. */
  async identify(req: IncomingMessage): Promise<{ account: Account; token?: string } | null> {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    const fromSession = this.accounts.sessionUser(token);
    if (fromSession) return { account: fromSession, token };

    const header = req.headers.authorization;
    // Token API (aplikacja mobilna, widżety, skrypty): nie jest wysyłany automatycznie jak ciasteczko,
    // więc nie potrzebuje ochrony CSRF — zwracamy konto bez tokenu sesji.
    if (header?.startsWith('Bearer ')) {
      const acc = this.accounts.tokenUser(header.slice(7).trim());
      return acc ? { account: acc } : null;
    }
    if (header?.startsWith('Basic ')) {
      const key = createHash('sha256').update(header).digest('hex');
      const hit = this.basicCache.get(key);
      if (hit && hit.until > Date.now()) {
        const acc = this.accounts.get(hit.id);
        if (acc) return { account: acc };
      }
      const ip = clientIp(req);
      if (this.throttle.blockedFor(ip) > 0) return null;
      const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
      const i = decoded.indexOf(':');
      if (i < 0) return null;
      const acc = await this.accounts.verify(decoded.slice(0, i), decoded.slice(i + 1));
      if (!acc) {
        this.throttle.fail(ip);
        return null;
      }
      this.throttle.success(ip);
      if (this.basicCache.size > 100) this.basicCache.clear();
      this.basicCache.set(key, { id: acc.id, until: Date.now() + 5 * 60_000 });
      return { account: acc };
    }
    return null;
  }

  /** Middleware chroniący panel. Bez żadnego konta panel jest otwarty (jak dotąd bez PANEL_PASSWORD). */
  middleware() {
    return async (req: Request, res: Response, next: NextFunction) => {
      try {
        await this.ready;
        if (!this.enabled) return next();
        const who = await this.identify(req);
        if (who) {
          req.account = who.account;
          req.sessionToken = who.token;
          // Ciasteczko + żądanie zmieniające stan z obcej strony → odrzucamy (ochrona CSRF obok SameSite)
          if (who.token && req.method !== 'GET' && req.method !== 'HEAD' && !sameOrigin(req)) {
            return void res.status(403).json({ detail: 'Żądanie z innej strony zostało odrzucone.' });
          }
          if (isAdminOnly(req.method, req.path) && who.account.role !== 'admin') {
            return void res.status(403).json({ detail: 'Ta operacja wymaga konta administratora.' });
          }
          const access = who.account.access;
          if (access && (req.path.startsWith('/api/') || req.path === '/api') && !restrictedAllows(access, req.method, req.path, this.device)) {
            return void res.status(403).json({ detail: 'To konto nie ma dostępu do tej części domu.', restricted: true });
          }
          return next();
        }
        if (isPublicPath(req.path)) return next();
        if (req.path.startsWith('/api/') || req.path === '/api') {
          return void res.status(401).json({ detail: 'Wymagane logowanie.', login: true });
        }
        if (req.method === 'GET' || req.method === 'HEAD') {
          const target = req.originalUrl && req.originalUrl !== '/' ? `/login?next=${encodeURIComponent(req.originalUrl)}` : '/login';
          return void res.redirect(302, target);
        }
        res.status(401).send('Wymagane logowanie.');
      } catch (err) {
        next(err);
      }
    };
  }

  /** Autoryzacja WebSocketu (to samo ciasteczko co strona). */
  async upgradeAllowed(req: IncomingMessage): Promise<boolean> {
    return (await this.upgradeCheck(req)).ok;
  }

  /**
   * Autoryzacja WebSocketu z filtrem dla konta ograniczonego. /ws/cctv wymaga działu „Kamery”,
   * /ws/voice — dozwolony, ale z dostępem konta (nasłuch „hej dom” działa tylko na jego pomieszczenia).
   * Filtr czyta konto przy każdym zdarzeniu, więc zmiana uprawnień działa od razu, bez ponownego łączenia.
   */
  async upgradeCheck(req: IncomingMessage): Promise<{ ok: boolean; filter?: EventFilter; access?: AccountAccess | null }> {
    await this.ready;
    if (!this.enabled) return { ok: true };
    const who = await this.identify(req);
    if (!who) return { ok: false };
    const access = who.account.access;
    if (!access) return { ok: true };
    if (req.url === '/ws/voice') return { ok: true, access };
    if (req.url === '/ws/cctv') return { ok: canUse(access, 'cctv') };
    return { ok: true, filter: this.eventFilter(who.account.id) };
  }

  /** Filtr zdarzeń na żywo dla konta (null = konto bez ograniczeń). */
  eventFilter(accountId: number): EventFilter {
    return (event) => {
      const acc = this.accounts.get(accountId);
      if (!acc) return null;
      return acc.access ? filterEvent(acc.access, event, this.device) : event;
    };
  }

  setSessionCookie(res: Response, token: string, remember: boolean, expiresAt: number): void {
    const parts = [`${SESSION_COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
    if (remember) parts.push(`Max-Age=${Math.max(0, Math.floor((expiresAt - Date.now()) / 1000))}`);
    if (this.opts.secureCookies) parts.push('Secure');
    res.append('Set-Cookie', parts.join('; '));
  }

  clearSessionCookie(res: Response): void {
    res.append('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${this.opts.secureCookies ? '; Secure' : ''}`);
  }

  /** Wspólna logika logowania (formularz i JSON). */
  async login(req: Request, username: string, password: string, remember: boolean): Promise<{ ok: true; account: Account; token: string; expiresAt: number } | { ok: false; status: number; message: string }> {
    const ip = clientIp(req);
    const wait = this.throttle.blockedFor(ip);
    if (wait > 0) return { ok: false, status: 429, message: `Za dużo nieudanych prób. Spróbuj ponownie za ${formatWait(wait)}.` };
    const account = await this.accounts.verify(username, password);
    if (!account) {
      this.throttle.fail(ip);
      return { ok: false, status: 401, message: 'Nieprawidłowy login lub hasło.' };
    }
    this.throttle.success(ip);
    const { token, expiresAt } = this.accounts.createSession(account.id, { remember, userAgent: req.headers['user-agent'] ?? null, ip });
    return { ok: true, account, token, expiresAt };
  }
}

function sameOrigin(req: Request): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // stare przeglądarki/skrypty nie wysyłają Origin; SameSite=Lax i tak blokuje ciasteczko
  try {
    const host = new URL(origin).host;
    // Za reverse proxy (nginx, Caddy) Host bywa podmieniony — wtedy oryginał jest w X-Forwarded-Host
    const forwarded = String(req.headers['x-forwarded-host'] ?? '').split(',')[0].trim();
    return host === req.headers.host || (forwarded !== '' && host === forwarded);
  } catch {
    return false;
  }
}

function formatWait(sec: number): string {
  return sec >= 60 ? `${Math.ceil(sec / 60)} min` : `${sec} s`;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function loginPage(opts: { error?: string; next?: string; username?: string; loggedOut?: boolean } = {}): string {
  const msg = opts.error
    ? `<div class="msg err" role="alert">${escapeHtml(opts.error)}</div>`
    : opts.loggedOut
      ? '<div class="msg ok">Wylogowano.</div>'
      : '';
  return `<!DOCTYPE html>
<html lang="pl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#020617">
<meta name="robots" content="noindex">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/favicon.ico">
<title>Logowanie · SimpleHome</title>
<style>
  *{box-sizing:border-box}
  html,body{margin:0;min-height:100%;background:#020617;color:#e2e8f0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
  body{display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px;
    background:radial-gradient(circle at 20% 10%,rgba(8,145,178,.18),transparent 45%),radial-gradient(circle at 80% 90%,rgba(99,102,241,.12),transparent 45%),#020617}
  .card{width:100%;max-width:360px;padding:28px 24px;border-radius:20px;background:rgba(15,23,42,.92);border:1px solid #1e293b;box-shadow:0 20px 50px rgba(0,0,0,.45)}
  .brand{display:flex;align-items:center;gap:12px;margin-bottom:22px}
  .brand img{width:44px;height:44px;border-radius:12px}
  .brand b{display:block;font-size:17px;color:#fff;letter-spacing:-.01em}
  .brand span{font-size:12px;color:#94a3b8}
  label{display:block;font-size:12px;font-weight:600;color:#94a3b8;margin:14px 0 6px}
  input[type=text],input[type=password]{width:100%;padding:12px 14px;border-radius:12px;border:1px solid #334155;background:#020617;color:#fff;font-size:16px;outline:none}
  input:focus{border-color:#06b6d4;box-shadow:0 0 0 3px rgba(6,182,212,.2)}
  .row{display:flex;align-items:center;gap:8px;margin:16px 0 20px;font-size:13px;color:#cbd5e1}
  .row input{width:18px;height:18px;accent-color:#06b6d4}
  .row label{margin:0;font-size:13px;color:#cbd5e1;font-weight:500}
  button{width:100%;padding:13px;border:0;border-radius:12px;background:#0891b2;color:#fff;font-size:15px;font-weight:700;cursor:pointer}
  button:hover{background:#06b6d4}
  .msg{padding:10px 12px;border-radius:10px;font-size:13px;margin-bottom:6px}
  .err{background:rgba(159,18,57,.25);border:1px solid rgba(244,63,94,.45);color:#fecdd3}
  .ok{background:rgba(6,95,70,.25);border:1px solid rgba(16,185,129,.45);color:#a7f3d0}
  .hint{margin-top:18px;font-size:11px;color:#64748b;line-height:1.5;text-align:center}
</style>
</head>
<body>
<main class="card">
  <div class="brand">
    <img src="/icons/icon-192.png?v=2" alt="" width="44" height="44">
    <div><b>SimpleHomeTelemetry</b><span>Zaloguj się do panelu</span></div>
  </div>
  ${msg}
  <form method="post" action="/login" autocomplete="on">
    <input type="hidden" name="next" value="${escapeHtml(opts.next ?? '/')}">
    <label for="u">Login</label>
    <input id="u" name="username" type="text" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required value="${escapeHtml(opts.username ?? '')}" ${opts.username ? '' : 'autofocus'}>
    <label for="p">Hasło</label>
    <input id="p" name="password" type="password" autocomplete="current-password" required ${opts.username ? 'autofocus' : ''}>
    <div class="row"><input id="r" name="remember" type="checkbox" value="1" checked><label for="r">Zapamiętaj mnie na tym urządzeniu</label></div>
    <button type="submit">Zaloguj</button>
  </form>
  <p class="hint">Nie pamiętasz hasła? Administrator ustawi nowe w <i>Ustawienia serwera → Konta</i>.</p>
</main>
</body>
</html>`;
}

/** Trasy publiczne: strona logowania i logowanie JSON. Rejestrowane PRZED middleware. */
export function loginRouter(auth: PanelAuth): Router {
  const r = Router();
  const form = express.urlencoded({ extended: false, limit: '8kb' });

  r.get('/login', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    await auth.ready;
    const next = safeNext(req.query['next']);
    if (!auth.enabled || (await auth.identify(req))) return void res.redirect(302, next);
    res.type('html').send(loginPage({ next, loggedOut: req.query['out'] === '1' }));
  });

  r.post('/login', form, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = (req.body ?? {}) as Record<string, string>;
    const next = safeNext(body['next']);
    await auth.ready;
    if (!auth.enabled) return void res.redirect(303, next);
    const result = await auth.login(req, body['username'] ?? '', body['password'] ?? '', body['remember'] === '1');
    if (!result.ok) {
      return void res.status(result.status).type('html').send(loginPage({ error: result.message, next, username: body['username'] }));
    }
    auth.setSessionCookie(res, result.token, body['remember'] === '1', result.expiresAt);
    res.redirect(303, next);
  });

  r.post('/api/auth/login', express.json({ limit: '8kb' }), async (req, res) => {
    const body = (req.body ?? {}) as { username?: string; password?: string; remember?: boolean };
    if (!auth.enabled) return void res.json({ success: true, auth_enabled: false });
    const result = await auth.login(req, body.username ?? '', body.password ?? '', body.remember !== false);
    if (!result.ok) return void res.status(result.status).json({ success: false, message: result.message });
    auth.setSessionCookie(res, result.token, body.remember !== false, result.expiresAt);
    res.json({ success: true, user: result.account });
  });

  // Wylogowanie linkiem (np. z menu) — tylko gdy żądanie przyszło z panelu
  r.get('/logout', (req, res) => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (token) auth.accounts.revokeSession(token);
    auth.clearSessionCookie(res);
    res.redirect(302, '/login?out=1');
  });

  return r;
}

/** Trasy dla zalogowanych: kim jestem, zmiana hasła, sesje, zarządzanie kontami (admin). */
export function accountsRouter(auth: PanelAuth): Router {
  const r = Router();
  const a = auth.accounts;

  const fail = (res: Response, err: unknown) => {
    if (err instanceof AccountError) return void res.status(400).json({ success: false, message: err.message });
    throw err;
  };

  r.get('/api/auth/me', (req, res) => {
    res.json({
      auth_enabled: auth.enabled,
      user: req.account ?? null,
      min_password: MIN_PASSWORD,
      session_long: req.sessionToken ? a.sessionIsLong(req.sessionToken) : null,
    });
  });

  r.post('/api/auth/logout', (req, res) => {
    if (req.sessionToken) a.revokeSession(req.sessionToken);
    auth.clearSessionCookie(res);
    res.json({ success: true });
  });

  r.post('/api/auth/password', async (req, res) => {
    if (!req.account) return void res.status(400).json({ success: false, message: 'Najpierw utwórz konto.' });
    const { current, password } = (req.body ?? {}) as { current?: string; password?: string };
    const ok = await a.verify(req.account.username, current ?? '');
    if (!ok) return void res.status(400).json({ success: false, message: 'Obecne hasło jest nieprawidłowe.' });
    try {
      await a.setPassword(req.account.id, password ?? '', req.sessionToken);
      res.json({ success: true });
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/api/auth/sessions', (req, res) => {
    if (!req.account) return void res.json({ sessions: [] });
    res.json({ sessions: a.sessions(req.account.id, req.sessionToken) });
  });

  r.delete('/api/auth/sessions/:id', (req, res) => {
    if (!req.account) return void res.status(404).json({ success: false });
    res.json({ success: a.revokeSessionById(req.account.id, req.params['id']) });
  });

  // --- tokeny API (dla zalogowanego konta): aplikacja mobilna, widżety, skrypty ---
  r.get('/api/auth/tokens', (req, res) => {
    if (!req.account) return void res.json({ tokens: [] });
    res.json({ tokens: a.listTokens(req.account.id) });
  });

  r.post('/api/auth/tokens', (req, res) => {
    if (!req.account) return void res.status(400).json({ success: false, message: 'Najpierw zaloguj się.' });
    const { name } = (req.body ?? {}) as { name?: string };
    try {
      const { token, info } = a.createToken(req.account.id, name ?? '');
      res.json({ success: true, token, info });
    } catch (err) {
      fail(res, err);
    }
  });

  r.delete('/api/auth/tokens/:id', (req, res) => {
    if (!req.account) return void res.status(404).json({ success: false });
    res.json({ success: a.revokeToken(req.account.id, req.params['id']) });
  });

  // --- zarządzanie kontami (middleware wpuszcza tu tylko administratora albo panel bez kont) ---
  r.get('/api/auth/users', (_req, res) => {
    res.json({ users: a.list() });
  });

  r.post('/api/auth/users', async (req, res) => {
    const { username, password, role, access } = (req.body ?? {}) as { username?: string; password?: string; role?: Role; access?: unknown };
    try {
      const wasOpen = !auth.enabled;
      const user = await a.create(username ?? '', password ?? '', role ?? 'user', normalizeAccess(access));
      // Pierwsze konto włącza logowanie — od razu logujemy osobę, która je założyła
      if (wasOpen) {
        const s = a.createSession(user.id, { remember: true, userAgent: req.headers['user-agent'] ?? null, ip: clientIp(req) });
        auth.setSessionCookie(res, s.token, true, s.expiresAt);
      }
      res.json({ success: true, user, auth_enabled: true });
    } catch (err) {
      fail(res, err);
    }
  });

  r.patch('/api/auth/users/:id', async (req, res) => {
    const id = Number(req.params['id']);
    const body = (req.body ?? {}) as { role?: Role; password?: string; access?: unknown; username?: string };
    const { role, password, username } = body;
    try {
      let user = a.get(id);
      if (!user) return void res.status(404).json({ success: false, message: 'Nie ma takiego konta.' });
      if (typeof username === 'string' && username.trim() && username.trim() !== user.username) user = a.setUsername(id, username);
      if (role && role !== user.role) user = a.setRole(id, role);
      if ('access' in body) user = a.setAccess(id, normalizeAccess(body.access));
      if (password) await a.setPassword(id, password, id === req.account?.id ? req.sessionToken : undefined);
      res.json({ success: true, user });
    } catch (err) {
      fail(res, err);
    }
  });

  r.delete('/api/auth/users/:id', (req, res) => {
    const id = Number(req.params['id']);
    if (id === req.account?.id) return void res.status(400).json({ success: false, message: 'Nie możesz usunąć konta, na którym jesteś zalogowany.' });
    try {
      a.remove(id);
      res.json({ success: true });
    } catch (err) {
      fail(res, err);
    }
  });

  return r;
}
