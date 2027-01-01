import { config, dataPath } from './config';
import { Db } from './db';
import { EventBus } from './events';
import { History } from './history';
import { Notifier } from './notifications';
import { DeviceRegistry } from './registry';
import { Zigbee2MqttDriver } from './drivers/zigbee2mqtt';
import { SonoffDriver } from './drivers/sonoff';
import { TuyaDriver } from './drivers/tuya';
import { TuyaCloudSync } from './tuya-cloud-sync';
import { VacuumRuns } from './vacuum-runs';
import { TvDriver } from './drivers/tv/tv';
import { Watchdog } from './watchdog';
import { InverterService } from './inverter/service';
import { CctvService } from './cctv/service';
import { scheduleLocation } from './cctv/schedule';
import { Announcer } from './announce/service';
import { MediaServer } from './announce/media-server';
import { Tts } from './announce/tts';
import { DETECT_LABELS, PersonAlarms } from './cctv/person-alarm';
import { DEFAULT_TOUR_RESUME_SEC, MotionTracker } from './cctv/motion-tracker';
import { MotionSnapshots, type CaptureAt } from './cctv/motion-snapshots';
import { bufferedCameras } from './cctv/buffered-cameras';
import { AlarmPhotos } from './alarm-photos';
import { cameraAlarmKind } from '../app/models/cctv-vendor.models';
import { SensorAim } from './cctv/sensor-aim';
import { Recorder } from './cctv/recorder';
import { FrameBuffers } from './cctv/frame-buffer';
import { SnapshotCalibration } from './cctv/snapshot-calibration';
import { RulesService } from './rules/service';
import { Assistant } from './ai/assistant';
import { DraftStore } from './ai/drafts';
import { PluginToken } from './ai/plugin-token';
import { HouseTools } from './ai/tools';
import { PresenceService } from './presence/service';
import { ChatService } from './chat';
import { CalendarService } from './calendar/service';
import { PushService } from './push';
import { UpdateService } from './update';
import { HeatingService, type OutdoorFetcher } from './heating/service';
import { SwitchLinkService } from './switch-links/service';
import { SensorFeedService } from './sensor-feeds/service';
import { fetchPointWeather } from './weather/grid';
import { WeatherAlerts, alertSentence, alertsSummary } from './weather/alerts';
import { isExtremeWarning } from '../app/models/weather-alerts.models';
import { StormWatch } from './weather/storm';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SnapshotStore } from './cctv/snapshot-store';
import { CameraFinder } from './cctv/camera-finder';
import { ArmService } from './arm';
import { AlarmSystem } from './alarm';
import { AccountStore } from './accounts';
import { SpeechRecognizer } from './voice/stt';
import { CAMERA_LISTEN_KEY, CameraListener, loadCameraListen } from './voice/camera-listener';
import { VoiceService } from './voice/service';
import { fetchHomeForecast } from './voice/forecast';
import type { VoiceTimer } from './voice/timers';
import { RoomsService } from './rooms';
import { applyTracking, trackingState } from './cctv/tracking-toggle';
import { DEFAULT_PTZ_TIMINGS } from './cctv/ptz-control';
import { UptimeService } from './uptime/service';
import { TelegramBot } from './telegram-bot';
import { OneShotScheduler, type OneShotAction, type OneShotJob } from './telegram/one-shot';
import { captureAudioClip } from './cctv/audio-clip';

export interface Backend {
  db: Db;
  events: EventBus;
  history: History;
  notifier: Notifier;
  push: PushService;
  registry: DeviceRegistry;
  z2m: Zigbee2MqttDriver;
  sonoff: SonoffDriver;
  tuya: TuyaDriver;
  tuyaCloud: TuyaCloudSync;
  vacuumRuns: VacuumRuns;
  tv: TvDriver;
  watchdog: Watchdog;
  inverter: InverterService;
  cctv: CctvService;
  motionSnapshots: MotionSnapshots;
  frameBuffers: FrameBuffers;
  calibration: SnapshotCalibration;
  snapshotStore: SnapshotStore;
  arm: ArmService;
  alarm: AlarmSystem;
  personAlarms: PersonAlarms;
  motionTracker: MotionTracker;
  recorder: Recorder;
  rules: RulesService;
  presence: PresenceService;
  chat: ChatService;
  calendar: CalendarService;
  heating: HeatingService;
  switchLinks: SwitchLinkService;
  sensorFeeds: SensorFeedService;
  update: UpdateService;
  announcer: Announcer;
  weatherAlerts: WeatherAlerts;
  storm: StormWatch;
  castMedia: MediaServer;
  accounts: AccountStore;
  tts: Tts;
  stt: SpeechRecognizer;
  voice: VoiceService;
  rooms: RoomsService;
  cameraListener: CameraListener;
  uptime: UptimeService;
  telegramBot: TelegramBot;
  cameraFinder: CameraFinder;
  ai: { tools: HouseTools; drafts: DraftStore; assistant: Assistant; pluginToken: PluginToken };
  start(): void;
  stop(): void;
}

/** Ustawienia MQTT zapisane z panelu mają pierwszeństwo przed zmiennymi środowiskowymi. */
export interface MqttSettings {
  url?: string;
  topic?: string;
}

