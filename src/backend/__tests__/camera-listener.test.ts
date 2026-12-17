import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { CameraListener, DEFAULT_CAMERA_LISTEN, sanitizeCameraListen, stripWake, type CameraListenSettings } from '../voice/camera-listener';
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

function setup(over: Partial<CameraListenSettings> = {}, active = true) {
  let settings: CameraListenSettings = { ...DEFAULT_CAMERA_LISTEN, enabled: true, camera_id: 'c1', reply_tv: true, ...over };
  const procs: { cmd: string; args: string[]; p: FakeProc }[] = [];
  const handle = vi.fn(async (text: string) => ({ ok: true, reply: `OK: ${text}`, intent: 'power', devices: text.includes('telewizor') ? ['tv1'] : [] }));
  const say = vi.fn(async () => undefined);
  const cams = [{ id: 'c1', name: 'Sonoff PTZ', url: 'rtsp://u:tajne@10.0.0.9/av', sub_url: '', enabled: true } as CameraConfig];
  const l = new CameraListener({
    getSettings: () => settings,
    saveSettings: (s) => (settings = s),
    cameras: () => cams,
    isActive: () => active,
    sttAvailable: () => true,
    grammar: async () => ['zgaś', 'światło', 'salonie'],
    handle,
    say,
    python: 'python3',
    libDir: '/x',
    modelDir: '/',
    spawn: (cmd, args) => {
      const p = new FakeProc();
      procs.push({ cmd, args, p });
      return p as never;
    },
  });
  return { l, procs, handle, say, get settings() { return settings; } };
}

describe('nasłuch „hej dom” w kamerze', () => {
  it('stripWake: usuwa „hej dom” i to, co przed nim', () => {
    expect(stripWake('hej dom zgaś światło w salonie')).toBe('zgaś światło w salonie');
    expect(stripWake('[unk] telewizor hej dom włącz kino')).toBe('włącz kino');
    expect(stripWake('hej dom')).toBe('');
    expect(stripWake('zgaś światło')).toBe('zgaś światło');
  });

  it('ustawienia: tylko znane wartości', () => {
    const s = sanitizeCameraListen({ enabled: 'tak', camera_id: '  c1 ', sensitivity: 'max', reply_tv: false }, DEFAULT_CAMERA_LISTEN);
    expect(s).toEqual({ enabled: false, camera_id: 'c1', reply_tv: false, sensitivity: 'normal' });
    expect(DEFAULT_CAMERA_LISTEN.reply_tv).toBe(false);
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
    expect(handle).toHaveBeenCalledWith('zgaś światło w salonie');
    expect(say).toHaveBeenCalledWith('OK: zgaś światło w salonie', []);
    const info = l.info();
    expect(info.last_wake).not.toBeNull();
    expect(info.history[0]).toMatchObject({ heard: 'zgaś światło w salonie', ok: true });
    l.stop();
    expect(worker.killed && ff.p.killed).toBe(true);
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
    expect(handle).toHaveBeenCalledWith('przypomnij mi za godzinę o praniu');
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
    expect(() => t.l.setSettings({ enabled: true, camera_id: null })).toThrow(/kamerę/);
    expect(() => t.l.setSettings({ enabled: true, camera_id: 'nie-ma' })).toThrow(/Nie ma/);
    t.l.setSettings({ enabled: true, camera_id: 'c1', sensitivity: 'high' });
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
    expect(info.message).toMatch(/nie przysyła dźwięku/);
    expect(JSON.stringify(info)).not.toContain('tajne');
    expect(procs[0].p.killed).toBe(true);
    l.check();
    expect(procs).toHaveLength(2); // jeszcze nie ponawia
    l.stop();
  });
});
