import type { CameraSchedule, ScheduleState } from './cctv-schedule.models';

export type DeviceCategory = 'climate' | 'fan' | 'plug' | 'switch' | 'sensor' | 'smoke' | 'contact' | 'occupancy' | 'water_leak' | 'button' | 'tv' | 'valve' | 'vacuum';

export type DeviceDriver = 'zigbee2mqtt' | 'sonoff' | 'tuya' | 'tv';

/** Rodzina protokołu telewizora. */
export type TvBrand = 'lg' | 'philips' | 'androidtv';

export interface TvSource {
  id: string;
  title: string;
  connected?: boolean;
}

/** Pojedyncza cecha z listy "exposes" Zigbee2MQTT (spłaszczona). */
export interface Z2mExpose {
  type: string;
  name?: string;
  property?: string;
  label?: string;
  description?: string;
  access?: number;
  unit?: string;
  value_on?: unknown;
  value_off?: unknown;
  value_min?: number;
  value_max?: number;
  value_step?: number;
  values?: unknown[];
  endpoint?: string;
  features?: Z2mExpose[];
}

/** Opis punktu danych (DP) urządzenia Tuya pobrany z chmury lub zdefiniowany ręcznie. */
export interface TuyaDpSpec {
  code: string;
  type?: 'Boolean' | 'Integer' | 'Enum' | 'String' | 'Json' | 'Raw' | string;
  values?: unknown;
}

/** Wynik ostatniej aktualizacji oprogramowania urządzenia Zigbee. */
export interface FirmwareResult {
  ok: boolean;
  text: string;
  at: string;
}

export interface Device {
  ieee_address: string;
  friendly_name: string;
  model: string;
  category?: DeviceCategory;
  /** Przyciski/piloty: ostatnie kliknięcie (np. single/double/long) i jego czas. */
  last_action?: string | null;
  last_action_at?: string | null;
  /** Wynik ostatniej aktualizacji oprogramowania (Zigbee). */
  firmware_result?: FirmwareResult | null;
  vendor?: string;
  protocol?: 'zigbee' | 'wifi';
  driver?: DeviceDriver;
  ip_address?: string;
  /**
   * Adres MAC urządzenia Wi-Fi (z tablicy ARP), zapamiętany gdy odpowiadało.
   * Pozwala rozpoznać je pod nowym adresem IP po restarcie sieci i podpowiedzieć rezerwację DHCP.
   */
  mac?: string;
  /** Pełny ostatni stan zgłoszony przez urządzenie (payload Z2M, parametry Sonoff, DP Tuya). */
  raw_state?: Record<string, unknown>;
  /** Lista możliwości urządzenia z Zigbee2MQTT. */
  exposes?: Z2mExpose[];
  /** Dostępność zgłaszana przez sterownik (availability Z2M, połączenie LAN). */
  available?: boolean | null;
  /** Źródło zasilania wg Zigbee2MQTT ("Battery", "Mains (single phase)", ...). */
  power_source?: string | null;
  /** Wysłano już powiadomienie, że urządzenie przestało odpowiadać (kasowane po powrocie). */
  offline_alerted?: boolean;
  /** Wersja oprogramowania, którą Zigbee2MQTT odczytał z urządzenia (np. „2.2.2”); od niej zależy lista funkcji. */
  software_build?: string | null;
  description?: string | null;
  /** Pomieszczenie nadane w panelu (np. „Salon”) — polecenia głosowe i szukajka. */
  room?: string | null;
  /**
   * Czy to światło (polecenia „zgaś światło w salonie”): true / false ustawione w panelu,
   * brak = automatycznie (przełącznik — tak, gniazdko — według nazwy i automatyzacji świateł).
   */
  voice_light?: boolean | null;

  // Tuya (lokalny protokół 3.1-3.5)
  local_key?: string | null;
  has_local_key?: boolean;
  tuya_dev_id?: string | null;
  tuya_product_name?: string | null;
  tuya_protocol_version?: string | null;
  /** Mapa DP id -> kod funkcji Tuya (np. "1" -> {code: "switch"}). */
  tuya_dp_map?: Record<string, TuyaDpSpec> | null;
  dongle_gateway_ip?: string | null;

