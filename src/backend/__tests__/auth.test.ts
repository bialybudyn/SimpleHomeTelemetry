import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import { Db } from '../db';
import { AccountStore, LoginThrottle, SHORT_SESSION_MS } from '../accounts';
import { PanelAuth, accountsRouter, loginRouter, safeNext } from '../auth';

describe('AccountStore', () => {
  let now = 1_700_000_000_000;
  let store: AccountStore;
  beforeEach(() => {
    now = 1_700_000_000_000;
    store = new AccountStore(new Db(':memory:'), () => now);
  });

  it('pierwsze konto jest administratorem, hasła są hashowane i weryfikowane', async () => {
    const a = await store.create('Bartek', 'tajnehaslo', 'user');
    expect(a.role).toBe('admin');
    expect(store.enabled).toBe(true);
    expect(await store.verify('bartek', 'tajnehaslo')).toMatchObject({ id: a.id }); // login bez rozróżniania wielkości liter
    expect(await store.verify('Bartek', 'zlehaslo1')).toBeNull();
    expect(await store.verify('nikt', 'tajnehaslo')).toBeNull();
    const row = store['db'].sql.prepare('SELECT hash FROM users').get() as { hash: string };
    expect(row.hash.startsWith('scrypt$')).toBe(true);
    expect(row.hash).not.toContain('tajnehaslo');
  });

  it('waliduje login i hasło, nie dubluje kont', async () => {
    await expect(store.create('a', 'tajnehaslo', 'admin')).rejects.toThrow(/Login/);
    await expect(store.create('ok', 'krotkie', 'admin')).rejects.toThrow(/8 znaków/);
    await store.create('ok', 'tajnehaslo', 'admin');
    await expect(store.create('OK', 'tajnehaslo', 'user')).rejects.toThrow(/już istnieje/);
  });

  it('nie pozwala zostać bez administratora', async () => {
    const admin = await store.create('admin', 'tajnehaslo', 'admin');
    const user = await store.create('dom', 'tajnehaslo', 'user');
    expect(() => store.setRole(admin.id, 'user')).toThrow(/jedyny administrator/);
    expect(() => store.remove(admin.id)).toThrow(/jedynego administratora/);
    store.setRole(user.id, 'admin');
    store.setRole(admin.id, 'user');
    store.remove(admin.id);
    expect(store.list().map((u) => u.username)).toEqual(['dom']);
  });

  it('zmienia login: waliduje, pilnuje unikalności (bez wielkości liter), zachowuje sesję', async () => {
    await store.create('admin', 'tajnehaslo', 'admin');
    const dom = await store.create('dom', 'haslodomu1', 'user');
    const s = store.createSession(dom.id, { remember: true });

    expect(() => store.setUsername(dom.id, 'a')).toThrow(/Login/); // za krótki
    expect(() => store.setUsername(dom.id, 'ADMIN')).toThrow(/już istnieje/); // zajęty (bez wielkości liter)
    expect(() => store.setUsername(999, 'ktos')).toThrow(/Nie ma takiego konta/);

    const renamed = store.setUsername(dom.id, 'emil');
    expect(renamed).toMatchObject({ id: dom.id, username: 'emil' });
    expect(await store.verify('emil', 'haslodomu1')).toMatchObject({ id: dom.id }); // nowy login działa
    expect(await store.verify('dom', 'haslodomu1')).toBeNull(); // stary już nie
    expect(store.sessionUser(s.token)?.id).toBe(dom.id); // sesja trzyma się po id konta

    expect(store.setUsername(dom.id, 'Emil').username).toBe('Emil'); // sama wielkość liter własnego loginu — wolno
  });

  it('sesje: wygasają, przedłużają się przy użyciu i znikają po zmianie hasła', async () => {
    const u = await store.create('admin', 'tajnehaslo', 'admin');
    const short = store.createSession(u.id, { remember: false });
    const long = store.createSession(u.id, { remember: true });
    expect(store.sessionUser(short.token)?.id).toBe(u.id);
    now += SHORT_SESSION_MS - 1000;
    expect(store.sessionUser(short.token)?.id).toBe(u.id); // aktywność przedłuża
    now += SHORT_SESSION_MS - 1000;
    expect(store.sessionUser(short.token)?.id).toBe(u.id);
    now += SHORT_SESSION_MS + 1;
    expect(store.sessionUser(short.token)).toBeNull();
    expect(store.sessionUser(long.token)?.id).toBe(u.id);

    const other = store.createSession(u.id, { remember: true });
    await store.setPassword(u.id, 'nowehaslo1', long.token);
    expect(store.sessionUser(long.token)?.id).toBe(u.id); // bieżąca zostaje
    expect(store.sessionUser(other.token)).toBeNull(); // inne urządzenia wylogowane
    expect(store.sessionUser('nieznany')).toBeNull();
  });

  it('tokeny API: tworzy, rozpoznaje po Bearer, odświeża użycie i można je odwołać', async () => {
    const u = await store.create('admin', 'tajnehaslo', 'admin');
    const { token, info } = store.createToken(u.id, '  Telefon  ');
    expect(token.startsWith('sht_')).toBe(true);
    expect(info.name).toBe('Telefon'); // nazwa przycięta
    expect(info.prefix).toBe(token.slice(0, 12));
    expect(info.last_used).toBeNull();
    // w bazie zostaje tylko skrót, nie sam token
    const row = store['db'].sql.prepare('SELECT token_hash FROM api_tokens').get() as { token_hash: string };
    expect(row.token_hash).not.toContain(token.slice(4));

    expect(store.tokenUser(token)?.id).toBe(u.id);
    expect(store.tokenUser('sht_obcy')).toBeNull(); // dobry prefiks, brak w bazie
    expect(store.tokenUser('cos-bez-prefiksu')).toBeNull();
    expect(store.tokenUser(undefined)).toBeNull();

    const list = store.listTokens(u.id);
    expect(list).toHaveLength(1);
    expect(list[0].last_used).toBe(now); // użycie odświeżyło znacznik

    expect(store.revokeToken(u.id, 'zle')).toBe(false);
    expect(store.revokeToken(u.id, info.id)).toBe(true);
    expect(store.tokenUser(token)).toBeNull();
    expect(store.listTokens(u.id)).toHaveLength(0);
  });

  it('pusta nazwa tokenu dostaje wartość domyślną, a usunięcie konta kasuje jego tokeny', async () => {
    const admin = await store.create('admin', 'tajnehaslo', 'admin');
    const dom = await store.create('dom', 'haslodomu1', 'user');
    expect(store.createToken(admin.id, '   ').info.name).toBe('Token');
    const { token } = store.createToken(dom.id, 'jego');
    expect(store.tokenUser(token)?.id).toBe(dom.id);
    store.remove(dom.id);
    expect(store.tokenUser(token)).toBeNull();
    expect(store.listTokens(dom.id)).toHaveLength(0);
  });

  it('zakłada konto z dawnego PANEL_PASSWORD tylko gdy nie ma kont', async () => {
    expect(await store.seedFromEnv('admin', '')).toBeNull();
    const acc = await store.seedFromEnv('admin', 'stare-haslo');
    expect(acc).toMatchObject({ username: 'admin', role: 'admin' });
    expect(await store.verify('admin', 'stare-haslo')).not.toBeNull();
    expect(await store.seedFromEnv('admin', 'inne-haslo')).toBeNull();
  });
});

