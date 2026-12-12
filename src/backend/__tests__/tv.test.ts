import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import { LgWebosClient } from '../drivers/tv/lg-webos';
import { digestResponse, parseDigest, philipsSignature } from '../drivers/tv/philips';
import { magicPacket, tvCapabilities, tvId } from '../drivers/tv/tv';

describe('Philips JointSPACE', () => {
  it('Digest MD5 zgodny z przykładem z RFC 2617', () => {
    const c = parseDigest('Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"');
    expect(c['realm']).toBe('testrealm@host.com');
    const r = digestResponse(
      'GET',
      '/dir/index.html',
      { user: 'Mufasa', key: 'Circle Of Life' },
      { realm: c['realm'], nonce: c['nonce'], qop: 'auth' },
      '00000001',
      '0a4f113b',
    );
    expect(r).toBe('6629fae49393a05397450978507c4ef1');
  });

  it('podpis parowania: HMAC-SHA1(timestamp + PIN), base64', () => {
    const sig = philipsSignature(1700000000, '1234');
    expect(sig).toMatch(/^[A-Za-z0-9+/]{27}=$/);
    expect(philipsSignature(1700000000, '1234')).toBe(sig);
    expect(philipsSignature(1700000000, '1235')).not.toBe(sig);
  });
});

describe('Telewizory — wspólne', () => {
  it('magic packet WoL: 6×FF + 16×MAC', () => {
    const p = magicPacket('c4:36:6c:cc:eb:8e');
    expect(p.length).toBe(102);
    expect(p.subarray(0, 6).toString('hex')).toBe('ffffffffffff');
    expect(p.subarray(6, 12).toString('hex')).toBe('c4366ccceb8e');
    expect(p.subarray(96, 102).toString('hex')).toBe('c4366ccceb8e');
    expect(() => magicPacket('zly')).toThrow();
  });

  it('funkcje wg marki i API', () => {
    expect(tvCapabilities({ tv_brand: 'lg', tv_api: 'ws', mac_address: 'aa:bb:cc:dd:ee:ff' })).toEqual(expect.arrayContaining(['power_on', 'input', 'toast']));
    expect(tvCapabilities({ tv_brand: 'lg', tv_api: 'ws', mac_address: null })).not.toContain('power_on');
    expect(tvCapabilities({ tv_brand: 'philips', tv_api: '6', mac_address: null })).toEqual(expect.arrayContaining(['ambilight', 'apps']));
    expect(tvCapabilities({ tv_brand: 'philips', tv_api: '5', mac_address: null })).not.toContain('ambilight');
    expect(tvId('c4:36:6c:cc:eb:8e')).toBe('tv_c4366ccceb8e');
  });
});

