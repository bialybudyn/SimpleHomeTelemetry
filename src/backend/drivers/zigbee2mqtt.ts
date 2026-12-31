import mqtt, { type MqttClient } from 'mqtt';
import type { EventBus } from '../events';
import type { CommandResult, DeviceRegistry, Driver } from '../registry';
import { PANEL_SETTING_KEYS } from '../registry';
import { buildGetPayload, categoryFromExposes, flattenExposes, resolveTopic } from '../state-mapper';
import { firmwareResult, needsScheduledUpdate, readFirmware } from '../../app/utils/firmware';
import type { Device, MqttStatus, Z2mExpose } from '../../app/models/telemetry.models';

interface Z2mBridgeDevice {
  ieee_address: string;
  type: string;
  friendly_name: string;
  disabled?: boolean;
  supported?: boolean;
  interview_completed?: boolean;
  model_id?: string;
  manufacturer?: string;
  power_source?: string;
  software_build_id?: string;
  definition?: { model?: string; vendor?: string; description?: string; exposes?: Z2mExpose[] } | null;
}

export interface Z2mOptions {
  url: string;
  topic: string;
  username?: string;
  password?: string;
}

/** Bit dostępu SET w Zigbee2MQTT. */
const ACCESS_SET = 0b010;
/** Tyle po starcie mostka / połączeniu z brokerem trwa rozsyłanie zapamiętanego stanu. */
const CACHED_STATE_WINDOW_MS = 30_000;
/** Wiadomość z last_seen starszym niż tyle to powtórka starego stanu. */
const FRESH_MAX_AGE_MS = 120_000;
/** Tyle czekamy na ewentualną odmowę startu aktualizacji; odpowiedź o sukcesie przychodzi dopiero po jej końcu. */
const FIRMWARE_START_MS = 8_000;
/** Aktualizacja przez radio trwa od kilkunastu minut do paru godzin. */
const FIRMWARE_MAX_MS = 6 * 3_600_000;
/** Limit wiadomości buforowanych, zanim przyjdzie lista urządzeń (bridge/devices). */
const PENDING_MAX = 500;

