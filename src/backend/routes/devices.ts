import { CALIBRATION_RANGE_MS, validOffset } from '../../app/models/snapshot-calibration.models';
import { RoomError } from '../rooms';
import { isValidIpv4 } from '../net/arp';
import { roomAllowed } from '../../app/models/access.models';
import { restrictedSeesDevice } from '../access';
import { Router, type Request, type Response } from 'express';
import type { Backend } from '../context';
import { PANEL_SETTING_KEYS } from '../registry';
import { sanitizeSchedule } from '../cctv/schedule';
import type { Device, DeviceCategory, TuyaDpSpec } from '../../app/models/telemetry.models';
import { FEATURE_TYPES, MAX_PLAN_FEATURES, MAX_PLAN_POINTS, MAX_PLAN_ROOMS, MIN_PLAN_POINTS, type FloorPlanFeature, type FloorPlanFeatureType, type FloorPlanRoom } from '../../app/models/floorplan.models';

const id = (req: Request) => String(req.params['id'] ?? '');

/** Głowice/termostaty (kategoria 'climate') może oglądać i zmieniać tylko administrator. */
const climateForbidden = (req: Request, dev?: { category?: string } | null): boolean =>
  dev?.category === 'climate' && (req.account?.role ?? 'admin') !== 'admin';

const CATEGORIES: DeviceCategory[] = ['climate', 'fan', 'plug', 'switch', 'sensor', 'smoke', 'contact', 'occupancy', 'water_leak', 'tv', 'valve', 'vacuum'];

const FLOORPLAN_KEY = 'floorplan';
/** Zakres współrzędnych planu: luźniejszy niż 0..1, by plan mógł „rosnąć” poza bazowy obszar. */
const clampCoord = (n: number) => (n < -9 ? -9 : n > 10 ? 10 : n);

/** Jeden punkt {x,y} z żądania (0..1 z zapasem); null gdy niepoprawny. */
function normPoint(v: unknown): { x: number; y: number } | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o['x'] !== 'number' || typeof o['y'] !== 'number' || !Number.isFinite(o['x'] as number) || !Number.isFinite(o['y'] as number)) return null;
  return { x: clampCoord(o['x'] as number), y: clampCoord(o['y'] as number) };
}

/** Mapa id kamery → punkt (pozycje ikon kamer na planie). */
function normCamPos(v: unknown): Record<string, { x: number; y: number }> | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const out: Record<string, { x: number; y: number }> = {};
  for (const [id, pt] of Object.entries(v as Record<string, unknown>)) {
    const p = normPoint(pt);
    if (id && p) out[id] = p;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Jedno pomieszczenie planu z żądania: przycina, waliduje wierzchołki (0..1, min. 3) i kamery. */
function normalizePlanRoom(v: unknown): FloorPlanRoom | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const floor = typeof o['floor'] === 'string' ? o['floor'].trim() : '';
  const room = typeof o['room'] === 'string' ? o['room'].trim() : '';
  if (!floor || !room) return null;
  const points = (Array.isArray(o['points']) ? o['points'] : [])
    .map((p) => (p && typeof p === 'object' ? (p as Record<string, unknown>) : null))
    .filter((p): p is Record<string, number> => !!p && typeof p['x'] === 'number' && typeof p['y'] === 'number' && Number.isFinite(p['x'] as number) && Number.isFinite(p['y'] as number))
    .slice(0, MAX_PLAN_POINTS)
    .map((p) => ({ x: clampCoord(p['x']), y: clampCoord(p['y']) }));
  if (points.length < MIN_PLAN_POINTS) return null;
  const strList = (v: unknown): string[] | undefined =>
    Array.isArray(v) ? [...new Set((v as unknown[]).filter((c): c is string => typeof c === 'string' && c.trim().length > 0))].slice(0, 20) : undefined;
  const cameras = strList(o['cameras']);
  const heaters = strList(o['heaters']);
  const out: FloorPlanRoom = { floor, room, points };
  if (cameras && cameras.length) out.cameras = cameras;
  if (heaters && heaters.length) out.heaters = heaters;
  const label = normPoint(o['label']);
  if (label) out.label = label;
  const camPos = normCamPos(o['camPos']);
  if (camPos) out.camPos = camPos;
  return out;
}

