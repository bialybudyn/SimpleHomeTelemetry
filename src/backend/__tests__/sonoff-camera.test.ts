import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { Db } from '../db';
import { CctvService, CctvValidationError } from '../cctv/service';
import { SonoffCamera, sanitizeSonoffPatch } from '../cctv/sonoff-camera';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** Udawana kamera: prawdziwie sprawdza Digest SHA-256 i pamięta konfigurację. */
function fakeCamera(password: string) {
  const realm = 'sonoffcampt2-test';
  let nonce = 'n1';
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const cfg = {
    ptz: { config: { x: -20.5, y: -18 }, smartTraceEnable: 1 },
    alarm: { enableAlarm: 0, alarmSetting: { duration: 10, soundId: 'alarm1' }, moveAlarmType: 0, humanoidAlarmType: 0 },
    night: null as { infraredSetting: number; nightVision: number; lightStrength: number } | null,
  };
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const auth = (init.headers as Record<string, string>)['Authorization'];
    const challenge = () =>
      new Response('', { status: 401, headers: { 'WWW-Authenticate': `Digest qop="auth", realm="${realm}", nonce="${nonce}", algorithm=SHA-256` } });
    if (!auth) return challenge();
    const f = Object.fromEntries([...auth.matchAll(/(\w+)="?([^",]*)"?/g)].map((m) => [m[1], m[2]]));
    const expect = sha(`${sha(`admin:${realm}:${password}`)}:${f['nonce']}:${f['nc']}:${f['cnonce']}:auth:${sha('POST:/rpc')}`);
    if (f['nonce'] !== nonce || f['response'] !== expect) return challenge();
    const req = JSON.parse(String(init.body)) as { method: string; params: Record<string, unknown> };
    calls.push({ method: req.method, params: req.params });
    let result: unknown = {};
    if (req.method === 'Ptz.GetConfig') result = cfg.ptz;
    else if (req.method === 'Alarm.GetConfig') result = cfg.alarm;
    else if (req.method === 'NightVision.GetConfig' && cfg.night) result = cfg.night;
    else if (req.method === 'NightVision.SetConfig' && cfg.night) Object.assign(cfg.night, req.params);
    else if (req.method === 'Sonoff.GetDeviceInfo') result = { name: 'CAM-PT2', model: 'SN-T23N', ver: '1.2.2', mac: 'aa', id: realm };
    else if (req.method === 'Ptz.SetConfig' && typeof req.params['smartTraceEnable'] === 'number') cfg.ptz.smartTraceEnable = req.params['smartTraceEnable'];
    else if (req.method.endsWith('.GetConfig') || req.method.endsWith('.GetStatus')) return new Response(JSON.stringify({ error: { code: -1, message: 'brak' } }));
    return new Response(JSON.stringify({ id: 1, result }));
  }) as unknown as typeof fetch;
  return { fetchFn, calls, cfg, expireNonce: () => (nonce = 'n2') };
}