  // SONOFF eWeLink LAN (deviceid + devicekey urządzenia)
  sonoff_device_id?: string | null;
  /** devicekey urządzenia (klucz szyfrowania LAN). Nigdy nie jest wysyłany do przeglądarki. */
  sonoff_api_key?: string | null;
  has_sonoff_key?: boolean;
  /** Urządzenie wielokanałowe (polecenia przez /zeroconf/switches). */
  sonoff_multi_channel?: boolean;
  sonoff_uiid?: number;
  sonoff_firmware?: string | null;

  last_seen: string | null;
  added_at?: string | null;
  first_seen?: string | null;
  is_deleted?: boolean | null;
  deleted_at?: string | null;
  /** Ukryte automatycznie, bo urządzenie zniknęło z Zigbee2MQTT. */
  deleted_by_bridge?: boolean;
  connection_status?: 'online' | 'offline' | 'error' | 'untested' | null;
  last_error?: string | null;
  battery: number | null;
  linkquality: number | null;
  isRecentlyUpdated?: boolean;

  // Czujka dymu Wi-Fi (Tuya Smoke Detector / sensor pożarowy)
  smoke_alarm?: boolean | null;
  smoke_status?: 'normal' | 'alarm' | 'silence' | string | null;
  tamper_alarm?: boolean | null;

  // Wentylator kolumnowy Tuya / Gotze & Jensen GOW 007 7w1 (WiFi / Tuya)
  fan_speed?: number | string | null;       // 1 - 12 (biegi nawiewu)
  fan_mode?: 'normal' | 'natural' | 'sleep' | 'auto' | string | null;
  fan_oscillation?: boolean | null;         // Oscylacja pozioma / obrót
  fan_timer?: number | null;                // Timer wyłączenia (h)
  fan_ionizer?: boolean | null;             // Jonizacja powietrza (7w1)
  fan_humidifier?: boolean | null;          // Nawilżacz ultradźwiękowy (7w1)
  fan_uv?: boolean | null;                  // Lampa UV sterylizująca (7w1)
  fan_timer_left?: number | null;           // Pozostały czas timera (min)
  fan_target_temp?: number | null;          // Zadana temperatura grzania (°C)
  fan_heat?: boolean | null;                // Grzanie
  fan_heat_level?: string | null;           // Poziom grzania
  fan_beep?: boolean | null;                // Dźwięk przycisków

  // Robot odkurzający (Tuya, kategoria „sd”); state ON = sprząta
  vacuum_status?: string | null;            // stan z urządzenia, małymi literami (np. „charging_base”)
  vacuum_mode?: string | null;              // tryb sprzątania (smart, wall_follow, spiral, chargego…)
  vacuum_suction?: string | null;           // siła ssania (gentle, quiet, normal, strong)
  vacuum_edge_brush?: number | null;        // pozostała żywotność szczotki bocznej (%)
  vacuum_roll_brush?: number | null;        // pozostała żywotność szczotki głównej (%)
  vacuum_filter?: number | null;            // pozostała żywotność filtra (%)
  vacuum_area?: number | null;              // sprzątnięty metraż (m²)
  vacuum_time?: number | null;              // czas sprzątania (min)
  vacuum_fault?: number | null;             // bity błędów, 0 = brak
  vacuum_caps?: { modes: string[]; suction: string[]; locate: boolean; reset?: string[] } | null;