/** Jeden element planu (okno/wyjście/schody): waliduje typ, położenie (0..1) i obrót. */
function normalizePlanFeature(v: unknown): FloorPlanFeature | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const floor = typeof o['floor'] === 'string' ? o['floor'].trim() : '';
  const type = o['type'] as FloorPlanFeatureType;
  if (!floor || !FEATURE_TYPES.includes(type)) return null;
  if (typeof o['x'] !== 'number' || typeof o['y'] !== 'number' || !Number.isFinite(o['x'] as number) || !Number.isFinite(o['y'] as number)) return null;
  const out: FloorPlanFeature = { floor, type, x: clampCoord(o['x'] as number), y: clampCoord(o['y'] as number) };
  if (typeof o['rot'] === 'number' && Number.isFinite(o['rot'] as number)) out.rot = ((o['rot'] as number) % 360 + 360) % 360;
  return out;
}

export function devicesRouter(b: Backend): Router {
  const r = Router();
  const pub = (d: Device) => b.registry.toPublic(d);

  r.get('/api/devices', (req, res) => {
    // Admin widzi wszystko. Konta nieadministracyjne NIE widzą głowic/termostatów (kategoria
    // 'climate', zarezerwowane dla admina); konto ograniczone dodatkowo tylko swoje pomieszczenia.
    const acc = req.account;
    const isAdmin = (acc?.role ?? 'admin') === 'admin';
    const all = isAdmin
      ? b.registry.all()
      : b.registry.all().filter((d) => !d.is_deleted && d.category !== 'climate' && restrictedSeesDevice(acc?.access, d));
    const includeDeleted = req.query['include_deleted'] === 'true';
    const visible = all.filter((d) => includeDeleted || !d.is_deleted);
    res.json({
      devices: visible.map(pub),
      total: all.length,
      active: all.filter((d) => !d.is_deleted && b.registry.isOnline(d)).length,
      disconnected: all.filter((d) => !d.is_deleted && !b.registry.isOnline(d)).length,
      deleted: all.filter((d) => d.is_deleted).length,
    });
  });

  r.get('/api/admin/devices', (_req, res) => {
    const all = b.registry.all();
    const active = all.filter((d) => !d.is_deleted && b.registry.isOnline(d));
    const disconnected = all.filter((d) => !d.is_deleted && !b.registry.isOnline(d));
    const deleted = all.filter((d) => d.is_deleted);
    res.json({
      total: all.length,
      active: active.map(pub),
      disconnected: disconnected.map(pub),
      deleted: deleted.map(pub),
      all: all.map(pub),
      logs: b.registry.auditLog(),
    });
  });

  r.get('/api/devices/logs', (_req, res) => {
    res.json({ logs: b.registry.auditLog() });
  });

  r.get('/api/devices/:id', (req, res) => {
    const dev = b.registry.get(id(req));
    if (!dev) return void res.status(404).json({ detail: 'Nie znaleziono urządzenia.' });
    if (climateForbidden(req, dev)) return void res.status(403).json({ detail: 'Termostaty/głowice są dostępne tylko dla administratora.' });
    res.json(pub(dev));
  });

  r.get('/api/devices/:id/history', (req, res) => {
    const dev = b.registry.get(id(req));
    if (climateForbidden(req, dev)) return void res.status(403).json({ detail: 'Termostaty/głowice są dostępne tylko dla administratora.' });
    const range = typeof req.query['range'] === 'string' ? req.query['range'] : '24h';
    const eventSensor = dev?.category === 'contact' || dev?.category === 'occupancy' || dev?.category === 'water_leak';
    const { points, stats } = b.history.query(id(req), range, Boolean(eventSensor));
    res.json({ device_ieee: id(req), range, count: points.length, stats, history: points });
  });

  /** Zapisane sprzątania robota (najnowsze pierwsze). */
  r.get('/api/devices/:id/vacuum-runs', (req, res) => {
    res.json({ runs: b.vacuumRuns.list(id(req)) });
  });

  /** Zużycie energii dzień po dniu (z licznika urządzenia). */
  r.get('/api/devices/:id/daily-energy', (req, res) => {
    if (climateForbidden(req, b.registry.get(id(req)))) return void res.status(403).json({ detail: 'Termostaty/głowice są dostępne tylko dla administratora.' });
    const days = Math.max(1, Math.min(366, Math.round(Number(req.query['days']) || 30)));
    res.json({ device_ieee: id(req), days: b.history.dailyEnergy(id(req), days) });
  });

  /** Polecenie do urządzenia. Stan zmienia się dopiero po potwierdzeniu z urządzenia. */
  /** Pomieszczenia domu (Ustawienia → Pomieszczenia). */
  r.get('/api/rooms', (req, res) => {
    const access = req.account?.access;
    if (!access) return void res.json({ rooms: b.rooms.list(), floors: b.rooms.floors() });
    const rooms = b.rooms.list().filter((r) => roomAllowed(access, r));
    const floors = b.rooms.floors().map((f) => ({ ...f, rooms: f.rooms.filter((r) => roomAllowed(access, r)) })).filter((f) => f.rooms.length);
    res.json({ rooms, floors });
  });
  r.put('/api/rooms', (req, res) => {
    try {
      const body = (req.body ?? {}) as { rooms?: unknown; renames?: unknown; floors?: unknown };
      const out = b.rooms.save(body.rooms, body.renames);
      const floors = body.floors !== undefined ? b.rooms.saveFloors(body.floors) : b.rooms.floors();
      b.registry.audit('control', { ieee_address: 'rooms', friendly_name: 'Pomieszczenia' }, `Pomieszczenia: ${out.rooms.join(', ') || 'brak'} (zmienione urządzenia: ${out.devices}, automatyzacje: ${out.automations})`);
      res.json({ success: true, ...out, floors });
    } catch (err) {
      res.status(err instanceof RoomError ? 400 : 500).json({ success: false, message: err instanceof Error ? err.message : String(err) });
    }
  });

  /**
   * Czujniki temperatury w belce pogody: średnia w domu i czujnik na zewnątrz.
   * Bez zapisanego wyboru: czujniki z ustawień pieca.
   */
  const HOME_TEMP_KEY = 'weather_bar_sensors';
  r.get('/api/home-temperature', (_req, res) => {
    const saved = b.db.getSetting<{ indoor: string[]; outdoor: string | null } | null>(HOME_TEMP_KEY, null);
    const fallback = b.heating.list().find((c) => c.enabled) ?? b.heating.list()[0];
    res.json(saved ?? { indoor: fallback?.sensorIds ?? [], outdoor: null });
  });
  r.put('/api/home-temperature', (req, res) => {
    const body = (req.body ?? {}) as { indoor?: unknown; outdoor?: unknown };
    const ids = new Set(b.registry.all().map((d) => d.ieee_address));
    const indoor = Array.isArray(body.indoor) ? [...new Set(body.indoor.filter((x): x is string => typeof x === 'string' && ids.has(x)))].slice(0, 50) : [];
    const outdoor = typeof body.outdoor === 'string' && ids.has(body.outdoor) ? body.outdoor : null;
    b.db.setSetting(HOME_TEMP_KEY, { indoor, outdoor });
    res.json({ success: true, indoor, outdoor });
  });

  /** Automatyzacje bez pomieszczenia → pomieszczenie z nazwy. `apply: false` tylko pokazuje propozycje. */
  r.post('/api/rooms/assign-automations', (req, res) => {
    const apply = (req.body as { apply?: unknown } | undefined)?.apply === true;
    const assigned = b.rooms.assignByName(apply);
    if (apply && assigned.length) b.registry.audit('control', { ieee_address: 'rooms', friendly_name: 'Pomieszczenia' }, `Przypisano pomieszczenia ${assigned.length} automatyzacjom według nazw`);
    res.json({ success: true, applied: apply, assigned });
  });

  /** Plan domu: wielokąty pomieszczeń per piętro (rysowane w Ustawieniach, pokazywane na Pulpicie). */
  r.get('/api/floorplan', (req, res) => {
    const stored = b.db.getSetting<{ rooms?: unknown; features?: unknown } | null>(FLOORPLAN_KEY, null);
    const roomList = Array.isArray(stored?.rooms) ? (stored!.rooms as unknown[]) : [];
    const featList = Array.isArray(stored?.features) ? (stored!.features as unknown[]) : [];
    const access = req.account?.access;
    // Konto ograniczone widzi rysunek CAŁEGO domu (wszystkie pomieszczenia, okna, drzwi),
    // ale w pomieszczeniach bez dostępu nie dostaje urządzeń do sterowania — kamer ani pieców.
    // Urządzenia Zigbee na planie i tak filtruje /api/devices (lista po stronie przeglądarki).
    const rooms = roomList
      .map(normalizePlanRoom)
      .filter((x): x is FloorPlanRoom => !!x)
      .map((x) => (!access || roomAllowed(access, x.room) ? x : { ...x, cameras: [], heaters: [] }));
    const features = featList.map(normalizePlanFeature).filter((x): x is FloorPlanFeature => !!x);
    res.json({ rooms, features });
  });
  r.put('/api/floorplan', (req, res) => {
    const body = (req.body ?? {}) as { rooms?: unknown; features?: unknown };
    const roomInput = Array.isArray(body.rooms) ? body.rooms : [];
    const featInput = Array.isArray(body.features) ? body.features : [];
    if (roomInput.length > MAX_PLAN_ROOMS) return void res.status(400).json({ success: false, message: `Najwyżej ${MAX_PLAN_ROOMS} pomieszczeń na planie.` });
    if (featInput.length > MAX_PLAN_FEATURES) return void res.status(400).json({ success: false, message: `Najwyżej ${MAX_PLAN_FEATURES} elementów na planie.` });
    const rooms = roomInput.map(normalizePlanRoom).filter((x): x is FloorPlanRoom => !!x);
    const features = featInput.map(normalizePlanFeature).filter((x): x is FloorPlanFeature => !!x);
    b.db.setSetting(FLOORPLAN_KEY, { rooms, features });
    b.registry.audit('control', { ieee_address: 'floorplan', friendly_name: 'Plan domu' }, `Zapisano plan domu (pomieszczeń: ${rooms.length}, elementów: ${features.length})`);
    res.json({ success: true, rooms, features });
  });

  r.post('/api/devices/:id/set', async (req, res) => {
    const dev = b.registry.get(id(req));
    if (!dev) return void res.status(404).json({ status: 'error', detail: 'Nie znaleziono urządzenia.' });
    if (climateForbidden(req, dev)) return void res.status(403).json({ status: 'error', detail: 'Termostaty/głowice może ustawiać tylko administrator.' });
    const command = (req.body ?? {}) as Record<string, unknown>;

    // Ustawienia alarmów należą do panelu — zapisujemy je lokalnie
    const panelPatch: Record<string, unknown> = {};
    for (const k of PANEL_SETTING_KEYS) if (command[k] !== undefined) panelPatch[k] = command[k];
    // Konto ograniczone tylko steruje urządzeniem — ustawień panelu (pomieszczenie, alarmy, kamera) nie zmienia
    if (req.account?.access && Object.keys(panelPatch).length) {
      return void res.status(403).json({ status: 'error', detail: 'To konto może tylko sterować urządzeniem, bez zmiany jego ustawień.' });
    }
    if ('motion_camera_id' in panelPatch) {
      const cam = panelPatch['motion_camera_id'];
      if (cam !== null && (typeof cam !== 'string' || cam.length > 100)) {
        return void res.status(400).json({ status: 'error', detail: 'Nieprawidłowa kamera.' });
      }
      if (cam === '') panelPatch['motion_camera_id'] = null;
      // inna kamera — stara pozycja do niej nie pasuje
      if (panelPatch['motion_camera_id'] !== dev.motion_camera_id && !('motion_camera_preset' in panelPatch)) panelPatch['motion_camera_preset'] = null;
    }
    if ('motion_camera_preset' in panelPatch) {
      const p = panelPatch['motion_camera_preset'];
      if (p !== null && (typeof p !== 'string' || p.length > 100)) return void res.status(400).json({ status: 'error', detail: 'Nieprawidłowa pozycja kamery.' });
      if (p === '') panelPatch['motion_camera_preset'] = null;
    }
    if ('motion_camera_aim' in panelPatch && ![null, 'always', 'armed', 'hours'].includes(panelPatch['motion_camera_aim'] as string | null)) {
      return void res.status(400).json({ status: 'error', detail: 'Nieprawidłowy tryb obrotu kamery.' });
    }
    for (const k of ['motion_camera_from', 'motion_camera_to'] as const) {
      if (!(k in panelPatch)) continue;
      const v = panelPatch[k];
      if (v !== null && (typeof v !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v))) return void res.status(400).json({ status: 'error', detail: 'Godzina w formacie GG:MM.' });
    }
    if ('motion_camera_return_sec' in panelPatch) {
      const s = panelPatch['motion_camera_return_sec'];
      if (s !== null && (typeof s !== 'number' || !Number.isInteger(s) || s < 0 || s > 3600)) return void res.status(400).json({ status: 'error', detail: 'Powrót kamery: 0–3600 s.' });
    }
    if ('motion_camera_offset_ms' in panelPatch) {
      const v = panelPatch['motion_camera_offset_ms'];
      const ms = validOffset(v);
      if (v !== null && ms === null) return void res.status(400).json({ status: 'error', detail: `Moment zdjęcia: do ${CALIBRATION_RANGE_MS / 1000} s przed albo po wyzwoleniu.` });
      panelPatch['motion_camera_offset_ms'] = ms;
    } else if (
      typeof dev.motion_camera_offset_ms === 'number' &&
      (('motion_camera_id' in panelPatch && panelPatch['motion_camera_id'] !== dev.motion_camera_id) ||
        ('motion_camera_preset' in panelPatch && (panelPatch['motion_camera_preset'] ?? null) !== (dev.motion_camera_preset ?? null)))
    ) {
      // inna kamera albo pozycja — wybrany moment do niej nie pasuje
      panelPatch['motion_camera_offset_ms'] = null;
    }
    if ('room' in panelPatch) {
      const room = panelPatch['room'];
      if (room !== null && (typeof room !== 'string' || room.trim().length > 40)) {
        return void res.status(400).json({ status: 'error', detail: 'Nazwa pomieszczenia: maks. 40 znaków.' });
      }
      panelPatch['room'] = b.rooms.ensure(typeof room === 'string' && room.trim() ? room.trim().replace(/\s+/g, ' ') : null);
    }
    if ('voice_light' in panelPatch && panelPatch['voice_light'] !== null && typeof panelPatch['voice_light'] !== 'boolean') {
      return void res.status(400).json({ status: 'error', detail: 'Nieprawidłowa wartość „światło”.' });
    }
    // Harmonogram alarmu czujnika: null = całą dobę; obiekt jest sanityzowany (zły kształt → 400).
    if ('alarm_schedule' in panelPatch) {
      const v = panelPatch['alarm_schedule'];
      try {
        panelPatch['alarm_schedule'] = v === null ? null : (sanitizeSchedule(v) ?? null);
      } catch {
        return void res.status(400).json({ status: 'error', detail: 'Nieprawidłowy harmonogram alarmu.' });
      }
    }
    if (Object.keys(panelPatch).length > 0) b.registry.upsert(dev.ieee_address, panelPatch as Partial<Device>);

    const deviceCommand = Object.fromEntries(Object.entries(command).filter(([k]) => !(k in panelPatch)));
    if (Object.keys(deviceCommand).length === 0) {
      return void res.json({ status: 'ok', device: pub(dev) });
    }
    const driver = b.registry.driverFor(dev);
    if (!driver) return void res.status(400).json({ status: 'error', detail: 'Urządzenie nie ma przypisanego sterownika.' });
    const result = await driver.sendCommand(dev, deviceCommand);
    b.registry.audit(result.success ? 'control' : 'warning', dev, `${JSON.stringify(deviceCommand)} → ${result.message}`);
    if (!result.success) {
      return void res.status(502).json({ status: 'error', detail: result.message, device: pub(dev) });
    }
    res.json({ status: 'ok', message: result.message, device: pub(dev) });
  });

  /** Odczyt stanu na żądanie. Zachowana stara ścieżka /test-connection używana przez kafelki. */
  const refresh = async (req: Request, res: Response) => {
    const dev = b.registry.get(id(req));
    if (!dev) return void res.status(404).json({ success: false, message: 'Nie znaleziono urządzenia.' });
    const driver = b.registry.driverFor(dev);
    if (!driver) return void res.json({ success: false, message: 'Urządzenie nie ma przypisanego sterownika.' });
    // Opcjonalna lista atrybutów (np. progi ochrony przekaźnika), domyślnie podstawowe pomiary
    const keys = Array.isArray(req.body?.keys) ? (req.body.keys as unknown[]).filter((k): k is string => typeof k === 'string') : undefined;
    const result = await driver.refresh(dev, keys);
    res.json({ ...result, device: pub(dev) });
  };
  r.post('/api/devices/:id/refresh', refresh);
  r.post('/api/devices/:id/test-connection', refresh);

  /**
   * „Szukaj teraz”: wymusza natychmiastowe odnalezienie urządzenia Wi-Fi w sieci, bez czekania
   * na automatyczny cykl. Tuya — nasłuch rozgłoszeń UDP i dopasowanie po Device ID (łapie nowy
   * adres z DHCP). Sonoff — zapytanie mDNS (gniazdko zgłasza swój adres samo).
   */
  r.post('/api/devices/:id/rediscover', async (req, res) => {
    const dev = b.registry.get(id(req));
    if (!dev) return void res.status(404).json({ success: false, message: 'Nie znaleziono urządzenia.' });
    if (dev.driver === 'tuya') {
      const result = await b.tuya.rediscover(dev.ieee_address);
      b.registry.audit(result.success ? 'control' : 'warning', dev, `Szukaj teraz: ${result.message}`);
      return void res.json({ success: result.success, message: result.message, device: pub(b.registry.get(dev.ieee_address) ?? dev) });
    }
    if (dev.driver === 'sonoff') {
      b.sonoff.query();
      return void res.json({ success: true, message: 'Wysłano zapytanie mDNS. Jeśli gniazdko jest w tej samej sieci i ma włączone „Sterowanie LAN”, zgłosi swój adres w ciągu kilku sekund.' });
    }
    res.status(400).json({ success: false, message: 'Szukanie adresu działa tylko dla urządzeń Wi-Fi (Tuya/Sonoff).' });
  });

  /** Aktualizacja oprogramowania urządzenia Zigbee: start (albo zaplanowanie dla bateryjnych) i przerwanie. */
  r.post('/api/devices/:id/firmware', async (req, res) => {
    if ((req.account?.role ?? 'admin') !== 'admin') return void res.status(403).json({ success: false, message: 'Oprogramowanie urządzeń aktualizuje tylko administrator.' });
    const dev = b.registry.get(id(req));
    if (!dev || dev.is_deleted) return void res.status(404).json({ success: false, message: 'Nie znaleziono urządzenia.' });
    if (dev.driver !== 'zigbee2mqtt') return void res.status(400).json({ success: false, message: 'Aktualizacja z panelu działa tylko dla urządzeń Zigbee.' });
    const action = req.body?.action;
    if (action !== 'start' && action !== 'cancel' && action !== 'interview') return void res.status(400).json({ success: false, message: 'Nieznane polecenie.' });
    const result = action === 'start' ? await b.z2m.startFirmware(dev) : action === 'cancel' ? await b.z2m.cancelFirmware(dev) : await b.z2m.readFeatures(dev);
    b.registry.audit(result.success ? 'control' : 'warning', dev, `Oprogramowanie (${{ start: 'aktualizacja', cancel: 'przerwanie', interview: 'odczyt funkcji' }[action as 'start' | 'cancel' | 'interview']}): ${result.message}`);
    res.json({ ...result, device: pub(b.registry.get(dev.ieee_address) ?? dev) });
  });

  r.post('/api/devices/:id/rename', async (req, res) => {
    const dev = b.registry.get(id(req));
    const name = String(req.body?.friendly_name ?? '').trim();
    if (!dev || !name) return void res.status(400).json({ success: false, message: 'Brak urządzenia lub nazwy.' });
    const driver = b.registry.driverFor(dev);
    if (driver?.rename) {
      // Zigbee2MQTT zmienia nazwę u siebie, panel zaktualizuje ją z bridge/devices
      const result = await driver.rename(dev, name);
      if (!result.success) return void res.status(502).json({ success: false, message: result.message });
    }
    b.registry.upsert(dev.ieee_address, { friendly_name: name });
    b.registry.audit('rename', dev, `Zmieniono nazwę "${dev.friendly_name}" → "${name}".`);
    b.events.broadcast({ type: 'device_renamed', device_ieee: dev.ieee_address, friendly_name: name });
    res.json({ success: true, device: pub(dev) });
  });

  /** Konfiguracja urządzenia Wi-Fi (klucze, IP, wersja, mapa DP, kategoria). */
  r.post('/api/devices/:id/configure', (req, res) => {
    const dev = b.registry.get(id(req));
    if (!dev) return void res.status(404).json({ success: false, message: 'Nie znaleziono urządzenia.' });
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: Partial<Device> = {};
    const str = (k: string) => (typeof body[k] === 'string' ? (body[k] as string).trim() : undefined);

    if (str('friendly_name')) patch.friendly_name = str('friendly_name');
    if (body['ip_address'] !== undefined) {
      const ip = str('ip_address');
      if (ip && !isValidIpv4(ip)) {
        return void res.status(400).json({ success: false, message: 'Nieprawidłowy adres IP — podaj poprawny adres IPv4 (np. 10.0.0.50) albo zostaw puste, aby panel szukał urządzenia sam.' });
      }
      patch.ip_address = ip || undefined;
    }
    if (typeof body['category'] === 'string' && CATEGORIES.includes(body['category'] as DeviceCategory)) {
      patch.category = body['category'] as DeviceCategory;
    }
    // Klucze: pusty string = bez zmian (przeglądarka nigdy nie dostaje zapisanych kluczy)
    if (str('local_key')) patch.local_key = str('local_key');
    if (str('sonoff_device_key')) patch.sonoff_api_key = str('sonoff_device_key');
    if (str('sonoff_device_id')) patch.sonoff_device_id = str('sonoff_device_id');
    if (str('tuya_dev_id')) patch.tuya_dev_id = str('tuya_dev_id');
    if (str('tuya_protocol_version')) patch.tuya_protocol_version = str('tuya_protocol_version');
    if (body['tuya_dp_map'] !== undefined) {
      const map = parseDpMap(body['tuya_dp_map']);
      if (map === undefined) return void res.status(400).json({ success: false, message: 'Nieprawidłowa mapa DP (oczekiwany JSON {"1": {"code": "switch"}}).' });
      patch.tuya_dp_map = map;
    }

    const updated = b.registry.upsert(dev.ieee_address, { ...patch, last_error: null });
    if (updated.driver === 'tuya') b.tuya.sync(updated);
    if (updated.driver === 'tv') b.tv.sync(updated);
    b.registry.audit('control', updated, `Zmieniono konfigurację: ${Object.keys(patch).join(', ') || 'brak zmian'}.`);
    res.json({ success: true, message: 'Zapisano konfigurację.', device: pub(updated) });
  });

  r.post('/api/devices/:id/delete', (req, res) => {
    const dev = b.registry.softDelete(id(req));
    if (!dev) return void res.status(404).json({ success: false, message: 'Nie znaleziono urządzenia.' });
    res.json({ success: true, message: 'Ukryto urządzenie z pulpitu.', device: pub(dev) });
  });

  r.post('/api/devices/:id/restore', (req, res) => {
    const dev = b.registry.restore(id(req));
    if (!dev) return void res.status(404).json({ success: false, message: 'Nie znaleziono urządzenia.' });
    if (dev.driver === 'tuya') b.tuya.sync(dev);
    if (dev.driver === 'tv') b.tv.sync(dev);
    res.json({ success: true, message: 'Przywrócono urządzenie.', device: pub(dev) });
  });

  /** Trwałe usunięcie z panelu (z historią). Opcjonalnie także z sieci Zigbee (?from_network=true). */
  const permanentDelete = async (req: Request, res: Response) => {
    const dev = b.registry.get(id(req));
    if (!dev) return void res.status(404).json({ success: false, message: 'Nie znaleziono urządzenia.' });
    let note = '';
    if (req.query['from_network'] === 'true' || req.body?.from_network === true) {
      const result = await b.registry.driverFor(dev)?.remove?.(dev);
      if (result) {
        note = result.success
          ? ' Wysłano do Zigbee2MQTT prośbę o usunięcie z sieci.'
          : ` Nie udało się przekazać prośby o usunięcie z sieci Zigbee (${result.message}) — urządzenie pozostaje sparowane i wróci na listę.`;
      }
    } else if (dev.driver === 'zigbee2mqtt') {
      note = ' Urządzenie pozostaje sparowane w Zigbee2MQTT, więc wróci na listę przy najbliższej synchronizacji.';
    }
    if (dev.driver === 'tuya') b.tuya.forget(dev.ieee_address);
    if (dev.driver === 'tv') b.tv.forget(dev.ieee_address);
    b.registry.purge(dev.ieee_address);
    res.json({ success: true, message: `Usunięto urządzenie i jego historię.${note}` });
  };
  r.post('/api/devices/:id/permanent-delete', permanentDelete);
  r.delete('/api/devices/:id/permanent', permanentDelete);

  r.post('/api/devices/batch', (req, res) => {
    const action = String(req.body?.action ?? '');
    const list = Array.isArray(req.body?.ieee_list) ? (req.body.ieee_list as string[]) : [];
    let processed = 0;
    for (const devId of list) {
      const dev = b.registry.get(devId);
      if (!dev) continue;
      if (action === 'soft_delete') b.registry.softDelete(devId);
      else if (action === 'restore') b.registry.restore(devId);
      else if (action === 'permanent_delete') {
        if (dev.driver === 'tuya') b.tuya.forget(devId);
        if (dev.driver === 'tv') b.tv.forget(devId);
        b.registry.purge(devId);
      } else continue;
      processed++;
    }
    b.registry.emitAll();
    res.json({ success: true, processed_count: processed, message: `Przetworzono ${processed} urządzeń.` });
  });

  const purgeAll = (_req: Request, res: Response) => {
    b.tuya.stop();
    b.tv.stop();
    b.registry.purgeAll();
    b.tuya.start();
    b.tv.start();
    // Ponowne połączenie z brokerem sprawia, że lista urządzeń Zigbee2MQTT (retained) wraca od razu,
    // a nie dopiero przy następnej zmianie w sieci Zigbee; gniazdka Sonoff zgłoszą się przez mDNS.
    b.z2m.reconfigure({});
    b.sonoff.query();
    res.json({ success: true, message: 'Usunięto wszystkie urządzenia i historię. Urządzenia Zigbee wracają z listy Zigbee2MQTT.' });
  };
  r.post('/api/devices/purge-all', purgeAll);
  r.post('/api/devices/reset', purgeAll);

  r.post('/api/permit-join', async (req, res) => {
    const duration = Number(req.body?.duration ?? 120);
    const result = await b.z2m.permitJoin(duration);
    if (!result.success) return void res.status(502).json({ status: 'error', detail: result.message });
    b.events.broadcast({ type: 'permit_join', duration });
    res.json({ status: 'ok', duration });
  });

  return r;
}

/** Akceptuje obiekt lub JSON w tekście: {"1": {"code": "switch", "type": "Boolean"}} albo {"1": "switch"}. */
function parseDpMap(input: unknown): Record<string, TuyaDpSpec> | null | undefined {
  if (input === null || input === '') return null;
  let obj = input;
  if (typeof input === 'string') {
    try {
      obj = JSON.parse(input);
    } catch {
      return undefined;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
  const out: Record<string, TuyaDpSpec> = {};
  for (const [dp, spec] of Object.entries(obj as Record<string, unknown>)) {
    if (!/^\d+$/.test(dp)) return undefined;
    if (typeof spec === 'string') out[dp] = { code: spec };
    else if (spec && typeof spec === 'object' && typeof (spec as TuyaDpSpec).code === 'string') out[dp] = spec as TuyaDpSpec;
    else return undefined;
  }
  return out;
}
