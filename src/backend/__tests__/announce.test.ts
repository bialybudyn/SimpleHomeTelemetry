import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { Db } from '../db';
import { CastFramer, CastSession, encodeCast, type CastConnect } from '../announce/cast';
import { MediaServer } from '../announce/media-server';
import { Announcer, sanitizeAnnounce } from '../announce/service';
import { DEFAULT_ANNOUNCE } from '../../app/models/announce.models';
import type { Device } from '../../app/models/telemetry.models';

/** Udawany Chromecast: odpowiada na zapytania odbiornika i odtwarza „plik” od razu do końca. */
function fakeCast(opts: { loadFails?: boolean; standby?: boolean } = {}) {
  const sent: { ns: string; dest: string; data: Record<string, unknown> }[] = [];
  const framer = new CastFramer();
  let volume = opts.standby ? 0 : 0.7;
  const socket = Object.assign(new EventEmitter(), {
    localAddress: '10.0.0.5',
    destroy() {
      socket.emit('close');
    },
    write(buf: Buffer) {
      for (const m of framer.push(buf)) {
        sent.push({ ns: m.namespace, dest: m.destination, data: m.data });
        const reply = (ns: string, data: Record<string, unknown>, src = m.destination) =>
          setImmediate(() => socket.emit('data', encodeCast(src, 'sender-simplehome', ns, data)));
        const rid = m.data['requestId'];
        const type = m.data['type'];
        const app = { appId: 'CC1AD845', sessionId: 'sess-1', transportId: 'web-7' };
        if (type === 'GET_STATUS') reply(m.namespace, { type: 'RECEIVER_STATUS', requestId: rid, status: { isStandBy: opts.standby === true, volume: { level: volume, muted: false } } });
        if (type === 'SET_VOLUME') {
          volume = (m.data['volume'] as { level: number }).level;
          reply(m.namespace, { type: 'RECEIVER_STATUS', requestId: rid, status: { volume: { level: volume } } });
        }
        if (type === 'LAUNCH') reply(m.namespace, { type: 'RECEIVER_STATUS', requestId: rid, status: { applications: [app] } });
        if (type === 'STOP') reply(m.namespace, { type: 'RECEIVER_STATUS', requestId: rid, status: { applications: [] } });
        if (type === 'LOAD') {
          if (opts.loadFails) reply(m.namespace, { type: 'LOAD_FAILED', requestId: rid });
          else {
            reply(m.namespace, { type: 'MEDIA_STATUS', requestId: rid, status: [{ playerState: 'BUFFERING' }] });
            setTimeout(() => reply(m.namespace, { type: 'MEDIA_STATUS', status: [{ playerState: 'PLAYING' }] }), 5);
            setTimeout(() => reply(m.namespace, { type: 'MEDIA_STATUS', status: [{ playerState: 'IDLE', idleReason: 'FINISHED' }] }), 15);
          }
        }
      }
      return true;
    },
  });
  const connect: CastConnect = async () => socket as never;
  return { sent, connect, volume: () => volume };
}

const tv = (over: Partial<Device> = {}): Device =>
  ({ ieee_address: 'tv1', friendly_name: 'Telewizor w salonie', driver: 'tv', ip_address: '10.0.0.18', mac_address: 'aa:bb:cc:dd:ee:ff', state: 'ON', ...over }) as Device;