  // Telewizory (LG webOS / Philips JointSPACE)
  tv_brand?: TvBrand | null;
  /** Wersja API: LG 'ws' | 'wss', Philips '6' | '5' | '1'. */
  tv_api?: string | null;
  mac_address?: string | null;
  /** Klucz parowania LG (client-key) — sekret, nie trafia do przeglądarki. */
  tv_client_key?: string | null;
  /** Philips: login i hasło digest z parowania — sekret. */
  tv_auth_user?: string | null;
  tv_auth_key?: string | null;
  /** Android TV Remote: certyfikat klienta (PEM); klucz prywatny w tv_client_key — sekrety. */
  tv_cert?: string | null;
  has_tv_pairing?: boolean;
  /** 'on' | 'standby' | 'off' (poza siecią). */
  tv_power?: 'on' | 'standby' | 'off' | string | null;
  tv_volume?: number | null;
  tv_volume_max?: number | null;
  tv_muted?: boolean | null;
  /** Aktywna aplikacja lub wejście (id). */
  tv_app?: string | null;
  tv_app_title?: string | null;
  tv_input?: string | null;
  tv_channel?: string | null;
  tv_channel_name?: string | null;
  tv_program?: string | null;
  tv_sound_output?: string | null;
  tv_ambilight?: boolean | null;
  tv_inputs?: TvSource[] | null;
  tv_apps?: TvSource[] | null;
  /** Android TV: aplikacje z listy startowej, których telewizor nie otworzył (nie są zainstalowane). */
  tv_apps_missing?: string[];
  /** Funkcje dostępne dla tego telewizora (wg marki i API). */
  tv_caps?: string[] | null;

  /** Funkcje wentylatora z mapy DP (Tuya); brak = kafelek pokazuje wszystkie przyciski. */
  fan_caps?: { features: string[]; modes?: string[]; speed_max?: number } | null;

  // Czujniki temperatury i wilgotności (Sonoff SNZB-02 / SNZB-02D / Tuya TS0201)
  last_temperature: number | null;
  last_humidity: number | null;
  /** Ciśnienie atmosferyczne w hPa (czujniki z barometrem, np. Sonoff SNZB-02M „AirGuard TH Pressure”). */
  last_pressure?: number | null;

  // Głowice termostatyczne Sonoff TRVZB / TRVZB Gen 2 & Tuya TRV
  current_heating_setpoint?: number | null;
  occupied_heating_setpoint?: number | null;
  local_temperature?: number | null;
  system_mode?: 'heat' | 'auto' | 'off' | string | null;
  running_state?: 'heat' | 'idle' | string | null;
  child_lock?: 'LOCK' | 'UNLOCK' | string | null;
  /** TRVZB: 'ON' / 'OFF' (Zigbee2MQTT), starsze wpisy: boolean. */
  open_window?: 'ON' | 'OFF' | boolean | null;
  local_temperature_calibration?: number | null;
  frost_protection_temperature?: number | null;
  temperature_sensor_select?: 'local_temperature' | 'remote_temperature' | 'remote_source_offline' | string | null;
  external_temperature_input?: number | null;
  valve_opening_degree?: number | null;
  temperature_accuracy?: number | null;
  smart_temperature_control?: boolean | null;

  // Dodatkowe opcje TRVZB zgloszone przez uzytkownika
  timer_mode_target_temp?: number | null;
  temporary_mode_duration?: number | null;
  temporary_mode_select?: 'boost' | 'timer' | string | null;
  valve_closing_degree?: number | null;
  idle_steps?: number | null;
  closing_steps?: number | null;
  valve_opening_limit_voltage?: number | null;
  valve_closing_limit_voltage?: number | null;
  valve_motor_running_voltage?: number | null;
  
  // Harmonogramy tygodniowe
  weekly_schedule_sunday?: string | null;
  weekly_schedule_monday?: string | null;
  weekly_schedule_tuesday?: string | null;
  weekly_schedule_wednesday?: string | null;
  weekly_schedule_thursday?: string | null;
  weekly_schedule_friday?: string | null;
  weekly_schedule_saturday?: string | null;

  // Włączniki i inteligentne gniazdka (Sonoff BASIC-ZB1GSP, S26R2ZB, S40ZB, ZBMINIR2, Tuya Smart Plug)
  state?: 'ON' | 'OFF' | string | null;
  power?: number | null;      // W (Moc chwilowa)
  voltage?: number | null;    // V (Napięcie)
  current?: number | null;    // A (Natężenie)
  energy?: number | null;     // kWh (Łączne zużycie energii)
  energy_today?: number | null;
  energy_month?: number | null;
  energy_total?: number | null;