describe('CCTV: lokalne API Sonoff', () => {
  let db: Db | null = null;
  afterEach(() => db?.close());

  it('loguje się Digest SHA-256, odnawia wygasły nonce i odrzuca złe hasło', async () => {
    const cam = fakeCamera('dobrehaslo');
    const c = new SonoffCamera('10.0.0.39', 'dobrehaslo', { fetch: cam.fetchFn });
    expect(await c.position()).toEqual({ x: -20.5, y: -18 });
    cam.expireNonce();
    expect(await c.position()).toEqual({ x: -20.5, y: -18 });
    const bad = new SonoffCamera('10.0.0.39', 'zlehaslo1', { fetch: cam.fetchFn });
    await expect(bad.position()).rejects.toThrow('hasło');
  });

  it('stan pomija sekcje, których kamera nie zwraca; alarm uzupełnia brakujące pola', async () => {
    const cam = fakeCamera('dobrehaslo');
    const c = new SonoffCamera('h', 'dobrehaslo', { fetch: cam.fetchFn });
    const s = await c.state();
    expect(s.info?.firmware).toBe('1.2.2');
    expect(s.smartTrace).toBe(true);
    expect(s.night).toBeNull();
    await c.apply({ section: 'alarm', soundId: 'alarm2' });
    expect(cam.calls.at(-1)).toEqual({ method: 'Alarm.SetConfig', params: { alarmSetting: { duration: 10, soundId: 'alarm2' } } });
    await c.apply({ section: 'motion', humanoid: true });
    expect(cam.calls.at(-1)?.params).toEqual({ type: { all: false, humanoid: true } });
  });

  it('do kamery trafiają tylko znane pola i dozwolone wartości', () => {
    expect(sanitizeSonoffPatch('night', { nightVision: 2, evil: 'x' })).toEqual({ section: 'night', nightVision: 2 });
    expect(() => sanitizeSonoffPatch('night', { nightVision: 7 })).toThrow(CctvValidationError);
    expect(() => sanitizeSonoffPatch('alarm', { soundId: 'rm -rf' })).toThrow('dźwięk');
    expect(() => sanitizeSonoffPatch('screen', {})).toThrow('Brak zmian');
    expect(() => sanitizeSonoffPatch('system', { reboot: true })).toThrow('Nieznana sekcja');
    expect(sanitizeSonoffPatch('audio', { speakerVolume: '40' })).toEqual({ section: 'audio', speakerVolume: 40 });
  });

  it('hasło nie wychodzi do przeglądarki; pozycja z kamery z odwróconą osią; śledzenie kamery wyłącza śledzenie panelu', async () => {
    const cam = fakeCamera('dobrehaslo');
    db = new Db(':memory:');
    const cctv = new CctvService(db, { detectPtz: async () => null, sonoff: (host, pass) => new SonoffCamera(host, pass, { fetch: cam.fetchFn }) });
    const added = cctv.add({ name: 'PT2', url: 'rtsp://u:p@10.0.0.39:554/x', ptz: true, ptz_invert_pan: true, sonoff_password: 'dobrehaslo', track_motion: true });
    expect(added.sonoff_api).toBe(true);
    expect(JSON.stringify(cctv.cameras())).not.toContain('dobrehaslo');
    expect(cctv.configsWithSecrets()[0].sonoff_password).toBe('dobrehaslo');
    expect(() => cctv.update(added.id, { sonoff_password: 'krotkie' })).toThrow('8 do 64');

    expect(await cctv.ptz.positionSource!(added.id)).toEqual({ pan: 20.5, tilt: -18 });

    await cctv.sonoffSet(added.id, 'tracking', { smartTrace: true });
    expect(cctv.configsWithSecrets()[0].track_motion).toBe(false);
    await cctv.sonoffDisableSmartTrace(added.id);
    expect(cam.cfg.ptz.smartTraceEnable).toBe(0);

    cctv.update(added.id, { sonoff_password: null as unknown as string });
    expect(cctv.cameras()[0].sonoff_api).toBe(false);
    await expect(cctv.sonoffState(added.id)).rejects.toThrow('hasło panelu');
    cctv.stop();
  });

  it('białe światło: tryb noktowizji, wyłączenie wraca do poprzedniego trybu', async () => {
    const cam = fakeCamera('dobrehaslo');
    cam.cfg.night = { infraredSetting: 0, nightVision: 0, lightStrength: 2 };
    db = new Db(':memory:');
    const cctv = new CctvService(db, { detectPtz: async () => null, sonoff: (host, pass) => new SonoffCamera(host, pass, { fetch: cam.fetchFn }) });
    const added = cctv.add({ name: 'PT2', url: 'rtsp://u:p@10.0.0.39:554/x', ptz: true, sonoff_password: 'dobrehaslo' });
    const plain = cctv.add({ name: 'Bez API', url: 'rtsp://u:p@10.0.0.50:554/x' });
    expect(await cctv.sonoffLight(plain.id)).toBeNull();
    expect(await cctv.sonoffLight(added.id)).toBe(false);

    await cctv.sonoffSetLight(added.id, true);
    expect(cam.cfg.night!.nightVision).toBe(2);
    expect(await cctv.sonoffLight(added.id)).toBe(true);
    // ponowne włączenie nie nadpisuje zapamiętanego trybu
    await cctv.sonoffSetLight(added.id, true);
    await cctv.sonoffSetLight(added.id, false);
    expect(cam.cfg.night!.nightVision).toBe(0); // „inteligentna”, jak przed włączeniem
    // bez zapamiętanego trybu wyłączenie daje podczerwień
    db.setSetting('cctv_sonoff_light_prev', {});
    cam.cfg.night!.nightVision = 2;
    await cctv.sonoffSetLight(added.id, false);
    expect(cam.cfg.night!.nightVision).toBe(1);
    // wyłączone światło: nic nie wysyła
    const before = cam.calls.length;
    await cctv.sonoffSetLight(added.id, false);
    expect(cam.calls.slice(before).map((c) => c.method)).toEqual(['NightVision.GetConfig']);
    cctv.stop();
  });
});
