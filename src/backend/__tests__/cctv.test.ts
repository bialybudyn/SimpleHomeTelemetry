import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Db } from '../db';
import { JpegSplitter } from '../cctv/mjpeg';
import { CctvService, CctvValidationError, STALL_REASON, explainFfmpegError, ffmpegArgs, maskUrl, resolveUrl } from '../cctv/service';

const jpeg = (fill: number, len = 20) => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(len, fill), Buffer.from([0xff, 0xd9])]);

/** Udawany proces ffmpeg: testy piszą do jego stdout/stderr i kończą go ręcznie. */
class FakeProc extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;
  constructor(readonly args: string[]) {
    super();
  }
  kill(): boolean {
    this.killed = true;
    this.finish(null);
    return true;
  }
  finish(code: number | null): void {
    if (this.exitCode !== null) return;
    this.exitCode = code ?? 137;
    this.emit('exit', code);
  }
}

describe('CCTV: podgląd RTSP bez zapisu', () => {
  let db: Db;
  let procs: FakeProc[];
  let cctv: CctvService;

  beforeEach(() => {
    db = new Db(':memory:');
    procs = [];
    cctv = new CctvService(db, {
      // bez prawdziwego wykrywania ONVIF w sieci
      detectPtz: async () => null,
      spawn: (args) => {
        const p = new FakeProc(args);
        procs.push(p);
        return p as unknown as ChildProcess;
      },
    });
  });

  afterEach(() => {
    cctv.stop();
    db.close();
    vi.useRealTimers();
  });

  it('dzieli strumień MJPEG na klatki także na granicy kawałków', () => {
    const s = new JpegSplitter();
    const a = jpeg(1);
    const b = jpeg(2);
    const all = Buffer.concat([Buffer.from([0x00, 0x11]), a, b]);
    expect(s.push(all.subarray(0, 15))).toEqual([]);
    const frames = [...s.push(all.subarray(15, 30)), ...s.push(all.subarray(30))];
    expect(frames).toEqual([a, b]);
  });

  it('ffmpeg pisze tylko na stdout — bez żadnego pliku wyjściowego', () => {
    const args = ffmpegArgs('rtsp://u:p@10.0.0.5/s', 'sub');
    expect(args.slice(-3)).toEqual(['-f', 'image2pipe', 'pipe:1']);
    expect(args.filter((a) => a.startsWith('/') || a.includes('.jpg') || a.includes('.mp4'))).toEqual([]);
    expect(args).toContain('-an');
  });

  it('hasło kamery nie wychodzi z serwera i zostaje przy zapisie zamaskowanego adresu', () => {
    expect(maskUrl('rtsp://admin:tajne@10.0.0.5:554/a')).toBe('rtsp://admin:••••••@10.0.0.5:554/a');
    expect(maskUrl('rtsp://10.0.0.5/a')).toBe('rtsp://10.0.0.5/a');

    const cam = cctv.add({ name: 'Wjazd', url: 'rtsp://admin:tajne@10.0.0.5:554/a' });
    expect(cam.url).toBe('rtsp://admin:••••••@10.0.0.5:554/a');
    expect(JSON.stringify(cctv.cameras())).not.toContain('tajne');

    cctv.update(cam.id, { name: 'Brama', url: cam.url });
    expect(db.getSetting<{ url: string }[]>('cctv_cameras', [])[0].url).toBe('rtsp://admin:tajne@10.0.0.5:554/a');
    // Zmieniony host z zamaskowanym hasłem: trzeba wpisać hasło od nowa
    expect(() => cctv.update(cam.id, { url: 'rtsp://admin:••••••@10.0.0.6:554/a' })).toThrow(CctvValidationError);
    expect(() => resolveUrl('rtsp://a:••••••@h/x', undefined)).toThrow(CctvValidationError);
  });

  it('sprawdza adresy i limit 9 kamer', () => {
    expect(() => cctv.add({ name: 'X', url: 'http://10.0.0.5/a' })).toThrow(/rtsp/);
    expect(() => cctv.add({ name: '', url: 'rtsp://10.0.0.5/a' })).toThrow(/Nazwa/);
    for (let i = 0; i < 9; i++) cctv.add({ name: `K${i}`, url: `rtsp://10.0.0.${i}/a` });
    expect(() => cctv.add({ name: 'K10', url: 'rtsp://10.0.0.10/a' })).toThrow(/9/);
  });

  it('jeden ffmpeg na strumień dla wielu widzów, zatrzymany po odejściu ostatniego', () => {
    vi.useFakeTimers();
    const cam = cctv.add({ name: 'Ogród', url: 'rtsp://10.0.0.5/main', sub_url: 'rtsp://10.0.0.5/sub' });
    const a: Buffer[] = [];
    const b: Buffer[] = [];
    const sa = cctv.subscribe(cam.id, 'sub', (f) => a.push(f));
    const sb = cctv.subscribe(cam.id, 'sub', (f) => b.push(f));
    expect(procs).toHaveLength(1);
    expect(procs[0].args).toContain('rtsp://10.0.0.5/sub');

    procs[0].stdout.write(jpeg(7));
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(cctv.status()[cam.id].sub?.state).toBe('live');

    if ('unsubscribe' in sa) sa.unsubscribe();
    if ('unsubscribe' in sb) sb.unsubscribe();
    expect(procs[0].killed).toBe(false);
    vi.advanceTimersByTime(9000);
    expect(procs[0].killed).toBe(true);
    expect(cctv.status()[cam.id]).toBeUndefined();

    // Powiększenie używa strumienia głównego
    cctv.subscribe(cam.id, 'main', () => undefined);
    expect(procs[1].args).toContain('rtsp://10.0.0.5/main');
  });

  it('licznik pokazuje pełne 30 kl/s', () => {
    vi.useFakeTimers();
    const cam = cctv.add({ name: 'Tele', url: 'rtsp://10.0.0.8/a' });
    cctv.subscribe(cam.id, 'main', () => undefined);
    for (let i = 0; i < 180; i++) {
      procs[0].stdout.write(jpeg(i % 200));
      vi.advanceTimersByTime(1000 / 30);
    }
    expect(cctv.status()[cam.id].main?.fps).toBeGreaterThanOrEqual(29);
    expect(cctv.status()[cam.id].main?.fps).toBeLessThanOrEqual(31);
  });

  it('błąd kamery jest opisany i strumień jest ponawiany', () => {
    vi.useFakeTimers();
    const cam = cctv.add({ name: 'Garaż', url: 'rtsp://10.0.0.7/a' });
    cctv.subscribe(cam.id, 'sub', () => undefined);
    procs[0].stderr.write('[rtsp] method DESCRIBE failed: 401 Unauthorized\n');
    procs[0].finish(1);
    expect(cctv.status()[cam.id].sub?.error).toBe('Kamera odrzuciła login lub hasło.');
    vi.advanceTimersByTime(2500);
    expect(procs).toHaveLength(2);
    expect(explainFfmpegError('Error: spawn ffmpeg ENOENT')).toContain('ffmpeg');
  });

  it('ostrzeżenia dekodera H.264 nie przykrywają prawdziwej przyczyny błędu', () => {
    const warn = '[h264 @ 0x587756b72bc0] time_scale/num_units_in_tick invalid or unsupported (0/1000)';
    expect(explainFfmpegError(`${warn}\n${warn}\n`)).not.toContain('time_scale');
    expect(explainFfmpegError(`[rtsp @ 0x1] method DESCRIBE failed: 401 Unauthorized\n${warn}\n`)).toBe('Kamera odrzuciła login lub hasło.');
    expect(explainFfmpegError(`${STALL_REASON}${warn}\n`)).toMatch(/przestała przysyłać obraz/);
  });

  it('kamera bez znaczników czasu nie gubi wszystkich klatek w filtrze', () => {
    const vf = ffmpegArgs('rtsp://10.0.0.5/s', 'sub')[ffmpegArgs('rtsp://10.0.0.5/s', 'sub').indexOf('-vf') + 1];
    expect(vf).toContain('isnan(t)');
  });

  it('zawieszony strumień zgłasza brak klatek zamiast ostatniego ostrzeżenia ffmpeg', () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cam = cctv.add({ name: 'Taras', url: 'rtsp://admin:tajne@10.0.0.7/a' });
    const res = cctv.subscribe(cam.id, 'sub', () => undefined);
    expect('error' in res).toBe(false);
    procs[0].stderr.write('[h264 @ 0x1] time_scale/num_units_in_tick invalid or unsupported (0/1000)\n');
    vi.advanceTimersByTime(26_000);
    expect(procs[0].killed).toBe(true);
    expect(cctv.status()[cam.id].sub?.error).toMatch(/przestała przysyłać obraz/);
    const logged = (console.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls.flat().join(' ');
    expect(logged).not.toContain('tajne');
  });

  it('test połączenia zwraca jedną klatkę jako obraz', async () => {
    const pending = cctv.test({ url: 'rtsp://10.0.0.9/a' });
    expect(procs[0].args).toContain('-frames:v');
    procs[0].stdout.write(jpeg(3));
    const res = await pending;
    expect(res.success).toBe(true);
    expect(Buffer.from(res.image!, 'base64')).toEqual(jpeg(3));
  });
});