  // Wspólne ustawienia przekaźników (Zigbee i Sonoff Wi-Fi)
  power_on_behavior?: 'on' | 'off' | 'previous' | string | null;
  network_indicator?: boolean | null;

  // SONOFF BASIC-ZB1GSP — prawdziwe nazwy atrybutów z Zigbee2MQTT
  energy_yesterday?: number | null;
  total_energy?: number | null;
  outlet_control_protect?: boolean | null;
  ac_current_max_overload?: number | null;          // A (0.1–32)
  ac_current_max_overload_enable?: 'ON' | 'OFF' | null;
  ac_voltage_max_overload?: number | null;          // V (85–277)
  ac_voltage_max_overload_enable?: 'ON' | 'OFF' | null;
  ac_power_max_overload?: number | null;            // W (10–7680)
  ac_power_max_overload_enable?: 'ON' | 'OFF' | null;
  inching_control_set?: { inching_control?: 'ENABLE' | 'DISABLE'; inching_time?: number; inching_mode?: 'ON' | 'OFF' } | null;

  // Czujniki kontaktronowe, ruchu, zalania (Sonoff SNZB-03/04/05, Tuya mmWave)
  contact?: boolean | null;       // true = zamknięte, false = otwarte
  occupancy?: boolean | null;     // true = ruch/obecność wykryta
  water_leak?: boolean | null;    // true = alarm zalania

  // Elektrozawór wody (SONOFF SWV / SWV-BSP): state ON = otwarty
  /** Przepływ, m³/h. */
  flow?: number | null;
  current_device_status?: 'normal_state' | 'water_shortage' | 'water_leakage' | 'water_shortage & water_leakage' | string | null;
  /** Zamknięcie po 30 min braku wody: 'ENABLE' / 'DISABLE'. */
  auto_close_when_water_shortage?: 'ENABLE' | 'DISABLE' | string | null;
  /** Program cykliczny w toku: 'working' / 'idle' (albo ON/OFF). */
  valve_work_state?: string | boolean | null;
  real_time_irrigation_duration?: number | null;
  real_time_irrigation_volume?: number | null;
  irrigation_start_time?: number | null;
  irrigation_end_time?: number | null;
  daily_irrigation_volume?: number | null;
  cyclic_timed_irrigation?: { current_count?: number; total_number?: number; irrigation_duration?: number; irrigation_interval?: number } | null;
  cyclic_quantitative_irrigation?: { current_count?: number; total_number?: number; irrigation_capacity?: number; irrigation_interval?: number } | null;
  illuminance?: number | null;    // lux

  // Alarmy lokalne z poziomu przeglądarki i powiadomienia
  temp_alarm_enabled?: boolean | null;
  temp_alarm_min?: number | null;
  temp_alarm_max?: number | null;
  motion_alarm_enabled?: boolean | null;
  contact_alarm_enabled?: boolean | null;
  water_alarm_enabled?: boolean | null;
  /** Harmonogram alarmu czujnika ruchu/otwarcia — kiedy wolno alarmować (niezależnie od uzbrojenia). Brak/null = całą dobę. */
  alarm_schedule?: CameraSchedule | null;
  /** Stan harmonogramu alarmu wyliczony na serwerze (tylko do przeglądarki; nie zapisywany). */
  alarm_state?: ScheduleState | null;
  /** Kamera CCTV (id) otwierana w okienku na Pulpicie, gdy czujnik ruchu wykryje ruch albo czujnik otwarcia — otwarcie. */
  motion_camera_id?: string | null;
  /** Pozycja (id) kamery obrotowej z motion_camera_id, na którą kamera obraca się po wyzwoleniu czujnika. */
  motion_camera_preset?: string | null;
  /** Kiedy obracać: zawsze (domyślnie), tylko przy uzbrojonym domu albo w godzinach from–to. */
  motion_camera_aim?: 'always' | 'armed' | 'hours' | null;
  /** Godziny obrotu dla „hours” (HH:MM, przez północ też, np. 21:00–06:00). */
  motion_camera_from?: string | null;
  motion_camera_to?: string | null;
  /** Powrót do pozycji domowej po tylu s od ostatniego wyzwolenia (0/brak = zostaje). */
  motion_camera_return_sec?: number | null;
  /** Moment zdjęcia względem wyzwolenia czujnika (ms, ujemny = przed); brak = klatka pobrana zaraz po wykryciu. */
  motion_camera_offset_ms?: number | null;
}

