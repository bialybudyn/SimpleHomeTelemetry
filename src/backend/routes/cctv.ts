import { Router, type Response } from 'express';
import type { Backend } from '../context';
import { CctvValidationError, MAX_CAMERAS } from '../cctv/service';
import { DEFAULT_RETURN_SEC, DEFAULT_TOUR_RESUME_SEC } from '../cctv/motion-tracker';
import { SONOFF_ACTIONS, type SonoffAction } from '../cctv/sonoff-camera';
import { scheduleLocation } from '../cctv/schedule';
import { applyTracking, trackingState } from '../cctv/tracking-toggle';
import { sunTimes } from '../rules/sun';
import type { SunInfo } from '../../app/models/cctv-schedule.models';
import { CalibrationError } from '../cctv/snapshot-calibration';
import { CALIBRATION_SIDE_FRAMES, validOffset } from '../../app/models/snapshot-calibration.models';
import { VENDOR_ACTIONS, type VendorAction } from '../../app/models/cctv-vendor.models';

const CALIBRATION_GONE = 'Kalibracja wygasła — zacznij od nowa.';
const AUDIT_DEVICE = { ieee_address: 'cctv', friendly_name: 'CCTV' };

/** Kamery RTSP: lista, dodawanie, edycja, kolejność i sprawdzenie połączenia. Obraz idzie przez /ws/cctv. */
export function cctvRouter(b: Backend): Router {
  const r = Router();
  const cctv = b.cctv;

  const fail = (res: Response, err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    res.status(err instanceof CctvValidationError ? 400 : 500).json({ success: false, message });
  };

  r.get('/api/cctv', (_req, res) => {
    const loc = scheduleLocation(b.db);
    const t = sunTimes(new Date(), loc.lat, loc.lon);
    const sun: SunInfo = { sunrise: t.sunrise?.toISOString() ?? null, sunset: t.sunset?.toISOString() ?? null };
    res.json({ cameras: cctv.cameras(), max: MAX_CAMERAS, streams: cctv.status(), sun });
  });

  r.post('/api/cctv/cameras', (req, res) => {
    try {
      const camera = cctv.add(req.body ?? {});
      b.personAlarms.sync(); // alarm wykrycia osoby: nasłuch od razu, nie po 30 s
      b.motionTracker.sync();
      b.recorder.sync();
      b.registry.audit('control', AUDIT_DEVICE, `CCTV: dodano kamerę „${camera.name}”`);
      res.json({ success: true, camera, cameras: cctv.cameras() });
    } catch (err) {
      fail(res, err);
    }
  });

  r.put('/api/cctv/cameras/:id', (req, res) => {
    try {
      const camera = cctv.update(req.params['id'], req.body ?? {});
      b.personAlarms.sync(); // alarm wykrycia osoby: nasłuch od razu, nie po 30 s
      b.motionTracker.sync();
      b.recorder.sync();
      b.registry.audit('control', AUDIT_DEVICE, `CCTV: zmieniono kamerę „${camera.name}”`);
      res.json({ success: true, camera, cameras: cctv.cameras() });
    } catch (err) {
      fail(res, err);
    }
  });

  r.delete('/api/cctv/cameras/:id', (req, res) => {
    const cam = cctv.cameras().find((c) => c.id === req.params['id']);
    cctv.remove(req.params['id']);
    b.motionSnapshots.forget(req.params['id']);
    b.snapshotStore.forget(req.params['id']);
    b.personAlarms.sync();
    b.motionTracker.sync();
    b.recorder.sync();
    if (cam) b.registry.audit('control', AUDIT_DEVICE, `CCTV: usunięto kamerę „${cam.name}”`);
    res.json({ success: true, cameras: cctv.cameras() });
  });

  // --- nagrania ---

  r.get('/api/cctv/recordings', (_req, res) => {
    res.json({ usage: b.recorder.usage() });
  });

  r.put('/api/cctv/recordings/settings', (req, res) => {
    const settings = b.recorder.setSettings(req.body ?? {});
    b.registry.audit('control', AUDIT_DEVICE, `CCTV: rotacja nagrań — ${settings.maxGb} GB, ${settings.maxDays} dni`);
    res.json({ success: true, usage: b.recorder.usage() });
  });

  /** Oś czasu: pliki nagrań i zdarzenia/alarmy w przedziale (domyślnie ostatnia doba). */
  r.get('/api/cctv/cameras/:id/recordings', (req, res) => {
    const to = Number(req.query['to']) || Date.now();
    const from = Number(req.query['from']) || to - 86_400_000;
    if (to - from > 8 * 86_400_000 || to <= from) return void res.status(400).json({ success: false, message: 'Zły przedział czasu.' });
    res.json(b.recorder.timeline(req.params['id'], from, to));
  });

  r.get('/api/cctv/cameras/:id/recordings/:file', (req, res) => {
    const path = b.recorder.filePath(req.params['id'], req.params['file']);
    if (!path) return void res.status(404).json({ success: false, message: 'Nie ma takiego nagrania.' });
    res.setHeader('Cache-Control', 'private, no-store');
    if (req.query['download']) {
      const cam = cctv.cameras().find((c) => c.id === req.params['id'])?.name ?? 'kamera';
      const at = new Date(Number(req.params['file'].split('.')[0]) * 1000);
      const stamp = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}_${String(at.getHours()).padStart(2, '0')}-${String(at.getMinutes()).padStart(2, '0')}`;
      res.attachment(`${cam.replace(/[^\p{L}\p{N} _-]/gu, '')}_${stamp}.mp4`);
    }
    res.sendFile(path, { headers: { 'Content-Type': 'video/mp4' } });
  });

  r.post('/api/cctv/reorder', (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? (req.body.ids as unknown[]).filter((x): x is string => typeof x === 'string') : [];
    res.json({ success: true, cameras: cctv.reorder(ids) });
  });

  /** Klatki z chwili wykrycia ruchu (tylko w pamięci serwera, ostatnia dla każdej kamery). */
  r.get('/api/cctv/motion-snapshots', (_req, res) => {
    res.json({ snapshots: b.motionSnapshots.list() });
  });

  r.get('/api/cctv/cameras/:id/motion-snapshot', (req, res) => {
    const shot = b.motionSnapshots.get(req.params['id']);
    if (!shot) return void res.status(404).json({ success: false, message: 'Brak klatki z wykrycia ruchu.' });
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Detected-At', shot.detected_at);
    res.end(shot.jpeg);
  });

  // --- kalibracja momentu zdjęcia ---

  r.post('/api/cctv/calibration', (req, res) => {
    try {
      res.json({ success: true, state: b.calibration.open(req.body) });
    } catch (err) {
      res.status(err instanceof CalibrationError ? 400 : 500).json({ success: false, message: err instanceof Error ? err.message : String(err) });
    }
  });

  r.get('/api/cctv/calibration/:id', (req, res) => {
    const state = b.calibration.state(req.params['id']);
    if (!state) return void res.status(404).json({ success: false, message: CALIBRATION_GONE });
    res.json({ state });
  });

  r.post('/api/cctv/calibration/:id/trigger', (req, res) => {
    if (!b.calibration.trigger(req.params['id'])) return void res.status(409).json({ success: false, message: CALIBRATION_GONE });
    res.json({ success: true, state: b.calibration.state(req.params['id']) });
  });

  r.delete('/api/cctv/calibration/:id', (req, res) => {
    b.calibration.close(req.params['id']);
    res.json({ success: true });
  });

  /** Miniatury: ?at=-500,0,500 (ms względem wyzwolenia). */
  r.get('/api/cctv/calibration/:id/frames', async (req, res) => {
    const at = String(req.query['at'] ?? '').split(',').filter(Boolean).slice(0, 2 * CALIBRATION_SIDE_FRAMES + 1).map((x) => validOffset(Number(x)));
    if (!at.length || at.includes(null)) return void res.status(400).json({ success: false, message: 'Nieprawidłowy moment klatki.' });
    const frames = await b.calibration.frames(req.params['id'], at as number[]);
    if (!frames) return void res.status(404).json({ success: false, message: CALIBRATION_GONE });
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ frames });
  });

  r.get('/api/cctv/calibration/:id/frame', async (req, res) => {
    const at = validOffset(Number(req.query['at']));
    const jpeg = at === null ? null : await b.calibration.full(req.params['id'], at);
    if (!jpeg) return void res.status(404).json({ success: false, message: CALIBRATION_GONE });
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(jpeg);
  });

  /** Rejestr zdjęć z ostatnich 48 h (ruch, otwarcie, osoba, automatyzacja). */
  r.get('/api/cctv/snapshots', (req, res) => {
    const cam = typeof req.query['camera'] === 'string' && req.query['camera'] ? req.query['camera'] : undefined;
    res.json({ snapshots: b.snapshotStore.list(cam) });
  });

  r.get('/api/cctv/snapshots/:id', (req, res) => {
    const id = Number(req.params['id']);
    const file = Number.isInteger(id) && id > 0 ? b.snapshotStore.filePath(id) : null;
    if (!file) return void res.status(404).json({ success: false, message: 'Nie ma takiego zdjęcia (starsze niż 48 h znikają).' });
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
    res.sendFile(file, (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
  });

  /** Klatka z chwili, gdy kamera wykryła osobę (ostatnia; tylko w pamięci serwera). */
  r.get('/api/cctv/cameras/:id/person-snapshot', (req, res) => {
    const shot = b.personAlarms.snapshot(req.params['id']);
    if (!shot) return void res.status(404).json({ success: false, message: 'Brak zdjęcia z wykrycia osoby.' });
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Detected-At', shot.detected_at);
    res.end(shot.jpeg);
  });

  /** Bieżąca klatka (np. tło do rysowania strefy i linii wykrywania). */
  r.get('/api/cctv/cameras/:id/snapshot', async (req, res) => {
    const shot = await cctv.snapshot(req.params['id']);
    if ('error' in shot) return void res.status(404).json({ success: false, message: shot.error });
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(shot.frame);
  });

  // --- obrót kamery (ONVIF PTZ) ---

  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0);

  r.post('/api/cctv/cameras/:id/ptz', async (req, res) => {
    const id = req.params['id'];
    const action = String(req.body?.action ?? '');
    try {
      switch (action) {
        case 'move':
          await cctv.ptzMove(id, num(req.body?.pan), num(req.body?.tilt), num(req.body?.zoom));
          break;
        case 'stop':
          await cctv.ptzStop(id);
          break;
        case 'home':
          await cctv.ptzHome(id);
          break;
        case 'goto':
          await cctv.ptzGotoPreset(id, String(req.body?.preset ?? ''));
          break;
        default:
          return void res.status(400).json({ success: false, message: 'Nieznane polecenie obrotu.' });
      }
      res.json({ success: true });
    } catch (err) {
      fail(res, err);
    }
  });

  const ptzRoute = (fn: (id: string, req: import('express').Request) => Promise<unknown>) =>
    (async (req, res) => {
      try {
        res.json({ success: true, state: await fn(String(req.params['id']), req) });
      } catch (err) {
        fail(res, err);
      }
    }) as import('express').RequestHandler;

  /** Pozycje, trasy, bieżąca pozycja, działająca trasa i śledzenie ruchu. */
  const withTracking = async (id: string) => {
    const state = await cctv.ptzState(id);
    if (state.mode !== 'absolute') return state;
    const cam = cctv.configsWithSecrets().find((c) => c.id === id);
    const light = await cctv.sonoffLight(id);
    return {
      ...state,
      ...(light === null ? {} : { light }),
      tracking: {
        ...(await trackingState(cctv, id)),
        sensitivity: cam?.track_sensitivity ?? 'medium',
        returnSec: cam?.track_return_sec ?? DEFAULT_RETURN_SEC,
        returnTo: cam?.track_return_to || 'home',
        tourResumeSec: cam?.track_tour_resume_sec ?? DEFAULT_TOUR_RESUME_SEC,
        ...b.motionTracker.status(id),
      },
    };
  };
  r.get('/api/cctv/cameras/:id/ptz/state', ptzRoute((id) => withTracking(id)));
  r.put(
    '/api/cctv/cameras/:id/ptz/tracking',
    ptzRoute(async (id, req) => {
      await applyTracking(cctv, b.motionTracker, id, (req.body ?? {}) as Record<string, unknown>);
      const name = cctv.cameras().find((c) => c.id === id)?.name ?? id;
      const after = (await withTracking(id)) as { tracking?: { enabled: boolean; mode: string } };
      const t = after.tracking;
      b.registry.audit(
        'control',
        AUDIT_DEVICE,
        `CCTV: śledzenie „${name}” — ${t?.enabled ? `włączone (${t.mode === 'camera' ? 'kamera: człowiek' : 'panel: każdy ruch'})` : 'wyłączone'}`,
      );
      return after;
    }),
  );
  /** Białe światło kamery Sonoff (tryb noktowizji). */
  r.put(
    '/api/cctv/cameras/:id/light',
    ptzRoute(async (id, req) => {
      const on = req.body?.on;
      if (typeof on !== 'boolean') throw new CctvValidationError('Podaj, czy włączyć światło.');
      await cctv.sonoffSetLight(id, on);
      const name = cctv.cameras().find((c) => c.id === id)?.name ?? id;
      b.registry.audit('control', AUDIT_DEVICE, `CCTV: białe światło „${name}” — ${on ? 'włączone' : 'wyłączone'}`);
      return withTracking(id);
    }),
  );
  // Pozycja domowa: zmiana konfiguracji — tylko konta bez ograniczeń
  const homeRoute = (fn: (id: string) => Promise<unknown>, label: string): import('express').RequestHandler => (req, res, next) => {
    if (req.account?.access) return void res.status(403).json({ success: false, message: 'To konto nie może zmieniać ustawień kamery.' });
    return ptzRoute(async (id) => {
      cctv.ptzClient(id);
      const st = await fn(id);
      b.registry.audit('control', AUDIT_DEVICE, `CCTV: „${camName(id)}” — ${label}`);
      return st;
    })(req, res, next);
  };
  r.post('/api/cctv/cameras/:id/ptz/home', homeRoute((id) => cctv.ptz.setHome(id), 'ustawiono pozycję domową'));
  r.delete('/api/cctv/cameras/:id/ptz/home', homeRoute((id) => cctv.ptz.clearHome(id), 'pozycja domowa na środku zakresu'));
  r.post('/api/cctv/cameras/:id/ptz/presets', ptzRoute((id, req) => (cctv.ptzClient(id), cctv.ptz.savePreset(id, String(req.body?.name ?? '')))));
  r.put('/api/cctv/cameras/:id/ptz/presets/:pid', ptzRoute((id, req) => (cctv.ptzClient(id), cctv.ptz.renamePreset(id, String(req.params['pid']), String(req.body?.name ?? '')))));
  r.delete('/api/cctv/cameras/:id/ptz/presets/:pid', ptzRoute((id, req) => (cctv.ptzClient(id), cctv.ptz.removePreset(id, String(req.params['pid'])))));
  r.post('/api/cctv/cameras/:id/ptz/tours', ptzRoute((id, req) => (cctv.ptzClient(id), cctv.ptz.saveTour(id, req.body))));
  r.delete('/api/cctv/cameras/:id/ptz/tours/:tid', ptzRoute((id, req) => (cctv.ptzClient(id), cctv.ptz.removeTour(id, String(req.params['tid'])))));
  r.post('/api/cctv/cameras/:id/ptz/tours/:tid/start', ptzRoute((id, req) => (cctv.ptzClient(id), cctv.ptz.startTour(id, String(req.params['tid'])))));
  r.post(
    '/api/cctv/cameras/:id/ptz/tours-stop',
    ptzRoute(async (id) => {
      cctv.ptzClient(id);
      cctv.ptz.stopTour(id);
      return cctv.ptz.state(id);
    }),
  );

  // --- lokalne API Sonoff (noktowizja, alarm, wbudowane śledzenie, aktualizacje…) ---
  const SECTION_LABELS: Record<string, string> = {
    tracking: 'śledzenie w kamerze',
    motion: 'wykrywanie ruchu w kamerze',
    alarm: 'alarm (syrena/światło)',
    night: 'noktowizja',
    screen: 'obraz',
    audio: 'głośność',
    update: 'aktualizacje',
  };
  const ACTION_LABELS: Record<SonoffAction, string> = { reboot: 'restart', calibrate: 'kalibracja obrotu', update: 'aktualizacja oprogramowania' };
  const camName = (id: string) => cctv.cameras().find((c) => c.id === id)?.name ?? id;
  r.get('/api/cctv/cameras/:id/sonoff', ptzRoute((id) => cctv.sonoffState(id)));
  r.put(
    '/api/cctv/cameras/:id/sonoff/:section',
    ptzRoute(async (id, req) => {
      const section = String(req.params['section']);
      const state = await cctv.sonoffSet(id, section, (req.body ?? {}) as Record<string, unknown>);
      b.motionTracker.sync();
      b.registry.audit('control', AUDIT_DEVICE, `CCTV: „${camName(id)}” — zmieniono: ${SECTION_LABELS[section] ?? section}`);
      return state;
    }),
  );
  r.post(
    '/api/cctv/cameras/:id/sonoff/action/:action',
    ptzRoute(async (id, req) => {
      const action = String(req.params['action']) as SonoffAction;
      if (!SONOFF_ACTIONS.includes(action)) throw new CctvValidationError('Nieznane polecenie.');
      await cctv.sonoffAction(id, action);
      b.registry.audit('control', AUDIT_DEVICE, `CCTV: „${camName(id)}” — ${ACTION_LABELS[action]}`);
      return null;
    }),
  );

  /** Dźwięk z kamerą Sonoff (odsłuch i mówienie) — sygnalizacja WebRTC. */
  r.post(
    '/api/cctv/cameras/:id/talk',
    ptzRoute(async (id, req) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const out = await cctv.sonoffTalk(id, body);
      if (body['kind'] === 'sdp') b.registry.audit('control', AUDIT_DEVICE, `CCTV: „${camName(id)}” — połączenie dźwięku`);
      return out;
    }),
  );

  // --- API Hikvision / Hanwha (wykrywanie, strefy, linie, dzień/noc, obraz…) ---
  const VENDOR_LABELS: Record<string, string> = {
    motion: 'wykrywanie ruchu',
    zone: 'wtargnięcie w strefę',
    line: 'przekroczenie linii',
    face: 'wykrywanie twarzy',
    tamper: 'wykrywanie zasłonięcia',
    dayNight: 'dzień/noc',
    image: 'obraz',
  };
  const VENDOR_ACTION_LABELS: Record<VendorAction, string> = { reboot: 'restart', synctime: 'ustawienie zegara' };
  r.get('/api/cctv/cameras/:id/vendor', ptzRoute((id) => cctv.vendorState(id)));
  r.put(
    '/api/cctv/cameras/:id/vendor/:section',
    ptzRoute(async (id, req) => {
      const section = String(req.params['section']);
      const state = await cctv.vendorSet(id, section, (req.body ?? {}) as Record<string, unknown>);
      b.registry.audit('control', AUDIT_DEVICE, `CCTV: „${camName(id)}” — zmieniono: ${VENDOR_LABELS[section] ?? section}`);
      return state;
    }),
  );
  r.post(
    '/api/cctv/cameras/:id/vendor/action/:action',
    ptzRoute(async (id, req) => {
      const action = String(req.params['action']) as VendorAction;
      if (!VENDOR_ACTIONS.includes(action)) throw new CctvValidationError('Nieznane polecenie.');
      await cctv.vendorAction(id, action);
      b.registry.audit('control', AUDIT_DEVICE, `CCTV: „${camName(id)}” — ${VENDOR_ACTION_LABELS[action]}`);
      return null;
    }),
  );

  r.post('/api/cctv/cameras/:id/ptz/detect', async (req, res) => {
    const result = await cctv.detect(req.params['id']);
    res.json({ success: true, ...result, cameras: cctv.cameras() });
  });

  r.post('/api/cctv/test', async (req, res) => {
    const url = String(req.body?.url ?? '');
    const id = typeof req.body?.id === 'string' ? req.body.id : undefined;
    res.json(await cctv.test({ id, url }));
  });

  return r;
}
