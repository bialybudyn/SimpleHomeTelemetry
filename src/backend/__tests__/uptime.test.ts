import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Db } from '../db';
import { UptimeService, sanitizeMonitor, formatDuration } from '../uptime/service';
import { runCheck, tcpCheck, type CheckResult } from '../uptime/checks';
import { jsonPick, newMonitor, statusAccepted, validHost, type UptimeMonitor } from '../../app/models/uptime.models';
import { isPublicPath } from '../auth';

let server: Server;
let base = '';

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/ok') return void res.end('Witaj, system działa');
    if (req.url === '/json') return void res.setHeader('content-type', 'application/json').end(JSON.stringify({ data: { status: 'ok', items: [{ n: 5 }] } }));
    if (req.url === '/redirect') return void res.writeHead(302, { location: '/ok' }).end();
    if (req.url === '/slow') return void setTimeout(() => res.end('late'), 3000);
    res.statusCode = 503;
    res.end('awaria');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const mon = (p: Partial<UptimeMonitor>): UptimeMonitor => ({ ...newMonitor(p.type ?? 'http'), id: 'm1', name: 'Test', ...p });

describe('uptime — sprawdzenia', () => {
  it('HTTP: kod, przekierowanie, słowo kluczowe, JSON', async () => {
    expect((await runCheck(mon({ url: `${base}/ok` }))).ok).toBe(true);
    const bad = await runCheck(mon({ url: `${base}/nope` }));
    expect(bad).toMatchObject({ ok: false, msg: 'Kod HTTP 503' });
    expect((await runCheck(mon({ url: `${base}/nope`, acceptedStatus: '200-299,503' }))).ok).toBe(true);
    expect((await runCheck(mon({ url: `${base}/redirect`, type: 'keyword', keyword: 'działa' }))).ok).toBe(true);
    expect((await runCheck(mon({ url: `${base}/redirect`, maxRedirects: 0 }))).msg).toBe('Kod HTTP 302');
    expect((await runCheck(mon({ url: `${base}/ok`, type: 'keyword', keyword: 'działa', invertKeyword: true }))).ok).toBe(false);
    expect((await runCheck(mon({ url: `${base}/json`, type: 'json', jsonPath: 'data.status', expectedValue: 'ok' }))).ok).toBe(true);
    const j = await runCheck(mon({ url: `${base}/json`, type: 'json', jsonPath: 'data.items[0].n', expectedValue: '6' }));
    expect(j.ok).toBe(false);
    expect(j.msg).toContain('= 5');
    const slow = await runCheck(mon({ url: `${base}/slow`, timeout: 1 }));
    expect(slow.ok).toBe(false);
    expect(slow.msg).toContain('Przekroczono czas');
  });

  it('TCP: otwarty i zamknięty port', async () => {
    const port = (server.address() as AddressInfo).port;
    expect((await tcpCheck('127.0.0.1', port, 2)).ok).toBe(true);
    const closed = await tcpCheck('127.0.0.1', 1, 2);
    expect(closed.ok).toBe(false);
    expect(closed.msg).toContain('ECONNREFUSED');
  });

  it('pomocnicze: kody, ścieżka JSON, host, czas', () => {
    expect(statusAccepted(204, '200-299')).toBe(true);
    expect(statusAccepted(301, '200-299, 301')).toBe(true);
    expect(statusAccepted(404, '200-299')).toBe(false);
    expect(jsonPick({ a: [{ b: 1 }] }, '$.a[0].b')).toBe(1);
    expect(validHost('-c 100')).toBe(false);
    expect(validHost('router.lan')).toBe(true);
    expect(formatDuration(3 * 3600_000 + 5 * 60_000)).toBe('3 h 5 min');
  });

  it('walidacja monitora', () => {
    expect(() => sanitizeMonitor({ type: 'http', name: 'x', url: 'ftp://a' })).toThrow(/http/);
    expect(() => sanitizeMonitor({ type: 'ping', name: 'x', hostname: '-f host' })).toThrow(/hosta/);
    expect(() => sanitizeMonitor({ type: 'tcp', name: 'x', hostname: 'nas' })).toThrow(/port/);
    const p = sanitizeMonitor({ type: 'push', name: 'Kopia', interval: 5 });
    expect(p.pushToken).toMatch(/^[0-9a-f]{32}$/);
    expect(p.interval).toBe(20);
  });

  it('trasa push jest publiczna', () => {
    expect(isPublicPath('/api/uptime/push/abc')).toBe(true);
    expect(isPublicPath('/api/uptime')).toBe(false);
  });
});

