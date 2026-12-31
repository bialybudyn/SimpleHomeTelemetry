import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  CameraListener,
  DEFAULT_CAMERA_LISTEN,
  PTZ_QUIET_AFTER_MS,
  PTZ_QUIET_GO_MS,
  loadCameraListen,
  samePhrase,
  sanitizeCameraListen,
  stripWake,
  type CameraListenSettings,
} from '../voice/camera-listener';
import type { CameraConfig } from '../cctv/service';

class FakeProc extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  written: Buffer[] = [];
  killed = false;
  constructor() {
    super();
    this.stdin.on('data', (d: Buffer) => this.written.push(d));
  }
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(over: Partial<CameraListenSettings> = {}, active = true, extra: { keepWarm?: boolean } = {}) {
  let settings: CameraListenSettings = { ...DEFAULT_CAMERA_LISTEN, enabled: true, camera_ids: ['c1'], reply_tv: true, ...over };
  const procs: { cmd: string; args: string[]; p: FakeProc }[] = [];
  const clock = { t: 1_000_000 };
  const handle = vi.fn(async (text: string) => ({ ok: true, reply: `OK: ${text}`, intent: 'power', devices: text.includes('telewizor') ? ['tv1'] : [] }));
  const say = vi.fn(async () => undefined);
  const cams = [
    { id: 'c1', name: 'Sonoff PTZ', url: 'rtsp://u:tajne@10.0.0.9/av', sub_url: '', enabled: true } as CameraConfig,
    { id: 'c2', name: 'Tele', url: 'rtsp://u:tajne@10.0.0.10/profile2', sub_url: '', enabled: true } as CameraConfig,
  ];
  const l = new CameraListener({
    getSettings: () => settings,
    saveSettings: (s) => (settings = s),
    cameras: () => cams,
    isActive: () => active,
    now: () => clock.t,
    sttAvailable: () => true,
    grammar: async () => ['zgaś', 'światło', 'salonie'],
    handle,
    say,
    python: 'python3',
    libDir: '/x',
    modelDir: '/',
    ...extra,
    spawn: (cmd, args) => {
      const p = new FakeProc();
      procs.push({ cmd, args, p });
      return p as never;
    },
  });
  return { l, procs, handle, say, clock, get settings() { return settings; } };
}

