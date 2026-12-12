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