describe('LoginThrottle', () => {
  it('blokuje po 5 błędach i wydłuża blokadę', () => {
    let now = 0;
    const t = new LoginThrottle(() => now);
    for (let i = 0; i < 4; i++) t.fail('ip');
    expect(t.blockedFor('ip')).toBe(0);
    t.fail('ip');
    expect(t.blockedFor('ip')).toBe(60);
    now += 61_000;
    for (let i = 0; i < 5; i++) t.fail('ip');
    expect(t.blockedFor('ip')).toBe(120);
    t.success('ip');
    expect(t.blockedFor('ip')).toBe(0);
  });
});

describe('safeNext', () => {
  it('przepuszcza tylko ścieżki panelu', () => {
    expect(safeNext('/?tab=energy')).toBe('/?tab=energy');
    expect(safeNext('//evil.com')).toBe('/');
    expect(safeNext('https://evil.com')).toBe('/');
    expect(safeNext('/\\evil.com')).toBe('/');
    expect(safeNext('/login')).toBe('/');
    expect(safeNext(undefined)).toBe('/');
  });
});

describe('logowanie HTTP', () => {
  let server: Server;
  let base: string;
  let store: AccountStore;

  beforeEach(async () => {
    store = new AccountStore(new Db(':memory:'));
    const auth = new PanelAuth(store, { secureCookies: false });
    const app = express();
    app.use(loginRouter(auth));
    app.use(auth.middleware());
    app.use(express.json());
    app.use(accountsRouter(auth));
    app.get('/api/devices', (req, res) => res.json({ user: req.account?.username ?? null }));
    app.get('/api/backup/export', (_req, res) => res.json({ secret: true }));
    app.get('/', (_req, res) => res.send('panel'));
    app.get('/icons/icon-192.png', (_req, res) => res.send('png'));
    await new Promise<void>((r) => {
      server = app.listen(0, '127.0.0.1', () => r());
    });
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(() => new Promise<void>((r) => server.close(() => r())));

  const cookieOf = (res: Response) => (res.headers.get('set-cookie') ?? '').split(';')[0];
  const login = (username: string, password: string) =>
    fetch(`${base}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username, password, remember: '1', next: '/?tab=energy' }),
    });

  it('bez kont panel jest otwarty, a pierwsze konto od razu loguje', async () => {
    expect((await fetch(`${base}/api/devices`)).status).toBe(200);
    const res = await fetch(`${base}/api/auth/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'tajnehaslo' }),
    });
    expect(res.status).toBe(200);
    const cookie = cookieOf(res);
    expect(cookie).toMatch(/^sh_session=/);
    expect((await fetch(`${base}/api/devices`)).status).toBe(401);
    expect(await (await fetch(`${base}/api/devices`, { headers: { cookie } })).json()).toEqual({ user: 'admin' });
  });

  it('strona panelu przekierowuje na /login, formularz ustawia sesję i wraca pod adres', async () => {
    await store.create('admin', 'tajnehaslo', 'admin');
    const page = await fetch(`${base}/?tab=energy`, { redirect: 'manual' });
    expect(page.status).toBe(302);
    expect(page.headers.get('location')).toBe('/login?next=%2F%3Ftab%3Denergy');
    expect(page.headers.get('www-authenticate')).toBeNull(); // brak okienka Basic
    expect((await fetch(`${base}/icons/icon-192.png`)).status).toBe(200);

    const loginPage = await fetch(`${base}/login`);
    expect(await loginPage.text()).toContain('name="password"');

    const bad = await login('admin', 'zlehaslo1');
    expect(bad.status).toBe(401);
    expect(await bad.text()).toContain('Nieprawidłowy login lub hasło.');

    const ok = await login('admin', 'tajnehaslo');
    expect(ok.status).toBe(303);
    expect(ok.headers.get('location')).toBe('/?tab=energy');
    const setCookie = ok.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toMatch(/Max-Age=\d+/);
    const cookie = cookieOf(ok);
    expect(await (await fetch(`${base}/`, { headers: { cookie } })).text()).toBe('panel');

    const out = await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { cookie } });
    expect(out.status).toBe(200);
    expect((await fetch(`${base}/api/devices`, { headers: { cookie } })).status).toBe(401);
  });

  it('nagłówek Basic dalej działa dla skryptów', async () => {
    await store.create('admin', 'tajnehaslo', 'admin');
    const authz = 'Basic ' + Buffer.from('admin:tajnehaslo').toString('base64');
    expect(await (await fetch(`${base}/api/devices`, { headers: { authorization: authz } })).json()).toEqual({ user: 'admin' });
  });

  it('zwykły użytkownik nie zarządza kontami ani kopią zapasową; obce Origin odrzucone', async () => {
    await store.create('admin', 'tajnehaslo', 'admin');
    await store.create('dom', 'haslodomu1', 'user');
    const cookie = cookieOf(await login('dom', 'haslodomu1'));
    expect((await fetch(`${base}/api/devices`, { headers: { cookie } })).status).toBe(200);
    expect((await fetch(`${base}/api/backup/export`, { headers: { cookie } })).status).toBe(403);
    expect((await fetch(`${base}/api/auth/users`, { headers: { cookie } })).status).toBe(403);
    const me = await (await fetch(`${base}/api/auth/me`, { headers: { cookie } })).json();
    expect(me).toMatchObject({ auth_enabled: true, user: { username: 'dom', role: 'user' } });
    const csrf = await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { cookie, origin: 'http://evil.example' } });
    expect(csrf.status).toBe(403);
  });

  it('administrator zmienia login konta przez PATCH, konto loguje się nową nazwą', async () => {
    await store.create('admin', 'tajnehaslo', 'admin');
    const dom = await store.create('dom', 'haslodomu1', 'user');
    const cookie = cookieOf(await login('admin', 'tajnehaslo'));
    const res = await fetch(`${base}/api/auth/users/${dom.id}`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'emil' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, user: { id: dom.id, username: 'emil' } });
    expect((await login('emil', 'haslodomu1')).status).toBe(303); // nowy login działa
    expect((await login('dom', 'haslodomu1')).status).toBe(401); // stary już nie
  });

  it('token API (Bearer) loguje bez ciasteczka i bez ochrony CSRF; odwołanie odcina', async () => {
    await store.create('admin', 'tajnehaslo', 'admin');
    const cookie = cookieOf(await login('admin', 'tajnehaslo'));
    const made = await fetch(`${base}/api/auth/tokens`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'CLI' }),
    });
    const { token, info } = (await made.json()) as { token: string; info: { id: string } };
    expect(token).toMatch(/^sht_/);

    const bearer = { authorization: `Bearer ${token}` };
    // Bearer działa na chronionym API bez ciasteczka
    expect(await (await fetch(`${base}/api/devices`, { headers: bearer })).json()).toEqual({ user: 'admin' });
    // obce Origin nie blokuje tokenu (to nie ciasteczko, więc bez CSRF)
    expect((await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { ...bearer, origin: 'http://evil.example' } })).status).toBe(200);
    // zły token → 401
    expect((await fetch(`${base}/api/devices`, { headers: { authorization: 'Bearer sht_zly' } })).status).toBe(401);

    const del = await fetch(`${base}/api/auth/tokens/${info.id}`, { method: 'DELETE', headers: { cookie } });
    expect((await del.json()).success).toBe(true);
    expect((await fetch(`${base}/api/devices`, { headers: bearer })).status).toBe(401);
  });

  it('blokuje logowanie po serii błędnych haseł', async () => {
    await store.create('admin', 'tajnehaslo', 'admin');
    for (let i = 0; i < 5; i++) await login('admin', 'zlehaslo' + i);
    const locked = await login('admin', 'tajnehaslo');
    expect(locked.status).toBe(429);
    expect(await locked.text()).toContain('Za dużo nieudanych prób');
  });
});