describe('LG webOS (SSAP)', () => {
  let wss: WebSocketServer | null = null;
  afterEach(() => {
    wss?.close();
    wss = null;
  });

  /** Udaje telewizor: bez klucza najpierw „prompt”, potem rejestracja z kluczem; odpowiada na zapytania. */
  function fakeTv(): Promise<{ port: number; sent: Array<Record<string, unknown>> }> {
    const sent: Array<Record<string, unknown>> = [];
    return new Promise((resolve) => {
      wss = new WebSocketServer({ port: 0, host: '127.0.0.1' }, () => resolve({ port: (wss!.address() as AddressInfo).port, sent }));
      wss.on('connection', (ws: WebSocket) => {
        ws.on('message', (raw) => {
          const m = JSON.parse(String(raw)) as { id: string; type: string; uri?: string; payload?: Record<string, unknown> };
          sent.push(m);
          if (m.type === 'register') {
            if (m.payload?.['client-key'] === 'KLUCZ') {
              ws.send(JSON.stringify({ id: m.id, type: 'registered', payload: { 'client-key': 'KLUCZ' } }));
            } else {
              ws.send(JSON.stringify({ id: m.id, type: 'response', payload: { pairingType: 'PROMPT', returnValue: true } }));
              setTimeout(() => ws.send(JSON.stringify({ id: m.id, type: 'registered', payload: { 'client-key': 'KLUCZ' } })), 30);
            }
          } else if (m.uri === 'ssap://audio/getVolume') {
            ws.send(JSON.stringify({ id: m.id, type: 'response', payload: { returnValue: true, volume: 80, muted: false } }));
            if (m.type === 'subscribe') setTimeout(() => ws.send(JSON.stringify({ id: m.id, type: 'response', payload: { volume: 81, muted: false } })), 20);
          } else if (m.uri === 'ssap://tv/getCurrentChannel') {
            ws.send(JSON.stringify({ id: m.id, type: 'response', payload: { returnValue: false, errorText: 'No information' } }));
          }
        });
      });
    });
  }

  it('parowanie: prompt na ekranie, potem klucz', async () => {
    const tv = await fakeTv();
    const c = new LgWebosClient({ ip: '127.0.0.1', ports: { ws: tv.port, wss: 1 }, pairTimeoutMs: 2000 });
    let prompted = false;
    await c.connect(() => (prompted = true));
    expect(prompted).toBe(true);
    expect(c.clientKey).toBe('KLUCZ');
    expect(c.transport).toBe('ws');
    c.close();
  });

  it('zapisany klucz, zapytanie, subskrypcja i błąd telewizora', async () => {
    const tv = await fakeTv();
    const c = new LgWebosClient({ ip: '127.0.0.1', clientKey: 'KLUCZ', ports: { ws: tv.port, wss: 1 } });
    await c.connect();
    expect(await c.request('ssap://audio/getVolume')).toMatchObject({ volume: 80 });
    const updates: number[] = [];
    c.subscribe('ssap://audio/getVolume', (p) => updates.push(Number(p['volume'])));
    await new Promise((r) => setTimeout(r, 80));
    expect(updates).toEqual([80, 81]);
    await expect(c.request('ssap://tv/getCurrentChannel')).rejects.toThrow('No information');
    const reg = tv.sent.find((m) => m['type'] === 'register') as { payload: Record<string, unknown> };
    expect(reg.payload['client-key']).toBe('KLUCZ');
    c.close();
  });
});