export function createBackend(dbPath = dataPath('simplehome.db'), opts: { fetchOutdoor?: OutdoorFetcher; recordingsDir?: string; snapshotsDir?: string; chatMediaDir?: string; aiTokenFile?: string } = {}): Backend {
  const db = new Db(dbPath);
  const accounts = new AccountStore(db);
  const events = new EventBus();
  const history = new History(db);
  const push = new PushService(db);
  const notifier = new Notifier(db, events, push);
  const registry = new DeviceRegistry(db, events, history, notifier);

  const mqtt = db.getSetting<MqttSettings>('mqtt', {});
  const z2m = new Zigbee2MqttDriver(
    {
      url: mqtt.url || config.mqttUrl,
      topic: mqtt.topic || config.mqttTopic,
      username: config.mqttUser,
      password: config.mqttPassword,
    },
    registry,
    events,
  );
  const sonoff = new SonoffDriver(registry);
  // Tuya pod nowym adresem IP (DHCP po restarcie sieci): sterownik sam szuka po Device ID,
  // a tu zgłaszamy zmianę — przestawiamy monitory Dostępności i podpowiadamy rezerwację DHCP.
  const tuya = new TuyaDriver(registry, (dev, oldIp, newIp) => {
    const monitors = uptime.retargetHost(oldIp, newIp);
    const extra = monitors.length ? ` Monitory w Dostępności też przestawione: ${monitors.join(', ')}.` : '';
    registry.audit('control', dev, `Urządzenie „${dev.friendly_name}” znalezione pod nowym adresem ${newIp} (poprzednio ${oldIp}).`);
    notifier.system(
      'device',
      'info',
      `${dev.friendly_name} ma nowy adres`,
      `Urządzenie Wi-Fi „${dev.friendly_name}” zniknęło spod ${oldIp} i panel znalazł je po Device ID pod ${newIp}. Adres w panelu został poprawiony.${extra} Żeby adres się nie zmieniał, zarezerwuj go dla tego urządzenia w routerze (DHCP).`,
    );
  });
  const tuyaCloud = new TuyaCloudSync(db, registry, tuya, (title, body) => notifier.system('device', 'info', title, body));
  // Gdy urządzenie Tuya uporczywie nie łączy (po przeparowaniu zmienił się Local Key),
  // sterownik prosi o pobranie aktualnych kluczy z chmury (z wbudowanym debounce).
  tuya.onConnectTrouble = () => tuyaCloud.onDeviceTrouble();
  const vacuumRuns = new VacuumRuns(db);
  tuya.onMessage = (dev, payload) => vacuumRuns.onMessage(dev, payload);
  vacuumRuns.onStranded = (id, message) => {
    const dev = registry.get(id);
    if (dev && !dev.is_deleted) notifier.system('vacuum_stranded', 'warning', `${dev.friendly_name} stoi poza bazą`, message);
  };
  const tv = new TvDriver(registry);
  registry.registerDriver(z2m);
  registry.registerDriver(sonoff);
  registry.registerDriver(tuya);
  registry.registerDriver(tv);
  const watchdog = new Watchdog(registry, notifier, () => z2m.status);
  const inverter = new InverterService(db, registry, notifier, { retentionDays: config.inverterRetentionDays });
  const cctv = new CctvService(db, { ffmpegPath: config.ffmpegPath });
  // Kamery dodane przed obsługą PTZ: sprawdź w tle, które się obracają
  setTimeout(() => {
    cctv.detectPending();
    // Trasy kamer, które jeździły przed restartem, ruszają dalej
    cctv.ptz.resumeTours((id) => cctv.cameras().some((c) => c.id === id && c.ptz));
  }, 5000).unref();
  const snapshotStore = new SnapshotStore(db, opts.snapshotsDir ?? (dbPath === ':memory:' ? join(tmpdir(), `simplehome-snaps-${process.pid}`) : join(config.dataDir, 'snapshots')));
  const motionSnapshots = new MotionSnapshots(events, registry, (id) => cctv.snapshot(id), Date.now, snapshotStore);
  // Zdjęcia w wybranym momencie (kalibracja): ostatnie sekundy obrazu w pamięci, bez dekodowania
  const frameBuffers = new FrameBuffers({
    ffmpegPath: config.ffmpegPath,
    url: (id) => (cctv.offReason(id) ? null : (cctv.configsWithSecrets().find((c) => c.id === id)?.url ?? null)),
    wanted: () => bufferedCameras(registry.all(), rules.list(), arm.armed(), new Date()),
  });
  const captureAt: CaptureAt = async (id, at) => {
    const off = cctv.offReason(id);
    if (off) return { error: off };
    const hit = await frameBuffers.frameAt(id, at);
    if (hit) return { ...hit, source: 'buffer' };
    console.warn('[CCTV] Brak wybranej chwili w buforze — zdjęcie robione teraz.');
    return cctv.snapshot(id);
  };
  motionSnapshots.captureAt = captureAt;
  const recorder = new Recorder(db, cctv, events, registry, {
    dir: opts.recordingsDir ?? join(config.dataDir, 'recordings'),
    ffmpegPath: config.ffmpegPath,
  });
  const personAlarms = new PersonAlarms(cctv, notifier, {
    onDetect: (id, kind) => {
      recorder.addEvent(id, kind, DETECT_LABELS[kind]);
      // Śledzenie w kamerze ma pierwszeństwo przed trasą: ruch wstrzymuje trasę, cisza ją wznawia.
      // Zdarzenia tuż po przejeździe trasy pomijamy (kamera mogła zgłosić własny obrót jako ruch).
      // Uzbrojony dom: wykrycie przez kamerę = seria zdjęć z niej
      if (kind !== 'tamper') alarm.cameraDetected(id, DETECT_LABELS[kind]);
      if ((kind === 'motion' || kind === 'person') && cctv.ptz.tourRunning(id) && !cctv.ptz.tourTravelling(id, 5000)) {
        const cam = cctv.configsWithSecrets().find((c) => c.id === id);
        if (cam && !cam.track_motion && cam.track_mode === 'camera') cctv.ptz.holdTour(id, (cam.track_tour_resume_sec ?? DEFAULT_TOUR_RESUME_SEC) * 1000);
      }
    },
    location: () => scheduleLocation(db),
    alsoWanted: (c) => (c.track_mode === 'camera' && !c.track_motion && cctv.ptz.tourRunning(c.id)) || alarm.wantsCamera(c.id),
  });
  personAlarms.onSnapshot = (id, jpeg) => snapshotStore.add(id, 'person', 'Kamera wykryła osobę', jpeg);
  const motionTracker = new MotionTracker(cctv);
  // Śledzenie ruchu przez serwer (kamera obrotowa): potwierdzony ruch przy uzbrojonym domu = zdjęcia
  motionTracker.onMotion = (id) => alarm.cameraDetected(id, 'Kamera śledzi ruch');
  const castMedia = new MediaServer(config.castMediaPort);
  const tts = new Tts({ piperPath: config.piperPath, voicesDir: config.piperVoices, ffmpegPath: config.ffmpegPath });
  const announcer = new Announcer(db, registry, tts, castMedia);
  notifier.onAlarm((dev, _type, message) => announcer.onAlarm(dev, message));
  const rules = new RulesService(
    db,
    registry,
    notifier,
    events,
    () => inverter.live,
    (act) => cctv.ptzClient(act.cameraId) && cctv.ptz.runAction(act.cameraId, act.op, act.target),
    async (act) => {
      const r = await announcer.say(act.text, { targets: act.targets, title: 'Automatyzacja' });
      return `komunikat na ${r.targets.length} TV`;
    },
  );
  // Ostrzeżenia IMGW dla powiatu domu: powiadomienie, komunikat na TV, automatyzacje
  const weatherAlerts = new WeatherAlerts(db);
  rules.warningsText = () => alertsSummary(weatherAlerts.active());
  // Uzbrojenie domu: automatyzacje „tylko gdy uzbrojony”, wyzwalacz i akcja „uzbrój / rozbrój”
  const arm = new ArmService(db, events);
  motionSnapshots.isArmed = () => arm.armed();
  rules.isArmed = () => arm.armed();
  rules.setArmed = (armed, by) => {
    arm.set(armed, by);
    return armed ? 'dom uzbrojony' : 'dom rozbrojony';
  };
  arm.onChange((s) => {
    notifier.system('arm', 'info', s.armed ? 'Dom uzbrojony' : 'Dom rozbrojony', `${s.armed ? 'Uzbroił' : 'Rozbroił'}: ${s.by ?? 'panel'}.`);
    rules.onArm(s.armed);
    // nasłuch wykryć kamer potrzebny od razu (zdjęcia przy uzbrojonym domu), nie po 30 s
    setTimeout(() => personAlarms.refresh(), 0).unref?.();
  });
  // Obecność domowników (geofencing sieciowy): rozpoznanie „dom / poza domem” po adresie IP konta;
  // warunek i wyzwalacz „obecność” w automatyzacjach.
  const presence = new PresenceService(db, events, accounts);
  const chat = new ChatService(db, accounts, opts.chatMediaDir ?? dataPath('chat-media'));
  const calendar = new CalendarService(db, events, notifier, accounts);
  rules.presenceHome = (who) => presence.isHome(who);
  presence.onTransition = (t) => rules.onPresence(t);
  presence.onPosition = (p) => rules.onPosition(p);
  presence.approachRadius = (id) => rules.approachRadius(id);
  rules.cctvAlarm = async (act) => {
    const r = await cctv.cameraAlarm(act.cameraId, act.on);
    alarm.noteCameraAlarm(act.cameraId, act.on);
    return r;
  };
  // Pozycja kamery przypisana do czujnika: ruch / otwarcie obraca kamerę i robi zdjęcie po dojechaniu
  const sensorAim = new SensorAim(events, registry, {
    goto: (id, preset) => cctv.ptz.runAction(id, 'preset', preset),
    home: (id) => cctv.ptz.runAction(id, 'home'),
    armed: () => arm.armed(),
    sinceManual: (id) => cctv.ptz.sinceManual(id),
    snapshot: async (id, label) => {
      const detected = Date.now();
      await new Promise((r) => setTimeout(r, cctv.ptz.arrivalIn(id) + 800));
      return motionSnapshots.takeNow(id, label, detected);
    },
  });
  // Zdjęcia z kamer przy zdarzeniach w uzbrojonym domu: rejestr 48 h, panele, powiadomienie ze zdjęciem
  const cameraName = (id: string) => cctv.cameras().find((c) => c.id === id)?.name ?? 'kamera';
  const alarmPhotos = new AlarmPhotos({
    capture: (id) => cctv.snapshot(id),
    // kamera obrotowa jedzie na pozycję czujnika — pierwsze zdjęcie po dojechaniu
    settleMs: (id) => {
      const ms = cctv.ptz.arrivalIn(id);
      return ms > 0 ? ms + 800 : 0;
    },
    store: snapshotStore,
    cameraName,
    broadcast: (photo) => events.broadcast({ type: 'alarm_photo', photo }),
    notify: (photo, jpeg) =>
      notifier.system(
        'alarm_photo',
        photo.critical ? 'critical' : 'warning',
        photo.critical ? `ALARM — ${photo.camera_name}` : `Uzbrojony dom — ${photo.camera_name}`,
        `${photo.label} (${new Date(photo.ts).toLocaleTimeString('pl-PL', { timeZone: 'Europe/Warsaw' })}). Kolejne zdjęcia: CCTV → Zdjęcia.`,
        { url: `/api/cctv/snapshots/${photo.id}`, jpeg },
      ),
  });
  // Alarm: czujniki przy uzbrojonym domu → powiadomienie, syrena w panelach i kamerach, komunikat na TV
  const alarm = new AlarmSystem(db, events, arm, {
    devices: () => registry.all(),
    notify: (level, subject, message, opts) => notifier.system('alarm', level, subject, message, undefined, opts),
    cameraAlarm: (id, on) => cctv.cameraAlarm(id, on),
    announce: (text) => announcer.sayAlert(text, 'ALARM', true),
    onAlarm: (sensor) => rules.onAlarm(sensor),
    photos: (ids, label, critical) => alarmPhotos.event(ids, label, critical),
    cameras: () => cctv.cameras().filter((c) => c.enabled).map((c) => c.id),
    alarmCameras: () => cctv.cameras().filter((c) => c.enabled && cameraAlarmKind(c)).map((c) => c.id),
  });
  // Zdjęcie po obrocie: czekamy na szacowany dojazd kamery (+ zapas na opóźnienie obrazu)
  rules.ptzSnapshot = async (cameraId, label, offsetMs) => {
    const detected = Date.now();
    if (offsetMs !== undefined) return motionSnapshots.takeNow(cameraId, label, detected, offsetMs);
    await new Promise((r) => setTimeout(r, cctv.ptz.arrivalIn(cameraId) + 800));
    return motionSnapshots.takeNow(cameraId, label, detected);
  };
  weatherAlerts.onAlert((a, s) => {
    const sentence = alertSentence(a);
    // Powiadomienie i komunikat na TV tylko przy naprawdę groźnej pogodzie (automatyzacje dostają wszystkie)
    const extreme = isExtremeWarning(a);
    if (s.notify && extreme) {
      notifier.system('weather_warning', a.level >= 3 ? 'critical' : a.level >= 2 ? 'warning' : 'info', `IMGW: ${a.event} (${a.level}°)`, sentence);
    }
    if (s.announce && extreme && a.level >= s.announceLevel) announcer.sayAlert(`Uwaga. ${sentence}`, `IMGW: ${a.event}`, a.level >= 3);
    rules.onWeatherAlert(a, sentence);
  });
  // Alarm burzowy: wyładowanie w promieniu od domu — jeden raz na burzę
  const storm = new StormWatch(db, () => weatherAlerts.settings().teryt);
  storm.onStorm(({ km, settings }) => {
    const dist = km < 1 ? 'mniej niż kilometr' : `${Math.round(km)} ${Math.round(km) === 1 ? 'kilometr' : 'km'}`;
    const text = `Uwaga, burza w pobliżu. Wyładowanie atmosferyczne ${dist} od domu.`;
    if (settings.notify) notifier.system('storm', 'warning', 'Burza w pobliżu', `Wyładowanie ${km} km od domu (promień alarmu ${settings.radiusKm} km).`);
    if (settings.announce) announcer.sayAlert(text, 'Burza w pobliżu');
    rules.onStorm(km, text);
  });
  // Temperatura zewnętrzna dla trybu letniego pieca: prognoza dla lokalizacji z automatyzacji
  const fetchOutdoor: OutdoorFetcher =
    opts.fetchOutdoor ??
    (async () => {
      const loc = rules.getLocation();
      return (await fetchPointWeather(loc.lat, loc.lon)).temp;
    });
  const heating = new HeatingService(db, registry, notifier, events, fetchOutdoor);
  const switchLinks = new SwitchLinkService(db, registry, events);
  const sensorFeeds = new SensorFeedService(db, registry, events);

  // version.json leży w dist/ obok app/server/server.mjs (zapisuje go install.sh)
  const update = new UpdateService({ versionFile: join(import.meta.dirname, '../../version.json'), dataDir: config.dataDir });

  const rooms = new RoomsService(db, registry, rules);

  // Sterowanie głosem: rozpoznawanie offline + wykonanie poleceń
  const stt = new SpeechRecognizer({ python: config.voskPython, libDir: config.voskLib, modelDir: config.voskModel });
  const VOICE_AUDIT = { ieee_address: 'voice', friendly_name: 'Sterowanie głosem' };
  const voice = new VoiceService({
    devices: () => registry.all(),
    roomList: () => rooms.list(),
    floors: () => rooms.floors(),
    arm: { get: () => arm.get(), set: (a: boolean, by: string) => arm.set(a, by), exitDelaySec: () => (alarm.activeSensors().length ? alarm.config().exitDelaySec : 0), pinRequired: () => alarm.hasPin() },
    send: async (dev, command) => {
      const driver = registry.driverFor(dev);
      if (!driver) return { success: false, message: 'brak sterownika' };
      const res = await driver.sendCommand(dev, command);
      registry.audit(res.success ? 'control' : 'warning', dev, `głos: ${JSON.stringify(command)} → ${res.message}`);
      return res;
    },
    heating: {
      list: () => heating.list(),
      statuses: () => heating.statuses(),
      update: (id, patch) => heating.update(id, patch),
      startFireplace: (o) => heating.startFireplace(o),
      stopFireplace: () => heating.stopFireplace(),
      fireplaceActive: () => heating.fireplaceOn(),
    },
    automations: () => rules.list(),
    runAutomation: (id) => rules.runNow(id),
    audit: (text) => registry.audit('control', VOICE_AUDIT, text),
    forecast: () => {
      const loc = rules.getLocation();
      return fetchHomeForecast(loc.lat, loc.lon);
    },
    inverter: () => {
      const st = inverter.status;
      const d = new Date(Date.now() - 86400_000);
      const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const yesterday = st.configured ? (inverter.store.daily(3).find((x) => x.day === day) ?? null) : null;
      return { configured: st.configured && st.enabled, connected: st.connected, live: inverter.live, yesterday };
    },
    cameraNames: () => cctv.cameras().map((c) => c.name),
    cameraEvents: (from, to) => {
      const names = new Map(cctv.cameras().map((c) => [c.id, c.name]));
      const rows = db.sql
        .prepare('SELECT camera_id, kind, ts FROM cctv_events WHERE ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT 5000')
        .all(from, to) as { camera_id: string; kind: string; ts: number }[];
      return rows.filter((r) => names.has(r.camera_id)).map((r) => ({ camera: names.get(r.camera_id)!, kind: r.kind, ts: r.ts }));
    },
    timerStore: {
      load: () => db.getSetting<VoiceTimer[]>('voice_timers', []),
      save: (list) => db.setSetting('voice_timers', list),
    },
    remind: (text) => {
      // Komunikat na telewizorach z ustawień komunikatów + powiadomienie (lista, push, e-mail/Telegram)
      notifier.system('voice_reminder', 'warning', 'Przypomnienie', text);
      void announcer.say(text, { title: 'Przypomnienie' }).catch((err: unknown) => console.warn(`[GŁOS] Przypomnienie na telewizorze nieudane: ${err instanceof Error ? err.message : String(err)}`));
    },
    memory: {
      get: <T,>(key: string, def: T) => db.getSetting<T>(key, def),
      set: (key, value) => db.setSetting(key, value),
    },
    ptz: {
      cameras: async () => {
        const cams = cctv.cameras().filter((c) => c.ptz && c.enabled !== false);
        const out = await Promise.all(
          cams.map(async (c) => {
            try {
              const st = await cctv.ptzState(c.id);
              const w = st.mode === 'absolute' ? await cctv.ptz.where(c.id) : null;
              return {
                id: c.id,
                name: c.name,
                presets: st.presets.map((p) => ({ id: p.id, name: p.name, pan: p.pan, tilt: p.tilt })),
                tours: st.tours.map((t) => ({ id: t.id, name: t.name })),
                running: st.running?.tourId ?? null,
                position: st.position ?? null,
                span: w ? w.range.panMax - w.range.panMin : null,
              };
            } catch {
              return { id: c.id, name: c.name, presets: [], tours: [], running: null, position: null, span: null };
            }
          }),
        );
        return out;
      },
      // Głos działa jak panel: pozycja albo dom wstrzymuje trasę na chwilę (wpis w dzienniku robi VoiceService)
      preset: (id, presetId) => cctv.ptzGotoPreset(id, presetId),
      home: (id) => cctv.ptzHome(id),
      startTour: async (id, tourId) => {
        cctv.ptzClient(id);
        await cctv.ptz.startTour(id, tourId);
      },
      stopTour: (id) => cctv.ptz.stopTour(id),
      nudge: async (id, pan, tilt, steps) => {
        await cctv.ptzMove(id, pan, tilt);
        if (steps > 1) await new Promise((r) => setTimeout(r, (steps - 1) * DEFAULT_PTZ_TIMINGS.stepMs + 100));
        await cctv.ptzStop(id);
      },
      tracking: async (id) => (await trackingState(cctv, id)).enabled,
      setTracking: (id, on) => applyTracking(cctv, motionTracker, id, { enabled: on }),
      light: (id) => cctv.sonoffLight(id),
      setLight: (id, on) => cctv.sonoffSetLight(id, on),
    },
  });
  rules.floorPower = (act) => voice.floorPower(act.floor, act.on, act.what);

  // Zdjęcia z czujników (okienka na Pulpicie) od razu na Telegram. Przy uzbrojonym domu zdjęcia z czujników
  // alarmu idą już jako zdjęcia alarmowe — bez dubli. Kamera obrotowa z pozycją czujnika: wysyłamy
  // zdjęcie po dojechaniu (pokazuje miejsce zdarzenia), a nie klatkę sprzed obrotu.
  const sensorPhotoAt = new Map<string, number>();
  motionSnapshots.onShot = (shot) => {
    const cfg = notifier.getConfig();
    // Zdjęcia z czujników: master-przełącznik + co najmniej jeden kanał (push do apki / Telegram).
    if (!cfg.telegram_sensor_photos || (!cfg.telegram_enabled && !cfg.ntfy_enabled)) return;
    const dev = shot.sensorIeee ? registry.get(shot.sensorIeee) : undefined;
    const cam = cctv.cameras().find((c) => c.id === shot.cameraId);
    if (shot.kind === 'motion' && dev?.motion_camera_preset && cam?.ptz && typeof dev.motion_camera_offset_ms !== 'number') return;
    if (arm.armed() && dev && alarm.activeSensors().some((a) => a.id === dev.ieee_address)) return;
    const label = shot.label.replace(/ \(po obrocie\)$/, '');
    const key = shot.sensorIeee || label;
    const last = sensorPhotoAt.get(key) ?? 0;
    if (shot.at - last < cfg.telegram_sensor_cooldown_sec * 1000) return;
    sensorPhotoAt.set(key, shot.at);
    const time = new Date(shot.at).toLocaleTimeString('pl-PL', { timeZone: 'Europe/Warsaw', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const camName = cam?.name ?? 'kamera';
    void notifier.cameraPhoto(`📷 ${camName}`, `${label}\n${camName} · ${time}`, shot.jpeg);
  };

  // Kamera pod nowym adresem IP (DHCP po zaniku prądu): szukanie po zapamiętanym MAC
  const cameraFinder = new CameraFinder({
    cameras: () =>
      cctv
        .configsWithSecrets()
        .filter((c) => c.enabled)
        .flatMap((c) => {
          try {
            const u = new URL(c.url);
            if (!/^rtsps?:$/.test(u.protocol) || !u.hostname) return [];
            return [{ id: c.id, name: c.name, host: u.hostname, port: Number(u.port) || 554, mac: c.mac, find: c.find_moved !== false }];
          } catch {
            return [];
          }
        }),
    setMac: (id, mac) => cctv.setMac(id, mac),
    relocate: (id, oldHost, newHost) => {
      const cam = cctv.relocate(id, oldHost, newHost);
      if (!cam) return;
      const monitors = uptime.retargetHost(oldHost, newHost);
      personAlarms.sync();
      motionTracker.sync();
      recorder.sync();
      const extra = monitors.length ? ` Monitory w Dostępności też przestawione: ${monitors.join(', ')}.` : '';
      registry.audit('control', { ieee_address: 'cctv', friendly_name: 'CCTV' }, `Kamera „${cam.name}” znaleziona pod nowym adresem ${newHost} (poprzednio ${oldHost}).`);
      notifier.system(
        'cctv',
        'info',
        `Kamera ${cam.name} ma nowy adres`,
        `Kamera „${cam.name}” zniknęła spod ${oldHost} i panel znalazł ją po adresie MAC pod ${newHost}. Adres w panelu został poprawiony.${extra} Żeby adres się nie zmieniał, zarezerwuj go dla tej kamery w routerze (DHCP).`,
      );
    },
  });

  // Sterowanie urządzeniem (gniazdo/przełącznik/wentylator) — wspólne dla bota i zleceń jednorazowych
  const CONTROLLABLE = new Set(['plug', 'switch', 'fan', 'valve', 'vacuum']);
  const setPower = async (id: string, on: boolean): Promise<string> => {
    const dev = registry.get(id);
    if (!dev) return 'urządzenie nieznane';
    const driver = registry.driverFor(dev);
    if (!driver) return `brak sterownika dla ${dev.friendly_name}`;
    const res = await driver.sendCommand(dev, { state: on ? 'ON' : 'OFF' });
    registry.audit('control', dev, `${dev.friendly_name}: ${on ? 'włącz' : 'wyłącz'} (Telegram)`);
    return res.message || (on ? 'włączone' : 'wyłączone');
  };

  // Teksty podsumowań dla komend Telegram (/status, /falownik, /temperatura)
  const fmtW = (w: number) => `${Math.round(w)} W`;
  const heatName = (id: string) => heating.list().find((c) => c.id === id)?.name ?? 'Piec';
  const heatingText = (): string => {
    const sts = heating.statuses();
    if (!sts.length) return 'Ogrzewanie nie jest skonfigurowane.';
    const lines = sts.map((s) => {
      const t = s.currentTemp != null ? `${s.currentTemp.toFixed(1)}°C` : 'brak odczytu';
      const burn = (s.relayOn ?? s.demand) ? ' 🔥 grzeje' : '';
      const trv = s.trvDemand.length ? ` · głowice wołają: ${s.trvDemand.length}` : '';
      const fail = s.sensorFailure ? ' ⚠️ awaria czujnika' : '';
      return `${heatName(s.id)}: ${t}${burn}${trv}${fail}`;
    });
    return `🌡️ Ogrzewanie:\n${lines.join('\n')}`;
  };
  const heatingBrief = (): string | null => {
    const sts = heating.statuses();
    if (!sts.length) return null;
    const temps = sts.map((s) => s.currentTemp).filter((t): t is number => t != null);
    const avg = temps.length ? `${(temps.reduce((a, b) => a + b, 0) / temps.length).toFixed(1)}°C` : '—';
    return `🌡️ ${avg} · ${sts.some((s) => s.relayOn ?? s.demand) ? 'piec grzeje 🔥' : 'piec nie grzeje'}`;
  };
  const inverterConfigured = () => inverter.status.configured && inverter.status.enabled;
  const inverterBrief = (): string | null => {
    if (!inverterConfigured()) return null;
    const l = inverter.live;
    if (!inverter.status.connected || !l) return '☀️ Falownik: brak połączenia';
    const grid = l.grid_power >= 0 ? `pobór ${fmtW(l.grid_power)}` : `oddawanie ${fmtW(-l.grid_power)}`;
    return `☀️ PV ${fmtW(l.pv_power)} · bateria ${Math.round(l.battery_soc)}% · sieć: ${grid}`;
  };
  const inverterText = (): string => {
    if (!inverterConfigured()) return 'Falownik nie jest skonfigurowany.';
    const l = inverter.live;
    if (!inverter.status.connected || !l) return '☀️ Falownik: brak połączenia.';
    const grid = l.grid_power >= 0 ? `pobór z sieci ${fmtW(l.grid_power)}` : `oddawanie do sieci ${fmtW(-l.grid_power)}`;
    const bat = l.battery_power >= 0 ? `rozładowanie ${fmtW(l.battery_power)}` : `ładowanie ${fmtW(-l.battery_power)}`;
    return [
      '☀️ Falownik',
      `Produkcja PV: ${fmtW(l.pv_power)}`,
      `Bateria: ${Math.round(l.battery_soc)}% (${bat})`,
      `Sieć: ${grid}`,
      `Zużycie domu: ${fmtW(l.load_power)}`,
      `Dziś: PV ${l.today.pv.toFixed(1)} kWh, oddane ${l.today.grid_export.toFixed(1)} kWh`,
    ].join('\n');
  };
  const homeStatus = (): string => {
    const all = registry.all().filter((d) => !d.is_deleted);
    const online = all.filter((d) => registry.isOnline(d)).length;
    const lines = [`🏠 Dom — ${arm.armed() ? '🔒 uzbrojony' : '🔓 rozbrojony'}`, `Urządzenia: ${online}/${all.length} online`];
    const heat = heatingBrief();
    if (heat) lines.push(heat);
    const inv = inverterBrief();
    if (inv) lines.push(inv);
    const al = weatherAlerts.active();
    if (al.length) lines.push(`⚠️ Pogoda: ${al.map((a) => `${a.event} (${a.level}°)`).join(', ')}`);
    return lines.join('\n');
  };

  // Jednorazowe zlecenia z czatu („włącz Ganek o 18:00”) — utrwalane, re-arm po restarcie
  let oneShot: OneShotScheduler | null = null;

  // Bot Telegram: /foto, /kamery, sterowanie, syrena, podsłuch; akcja automatyzacji „zdjęcie na Telegram”
  const telegramBot = new TelegramBot({
    config: () => notifier.getConfig(),
    cameras: () => cctv.cameras().filter((c) => c.enabled !== false).map((c) => ({ id: c.id, name: c.name })),
    snapshot: async (id) => {
      const r = await cctv.snapshot(id);
      return 'frame' in r ? r.frame : { error: r.error };
    },
    devices: () =>
      registry
        .all()
        .filter((d) => !d.is_deleted && d.category && CONTROLLABLE.has(d.category))
        .map((d) => ({ id: d.ieee_address, name: d.friendly_name, on: d.state === 'ON' ? true : d.state === 'OFF' ? false : null }))
        .sort((a, b) => a.name.localeCompare(b.name, 'pl')),
    setPower,
    cameraAlarm: (id, on) => cctv.cameraAlarm(id, on),
    listen: async (id, seconds) => {
      const cam = cctv.configsWithSecrets().find((c) => c.id === id);
      if (!cam) return { error: 'Nie ma takiej kamery.' };
      return captureAudioClip(cam.url, seconds);
    },
    scheduleOnce: (at, label, action, repeat) => oneShot!.add(at, label, action, repeat),
    pendingJobs: () => oneShot?.pending() ?? [],
    cancelJobs: () => oneShot?.cancelAll() ?? 0,
    armed: () => arm.armed(),
    setArmed: (on) => (rules.setArmed ? rules.setArmed(on, 'Telegram') : 'uzbrajanie niedostępne'),
    announce: async (text) => {
      const r = await announcer.say(text, { title: 'Telegram' });
      return r.targets.length ? `wysłane na telewizor (${r.targets.length})` : 'brak skonfigurowanych telewizorów';
    },
    homeStatus,
    inverterText,
    heatingText,
  });
  rules.telegramPhoto = (ids, caption, moment) =>
    telegramBot.sendCameras(ids, caption, undefined, async (id) => {
      const ms = moment?.offsets[id];
      const r = moment && ms !== undefined ? await captureAt(id, moment.at + ms) : await cctv.snapshot(id);
      return 'frame' in r ? r.frame : { error: r.error };
    });
  const calibration = new SnapshotCalibration(events, {
    buffers: frameBuffers,
    device: (id) => registry.get(id),
    offReason: (id) => cctv.offReason(id),
    goto: (id, preset) => cctv.ptz.runAction(id, 'preset', preset),
    home: (id) => cctv.ptz.runAction(id, 'home'),
  });

  const ONESHOT_KEY = 'telegram_oneshot';
  oneShot = new OneShotScheduler({
    load: () => db.getSetting<OneShotJob[]>(ONESHOT_KEY, []),
    save: (jobs) => db.setSetting(ONESHOT_KEY, jobs),
    exec: (action: OneShotAction) => {
      switch (action.kind) {
        case 'power':
          return setPower(action.deviceId, action.on);
        case 'siren':
          return cctv.cameraAlarm(action.cameraId, action.on);
        case 'announce':
          return announcer.say(action.text, { title: 'Telegram' }).then((r) => (r.targets.length ? `powiedziane: „${action.text}”` : 'brak telewizorów'));
        case 'photo':
          return telegramBot.sendCameras(action.cameraIds, 'Zaplanowane zdjęcie');
      }
    },
    notify: (text) => void telegramBot.notifyOwner(text),
  });

  // Dostępność usług w sieci, łącze internetowe i pomiar prędkości → powiadomienia (panel, e-mail, Telegram, push)
  const uptime = new UptimeService(db, { notify: (level, subject, message) => notifier.system('uptime', level, subject, message) });

  let maintenance: ReturnType<typeof setInterval> | null = null;
  let scheduleTimer: ReturnType<typeof setInterval> | null = null;

  // Nasłuch „hej dom” przez mikrofon kamery
  const cameraListener = new CameraListener({
    getSettings: () => loadCameraListen(db.getSetting<unknown>(CAMERA_LISTEN_KEY, {})),
    saveSettings: (s) => db.setSetting(CAMERA_LISTEN_KEY, s),
    cameras: () => cctv.configsWithSecrets(),
    isActive: (cam) => cctv.isActive(cam),
    sttAvailable: () => stt.available(),
    grammar: () => voice.grammar(),
    handle: (text, source, access) => voice.handle(text, { spoken: true, source, access }),
    say: async (text, exclude) => {
      // Bez telewizora, którego dotyczyło polecenie (komunikat włączyłby go z powrotem)
      const targets = announcer.settings().targets.filter((id) => !exclude.includes(id));
      if (targets.length) await announcer.say(text, { title: 'Hej dom', targets });
    },
    python: config.voskPython,
    libDir: config.voskLib,
    modelDir: config.voskModel,
    ffmpegPath: config.ffmpegPath,
    keepWarm: true,
  });
  cctv.onPtzMotion((id, kind) => cameraListener.ptzMotion(id, kind));

  // Asystent AI: te same funkcje domu dla czatu w panelu i wtyczki do aplikacji Claude
  const drafts = new DraftStore(db);
  const aiTools = new HouseTools({ db, registry, history, rooms, rules, heating, inverter, arm, alarm, weatherAlerts, cctv, vacuumRuns, accounts, presence }, drafts);
  const pluginToken = new PluginToken(opts.aiTokenFile ?? (dbPath === ':memory:' ? join(tmpdir(), `simplehome-ai-${process.pid}.token`) : join(config.dataDir, 'ai-plugin.token')));
  const ai = { tools: aiTools, drafts, assistant: new Assistant(db, aiTools, drafts), pluginToken };

  return {
    ai,
    db,
    events,
    history,
    notifier,
    push,
    registry,
    z2m,
    sonoff,
    tuya,
    tuyaCloud,
    vacuumRuns,
    tv,
    watchdog,
    inverter,
    cctv,
    motionSnapshots,
    frameBuffers,
    calibration,
    snapshotStore,
    arm,
    alarm,
    personAlarms,
    motionTracker,
    recorder,
    rules,
    presence,
    chat,
    calendar,
    heating,
    switchLinks,
    sensorFeeds,
    update,
    accounts,
    announcer,
    weatherAlerts,
    storm,
    castMedia,
    tts,
    stt,
    voice,
    rooms,
    cameraListener,
    uptime,
    telegramBot,
    cameraFinder,
    start() {
      pluginToken.load();
      voice.start();
      cameraListener.start();
      z2m.start();
      sonoff.start();
      vacuumRuns.start();
      tuya.start();
      tuyaCloud.start();
      tv.start();
      watchdog.start();
      inverter.start();
      rules.start();
      presence.start();
      heating.start();
      switchLinks.start();
      sensorFeeds.start();
      motionSnapshots.start();
      frameBuffers.start();
      calibration.start();
      sensorAim.start();
      snapshotStore.start();
      alarm.start();
      personAlarms.start();
      motionTracker.start();
      recorder.start();
      weatherAlerts.start();
      storm.start();
      uptime.start();
      telegramBot.start();
      oneShot?.start();
      cameraFinder.start();
      // Harmonogram działania kamer: podgląd poza nim jest zatrzymywany
      scheduleTimer = setInterval(() => cctv.enforceSchedules(), 30_000);
      scheduleTimer.unref?.();
      registry.startEnergyIntegration();
      history.prune(config.rawRetentionDays, config.hourlyRetentionDays);
      inverter.prune();
      maintenance = setInterval(() => {
        history.prune(config.rawRetentionDays, config.hourlyRetentionDays);
        inverter.prune();
      }, 6 * 3600_000);
    },
    stop() {
      stt.stop();
      cameraListener.stop();
      voice.stop();
      if (maintenance) clearInterval(maintenance);
      if (scheduleTimer) clearInterval(scheduleTimer);
      castMedia.stop();
      weatherAlerts.stop();
      storm.stop();
      uptime.stop();
      telegramBot.stop();
      oneShot?.stop();
      cameraFinder.stop();
      rules.stop();
      vacuumRuns.stop();
      presence.stop();
      calendar.stop();
      heating.stop();
      switchLinks.stop();
      sensorFeeds.stop();
      motionSnapshots.stop();
      calibration.stop();
      frameBuffers.stop();
      sensorAim.stop();
      snapshotStore.stop();
      alarm.stop();
      personAlarms.stop();
      motionTracker.stop();
      recorder.stop();
      watchdog.stop();
      inverter.stop();
      cctv.stop();
      z2m.stop();
      sonoff.stop();
      tuya.stop();
      tuyaCloud.stop();
      tv.stop();
      registry.stopEnergyIntegration();
      registry.flush();
    },
  };
}