describe('Komunikaty głosowe na telewizorze (Chromecast)', () => {
  let db: Db | null = null;
  let media: MediaServer | null = null;
  afterEach(() => {
    db?.close();
    db = null;
    media?.stop();
    media = null;
  });

  it('ramki CastMessage: zakodowane i odczytane z podzielonego strumienia', () => {
    const a = encodeCast('s', 'receiver-0', 'urn:x-cast:com.google.cast.tp.connection', { type: 'CONNECT' });
    const b = encodeCast('s', 'web-1', 'urn:x-cast:com.google.cast.media', { type: 'LOAD', requestId: 3, text: 'zażółć' });
    const all = Buffer.concat([a, b]);
    const f = new CastFramer();
    const out = [...f.push(all.subarray(0, 7)), ...f.push(all.subarray(7, 40)), ...f.push(all.subarray(40))];
    expect(out.map((m) => m.data['type'])).toEqual(['CONNECT', 'LOAD']);
    expect(out[1]).toMatchObject({ destination: 'web-1', namespace: 'urn:x-cast:com.google.cast.media', data: { text: 'zażółć' } });
  });

  it('odtworzenie: odbiornik, plik z napisem, koniec → zamknięcie odbiornika i poprzednia głośność', async () => {
    const fake = fakeCast();
    const s = new CastSession('10.0.0.18', fake.connect);
    await s.open();
    await s.play({ url: 'http://10.0.0.5:8099/m/x.mp3', contentType: 'audio/mpeg', title: 'Alarm', subtitle: 'Drzwi otwarte', volume: 0.4 });
    s.close();
    const types = fake.sent.map((m) => m.data['type']);
    expect(types).toEqual(expect.arrayContaining(['CONNECT', 'GET_STATUS', 'SET_VOLUME', 'LAUNCH', 'LOAD', 'STOP']));
    const load = fake.sent.find((m) => m.data['type'] === 'LOAD')!;
    expect(load.dest).toBe('web-7');
    expect(load.data['media']).toMatchObject({ contentId: 'http://10.0.0.5:8099/m/x.mp3', metadata: { title: 'Alarm', subtitle: 'Drzwi otwarte' } });
    expect(fake.sent.filter((m) => m.data['type'] === 'SET_VOLUME').map((m) => (m.data['volume'] as { level: number }).level)).toEqual([0.4, 0.7]);
    expect(fake.volume()).toBe(0.7);
  });

  it('telewizor w czuwaniu: głośność 0 nie jest „przywracana”, a telewizor wraca do czuwania', async () => {
    db = new Db(':memory:');
    const fake = fakeCast({ standby: true });
    const devices = [tv({ state: 'OFF' })];
    const commands: Record<string, unknown>[] = [];
    const a = new Announcer(
      db,
      {
        byDriver: () => devices,
        get: () => devices[0],
        driverFor: () => ({ sendCommand: async (_d: Device, c: Record<string, unknown>) => (commands.push(c), { success: true, message: '' }) }) as never,
      },
      { synth: async () => Buffer.from('mp3'), voices: () => [], available: () => true },
      { port: 8099, publish: async () => '/m/a.mp3' },
      { castConnect: fake.connect, probe: async () => true },
    );
    a.setSettings({ targets: ['tv1'], volume: 40 });
    await a.say('Test', { wait: true });
    expect(fake.sent.filter((m) => m.data['type'] === 'SET_VOLUME').map((m) => (m.data['volume'] as { level: number }).level)).toEqual([0.4]);
    expect(commands).toEqual([{ state: 'OFF' }]);
  });

  it('telewizor nie pobrał pliku → czytelny błąd, odbiornik i tak zamknięty', async () => {
    const fake = fakeCast({ loadFails: true });
    const s = new CastSession('10.0.0.18', fake.connect);
    await s.open();
    await expect(s.play({ url: 'http://x/m.mp3', contentType: 'audio/mpeg', title: 't' })).rejects.toThrow(/pobrać/);
    expect(fake.sent.some((m) => m.data['type'] === 'STOP')).toBe(true);
    s.close();
  });

  it('serwer plików dla telewizora: tylko opublikowane, losowe nazwy', async () => {
    media = new MediaServer(0, '127.0.0.1');
    const path = await media.publish(Buffer.from('ID3abc'), 'audio/mpeg', 'mp3');
    expect(path).toMatch(/^\/m\/[a-f0-9]{32}\.mp3$/);
    const port = ((media as unknown as { server: { address(): { port: number } } }).server.address()).port;
    const ok = await fetch(`http://127.0.0.1:${port}${path}`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('audio/mpeg');
    expect(await ok.text()).toBe('ID3abc');
    expect((await fetch(`http://127.0.0.1:${port}/m/${'0'.repeat(32)}.mp3`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/api/devices`)).status).toBe(404);
  });

  it('powiedz: synteza raz, Wake-on-LAN gdy Chromecast milczy, link z adresem serwera w sieci TV', async () => {
    db = new Db(':memory:');
    const fake = fakeCast();
    const devices = [tv({ state: 'OFF' })];
    let awake = false;
    const woke: string[] = [];
    const published: string[] = [];
    const synth: string[] = [];
    const a = new Announcer(
      db,
      { byDriver: () => devices, get: (id: string) => devices.find((d) => d.ieee_address === id) },
      { synth: async (t: string) => (synth.push(t), Buffer.from('mp3')), voices: () => ['pl_PL-gosia-medium'], available: () => true },
      { port: 8099, publish: async () => (published.push('x'), '/m/abc.mp3') },
      {
        castConnect: fake.connect,
        probe: async () => awake,
        wake: async (mac) => {
          woke.push(mac);
          awake = true;
        },
        wakeWaitMs: 5000,
      },
    );
    await expect(a.say('Obiad gotowy')).rejects.toThrow(/Wybierz telewizor/);
    a.setSettings({ targets: ['tv1'], volume: 30 });
    await a.say('  Obiad   gotowy ', { wait: true });
    expect(synth).toEqual(['Obiad gotowy']);
    expect(woke).toEqual(['aa:bb:cc:dd:ee:ff']);
    const load = fake.sent.find((m) => m.data['type'] === 'LOAD')!;
    expect((load.data['media'] as { contentId: string }).contentId).toBe('http://10.0.0.5:8099/m/abc.mp3');
    expect((fake.sent.find((m) => m.data['type'] === 'SET_VOLUME')!.data['volume'] as { level: number }).level).toBe(0.3);
  }, 10_000);

  it('alarmy: tylko gdy włączone, bez powtórek co chwilę i nie w ciszy nocnej', () => {
    db = new Db(':memory:');
    let now = new Date(2026, 11, 15, 12, 0);
    const said: string[] = [];
    const a = new Announcer(db, { byDriver: () => [tv()], get: () => tv() }, { synth: async () => Buffer.from(''), voices: () => [], available: () => true }, { port: 1, publish: async () => '' }, { now: () => now });
    a.say = (async (text: string) => {
      said.push(text);
      return { targets: ['tv1'] };
    }) as typeof a.say;
    const dev = { ieee_address: 'door', friendly_name: 'Drzwi wejściowe' };
    a.onAlarm(dev, 'Otwarte.');
    expect(said).toEqual([]);
    a.setSettings({ targets: ['tv1'], alarms: true, quiet_from: '22:00', quiet_to: '07:00' });
    a.onAlarm(dev, 'Otwarte.');
    a.onAlarm(dev, 'Otwarte.');
    expect(said).toEqual(['Uwaga, alarm. Drzwi wejściowe: Otwarte.']);
    now = new Date(2026, 11, 15, 23, 0);
    a.onAlarm(dev, 'Zamknięte');
    expect(said).toHaveLength(1);
  });

  it('walidacja ustawień', () => {
    expect(() => sanitizeAnnounce({ voice: 'en_US-x' }, DEFAULT_ANNOUNCE, ['pl_PL-gosia-medium'])).toThrow(/głos/);
    expect(() => sanitizeAnnounce({ volume: 150 }, DEFAULT_ANNOUNCE, [])).toThrow(/Głośność/);
    expect(() => sanitizeAnnounce({ quiet_from: '22:00' }, DEFAULT_ANNOUNCE, [])).toThrow(/obie/);
    expect(sanitizeAnnounce({ volume: null, quiet_from: '22:00', quiet_to: '7:00', alarms: true }, DEFAULT_ANNOUNCE, [])).toMatchObject({ volume: null, quiet_to: '07:00', alarms: true });
  });
});

describe('Dźwięk z kamerą Sonoff (sygnalizacja WebRTC)', () => {
  it('przekazuje ofertę, kandydatów i polecenia; odrzuca resztę', async () => {
    const { CctvService } = await import('../cctv/service');
    const db = new Db(':memory:');
    const calls: [string, Record<string, unknown>][] = [];
    const cctv = new CctvService(db, {
      sonoff: () => ({ call: async (m: string, p: Record<string, unknown>) => (calls.push([m, p]), { data: { type: 'answer', sdp: 'v=0 x' } }) }) as never,
    });
    const cam = cctv.add({ name: 'PT2', url: 'rtsp://u:p@10.0.0.39:554/x', sonoff_password: 'haslo1234' });
    const sid = 'local_abc123';
    await expect(cctv.sonoffTalk(cam.id, { sessionId: sid, kind: 'sdp', data: { type: 'offer', sdp: 'v=0\r\nm=audio' } })).resolves.toMatchObject({ data: { type: 'answer' } });
    await cctv.sonoffTalk(cam.id, { sessionId: sid, kind: 'ice', data: { candidate: 'candidate:1 1 udp 1 10.0.0.5 5000 typ host', sdpMid: '1', sdpMLineIndex: 1 } });
    await cctv.sonoffTalk(cam.id, { sessionId: sid, kind: 'action', data: { action: 'unmute' } });
    expect(calls.map(([m, p]) => `${m}:${String(p['msgType'] ?? p['action'])}`)).toEqual(['Webrtc.SetConfig:sdp', 'Webrtc.SetConfig:ice', 'LiveStream.SetConfig:unmute']);
    await expect(cctv.sonoffTalk(cam.id, { sessionId: 'zly id', kind: 'sdp', data: {} })).rejects.toThrow(/sesji/);
    await expect(cctv.sonoffTalk(cam.id, { sessionId: sid, kind: 'action', data: { action: 'reboot' } })).rejects.toThrow(/Nieznane/);
    const plain = cctv.add({ name: 'Inna', url: 'rtsp://u:p@10.0.0.40:554/x' });
    await expect(cctv.sonoffTalk(plain.id, { sessionId: sid, kind: 'status' })).rejects.toThrow(/hasło/);
    db.close();
  });
});

describe('Sonoff: obrót obrazu o 180°', () => {
  it('przełącza obraz w kamerze, odwraca obie osie i lustrzanie zapisane pozycje', async () => {
    const { CctvService } = await import('../cctv/service');
    const db = new Db(':memory:');
    let screen = { watermarkDisplay: true, screenFlip: false };
    const sets: Record<string, unknown>[] = [];
    const call = async (m: string, p: Record<string, unknown>) => {
      if (m === 'Screen.GetConfig') return { ...screen };
      if (m === 'Screen.SetConfig') {
        sets.push(p);
        screen = { ...screen, ...(p as typeof screen) };
        return {};
      }
      throw new Error('brak');
    };
    const cctv = new CctvService(db, { sonoff: () => ({ call, apply: undefined, state: async () => ({}) }) as never });
    const { SonoffCamera } = await import('../cctv/sonoff-camera');
    const real = new SonoffCamera('x', 'haslo1234');
    (real as unknown as { call: typeof call }).call = call;
    (cctv as unknown as { sonoffFactory: () => unknown }).sonoffFactory = () => real;
    const cam = cctv.add({ name: 'PT2', url: 'rtsp://u:p@10.0.0.39:554/x', sonoff_password: 'haslo1234', ptz: true });
    db.setSetting('cctv_ptz', { [cam.id]: { presets: [{ id: 'p1', name: 'Brama', pan: 30, tilt: 10 }], tours: [] } });
    (real as unknown as { state: () => Promise<unknown> }).state = async () => ({});
    await cctv.sonoffSet(cam.id, 'screen', { screenFlip: true });
    expect(sets.at(-1)).toEqual({ watermarkDisplay: true, screenFlip: true });
    expect(cctv.cameras()[0].ptz_invert_pan).toBe(true);
    expect(cctv.cameras()[0].ptz_invert_tilt).toBe(true);
    expect((db.getSetting<Record<string, { presets: { pan: number; tilt: number }[] }>>('cctv_ptz', {})[cam.id]).presets[0]).toMatchObject({ pan: -30, tilt: -10 });
    // Ta sama wartość jeszcze raz: bez zmian w sterowaniu
    await cctv.sonoffSet(cam.id, 'screen', { screenFlip: true });
    expect(cctv.cameras()[0].ptz_invert_pan).toBe(true);
    await cctv.sonoffSet(cam.id, 'screen', { watermarkDisplay: false });
    expect(sets.at(-1)).toEqual({ watermarkDisplay: false, screenFlip: true });
    expect(cctv.cameras()[0].ptz_invert_pan).toBe(true);
    db.close();
  });
});