/** Czujnik przypisany do kamery „działa”: wykrył ruch albo drzwi/okno są otwarte. */
export function cameraSensorActive(d: Pick<Device, 'occupancy' | 'contact'>): boolean {
  return d.occupancy === true || d.contact === false;
}

/** Czy chwila mieści się w godzinach od–do (HH:MM; także przez północ); bez obu godzin — całą dobę. */
export function inHours(from: string | null | undefined, to: string | null | undefined, now: Date): boolean {
  if (!from || !to) return true;
  const min = (t: string) => {
    const [h, m] = t.split(':').map(Number);
    return h * 60 + m;
  };
  const cur = now.getHours() * 60 + now.getMinutes();
  const f = min(from);
  const t = min(to);
  return f <= t ? cur >= f && cur < t : cur >= f || cur < t;
}

/**
 * Czy kamera przypisana do czujnika ma teraz reagować (okienko na Pulpicie, zdjęcie, obrót):
 * zawsze, tylko przy uzbrojonym domu albo w godzinach od–do.
 */
export function sensorCameraWhen(d: Pick<Device, 'motion_camera_aim' | 'motion_camera_from' | 'motion_camera_to'>, armed: boolean, now: Date): boolean {
  if (d.motion_camera_aim === 'armed') return armed;
  if (d.motion_camera_aim === 'hours') return inHours(d.motion_camera_from, d.motion_camera_to, now);
  return true;
}

/** Czujnik otwarcia (a nie ruchu) — do opisów: „Otwarte” zamiast „Ruch”. */
export function isOpenSensor(d: Pick<Device, 'occupancy' | 'contact'>): boolean {
  return typeof d.contact === 'boolean' && typeof d.occupancy !== 'boolean';
}

/** Klatka z kamery zrobiona w chwili, gdy przypisany czujnik wykrył ruch (obraz: /api/cctv/cameras/:id/motion-snapshot). */
export interface MotionSnapshotInfo {
  camera_id: string;
  sensor_ieee: string;
  sensor_name: string;
  /** Kiedy czujnik zgłosił ruch. */
  detected_at: string;
  /** Kiedy zrobiono klatkę. */
  captured_at: string;
  /** Opóźnienie klatki względem wykrycia ruchu (ms). */
  delay_ms: number;
  /** live = klatka z oglądanego właśnie podglądu, grab = osobne połączenie z kamerą, buffer = wybrany moment z bufora. */
  source: 'live' | 'grab' | 'buffer';
  /** Rośnie z każdym zrzutem — do odświeżania obrazka w przeglądarce. */
  seq: number;
}

export interface TelemetryPoint {
  id: number;
  device_ieee: string;
  temperature: number | null;
  humidity: number | null;
  battery: number | null;
  linkquality: number | null;
  power?: number | null;
  voltage?: number | null;
  current?: number | null;
  energy?: number | null;
  setpoint?: number | null;
  state?: string | null;
  contact?: boolean | null;
  occupancy?: boolean | null;
  water_leak?: boolean | null;
  /** Wszystkie wartości liczbowe w tym punkcie (także atrybuty spoza powyższej listy). */
  values?: Record<string, number>;
  timestamp: string;
}

export interface DeviceCatalogItem {
  id: string;
  brand: 'Sonoff' | 'Tuya';
  model: string;
  name: string;
  category: DeviceCategory;
  description: string;
  features: string[];
  batteryPowered: boolean;
  pairingGuide: string;
}

