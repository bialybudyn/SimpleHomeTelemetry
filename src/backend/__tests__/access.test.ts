import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import { Db } from '../db';
import { AccountStore } from '../accounts';
import { PanelAuth, accountsRouter, loginRouter } from '../auth';
import { filterEvent, restrictedAllows } from '../access';
import { canUse, deviceAllowed, normalizeAccess, type AccountAccess } from '../../app/models/access.models';

const KIDS: AccountAccess = { rooms: ['Pokój Oli'], sections: ['weather'] };
const devices: Record<string, { room: string | null; category?: string }> = {
  lampa: { room: 'pokój oli' },
  salon: { room: 'Salon' },
  bezpokoju: { room: null },
  glowica: { room: 'pokój oli', category: 'climate' },
};
const lookup = (id: string) => devices[id] as { room: string | null; category?: 'climate' } | undefined;

describe('dostęp do pomieszczeń — reguły', () => {
  it('normalizuje dane z formularza', () => {
    expect(normalizeAccess(null)).toBeNull();
    expect(normalizeAccess({ rooms: [' Salon ', 'salon', 5, ''], sections: ['cctv', 'nieznany'] })).toEqual({ rooms: ['Salon'], sections: ['cctv'] });
    expect(normalizeAccess({})).toEqual({ rooms: [], sections: [] });
  });

  it('urządzenia tylko z przypisanych pomieszczeń (bez względu na wielkość liter)', () => {
    expect(deviceAllowed(KIDS, devices['lampa'])).toBe(true);
    expect(deviceAllowed(KIDS, devices['salon'])).toBe(false);
    expect(deviceAllowed(KIDS, devices['bezpokoju'])).toBe(false);
    expect(deviceAllowed(null, devices['salon'])).toBe(true);
    expect(canUse(KIDS, 'weather')).toBe(true);
    expect(canUse(KIDS, 'cctv')).toBe(false);
  });

  it('przepuszcza tylko zapytania z listy', () => {
    const ok = (m: string, p: string, a: AccountAccess = KIDS) => restrictedAllows(a, m, p, lookup);
    expect(ok('GET', '/api/devices')).toBe(true);
    expect(ok('POST', '/api/devices/lampa/set')).toBe(true);
    expect(ok('POST', '/api/devices/salon/set')).toBe(false);
    expect(ok('POST', '/api/devices/bezpokoju/set')).toBe(false);
    expect(ok('POST', '/api/devices/nieznane/set')).toBe(false);
    // Głowice/termostaty (kategoria climate) — ukryte i niesterowalne dla nie-admina, nawet w swoim pokoju
    expect(ok('GET', '/api/devices/glowica')).toBe(false);
    expect(ok('POST', '/api/devices/glowica/set')).toBe(false);
    expect(ok('GET', '/api/devices/salon/history')).toBe(false);
    expect(ok('POST', '/api/devices/lampa/rename')).toBe(false);
    expect(ok('POST', '/api/devices/lampa/configure')).toBe(false);
    expect(ok('GET', '/api/floorplan')).toBe(true);
    expect(ok('PUT', '/api/floorplan')).toBe(false);
    expect(ok('GET', '/api/app/latest')).toBe(true);
    expect(ok('GET', '/api/app/download')).toBe(true);
    expect(ok('GET', '/api/app/push-config')).toBe(false);
    expect(ok('GET', '/api/weather/forecast/1')).toBe(true);
    expect(ok('PUT', '/api/weather-alerts')).toBe(false);
    expect(ok('GET', '/api/cctv')).toBe(false);
    expect(ok('GET', '/api/cctv', { rooms: [], sections: ['cctv'] })).toBe(true);
    expect(ok('PUT', '/api/cctv/cameras/x', { rooms: [], sections: ['cctv'] })).toBe(false);
    // Ogrzewanie: nie-admin tylko PODGLĄDA (GET), nie może zmieniać nastawy pieca (control)
    const heat: AccountAccess = { rooms: [], sections: ['heating'] };
    expect(ok('GET', '/api/heating', heat)).toBe(true);
    expect(ok('GET', '/api/heating/piec1/stats', heat)).toBe(true);
    expect(ok('POST', '/api/heating/piec1/control', heat)).toBe(false);
    expect(ok('POST', '/api/heating/piec1/control')).toBe(false);
    expect(ok('POST', '/api/alarm/arm')).toBe(false);
    expect(ok('POST', '/api/alarm/arm', { rooms: [], sections: ['alarm'] })).toBe(true);
    expect(ok('PUT', '/api/alarm/config', { rooms: [], sections: ['alarm'] })).toBe(false);
    expect(ok('GET', '/api/automations')).toBe(false);
    // Czat rodzinny: dla każdego domownika
    expect(ok('GET', '/api/chat/threads')).toBe(true);
    expect(ok('GET', '/api/chat/messages')).toBe(true);
    expect(ok('POST', '/api/chat/send')).toBe(true);
    expect(ok('POST', '/api/chat/read')).toBe(true);
    expect(ok('GET', '/api/chat/usage')).toBe(true);
    expect(ok('POST', '/api/chat/upload')).toBe(true);
    expect(ok('GET', '/api/chat/media/42')).toBe(true);
    // Głos: polecenia dozwolone (zakres pomieszczeń/sekcji pilnuje VoiceService), konfiguracja nie
    expect(ok('GET', '/api/voice')).toBe(true);
    expect(ok('POST', '/api/voice/warmup')).toBe(true);
    expect(ok('POST', '/api/voice/listen')).toBe(true);
    expect(ok('POST', '/api/voice/command')).toBe(true);
    expect(ok('POST', '/api/voice/log')).toBe(true);
    expect(ok('PUT', '/api/voice/rooms')).toBe(false);
    expect(ok('GET', '/api/voice/camera')).toBe(false);
    expect(ok('PUT', '/api/voice/camera')).toBe(false);
    expect(ok('GET', '/api/backup/export')).toBe(false);
    expect(ok('POST', '/api/push/subscribe')).toBe(false);
  });

  it('filtruje zdarzenia na żywo', () => {
    const f = (e: Record<string, unknown>, a: AccountAccess = KIDS) => filterEvent(a, e, lookup);
    expect(f({ type: 'telemetry', device_ieee: 'lampa' })).not.toBeNull();
    expect(f({ type: 'telemetry', device_ieee: 'salon' })).toBeNull();
    expect(f({ type: 'device_updated', device: { room: 'Salon' } })).toBeNull();
    expect(f({ type: 'devices_updated', devices: [{ room: 'Salon' }, { room: 'Pokój Oli' }] })).toEqual({ type: 'devices_updated', devices: [{ room: 'Pokój Oli' }] });
    expect(f({ type: 'alarm_status' })).toBeNull();
    expect(f({ type: 'alarm_status' }, { rooms: [], sections: ['alarm'] })).not.toBeNull();
    expect(f({ type: 'automation_ran' })).toBeNull();
    expect(f({ type: 'system_alert' })).toBeNull();
  });
});