describe('Android TV Remote v2', () => {
  it('protobuf: kodowanie, dekodowanie i ramkowanie', async () => {
    const { decode, fBytes, fInt, frame, Framer, getInt, getMsg, getStr, msg } = await import('../drivers/tv/proto');
    const m = msg(fInt(1, 615), fBytes(2, msg(fBytes(1, 'model'), fInt(3, 1))), fInt(7, 300));
    const d = decode(m);
    expect(getInt(d, 1)).toBe(615);
    expect(getInt(d, 7)).toBe(300);
    expect(getStr(getMsg(d, 2)!, 1)).toBe('model');
    const f = new Framer();
    const both = Buffer.concat([frame(m), frame(fInt(1, 5))]);
    expect(f.push(both.subarray(0, 3))).toEqual([]);
    const out = f.push(both.subarray(3));
    expect(out.length).toBe(2);
    expect(getInt(decode(out[1]), 1)).toBe(5);
  });

  it('parowanie i sterowanie z udawanym telewizorem (TLS)', async () => {
    const tls = await import('node:tls');
    const crypto = await import('node:crypto');
    const { AtvPairing, AtvRemote, generateClientCert, pairingSecret, ATV_KEYS } = await import('../drivers/tv/androidtv');
    const { Framer, decode, fBytes, fInt, frame, getInt, getMsg, msg } = await import('../drivers/tv/proto');
    const tvCreds = await generateClientCert();
    const clientCreds = await generateClientCert();
    const rsa = (pem: string | import('node:crypto').KeyObject) => {
      const key = typeof pem === 'string' ? crypto.createPublicKey(pem) : pem;
      const j = key.export({ format: 'jwk' }) as { n: string; e: string };
      return { n: Buffer.from(j.n, 'base64url'), e: Buffer.from(j.e, 'base64url') };
    };
    const ok = (field: number) => frame(msg(fInt(1, 2), fInt(2, 200), fBytes(field, msg())));
    let code = '';
    const keys: number[] = [];

    // Telewizor — parowanie: po konfiguracji „wyświetla” kod zgodny z certyfikatami obu stron
    const pairSrv = tls.createServer({ cert: tvCreds.cert, key: tvCreds.key, requestCert: true, rejectUnauthorized: false }, (sock) => {
      const fr = new Framer();
      sock.on('data', (chunk: Buffer) => {
        for (const raw of fr.push(chunk)) {
          const m = decode(raw);
          if (m.has(10)) sock.write(ok(11));
          else if (m.has(20)) sock.write(ok(20));
          else if (m.has(30)) {
            const client = rsa(new crypto.X509Certificate(sock.getPeerCertificate().raw).publicKey);
            const tail = 'A1B2';
            const h = pairingSecret(client, rsa(tvCreds.cert), `00${tail}`);
            code = h[0].toString(16).padStart(2, '0').toUpperCase() + tail;
            sock.write(ok(31));
          } else if (m.has(40)) sock.write(ok(41));
        }
      });
      sock.on('error', () => undefined);
    });
    // Telewizor — sterowanie: konfiguracja, aktywacja, stan, odbiór klawiszy
    const remoteSrv = tls.createServer({ cert: tvCreds.cert, key: tvCreds.key, requestCert: true, rejectUnauthorized: false }, (sock) => {
      const fr = new Framer();
      sock.write(frame(fBytes(1, msg(fInt(1, 615), fBytes(2, msg(fBytes(1, 'TV-1'), fBytes(2, 'Philips')))))));
      sock.on('data', (chunk: Buffer) => {
        for (const raw of fr.push(chunk)) {
          const m = decode(raw);
          if (m.has(1)) {
            sock.write(frame(fBytes(2, msg(fInt(1, 1)))));
            sock.write(frame(fBytes(40, msg(fInt(1, 1)))));
            sock.write(frame(fBytes(50, msg(fInt(6, 100), fInt(7, 12)))));
            sock.write(frame(fBytes(20, msg(fBytes(1, msg(fBytes(12, 'com.netflix.ninja')))))));
          }
          const k = getMsg(m, 10);
          if (k) keys.push(getInt(k, 1)!);
        }
      });
      sock.on('error', () => undefined);
    });
    const listen = (srv: import('node:tls').Server) =>
      new Promise<number>((r) => srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)));
    const pairPort = await listen(pairSrv);
    const remotePort = await listen(remoteSrv);
    try {
      const bad = new AtvPairing('127.0.0.1', clientCreds, pairPort);
      await bad.start();
      await expect(bad.finish('ZZZZZZ')).rejects.toThrow('6 znaków');
      const wrong = code.slice(0, 2) === '00' ? '01A1B2' : '00A1B2';
      await expect(bad.finish(wrong)).rejects.toThrow('Nieprawidłowy kod');
      bad.close();

      const p = new AtvPairing('127.0.0.1', clientCreds, pairPort);
      await p.start();
      await p.finish(code);
      p.close();

      const r = new AtvRemote('127.0.0.1', clientCreds, remotePort);
      await r.connect();
      await new Promise((res) => setTimeout(res, 100));
      expect(r.state).toMatchObject({ power: true, volume: 12, volumeMax: 100, app: 'com.netflix.ninja', vendor: 'Philips', model: 'TV-1' });
      r.key(ATV_KEYS['volume_up']);
      await new Promise((res) => setTimeout(res, 50));
      expect(keys).toEqual([24]);
      r.close();
    } finally {
      pairSrv.close();
      remoteSrv.close();
    }
  }, 30_000);
});