describe('nasłuch „hej dom” w kamerze', () => {
  it('stripWake: „hbo” na początku to przesłyszane „hej dom”', () => {
    expect(stripWake('hej dom hbo obróć kamerę na korytarz')).toBe('obróć kamerę na korytarz');
    expect(stripWake('hbo światło jadalnię')).toBe('światło jadalnię');
    expect(stripWake('hej dom włącz hbo')).toBe('włącz hbo');
  });

  it('stripWake: usuwa „hej dom” i to, co przed nim', () => {
    expect(stripWake('hej dom zgaś światło w salonie')).toBe('zgaś światło w salonie');
    expect(stripWake('[unk] telewizor hej dom włącz kino')).toBe('włącz kino');
    expect(stripWake('hej dom')).toBe('');
    expect(stripWake('zgaś światło')).toBe('zgaś światło');
    expect(stripWake('dom włącz telewizor')).toBe('włącz telewizor');
    // przypadkowe słowo przed czasownikiem odpada, ale tylko jedno i nie czasownik
    expect(stripWake('video wyłącz światła')).toBe('wyłącz światła');
    expect(stripWake('dom idę zapal światło w kuchni')).toBe('zapal światło w kuchni');
    expect(stripWake('włącz gniazdko zapal dwa')).toBe('włącz gniazdko zapal dwa');
    expect(stripWake('wyłącz zapal')).toBe('wyłącz zapal');
  });

  it('ustawienia: tylko znane wartości', () => {
    const s = sanitizeCameraListen({ enabled: 'tak', camera_ids: ['  c1 ', 'c1', 5, 'c2'], sensitivity: 'max', reply_tv: false, gain_db: { c1: '18', c2: 99, c3: -5, c4: 'x' } }, DEFAULT_CAMERA_LISTEN);
    expect(s).toEqual({ enabled: false, camera_ids: ['c1', 'c2'], reply_tv: false, sensitivity: 'normal', gain_db: { c1: 18, c2: 30 }, noise_filter: true });
    // stary zapis z jedną kamerą
    expect(loadCameraListen({ enabled: true, camera_id: 'c1', reply_tv: false, sensitivity: 'high' })).toEqual({ enabled: true, camera_ids: ['c1'], reply_tv: false, sensitivity: 'high', gain_db: {}, noise_filter: true });
    expect(loadCameraListen({ enabled: true, camera_id: null })).toEqual({ ...DEFAULT_CAMERA_LISTEN, enabled: true });
    expect(DEFAULT_CAMERA_LISTEN.reply_tv).toBe(false);
    expect(sanitizeCameraListen({ noise_filter: false }, DEFAULT_CAMERA_LISTEN).noise_filter).toBe(false);
    expect(sanitizeCameraListen({ noise_filter: 'x' }, { ...DEFAULT_CAMERA_LISTEN, noise_filter: false }).noise_filter).toBe(true);
  });

  it('filtr szumu WebRTC: kamera z filtrem (wyłącznik w ustawieniach), przeglądarka bez — ma własny', async () => {
    const { l, procs } = setup();
    l.start();
    const args = procs[0].args;
    expect(args[args.length - 1]).toBe('1');
    const script = args[args.indexOf('-c') + 1];
    expect(script).toContain('from webrtc_noise_gain import AudioProcessor');
    expect(script).toContain('AudioProcessor(12, 3)');
    // filtr przed czuwaniem i poleceniem; po ramce R od nowa
    expect(script.indexOf('payload = clean(payload)')).toBeLessThan(script.indexOf('if mode == "wake":\n        utt += payload'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    procs[0].p.stdout.write('{"ready": true, "filter": false}\n');
    await flush();
    expect(warn.mock.calls.flat().join(' ')).toContain('filtr szumu WebRTC niedostępny');
    expect(l.info().cameras[0].noise_filter).toBe(false);
    warn.mockRestore();
    const b = l.openBrowser('Telefon', null, { ready: () => undefined, wake: () => undefined, result: () => undefined, error: () => undefined });
    const bargs = procs[procs.length - 1].args;
    expect(bargs[bargs.length - 1]).toBe('0');
    b.close();
    l.stop();
    const off = setup({ noise_filter: false });
    off.l.start();
    expect(off.procs[0].args[off.procs[0].args.length - 1]).toBe('0');
    off.l.stop();
  });

  it('uruchamia Vosk, po gotowości słownik i ffmpeg tylko z dźwiękiem; polecenie → wykonanie i odpowiedź na TV', async () => {
    const { l, procs, handle, say } = setup();
    l.start();
    expect(procs).toHaveLength(1);
    const worker = procs[0].p;
    expect(procs[0].args).toContain('0.75');
    worker.stdout.write('{"ready": true}\n');
    await flush();
    await flush();
    // słownik: ramka G + JSON z „hej” i „dom”
    const g = Buffer.concat(worker.written);
    expect(g.subarray(0, 1).toString()).toBe('G');
    expect(JSON.parse(g.subarray(5).toString())).toEqual(expect.arrayContaining(['zgaś', 'hej', 'dom']));
    // ffmpeg: bez obrazu, PCM 16 kHz mono na stdout
    expect(procs).toHaveLength(2);
    const ff = procs[1];
    expect(ff.args).toEqual(expect.arrayContaining(['-vn', '-ar', '16000', '-ac', '1', 's16le', 'rtsp://u:tajne@10.0.0.9/av']));
    // dźwięk z kamery trafia do Vosk jako ramka A
    worker.written = [];
    ff.p.stdout.write(Buffer.alloc(640));
    await flush();
    const a = Buffer.concat(worker.written);
    expect(a.subarray(0, 1).toString()).toBe('A');
    expect(a.readUInt32LE(1)).toBe(640);
    expect(l.info().state).toBe('listening');

    worker.stdout.write('{"wake": true}\n');
    worker.stdout.write('{"command": "hej dom zgaś światło w salonie", "free": ""}\n');
    await flush();
    await flush();
    expect(handle).toHaveBeenCalledWith('zgaś światło w salonie', 'camera', null);
    expect(say).toHaveBeenCalledWith('OK: zgaś światło w salonie', []);
    const info = l.info();
    expect(info.last_wake).not.toBeNull();
    expect(info.history[0]).toMatchObject({ camera: 'Sonoff PTZ', heard: 'zgaś światło w salonie', ok: true });
    expect(info.cameras).toEqual([expect.objectContaining({ id: 'c1', name: 'Sonoff PTZ', state: 'listening' })]);
    l.stop();
    expect(worker.killed && ff.p.killed).toBe(true);
  });

  it('długi ciąg słów (rozmowa w tle) nie jest wykonywany', async () => {
    const { l, procs, handle } = setup({ reply_tv: false });
    l.start();
    procs[0].p.stdout.write('{"command": "hej dom emily obróć dobry dziewiątej pracuje jaki się okno zacznij lampę albercie luna trybie salonem", "free": ""}\n');
    await flush();
    await flush();
    expect(handle).not.toHaveBeenCalled();
    expect(l.info().history[0]).toMatchObject({ ok: false, reply: expect.stringContaining('za dużo słów') });
  });

  it('samo „hej dom” bez polecenia nic nie wykonuje; przypomnienie bierze rozpoznanie swobodne', async () => {
    const { l, procs, handle } = setup({ reply_tv: false });
    l.start();
    const worker = procs[0].p;
    worker.stdout.write('{"command": "hej dom", "free": "hej dom"}\n');
    await flush();
    expect(handle).not.toHaveBeenCalled();
    worker.stdout.write('{"command": "przypomnij", "free": "hej dom przypomnij mi za godzinę o praniu"}\n');
    await flush();
    await flush();
    expect(handle).toHaveBeenCalledWith('przypomnij mi za godzinę o praniu', 'camera', null);
    l.stop();
  });

  it('odpowiedź nie idzie na telewizor, którego dotyczyło polecenie', async () => {
    const { l, procs, say } = setup();
    l.start();
    procs[0].p.stdout.write('{"command": "hej dom wyłącz telewizor", "free": ""}\n');
    await flush();
    await flush();
    expect(say).toHaveBeenCalledWith('OK: wyłącz telewizor', ['tv1']);
    l.stop();
  });

  it('kamera poza harmonogramem albo nasłuch wyłączony → nic nie działa', () => {
    const a = setup({}, false);
    a.l.start();
    expect(a.procs).toHaveLength(0);
    expect(a.l.info().state).toBe('off');
    a.l.stop();
    const b = setup({ enabled: false });
    b.l.start();
    expect(b.procs).toHaveLength(0);
    b.l.stop();
  });

  it('włączenie bez kamery jest odrzucane; po zapisie nasłuch startuje od nowa', () => {
    const t = setup({ enabled: false });
    expect(() => t.l.setSettings({ enabled: true, camera_ids: [] })).toThrow(/kamerę/);
    expect(() => t.l.setSettings({ enabled: true, camera_ids: ['c1', 'nie-ma'] })).toThrow(/Nie ma/);
    t.l.setSettings({ enabled: true, camera_ids: ['c1'], sensitivity: 'high' });
    expect(t.procs).toHaveLength(1);
    expect(t.procs[0].args).toContain('0.55');
    t.l.stop();
  });

  it('ffmpeg kończy się → błąd i ponowienie później, bez hasła w komunikacie', async () => {
    const { l, procs } = setup();
    l.start();
    procs[0].p.stdout.write('{"ready": true}\n');
    await flush();
    await flush();
    procs[1].p.stderr.write('Output file #0 does not contain any stream\n');
    procs[1].p.emit('close', 1);
    const info = l.info();
    expect(info.state).toBe('error');
    expect(info.cameras[0].message).toMatch(/nie przysyła dźwięku/);
    expect(JSON.stringify(info)).not.toContain('tajne');
    expect(procs[0].p.killed).toBe(true);
    l.check();
    expect(procs).toHaveLength(2); // jeszcze nie ponawia
    l.stop();
  });

  it('dwie kamery: każda ma własny Vosk i ffmpeg; ta sama wypowiedź z obu wykonuje się raz', async () => {
    const { l, procs, handle, clock } = setup({ camera_ids: ['c1', 'c2'], reply_tv: false });
    l.start();
    expect(procs).toHaveLength(2);
    const [w1, w2] = [procs[0].p, procs[1].p];
    w1.stdout.write('{"ready": true}\n');
    w2.stdout.write('{"ready": true}\n');
    await flush();
    await flush();
    const ffs = procs.slice(2);
    expect(ffs.map((f) => f.args.find((a) => a.startsWith('rtsp')))).toEqual(['rtsp://u:tajne@10.0.0.9/av', 'rtsp://u:tajne@10.0.0.10/profile2']);
    // dźwięk z Tele idzie tylko do jej procesu
    w1.written = [];
    w2.written = [];
    ffs[1].p.stdout.write(Buffer.alloc(320));
    await flush();
    expect(w1.written).toHaveLength(0);
    expect(Buffer.concat(w2.written).readUInt32LE(1)).toBe(320);
    expect(l.info().cameras.map((c) => c.state)).toEqual(['starting', 'listening']);
    expect(l.info().state).toBe('listening');

    w1.stdout.write('{"command": "hej dom zgaś światło w salonie", "free": ""}\n');
    w2.stdout.write('{"command": "hej dom zgaś światło salonie", "free": ""}\n');
    await flush();
    await flush();
    expect(handle).toHaveBeenCalledTimes(1);
    // inne polecenie z drugiej kamery — wykonuje się
    w2.stdout.write('{"command": "hej dom włącz telewizor", "free": ""}\n');
    await flush();
    await flush();
    expect(handle).toHaveBeenCalledTimes(2);
    expect(l.info().history[0]).toMatchObject({ camera: 'Tele', heard: 'włącz telewizor' });
    // powtórzone przy tej samej kamerze — wykonuje się znowu (kamera nie blokuje sama siebie)
    w1.stdout.write('{"command": "hej dom zgaś światło w salonie", "free": ""}\n');
    await flush();
    await flush();
    expect(handle).toHaveBeenCalledTimes(3);
    // z drugiej kamery po upływie 5 s — też się wykonuje
    clock.t += 6000;
    w2.stdout.write('{"command": "hej dom zgaś światło w salonie", "free": ""}\n');
    await flush();
    await flush();
    expect(handle).toHaveBeenCalledTimes(4);
    l.stop();
    expect(procs.every((p) => p.p.killed)).toBe(true);
  });

  it('obrót kamery: hałas silnika nie trafia do rozpoznawania, po zatrzymaniu nasłuch wraca', async () => {
    const { l, procs, clock } = setup();
    l.start();
    const worker = procs[0].p;
    worker.stdout.write('{"ready": true}\n');
    await flush();
    await flush();
    const ff = procs[1].p;
    const audio = async () => {
      worker.written = [];
      ff.stdout.write(Buffer.alloc(640));
      await flush();
      return worker.written.length;
    };
    expect(await audio()).toBe(1);

    // przejazd do pozycji: cisza przez PTZ_QUIET_GO_MS
    l.ptzMotion('c1', 'go');
    expect(await audio()).toBe(0);
    clock.t += PTZ_QUIET_GO_MS + 1;
    expect(await audio()).toBe(1);

    // ruch ciągły (joystick): cisza do zatrzymania i chwilę po nim
    l.ptzMotion('c1', 'move');
    clock.t += 15_000;
    expect(await audio()).toBe(0);
    l.ptzMotion('c1', 'stop');
    expect(await audio()).toBe(0);
    clock.t += PTZ_QUIET_AFTER_MS + 1;
    expect(await audio()).toBe(1);
    expect(l.info().state).toBe('listening');

    // kamera obraca się sama: długie przesterowanie → porzuca słyszane (R) i chwilowo nie słucha
    const pcm = (amp: number, frames: number, clippedEvery = 1) => {
      const b = Buffer.alloc(frames * 640);
      for (let f = 0; f < frames; f++) for (let i = 0; i < 320; i++) b.writeInt16LE(f % clippedEvery === 0 && i === 7 ? amp : 100, f * 640 + i * 2);
      return b;
    };
    const feed = async (b: Buffer) => {
      worker.written = [];
      ff.stdout.write(b);
      await flush();
      return Buffer.concat(worker.written);
    };
    // głośna mowa tuż przy kamerze: przesterowana co druga ramka przez sekundę — słucha dalej
    expect((await feed(pcm(32767, 50, 2))).subarray(0, 1).toString()).toBe('A');
    const noisy = await feed(pcm(32767, 50));
    expect(noisy.subarray(0, 1).toString()).toBe('R');
    expect(noisy.length).toBe(5);
    expect(await audio()).toBe(0);
    worker.written = [];
    ff.stdout.write(pcm(100, 50)); // cisza wypycha przesterowane ramki z okna
    await flush();
    expect(worker.written).toHaveLength(0);
    clock.t += PTZ_QUIET_AFTER_MS + 1;
    expect(await audio()).toBe(1);

    // obrót innej kamery nie przeszkadza
    l.ptzMotion('c2', 'go');
    expect(await audio()).toBe(1);
  });

  it('odznaczenie kamery zatrzymuje tylko jej nasłuch', () => {
    const { l, procs } = setup({ camera_ids: ['c1', 'c2'] });
    l.start();
    expect(procs).toHaveLength(2);
    l.setSettings({ camera_ids: ['c2'] });
    expect(procs[0].p.killed).toBe(true);
    expect(l.info().cameras.map((c) => c.id)).toEqual(['c2']);
    l.stop();
  });

  it('samePhrase: drobne różnice rozpoznania to ta sama wypowiedź', () => {
    expect(samePhrase('zgaś światło w salonie', 'zgaś światło salonie')).toBe(true);
    expect(samePhrase('zgaś światło w salonie', 'włącz telewizor')).toBe(false);
  });

  it('wzmocnienie cichej kamery w ffmpeg i poziom dźwięku w stanie; słownik czuwania z wabikami', async () => {
    const { l, procs } = setup({ camera_ids: ['c1', 'c2'], gain_db: { c2: 24 } });
    l.start();
    const script = procs[0].args[procs[0].args.indexOf('-c') + 1];
    expect(script).toContain('"hej dom", "[unk]"] + ["domu"');
    expect(script).not.toMatch(/"(tej|jej)"/);
    expect(script).toContain('def verb_fix');
    // po wybudzeniu polecenie zawsze dokańcza rozpoznawanie ogólne z tolerancją pauzy
    expect(script).toContain('PAUSE_LONG');
    expect(script).not.toContain('finish(utt)');
    procs[0].p.stdout.write('{"ready": true}\n');
    procs[1].p.stdout.write('{"ready": true}\n');
    await flush();
    await flush();
    const [ff1, ff2] = procs.slice(2);
    expect(ff1.args).not.toContain('-af');
    expect(ff2.args[ff2.args.indexOf('-af') + 1]).toBe('volume=24dB,alimiter=limit=0.9:level=0');
    // poziom: połowa pełnej skali → szczyt −6 dB
    const pcm = Buffer.alloc(3200);
    for (let i = 0; i < 1600; i++) pcm.writeInt16LE(i % 2 ? 16384 : -16384, i * 2);
    ff2.p.stdout.write(pcm);
    await flush();
    const tele = l.info().cameras.find((c) => c.id === 'c2')!;
    expect(tele.gain_db).toBe(24);
    expect(tele.level).toEqual({ peak_db: -6, rms_db: -6 });
    l.stop();
  });
});

describe('„hej dom” z mikrofonu przeglądarki', () => {
  const events = () => {
    const log: string[] = [];
    return {
      log,
      on: {
        ready: () => log.push('ready'),
        wake: () => log.push('wake'),
        result: (r: { heard: string; reply: string; ok: boolean; duplicate?: boolean }) => log.push(`result:${r.heard}|${r.reply}${r.duplicate ? '|dup' : ''}`),
        error: (m: string) => log.push(`error:${m}`),
      },
    };
  };

  it('własny proces rozpoznawania: słownik, dźwięk dopiero po gotowości, polecenie z odpowiedzią', async () => {
    const { l, procs, handle, say } = setup({ enabled: false, reply_tv: true });
    const ev = events();
    const s = l.openBrowser('Telefon', null, ev.on);
    expect(procs).toHaveLength(1);
    const w = procs[0].p;
    s.push(Buffer.alloc(320)); // przed gotowością — odrzucone
    expect(w.written).toHaveLength(0);
    w.stdout.write('{"ready": true}\n');
    await flush();
    await flush();
    expect(ev.log).toEqual(['ready']);
    expect(Buffer.concat(w.written).subarray(0, 1).toString()).toBe('G');
    w.written = [];
    s.push(Buffer.alloc(321)); // nieparzysta długość — ucięta do pełnych próbek
    const a = Buffer.concat(w.written);
    expect(a.subarray(0, 1).toString()).toBe('A');
    expect(a.readUInt32LE(1)).toBe(320);
    w.stdout.write('{"wake": true}\n');
    w.stdout.write('{"command": "hej dom zgaś światło w salonie", "free": ""}\n');
    await flush();
    await flush();
    await flush();
    expect(handle).toHaveBeenCalledWith('zgaś światło w salonie', 'browser', null);
    expect(ev.log).toEqual(['ready', 'wake', 'result:zgaś światło w salonie|OK: zgaś światło w salonie']);
    expect(l.info().history[0]).toMatchObject({ camera: 'Telefon', heard: 'zgaś światło w salonie' });
    // odpowiedź idzie do przeglądarki, nie na telewizor
    expect(say).not.toHaveBeenCalled();
    s.close();
    expect(w.killed).toBe(true);
  });

  it('„naciśnij i mów” bierze załadowany zapas i słucha od razu; „hej dom” go nie rusza', async () => {
    const { l, procs } = setup({ enabled: false }, true, { keepWarm: true });
    l.start();
    expect(procs).toHaveLength(1);
    procs[0].p.stdout.write('{"ready": true}\n');
    await flush();
    const wake = l.openBrowser('Komputer', null, events().on);
    expect(procs).toHaveLength(2);
    const ev = events();
    const s = l.openBrowser('Telefon', null, ev.on, { command: true });
    expect(procs).toHaveLength(2);
    await flush();
    await flush();
    expect(ev.log).toEqual(['ready']);
    const sent = Buffer.concat(procs[0].p.written);
    expect(sent.subarray(0, 1).toString()).toBe('G');
    expect(sent.subarray(5 + sent.readUInt32LE(1)).subarray(0, 1).toString()).toBe('C');
    s.close();
    expect(procs[0].p.killed).toBe(true);
    expect(procs).toHaveLength(3); // nowy zapas na następne naciśnięcie
    wake.close();
    l.stop();
    expect(procs[2].p.killed).toBe(true);
  });

  it('to samo zdanie z kamery i z przeglądarki wykonuje się raz; limit urządzeń', async () => {
    const { l, procs, handle } = setup({ reply_tv: false });
    l.start();
    const ev = events();
    const s = l.openBrowser('Przeglądarka', null, ev.on);
    const cam = procs[0].p;
    const br = procs[1].p;
    cam.stdout.write('{"command": "hej dom zgaś światło w salonie", "free": ""}\n');
    await flush();
    br.stdout.write('{"command": "hej dom zgaś światło salonie", "free": ""}\n');
    await flush();
    await flush();
    expect(handle).toHaveBeenCalledTimes(1);
    expect(ev.log.at(-1)).toMatch(/\|dup$/);
    const more = [l.openBrowser('a', null, events().on), l.openBrowser('b', null, events().on)];
    expect(() => l.openBrowser('c', null, events().on)).toThrow(/najwyżej 3/);
    more[0].close();
    expect(() => l.openBrowser('c', null, events().on).close()).not.toThrow();
    s.close();
    more[1].close();
    l.stop();
  });
});