describe('ONVIF PTZ', () => {
  it('serwis: wykrycie zapisuje port, nowy adres kasuje wynik, ręczny wybór zostaje', async () => {
    const { CctvService } = await import('../cctv/service');
    const db = new Db(':memory:');
    const svc = new CctvService(db, { detectPtz: async (url) => (url.includes('ptz') ? { port: 8000 } : null) });
    const cam = svc.add({ name: 'Obrotowa', url: 'rtsp://u:p@10.0.0.9/ptz' });
    await svc.detect(cam.id);
    expect(svc.cameras()[0]).toMatchObject({ ptz: true, onvif_port: 8000 });
    svc.update(cam.id, { url: 'rtsp://u:p@10.0.0.9/stala' });
    await svc.detect(cam.id);
    expect(svc.cameras()[0].ptz).toBe(false);
    expect(svc.cameras()[0].onvif_port).toBeUndefined();
    svc.update(cam.id, { ptz: true });
    expect(svc.cameras()[0].ptz).toBe(true);
    await expect(svc.ptzMove('brak', 1, 0)).rejects.toThrow('Nie ma takiej kamery');
    svc.stop();
    await new Promise((r) => setTimeout(r, 20));
    db.close();
  });

  it('nagłówek WS-Security: PasswordDigest = Base64(SHA1(nonce + created + hasło))', async () => {
    const { wsSecurity } = await import('../cctv/onvif');
    const crypto = await import('node:crypto');
    const nonce = Buffer.from('0123456789abcdef');
    const created = '2026-12-13T15:00:00Z';
    const xml = wsSecurity('sonoff', 'tajne&<', created, nonce);
    const expected = crypto.createHash('sha1').update(Buffer.concat([nonce, Buffer.from(created), Buffer.from('tajne&<')])).digest('base64');
    expect(xml).toContain(`>${expected}</Password>`);
    expect(xml).toContain(`<Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-soap-message-security-1.0#Base64Binary">${nonce.toString('base64')}</Nonce>`);
    expect(xml).toContain('<Username>sonoff</Username>');
  });

  it('adres ONVIF z RTSP (z kodowaniem znaków w haśle)', async () => {
    const { targetFromRtsp } = await import('../cctv/onvif');
    expect(targetFromRtsp('rtsp://sonoff:p%40ss@10.0.0.39:554/av_stream/ch0')).toEqual({ host: '10.0.0.39', port: 80, user: 'sonoff', pass: 'p@ss' });
    expect(targetFromRtsp('http://x')).toBeNull();
  });

  it('wykrycie, ruch, stop i pozycje z udawaną kamerą', async () => {
    const http = await import('node:http');
    const { OnvifPtz, detectPtz } = await import('../cctv/onvif');
    const calls: string[] = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const op = /<s:Body><(\w+)/.exec(body)?.[1] ?? '';
        calls.push(op);
        const xy = /PanTilt x="([^"]+)"/.exec(body);
        if (xy) calls.push(`${op} x=${xy[1]}`);
        if (op !== 'GetSystemDateAndTime' && !body.includes('<Username>u</Username>')) {
          res.statusCode = 401;
          return res.end('<x>NotAuthorized</x>');
        }
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const reply: Record<string, string> = {
          GetSystemDateAndTime: '<tt:UTCDateTime><tt:Date><tt:Year>2026</tt:Year><tt:Month>12</tt:Month><tt:Day>13</tt:Day></tt:Date><tt:Time><tt:Hour>15</tt:Hour><tt:Minute>0</tt:Minute><tt:Second>0</tt:Second></tt:Time></tt:UTCDateTime>',
          GetServices: `<tds:Service><tds:Namespace>http://www.onvif.org/ver10/media/wsdl</tds:Namespace><tds:XAddr>${base}/m</tds:XAddr></tds:Service><tds:Service><tds:Namespace>http://www.onvif.org/ver20/ptz/wsdl</tds:Namespace><tds:XAddr>${base}/p</tds:XAddr></tds:Service>`,
          GetProfiles: '<trt:Profiles token="Main" fixed="true"><tt:Name>Main</tt:Name><tt:PTZConfiguration token="P1"/></trt:Profiles>',
          GetNodes:
            '<tt:URI>http://www.onvif.org/ver10/tptz/PanTiltSpaces/VelocityGenericSpace</tt:URI>' +
            '<tt:AbsolutePanTiltPositionSpace><tt:XRange><tt:Min>-168</tt:Min><tt:Max>174</tt:Max></tt:XRange><tt:YRange><tt:Min>-78</tt:Min><tt:Max>101</tt:Max></tt:YRange></tt:AbsolutePanTiltPositionSpace>',
          GetPresets: '<tptz:Preset token="1"><tt:Name>Brama</tt:Name></tptz:Preset><tptz:Preset token="2"/>',
          SetPreset: '<tptz:PresetToken>3</tptz:PresetToken>',
        };
        res.setHeader('Content-Type', 'application/soap+xml');
        res.end(`<SOAP-ENV:Envelope><SOAP-ENV:Body>${reply[op] ?? '<ok/>'}</SOAP-ENV:Body></SOAP-ENV:Envelope>`);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      await expect(detectPtz('rtsp://u:p@127.0.0.1/x', [1])).rejects.toThrow('nie odpowiada');
      expect(await detectPtz('rtsp://u:p@127.0.0.1/x', [port])).toEqual({ port });
      await expect(detectPtz('rtsp://zly:p@127.0.0.1/x', [port])).rejects.toThrow('login ONVIF');
      const c = new OnvifPtz({ host: '127.0.0.1', port, user: 'u', pass: 'p' });
      const motion: string[] = [];
      c.onMotion = (k) => motion.push(k);
      await c.move(2, -0.5);
      await c.stop();
      await c.gotoPreset('1');
      expect(motion).toEqual(['move', 'stop', 'go']);
      expect(await c.presets()).toEqual([
        { token: '1', name: 'Brama' },
        { token: '2', name: 'Pozycja 2' },
      ]);
      expect(await c.setPreset('Ogród')).toBe('3');
      expect(calls).toContain('ContinuousMove');
      expect(calls).toContain('Stop');
      expect(calls).toContain('ContinuousMove x=1');
      // Odwrócona oś: panel każe „w prawo” (+), kamera dostaje −
      const inv = new OnvifPtz({ host: '127.0.0.1', port, user: 'u', pass: 'p' });
      inv.invertPan = true;
      await inv.move(0.5, 0);
      await inv.absoluteMove(30, 10);
      expect(calls).toContain('ContinuousMove x=-0.5');
      expect(calls).toContain('AbsoluteMove x=-30');
      // Odwrócona oś i granica w dół widoczne w zakresie
      inv.tiltMin = -32;
      expect(await inv.absoluteRange()).toEqual({ panMin: -174, panMax: 168, tiltMin: -32, tiltMax: 101 });
    } finally {
      server.close();
    }
  });
});