describe('uptime — usługa', () => {
  function setup(results: CheckResult[]) {
    const db = new Db(':memory:');
    const sent: { level: string; subject: string; message: string }[] = [];
    let t = 1_000_000;
    const svc = new UptimeService(db, {
      notify: (level, subject, message) => sent.push({ level, subject, message }),
      check: async () => results.shift() ?? { ok: true, ping: 1, msg: 'OK' },
      now: () => (t += 60_000),
    });
    return { db, svc, sent };
  }
  const ok: CheckResult = { ok: true, ping: 12, msg: '200' };
  const bad: CheckResult = { ok: false, ping: null, msg: 'Połączenie odrzucone' };

  it('ponowne próby, powiadomienie o awarii i powrocie, uptime', async () => {
    const { svc, sent } = setup([ok, bad, bad, bad, ok]);
    const m = svc.create({ type: 'http', name: 'NAS', url: 'http://nas.lan', retries: 1 });
    expect((await svc.checkNow(m)).status).toBe(1);
    expect((await svc.checkNow(m)).status).toBe(2); // pierwsza porażka = oczekuje
    expect(sent).toHaveLength(0);
    expect((await svc.checkNow(m)).status).toBe(0);
    expect(sent[0]).toMatchObject({ level: 'critical', subject: '🔴 NAS — niedostępna' });
    await svc.checkNow(m); // dalej awaria — bez powtórki
    expect(sent).toHaveLength(1);
    expect((await svc.checkNow(m)).status).toBe(1);
    expect(sent[1].subject).toBe('🟢 NAS — działa');
    expect(sent[1].message).toContain('po 3 min przerwy');
    const st = svc.status(m);
    expect(st.uptime24h).toBe(60);
    expect(st.beats.map((b) => b.status)).toEqual([1, 2, 0, 0, 1]);
  });

  it('odwrócony wynik i brak powiadomień, gdy wyłączone', async () => {
    const { svc, sent } = setup([bad]);
    const m = svc.create({ type: 'tcp', name: 'Telnet zamknięty', hostname: 'router', port: 23, upsideDown: true, notify: false });
    expect((await svc.checkNow(m)).status).toBe(1);
    const m2 = svc.create({ type: 'ping', name: 'X', hostname: 'x', retries: 0, notify: false });
    expect((await svc.checkNow(m2)).status).toBe(1);
    expect(sent).toHaveLength(0);
  });

  it('push: zgłoszenie zapisuje wynik, nieznany token odrzucony', () => {
    const { svc } = setup([]);
    const m = svc.create({ type: 'push', name: 'Kopia', interval: 3600 });
    expect(svc.push('zly', {})).toBe(false);
    expect(svc.push(m.pushToken, { msg: 'backup ok', ping: '42' })).toBe(true);
    expect(svc.status(m)).toMatchObject({ status: 1, msg: 'backup ok', ping: 42 });
  });

  it('łącze: awaria po dwóch złych wynikach, powrót z czasem przerwy, zmiana IP', async () => {
    const db = new Db(':memory:');
    const sent: string[] = [];
    let t = 0;
    let net = true;
    let ip = '1.2.3.4';
    const svc = new UptimeService(db, {
      notify: (_l, subject, message) => sent.push(`${subject}: ${message}`),
      ping: async (host) => ({ ok: host === '10.0.0.1' || net, ping: 5, msg: 'x' }),
      dns: async () => ({ ok: net, ping: 3, msg: 'x' }),
      trace: async () => {
        if (!net) throw new Error('offline');
        return { ip, colo: 'WAW', ms: 20 };
      },
      gateway: () => '10.0.0.1',
      now: () => (t += 60_000),
    });
    expect((await svc.checkLink()).publicIp).toBe('1.2.3.4');
    net = false;
    await svc.checkLink();
    expect(sent).toHaveLength(0);
    const down = await svc.checkLink();
    expect(down.state).toBe('down');
    expect(down.reason).toContain('Router działa');
    expect(sent[0]).toContain('Brak internetu');
    net = true;
    ip = '5.6.7.8';
    await svc.checkLink();
    expect(sent[1]).toContain('Internet wrócił');
    expect(sent[1]).toContain('2 min');
    expect(sent[2]).toContain('1.2.3.4 → 5.6.7.8');
    const o = svc.outages(5);
    expect(o).toHaveLength(1);
    expect(o[0].end).not.toBeNull();
    expect(svc.overview().linkBeats.internet.map((b) => b.status)).toEqual([1, 0, 0, 1]);
  });

  it('pomiar prędkości: zapis i próg', async () => {
    const db = new Db(':memory:');
    const sent: string[] = [];
    const svc = new UptimeService(db, {
      notify: (_l, s, m) => sent.push(`${s}: ${m}`),
      speedtest: async () => ({ download: 40, upload: 9.5, ping: 11, jitter: 1, server: 'Cloudflare WAW', ip: '1.2.3.4' }),
    });
    svc.updateSettings({ minDownload: 100 });
    const r = await svc.speedtest(true);
    expect(r).toMatchObject({ download: 40, upload: 9.5, manual: true, error: null });
    expect(sent[0]).toContain('pobieranie 40 Mb/s (próg 100)');
    expect(svc.overview().speed.last?.id).toBe(r.id);
  });
});