describe('dostęp do pomieszczeń — konta i HTTP', () => {
  let server: Server;
  let base: string;
  let store: AccountStore;
  let admin: string;

  beforeEach(async () => {
    store = new AccountStore(new Db(':memory:'));
    const auth = new PanelAuth(store, { secureCookies: false });
    auth.device = lookup;
    const app = express();
    app.use(loginRouter(auth));
    app.use(auth.middleware());
    app.use(express.json());
    app.use(accountsRouter(auth));
    app.get('/api/devices', (req, res) => res.json({ access: req.account?.access ?? null }));
    app.post('/api/devices/:id/set', (_req, res) => res.json({ ok: true }));
    app.get('/api/automations', (_req, res) => res.json({ ok: true }));
    await new Promise<void>((r) => {
      server = app.listen(0, '127.0.0.1', () => r());
    });
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await store.create('admin', 'tajnehaslo', 'admin');
    admin = 'Basic ' + Buffer.from('admin:tajnehaslo').toString('base64');
  });
  afterEach(() => new Promise<void>((r) => server.close(() => r())));

  const as = (user: string, pass: string) => 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');

  it('administrator tworzy konto dziecka z pokojami; konto widzi tylko swoje', async () => {
    const res = await fetch(`${base}/api/auth/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: admin },
      body: JSON.stringify({ username: 'ola', password: 'haslo-oli', role: 'user', access: KIDS }),
    });
    expect((await res.json()).user.access).toEqual(KIDS);
    const ola = as('ola', 'haslo-oli');
    expect((await fetch(`${base}/api/devices`, { headers: { authorization: ola } })).status).toBe(200);
    expect((await fetch(`${base}/api/devices/lampa/set`, { method: 'POST', headers: { authorization: ola } })).status).toBe(200);
    expect((await fetch(`${base}/api/devices/salon/set`, { method: 'POST', headers: { authorization: ola } })).status).toBe(403);
    expect((await fetch(`${base}/api/automations`, { headers: { authorization: ola } })).status).toBe(403);
    expect((await fetch(`${base}/api/automations`, { headers: { authorization: admin } })).status).toBe(200);
  });

  it('zmiana dostępu działa od razu; administrator nie może mieć ograniczenia', async () => {
    const u = await store.create('ola', 'haslo-oli', 'user');
    expect(u.access).toBeNull();
    const ola = as('ola', 'haslo-oli');
    expect((await fetch(`${base}/api/automations`, { headers: { authorization: ola } })).status).toBe(200);
    const patch = await fetch(`${base}/api/auth/users/${u.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: admin },
      body: JSON.stringify({ access: KIDS }),
    });
    expect(patch.status).toBe(200);
    expect(store.get(u.id)?.access).toEqual(KIDS);
    // Konto Basic jest zapamiętane na 5 min, ale uprawnienia czytamy z bazy przy każdym zapytaniu
    expect((await fetch(`${base}/api/automations`, { headers: { authorization: ola } })).status).toBe(403);

    expect(() => store.setAccess(1, KIDS)).toThrow(/pełny dostęp/);
    store.setRole(u.id, 'admin');
    expect(store.get(u.id)?.access).toBeNull();
  });

  it('kolumna dostępu dochodzi do starej bazy', () => {
    const db = new Db(':memory:');
    db.sql.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE COLLATE NOCASE, hash TEXT NOT NULL, role TEXT NOT NULL, created_at INTEGER NOT NULL, last_login INTEGER)`);
    db.sql.prepare("INSERT INTO users (username, hash, role, created_at) VALUES ('stary', 'x', 'user', 1)").run();
    const s = new AccountStore(db);
    expect(s.list()[0].access).toBeNull();
  });
});