export interface HistoryStats {
  count?: number;
  min_temp?: number;
  max_temp?: number;
  avg_temp?: number;
  min_hum?: number;
  max_hum?: number;
  avg_hum?: number;
  // Statystyki zdarzeniowe (czujniki ruchu, kontaktrony, zalania)
  motion_count?: number;
  open_count?: number;
  leak_count?: number;
  last_event_time?: string;
  last_event_type?: string;
  // Przełączniki i gniazdka (z próbek stanu ON/OFF, ważone czasem)
  /** Ile razy załączono w zakresie. */
  switch_on_count?: number;
  /** Łączny czas włączenia w zakresie (ms). */
  on_time_ms?: number;
  /** Udział czasu włączenia 0–1. */
  on_ratio?: number;
  /** Od kiedy są dane o stanie (późniejsze niż początek zakresu, gdy starsze próbki usunięto). */
  switch_since?: string;
  last_state_change?: string;
  avg_power?: number;
  max_power?: number;
}

export interface HistoryResponse {
  device_ieee: string;
  range: string;
  count: number;
  stats?: HistoryStats;
  history: TelemetryPoint[];
}

export interface SystemNotification {
  id: number;
  device_ieee: string;
  device_name: string;
  type: string;
  level: 'warning' | 'critical' | 'info';
  message: string;
  battery?: number;
  timestamp: string;
  acknowledged: boolean;
}

export interface SystemStatus {
  status: string;
  coordinator: string;
  chip: string;
  baudrate: number;
  firmware: string;
  active_devices: number;
  permit_join_active: boolean;
  permit_join_remaining: number;
  timestamp: string;
}

export interface DongleMaxConfig {
  connection_mode: 'network_tcp' | 'usb_serial';
  host: string;
  port: number;
  serial_port: string;
  adapter: string;
  operating_mode: 'coordinator' | 'router';
  baudrate: number;
  rtscts: boolean;
  web_console_url: string;
  // SoftAP Mode (Dongle-M tworzy własną sieć Wi-Fi Access Point dla urządzeń IoT)
  wifi_softap_mode?: boolean;
  wifi_softap_ssid?: string;
  wifi_softap_password?: string;
  wifi_softap_channel?: number;
  wifi_softap_ip?: string;
  wifi_softap_dhcp_start?: string;
  wifi_softap_dhcp_end?: string;
  scan_subnets?: string;
}

export interface DiscoveredNetworkHost {
  ip: string;
  mac?: string;
  vendor?: string;
  isSonoffCandidate: boolean;
  isTuyaCandidate: boolean;
  sonoffDeviceId?: string;
  port8081Open?: boolean;
  matchedDeviceIeee?: string;
  matchedDeviceName?: string;
  statusText?: string;
}

export interface DongleMaxTestResult {
  success: boolean;
  host: string;
  port: number;
  latency_ms?: number;
  message: string;
  tested_at: string;
  operating_mode: 'coordinator' | 'router';
}

export interface MqttStatus {
  connected: boolean;
  url: string;
  topic_prefix: string;
  last_error: string | null;
  messages_received: number;
  last_message_at: string | null;
  last_message_topic: string | null;
  bridge_state: string | null;
  devices_discovered: number;
  z2m_version?: string;
  channel?: number;
  coordinator_type?: string;
}

export interface MqttStatusResponse {
  mqtt: MqttStatus;
  bridge: {
    state: string;
    devices_count: number;
    coordinator_topic: string;
  };
  service_instructions: {
    systemd_mosquitto: string;
    systemd_zigbee2mqtt: string;
    restart_command: string;
  };
}

export interface ServiceInspectionResult {
  service: string;
  name: string;
  installed: boolean;
  active: boolean;
  config_path?: string;
  config_exists: boolean;
  config_valid: boolean;
  config_summary?: string;
  notes?: string;
  recommendation?: string;
}

export interface ServicesInspectionReport {
  timestamp: string;
  overall_status: 'ok' | 'needs_attention' | 'missing';
  services: ServiceInspectionResult[];
  environment: {
    node_version: string;
    os_info?: string;
    current_dir: string;
  };
}

export interface GitUpdateResult {
  success: boolean;
  message: string;
  current_commit?: string;
  remote_commit?: string;
  current_dir?: string;
  checked_paths?: Array<{ path: string; exists: boolean; hasGit: boolean }>;
  updated: boolean;
  output: string;
}