/** last_seen z Zigbee2MQTT: ISO 8601 albo epoch (ms). */
function parseLastSeen(value: unknown): string | null {
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

/**
 * Sterownik Zigbee2MQTT.
 * - lista urządzeń i ich możliwości: retained `bridge/devices` (z `exposes`),
 * - stan: `<friendly_name>` (pełny payload, bez filtrowania pól),
 * - dostępność: `<friendly_name>/availability`,
 * - odczyt na żądanie: `<friendly_name>/get` z atrybutami, które da się odczytać.
 */
export class Zigbee2MqttDriver implements Driver {
  readonly name = 'zigbee2mqtt' as const;
  private client: MqttClient | null = null;
  private nameToId = new Map<string, string>();
  private permitJoinEnd = 0;
  private txCounter = 0;
  /** Aktualizacje przerwane przez użytkownika — błąd z Zigbee2MQTT jest wtedy spodziewany. */
  private readonly firmwareAborted = new Set<string>();
  private readonly pendingRequests = new Map<string, (res: CommandResult) => void>();
  /** Do tej chwili stan urządzeń traktujemy jako zapamiętany przez mostek, a nie świeży pomiar. */
  private cachedStateUntil = 0;
  /**
   * Ostatnie wiadomości o nieznanych jeszcze nazwach (przyszły przed bridge/devices, np. po starcie
   * albo po zmianie nazwy). Broker oddaje retained w dowolnej kolejności, a availability nie jest
   * wysyłane ponownie, więc bez bufora urządzenie zostawało bez informacji o dostępności.
   */
  private pending = new Map<string, Buffer>();

  readonly status: MqttStatus = {
    connected: false,
    url: '',
    topic_prefix: '',
    last_error: null,
    messages_received: 0,
    last_message_at: null,
    last_message_topic: null,
    bridge_state: null,
    devices_discovered: 0,
  };

  constructor(
    private options: Z2mOptions,
    private readonly registry: DeviceRegistry,
    private readonly events: EventBus,
  ) {
    this.status.url = options.url;
    this.status.topic_prefix = options.topic;
    for (const d of registry.byDriver('zigbee2mqtt')) this.nameToId.set(d.friendly_name, d.ieee_address);
  }

  start(): void {
    this.stop();
    const { url, username, password, topic } = this.options;
    console.log(`[Z2M] Łączenie z ${url} (temat: ${topic})`);
    const client = mqtt.connect(url, {
      username,
      password,
      reconnectPeriod: 5000,
      connectTimeout: 10_000,
      clientId: `simplehome_panel_${Math.random().toString(16).slice(2, 8)}`,
    });
    this.client = client;

    client.on('connect', () => {
      // Po połączeniu broker oddaje wiadomości zachowane (retained) — to też stary stan
      this.cachedStateUntil = Date.now() + CACHED_STATE_WINDOW_MS;
      this.pending.clear();
      this.status.connected = true;
      this.status.last_error = null;
      client.subscribe(`${topic}/#`, (err) => {
        if (err) console.error('[Z2M] Błąd subskrypcji:', err.message);
      });
      this.emitStatus();
    });
    client.on('error', (err) => {
      this.status.last_error = err.message;
      this.emitStatus();
    });
    client.on('close', () => {
      if (this.status.connected) {
        this.status.connected = false;
        this.emitStatus();
      }
    });
    client.on('message', (t, payload) => this.handleMessage(t, payload));
  }

  stop(): void {
    this.client?.end(true);
    this.client = null;
    this.status.connected = false;
  }

  reconfigure(options: Partial<Z2mOptions>): void {
    // Puste wartości nie nadpisują działającej konfiguracji
    const defined = Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined && v !== ''));
    this.options = { ...this.options, ...defined };
    this.status.url = this.options.url;
    this.status.topic_prefix = this.options.topic;
    this.start();
  }

  /** Broker połączony i Zigbee2MQTT nie zgłosił "offline" (null = jeszcze nie wiadomo, nie alarmujemy). */
  isHealthy(): boolean {
    return this.status.connected && this.status.bridge_state !== 'offline';
  }

  get permitJoinRemaining(): number {
    return Math.max(0, Math.round((this.permitJoinEnd - Date.now()) / 1000));
  }

  /** Obsługa komunikatu MQTT (publiczna dla testów). */
  handleMessage(topic: string, payload: Buffer): void {
    const prefix = this.options.topic;
    if (!topic.startsWith(prefix + '/')) return;
    this.status.messages_received++;
    this.status.last_message_at = new Date().toISOString();
    this.status.last_message_topic = topic;

    const sub = topic.slice(prefix.length + 1);
    const text = payload.toString();

    if (sub.startsWith('bridge/')) {
      this.handleBridge(sub.slice('bridge/'.length), text);
      return;
    }

    const resolved = resolveTopic(sub, this.nameToId.keys());
    const id = resolved ? this.nameToId.get(resolved.name) : undefined;
    if (!resolved || !id) {
      // Nieznana nazwa: zachowaj ostatnią wiadomość do przetworzenia po następnym bridge/devices
      if (this.pending.has(sub) || this.pending.size < PENDING_MAX) {
        this.pending.set(sub, payload);
      }
      return;
    }

    if (resolved.rest === '') {
      const parsed = parseJson(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const state = { ...(parsed as Record<string, unknown>) };
        // Czas ostatniego kontaktu wg Zigbee2MQTT (wymaga advanced.last_seen w jego konfiguracji)
        const seenAt = parseLastSeen(state['last_seen']);
        delete state['last_seen'];
        // Zigbee2MQTT przy starcie rozsyła zapamiętany stan wszystkich urządzeń — to nie jest nowy pomiar.
        const cached = seenAt
          ? Date.now() - Date.parse(seenAt) > FRESH_MAX_AGE_MS
          : Date.now() < this.cachedStateUntil;
        this.renameBatteryVoltage(id, state);
        const before = readFirmware(this.registry.get(id)?.raw_state);
        this.registry.applyState(id, state, { cached, seenAt: seenAt ?? undefined });
        if (state['update'] !== undefined) this.trackFirmware(id, before);
      }
    } else if (resolved.rest === 'availability') {
      const parsed = parseJson(text);
      const value = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>)['state'] : text.trim();
      if (value === 'online' || value === 'offline') this.registry.setAvailability(id, value === 'online');
    }
    // <name>/set, <name>/get i inne podtematy to polecenia, nie stan — ignorujemy
  }

  /**
   * W czujnikach bateryjnych Zigbee2MQTT podaje `voltage` w mV (napięcie baterii), a w gniazdkach w V (sieć).
   * Rozdzielamy je, żeby historia i wykresy nie mieszały 3000 mV z 230 V.
   */
  private renameBatteryVoltage(id: string, state: Record<string, unknown>): void {
    if (state['voltage'] === undefined) return;
    const dev = this.registry.get(id);
    const expose = flattenExposes(dev?.exposes).find((f) => f.property === 'voltage');
    if (dev && expose?.unit === 'mV') {
      state['battery_voltage'] = state['voltage'];
      delete state['voltage'];
      // Sprzątanie po starszych wersjach, które zapisywały mV w polu napięcia sieci
      if (dev.raw_state) delete dev.raw_state['voltage'];
      delete dev.voltage;
    }
  }

  private handleBridge(sub: string, text: string): void {
    switch (sub) {
      case 'state': {
        const parsed = parseJson(text);
        const state = parsed && typeof parsed === 'object' ? String((parsed as Record<string, unknown>)['state']) : text.trim();
        if (state === 'online') this.cachedStateUntil = Date.now() + CACHED_STATE_WINDOW_MS;
        this.status.bridge_state = state;
        this.events.broadcast({ type: 'bridge_state', state });
        this.emitStatus();
        return;
      }
      case 'info': {
        const info = parseJson(text) as Record<string, any> | null;
        if (!info) return;
        this.status.z2m_version = info['version'];
        this.status.channel = info['network']?.['channel'];
        this.status.coordinator_type = info['coordinator']?.['type'];
        const end = typeof info['permit_join_end'] === 'number' ? info['permit_join_end'] : info['permit_join'] ? Date.now() + 254_000 : 0;
        const wasOpen = this.permitJoinRemaining > 0;
        this.permitJoinEnd = info['permit_join'] ? end : 0;
        if (this.permitJoinRemaining > 0 && !wasOpen) {
          this.events.broadcast({ type: 'permit_join', duration: this.permitJoinRemaining });
        }
        this.emitStatus();
        return;
      }
      case 'devices': {
        const list = parseJson(text);
        if (Array.isArray(list)) this.syncDevices(list as Z2mBridgeDevice[]);
        return;
      }
      default:
        if (sub.startsWith('response/')) this.handleResponse(text);
        return;
    }
  }

  /** Synchronizuje rejestr z listą urządzeń Zigbee2MQTT. */
  syncDevices(list: Z2mBridgeDevice[]): void {
    const seen = new Set<string>();
    this.nameToId.clear();
    for (const item of list) {
      if (!item?.ieee_address || item.type === 'Coordinator') continue;
      const id = item.ieee_address;
      // Urządzenie wyłączone w Z2M nie wysyła stanu — chowamy je jak usunięte (wróci po włączeniu),
      // zamiast pokazywać jako wiecznie offline i alarmować o nim
      if (item.disabled) continue;
      seen.add(id);
      this.nameToId.set(item.friendly_name, id);
      const exposes = item.definition?.exposes ?? [];
      const existing = this.registry.get(id);
      this.registry.upsert(
        id,
        {
          driver: 'zigbee2mqtt',
          protocol: 'zigbee',
          friendly_name: item.friendly_name,
          model: item.definition?.model ?? item.model_id ?? 'Nieznany model',
          vendor: item.definition?.vendor ?? item.manufacturer,
          description: item.definition?.description ?? null,
          // "Battery" / "Mains (single phase)" / ... — decyduje o tym, jak długą ciszę uznajemy za normalną
          power_source: item.power_source ?? existing?.power_source ?? null,
          software_build: item.software_build_id ?? existing?.software_build ?? null,
          exposes,
          category: categoryFromExposes(exposes),
          last_error: item.interview_completed === false ? 'Parowanie (interview) nie zostało ukończone.' : existing?.last_error ?? null,
          // Urządzenie obecne w Z2M wraca na pulpit, chyba że użytkownik je ukrył
          is_deleted: Boolean(existing?.is_deleted && !existing.deleted_by_bridge),
          deleted_by_bridge: false,
        },
        { silent: true },
      );
    }
    // Urządzenia usunięte z Zigbee2MQTT znikają z pulpitu (historia zostaje, można je trwale usunąć w ustawieniach)
    if (list.length > 0) {
      for (const dev of this.registry.byDriver('zigbee2mqtt')) {
        if (!seen.has(dev.ieee_address) && !dev.is_deleted) {
          this.registry.upsert(dev.ieee_address, { is_deleted: true, deleted_at: new Date().toISOString(), deleted_by_bridge: true }, { silent: true });
          const disabled = list.some((i) => i?.ieee_address === dev.ieee_address && i.disabled);
          this.registry.audit('soft_delete', dev, disabled
            ? `Urządzenie "${dev.friendly_name}" zostało wyłączone w Zigbee2MQTT.`
            : `Urządzenie "${dev.friendly_name}" zniknęło z Zigbee2MQTT.`);
        }
      }
    }
    this.status.devices_discovered = seen.size;
    this.registry.emitAll();
    this.emitStatus();

    // Wiadomości, które przyszły przed listą urządzeń, przetwarzamy teraz (availability, stan)
    const pending = [...this.pending];
    this.pending.clear();
    for (const [sub, payload] of pending) this.handleMessage(`${this.options.topic}/${sub}`, payload);
  }

  async sendCommand(dev: Device, command: Record<string, unknown>): Promise<CommandResult> {
    const payload = this.buildSetPayload(dev, command);
    if (Object.keys(payload).length === 0) {
      return { success: false, message: 'Brak atrybutów, które to urządzenie pozwala zmienić.' };
    }
    return this.publish(`${dev.friendly_name}/set`, payload);
  }

  async refresh(dev: Device, keys?: string[]): Promise<CommandResult> {
    const payload = buildGetPayload(dev.exposes, keys);
    if (!payload) {
      return {
        success: false,
        message: 'To urządzenie nie obsługuje odczytu na żądanie (np. czujnik bateryjny — wysyła dane sam po wybudzeniu).',
      };
    }
    return this.publish(`${dev.friendly_name}/get`, payload);
  }

  async rename(dev: Device, newName: string): Promise<CommandResult> {
    return this.publish('bridge/request/device/rename', { from: dev.friendly_name, to: newName, homeassistant_rename: false });
  }

  async remove(dev: Device): Promise<CommandResult> {
    return this.publish('bridge/request/device/remove', { id: dev.ieee_address, force: false });
  }

  /**
   * Aktualizacja oprogramowania urządzenia (OTA). Zasilane z sieci — od razu; bateryjne — zaplanowana,
   * bo odbiorą ją dopiero po przebudzeniu. Postęp przychodzi w stanie urządzenia (pole `update`).
   */
  async startFirmware(dev: Device): Promise<CommandResult> {
    const fw = readFirmware(dev.raw_state);
    if (fw?.state !== 'available') return { success: false, message: 'Dla tego urządzenia nie ma teraz nowszej wersji do wgrania.' };
    // Jedna naraz: przesyłanie oprogramowania mocno obciąża sieć Zigbee
    const other = this.registry.byDriver('zigbee2mqtt').find((d) => !d.is_deleted && d !== dev && readFirmware(d.raw_state)?.state === 'updating');
    if (other) return { success: false, message: `Trwa już aktualizacja „${other.friendly_name}”. Poczekaj, aż się skończy.` };

    this.firmwareAborted.delete(dev.ieee_address);
    this.registry.upsert(dev.ieee_address, { firmware_result: null });
    if (needsScheduledUpdate(dev)) {
      const res = await this.bridgeRequest('device/ota_update/schedule', { id: dev.ieee_address });
      return res.success ? { success: true, message: 'Zaplanowano. Ruszy, gdy urządzenie samo zgłosi się po aktualizację.' } : res;
    }
    const done = this.bridgeRequest('device/ota_update/update', { id: dev.ieee_address }, FIRMWARE_MAX_MS);
    const early = await Promise.race([
      done,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), FIRMWARE_START_MS)),
    ]);
    if (early) return early;
    void done.then((res) => {
      if (!res.success && !this.firmwareAborted.has(dev.ieee_address)) this.saveFirmwareResult(dev.ieee_address, { ok: false, text: `Aktualizacja nie została dokończona: ${res.message}` });
    });
    return { success: true, message: 'Aktualizacja rozpoczęta.' };
  }

  /** Przerywa trwającą aktualizację albo odwołuje zaplanowaną. */
  async cancelFirmware(dev: Device): Promise<CommandResult> {
    const state = readFirmware(dev.raw_state)?.state;
    if (state === 'updating') {
      this.firmwareAborted.add(dev.ieee_address);
      const res = await this.bridgeRequest('device/ota_update/update/abort', { id: dev.ieee_address });
      if (!res.success) this.firmwareAborted.delete(dev.ieee_address);
      return res;
    }
    if (state === 'scheduled') {
      const res = await this.bridgeRequest('device/ota_update/unschedule', { id: dev.ieee_address });
      // Zigbee2MQTT po odwołaniu zapomina, że nowsza wersja istnieje — pytamy ponownie w tle
      if (res.success) void this.bridgeRequest('device/ota_update/check', { id: dev.ieee_address }, 60_000);
      return res;
    }
    return { success: false, message: 'Nie ma czego przerwać — aktualizacja nie trwa.' };
  }

  /** Ponowny odczyt funkcji urządzenia (interview) — potrzebny, gdy po aktualizacji Zigbee2MQTT nie zrobił tego sam. */
  async readFeatures(dev: Device): Promise<CommandResult> {
    const res = await this.bridgeRequest('device/interview', { id: dev.ieee_address }, 90_000);
    return res.success ? { success: true, message: 'Odczytano funkcje urządzenia.' } : { success: false, message: 'Urządzenie śpi. Wybudź je i spróbuj od razu ponownie.' };
  }

  private trackFirmware(id: string, before: ReturnType<typeof readFirmware>): void {
    const dev = this.registry.get(id);
    const result = firmwareResult(before, readFirmware(dev?.raw_state), dev?.vendor);
    if (result) this.saveFirmwareResult(id, !result.ok && this.firmwareAborted.has(id) ? { ok: false, text: 'Aktualizacja przerwana na życzenie.' } : result);
  }

  private saveFirmwareResult(id: string, result: { ok: boolean; text: string }): void {
    const dev = this.registry.get(id);
    if (!dev) return;
    this.registry.upsert(id, { firmware_result: { ...result, at: new Date().toISOString() } });
    this.registry.audit(result.ok ? 'control' : 'warning', dev, `Oprogramowanie: ${result.text}`);
  }

  async permitJoin(seconds: number): Promise<CommandResult> {
    const time = Math.max(0, Math.min(254, Math.round(seconds)));
    const legacy = (this.status.z2m_version ?? '').startsWith('1.');
    return this.publish('bridge/request/permit_join', legacy ? { value: time > 0, time } : { time });
  }

  /** Buduje payload /set: tylko atrybuty zapisywalne wg exposes (alarmy panelu nie trafiają do urządzenia). */
  buildSetPayload(dev: Device, command: Record<string, unknown>): Record<string, unknown> {
    const writable = new Set(
      flattenExposes(dev.exposes)
        .filter((f) => typeof f.access === 'number' && (f.access & ACCESS_SET) !== 0)
        .map((f) => f.property as string),
    );
    const panelKeys = new Set<string>(PANEL_SETTING_KEYS);
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(command)) {
      if (panelKeys.has(key) || value === undefined) continue;
      let target = key;
      // Starszy frontend wysyła current_heating_setpoint — TRVZB oczekuje occupied_heating_setpoint
      if (key === 'current_heating_setpoint' && !writable.has(key) && writable.has('occupied_heating_setpoint')) {
        target = 'occupied_heating_setpoint';
      }
      // Przełączniki wielokanałowe nie mają "state", tylko state_l1, state_l2... — kafelek steruje pierwszym kanałem
      if (key === 'state' && !writable.has(key) && writable.has('state_l1')) {
        target = 'state_l1';
      }
      // Załączenie z automatycznym wyłączeniem (on_time) to parametr polecenia "state", nie osobny atrybut
      if ((key === 'on_time' || key === 'off_wait_time') && (writable.has('state') || writable.has('state_l1'))) {
        out[key] = value;
        continue;
      }
      // Bez exposes (urządzenie nieobsługiwane przez Z2M) przepuszczamy polecenie bez zmian
      if (writable.size === 0 || writable.has(target)) out[target] = value;
    }
    return out;
  }

  /**
   * Żądanie do mostka (bridge/request/<name>) z oczekiwaniem na odpowiedź (bridge/response/<name>),
   * dopasowaną po polu `transaction`.
   */
  async bridgeRequest(name: string, payload: Record<string, unknown>, timeoutMs = 15_000): Promise<CommandResult> {
    const transaction = `sh-${Date.now().toString(36)}-${(this.txCounter++).toString(36)}`;
    const answer = new Promise<CommandResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(transaction);
        resolve({ success: false, message: 'Zigbee2MQTT nie odpowiedział w czasie (urządzenie bateryjne trzeba wybudzić przyciskiem).' });
      }, timeoutMs);
      timer.unref?.();
      this.pendingRequests.set(transaction, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
    });
    const sent = await this.publish(`bridge/request/${name}`, { ...payload, transaction });
    if (!sent.success) {
      this.pendingRequests.get(transaction)?.(sent);
      this.pendingRequests.delete(transaction);
    }
    return answer;
  }

  private handleResponse(text: string): void {
    const parsed = parseJson(text) as Record<string, unknown> | null;
    const transaction = parsed?.['transaction'];
    if (typeof transaction !== 'string') return;
    const done = this.pendingRequests.get(transaction);
    if (!done) return;
    this.pendingRequests.delete(transaction);
    const ok = parsed!['status'] === 'ok';
    done({ success: ok, message: ok ? 'OK' : String(parsed!['error'] ?? 'Zigbee2MQTT odrzucił żądanie.') });
  }

  private async publish(sub: string, payload: Record<string, unknown>): Promise<CommandResult> {
    const client = this.client;
    if (!client || !this.status.connected) {
      return { success: false, message: 'Brak połączenia z brokerem MQTT.' };
    }
    const topic = `${this.options.topic}/${sub}`;
    return new Promise((resolve) => {
      client.publish(topic, JSON.stringify(payload), (err) => {
        if (err) resolve({ success: false, message: `Błąd publikacji MQTT: ${err.message}` });
        else resolve({ success: true, message: `Wysłano do ${topic}` });
      });
    });
  }

  private emitStatus(): void {
    this.events.broadcast({ type: 'mqtt_status', data: this.status });
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