export interface WifiPairingRequest {
  ssid: string;
  password?: string;
  duration?: number;
}

export interface WifiPairingStatus {
  active: boolean;
  duration: number;
  remaining_seconds: number;
  ssid: string;
  local_ip: string;
  broadcast_ip: string;
  discovered_devices: {
    ip: string;
    mac?: string;
    model: string;
    name: string;
  }[];
}

export interface TuyaFanConfig {
  device_id: string;
  local_key?: string;
  ip_address: string;
  protocol_version: '3.3' | '3.4' | '3.5';
}

export interface TuyaDeviceExtracted {
  id: string;
  name: string;
  local_key: string;
  category: string;
  product_name: string;
  product_id?: string;
  ip?: string;
  online?: boolean;
}

export interface TuyaQrGenerateResponse {
  success: boolean;
  token?: string;
  qr_data_url?: string;
  qr_string?: string;
  expires_in?: number;
  error?: string;
}

export interface TuyaQrStatusResponse {
  status: 'waiting' | 'authorized' | 'expired' | 'error';
  message: string;
  username?: string;
  devices?: TuyaDeviceExtracted[];
}

/** Stan zapisanego logowania do chmury Tuya (do automatycznego odświeżania Local Key). */
export interface TuyaCloudStatus {
  connected: boolean;
  username?: string;
  lastSyncAt?: number;
  lastResult?: string;
  needsLogin?: boolean;
}

export interface TuyaKeysRefreshResult {
  ok: boolean;
  updated: number;
  added: number;
  message: string;
}

export interface TinyTuyaTestResponse {
  success: boolean;
  message: string;
  dps?: Record<string, unknown>;
}

export interface TinyTuyaScanResponse {
  success: boolean;
  discovered_count: number;
  devices: {
    id: string;
    ip: string;
    version: string;
    product_key?: string;
  }[];
  message: string;
  error?: string;
}

export interface DeviceAuditLog {
  id: number;
  timestamp: string;
  action: 'soft_delete' | 'restore' | 'permanent_delete' | 'rename' | 'created' | 'reconnected' | 'batch_action';
  device_ieee: string;
  device_name?: string;
  message: string;
}

export interface SystemBackupMetadata {
  app_name: string;
  version: string;
  exported_at: string;
  export_hostname?: string;
  checksum?: string;
  description: string;
  counts: {
    total_devices: number;
    zigbee_devices: number;
    wifi_devices: number;
    sonoff_devices: number;
    tuya_devices: number;
    with_ip_count: number;
    credentials_count: number;
  };
}

export interface SystemBackupPackage {
  metadata: SystemBackupMetadata;
  devices: Device[];
  dongle_max?: DongleMaxConfig;
  ewelink?: {
    email?: string;
    password?: string;
    region?: string;
    appId?: string;
    appSecret?: string;
    apiKey?: string;
    at?: string;
    devices?: any[];
  };
  notifications?: Record<string, unknown>;
  mqtt?: {
    url?: string;
    topic_prefix?: string;
  };
  system_settings?: {
    scan_subnets?: string;
  };
}

export interface BackupImportResponse {
  success: boolean;
  message: string;
  mode: 'replace' | 'merge';
  restored_counts: {
    devices: number;
    zigbee: number;
    wifi: number;
    sonoff: number;
    tuya: number;
    credentials: number;
  };
  dongle_max_restored: boolean;
  ewelink_restored: boolean;
  notifications_restored: boolean;
  errors?: string[];
}




/** Kliknięcia przycisków w historii (liczbowo, bo historia trzyma liczby). Inne zdarzenia = 9. */
export const BUTTON_CLICK_CODES: Record<string, number> = { single: 1, double: 2, double_click: 2, triple: 3, long: 4, long_press: 4, hold: 5, release: 6 };
export const BUTTON_CLICK_NAMES: Record<number, string> = { 1: 'pojedyncze', 2: 'podwójne', 3: 'potrójne', 4: 'długie', 5: 'przytrzymanie', 6: 'puszczenie', 9: 'inne' };
