import * as dgram from 'node:dgram';
import type { CommandResult, DeviceRegistry, Driver } from '../../registry';
import type { Device, TvSource } from '../../../app/models/telemetry.models';
import { LgWebosClient } from './lg-webos';
import { PhilipsClient } from './philips';
import { ATV_APP_LINKS, ATV_COMMON_APPS, ATV_KEYS, AtvRemote } from './androidtv';
import { discoverTvs } from './discovery';

const LG_RETRY_MS = 15_000;
const PHILIPS_POLL_ON_MS = 5_000;
const PHILIPS_POLL_OFF_MS = 20_000;
const ATV_RETRY_MS = 15_000;
/** Jak często (najwyżej) szukać w sieci telewizora, który zmienił adres IP. */
const RELOCATE_EVERY_MS = 5 * 60_000;
/** Po ilu sekundach od Wake-on-LAN uznać, że telewizor się nie obudził. */
const WAKE_CHECK_MS = 30_000;

/** Wejścia dostępne klawiszami Androida (TV, HDMI 1–4). */
const ATV_INPUTS: TvSource[] = [
  { id: 'HDMI_1', title: 'HDMI 1' },
  { id: 'HDMI_2', title: 'HDMI 2' },
  { id: 'HDMI_3', title: 'HDMI 3' },
  { id: 'HDMI_4', title: 'HDMI 4' },
];

/** Wspólne przyciski pilota w panelu -> nazwy przycisków LG i klawisze Philips JointSPACE. */
const REMOTE_KEYS: Record<string, { lg: string; philips: string }> = {
  up: { lg: 'UP', philips: 'CursorUp' },
  down: { lg: 'DOWN', philips: 'CursorDown' },
  left: { lg: 'LEFT', philips: 'CursorLeft' },
  right: { lg: 'RIGHT', philips: 'CursorRight' },
  ok: { lg: 'ENTER', philips: 'Confirm' },
  back: { lg: 'BACK', philips: 'Back' },
  home: { lg: 'HOME', philips: 'Home' },
  menu: { lg: 'MENU', philips: 'Options' },
  info: { lg: 'INFO', philips: 'Info' },
  exit: { lg: 'EXIT', philips: 'Exit' },
  guide: { lg: 'GUIDE', philips: 'Find' },
  red: { lg: 'RED', philips: 'RedColour' },
  green: { lg: 'GREEN', philips: 'GreenColour' },
  yellow: { lg: 'YELLOW', philips: 'YellowColour' },
  blue: { lg: 'BLUE', philips: 'BlueColour' },
};

const MEDIA: Record<string, { lg: string; philips: string }> = {
  play: { lg: 'ssap://media.controls/play', philips: 'Play' },
  pause: { lg: 'ssap://media.controls/pause', philips: 'Pause' },
  stop: { lg: 'ssap://media.controls/stop', philips: 'Stop' },
  rewind: { lg: 'ssap://media.controls/rewind', philips: 'Rewind' },
  fastforward: { lg: 'ssap://media.controls/fastForward', philips: 'FastForward' },
};

export const tvId = (key: string) => `tv_${key.toLowerCase().replace(/[^a-z0-9]/g, '')}`;

export function tvCapabilities(dev: Pick<Device, 'tv_brand' | 'tv_api' | 'mac_address'>): string[] {
  if (dev.tv_brand === 'lg') {
    return ['power_off', ...(dev.mac_address ? ['power_on'] : []), 'volume', 'mute', 'input', 'apps', 'channel', 'media', 'remote', 'toast'];
  }
  if (dev.tv_brand === 'androidtv') {
    return ['power_off', 'power_on', 'volume', 'mute', 'input', 'apps', 'channel', 'media', 'remote'];
  }
  if (dev.tv_brand === 'philips') {
    if (dev.tv_api === '6') return ['power_off', 'power_on', 'volume', 'mute', 'apps', 'channel', 'media', 'remote', 'ambilight'];
    return ['power_off', 'volume', 'mute', 'channel', 'media', 'remote'];
  }
  return [];
}

/** Magic packet Wake-on-LAN (LG: „Włączanie przez Wi-Fi/Mobile TV On”, Philips: „Włączanie z Wi-Fi”). */
export function magicPacket(mac: string): Buffer {
  const hex = mac.replace(/[^0-9a-f]/gi, '');
  if (hex.length !== 12) throw new Error('Nieprawidłowy adres MAC.');
  const macBuf = Buffer.from(hex, 'hex');
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => macBuf)]);
}

export function wakeOnLan(mac: string, broadcast = '255.255.255.255'): Promise<void> {
  let packet: Buffer;
  try {
    packet = magicPacket(mac);
  } catch (err) {
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', (err) => {
      sock.close();
      reject(err);
    });
    sock.bind(() => {
      sock.setBroadcast(true);
      let left = 2;
      const done = () => {
        if (--left === 0) {
          sock.close();
          resolve();
        }
      };
      sock.send(packet, 9, broadcast, done);
      sock.send(packet, 7, broadcast, done);
    });
  });
}

/**
 * Wybudzenie telewizora: magic packet na adres rozgłoszeniowy podsieci, globalny i wprost na ostatni
 * znany adres IP (przez Wi-Fi broadcast często nie dociera do uśpionej karty, unicast — tak).
 */
export async function wakeTv(mac: string, ip?: string | null): Promise<void> {
  const targets = [subnetBroadcast(ip), '255.255.255.255', ...(ip ? [ip] : [])];
  for (let round = 0; round < 3; round++) {
    for (const t of targets) await wakeOnLan(mac, t).catch(() => undefined);
  }
}

/** Adres rozgłoszeniowy /24 dla IP telewizora (sieć domowa). */
function subnetBroadcast(ip?: string | null): string {
  const m = ip?.match(/^(\d+\.\d+\.\d+)\.\d+$/);
  return m ? `${m[1]}.255` : '255.255.255.255';
}

interface LgConn {
  kind: 'lg';
  client: LgWebosClient | null;
  timer: ReturnType<typeof setTimeout> | null;
  connecting: boolean;
  inputs: TvSource[];
  apps: TvSource[];
  /** appId wejścia (com.webos.app.hdmi1) -> id wejścia (HDMI_1) */
  inputByApp: Map<string, TvSource>;
  signature: string;
}

interface PhilipsConn {
  kind: 'philips';
  client: PhilipsClient;
  timer: ReturnType<typeof setTimeout> | null;
  /** id aplikacji -> intencja do uruchomienia */
  intents: Map<string, unknown>;
  appsLoaded: boolean;
  signature: string;
}

interface AtvConn {
  kind: 'androidtv';
  remote: AtvRemote | null;
  timer: ReturnType<typeof setTimeout> | null;
  connecting: boolean;
  /** Po wybudzeniu telewizor zrywa połączenie pilota — wracamy po kilku sekundach, nie po 15. */
  quickReconnect?: boolean;
  signature: string;
}

type Conn = LgConn | PhilipsConn | AtvConn;

/**
 * Sterownik telewizorów: LG webOS (stałe połączenie WebSocket z subskrypcjami) i Philips JointSPACE
 * (odpytywanie co kilka sekund). Telewizor wyłączony pilotem zwykle znika z sieci — wtedy panel
 * pokazuje go jako wyłączony, a sterownik co chwilę sprawdza, czy wrócił.
 */
export class TvDriver implements Driver {
  readonly name = 'tv' as const;
  private conns = new Map<string, Conn>();
  private running = false;
  private relocateTimer: ReturnType<typeof setInterval> | null = null;
  private lastRelocate = 0;
  private relocating = false;

  constructor(private readonly registry: DeviceRegistry) {}

  start(): void {
    this.running = true;
    for (const dev of this.registry.byDriver('tv')) this.ensure(dev);
    // Telewizor niedostępny może po prostu mieć nowy adres z DHCP — szukamy go po adresie MAC
    this.relocateTimer = setInterval(() => {
      if (this.registry.byDriver('tv').some((d) => !d.is_deleted && d.mac_address && !this.isConnected(d.ieee_address))) void this.relocate();
    }, RELOCATE_EVERY_MS);
  }

  stop(): void {
    this.running = false;
    if (this.relocateTimer) clearInterval(this.relocateTimer);
    this.relocateTimer = null;
    for (const id of [...this.conns.keys()]) this.drop(id);
  }

  sync(dev: Device): void {
    if (!this.running) return;
    const existing = this.conns.get(dev.ieee_address);
    if (existing && existing.signature !== signatureOf(dev)) this.drop(dev.ieee_address);
    this.ensure(dev);
  }

  forget(id: string): void {
    this.drop(id);
  }

  private ensure(dev: Device): void {
    if (dev.is_deleted || this.conns.has(dev.ieee_address) || !dev.ip_address) return;
    const caps = tvCapabilities(dev);
    if (JSON.stringify(caps) !== JSON.stringify(dev.tv_caps ?? [])) this.registry.applyState(dev.ieee_address, { tv_caps: caps }, { cached: true });
    if (dev.tv_brand === 'lg') {
      const conn: LgConn = { kind: 'lg', client: null, timer: null, connecting: false, inputs: [], apps: [], inputByApp: new Map(), signature: signatureOf(dev) };
      this.conns.set(dev.ieee_address, conn);
      void this.lgConnect(dev.ieee_address);
    } else if (dev.tv_brand === 'androidtv') {
      const conn: AtvConn = { kind: 'androidtv', remote: null, timer: null, connecting: false, quickReconnect: true, signature: signatureOf(dev) };
      this.conns.set(dev.ieee_address, conn);
      void this.atvConnect(dev.ieee_address);
    } else if (dev.tv_brand === 'philips') {
      const api = (dev.tv_api === '5' || dev.tv_api === '1' ? dev.tv_api : '6') as '6' | '5' | '1';
      const auth = dev.tv_auth_user && dev.tv_auth_key ? { user: dev.tv_auth_user, key: dev.tv_auth_key } : null;
      const conn: PhilipsConn = { kind: 'philips', client: new PhilipsClient(dev.ip_address, api, auth), timer: null, intents: new Map(), appsLoaded: false, signature: signatureOf(dev) };
      this.conns.set(dev.ieee_address, conn);
      void this.philipsPoll(dev.ieee_address);
    }
  }

  private drop(id: string): void {
    const conn = this.conns.get(id);
    if (!conn) return;
    if (conn.timer) clearTimeout(conn.timer);
    if (conn.kind === 'lg') conn.client?.close();
    if (conn.kind === 'androidtv') conn.remote?.close();
    this.conns.delete(id);
  }

  /**
   * Szuka w sieci telewizorów po adresie MAC i poprawia zapisane IP, gdy router przydzielił nowe.
   * Znajduje tylko telewizory włączone (albo w czuwaniu z aktywną siecią).
   */
  async relocate(force = false): Promise<number> {
    if (this.relocating || (!force && Date.now() - this.lastRelocate < RELOCATE_EVERY_MS - 5000)) return 0;
    this.relocating = true;
    this.lastRelocate = Date.now();
    let moved = 0;
    try {
      const found = await discoverTvs();
      for (const dev of this.registry.byDriver('tv')) {
        if (dev.is_deleted || !dev.mac_address) continue;
        const mac = dev.mac_address.toLowerCase();
        const hit = found.find((t) => t.mac?.toLowerCase() === mac);
        if (!hit || hit.ip === dev.ip_address) continue;
        const old = dev.ip_address;
        const updated = this.registry.upsert(dev.ieee_address, { ip_address: hit.ip, last_error: null });
        this.registry.audit('reconnected', updated, `Telewizor zmienił adres IP: ${old ?? '—'} → ${hit.ip}.`);
        console.log(`[TV] ${dev.friendly_name}: nowy adres IP ${old} -> ${hit.ip}`);
        this.sync(updated);
        moved++;
      }
    } catch (err) {
      console.warn('[TV] Wyszukiwanie telewizorów po MAC nie powiodło się:', err);
    } finally {
      this.relocating = false;
    }
    return moved;
  }

  /** Po Wake-on-LAN: jeśli telewizor nie wrócił — szukamy go pod innym IP, a potem podpowiadamy ustawienia. */
  private checkWake(id: string): void {
    setTimeout(async () => {
      if (!this.running || this.isConnected(id)) return;
      await this.relocate(true);
      setTimeout(() => {
        const dev = this.registry.get(id);
        if (!dev || this.isConnected(id)) return;
        const hint =
          dev.tv_brand === 'lg'
            ? 'Włącz w telewizorze: Ustawienia → Ogólne → „Mobile TV On” / „Włącz przez Wi-Fi”. Starsze LG (2015) przez Wi-Fi zwykle się nie wybudzają — pomaga kabel LAN.'
            : 'Włącz w telewizorze: Ustawienia → Sieć i Internet → „Włącz z Wi-Fi (WoWLAN)” oraz „Chromecast zawsze dostępny” / „Sieciowy tryb czuwania”.';
        this.registry.upsert(id, { last_error: `Telewizor nie obudził się po Wake-on-LAN. ${hint}` }, { silent: true });
      }, 8000);
    }, WAKE_CHECK_MS);
  }

  private markOff(id: string, power: 'off' | 'standby' = 'off'): void {
    const dev = this.registry.get(id);
    if (!dev) return;
    if (dev.tv_power !== power || dev.state !== 'OFF') {
      this.registry.applyState(id, { state: 'OFF', tv_power: power, tv_app: null, tv_app_title: null, tv_channel: null, tv_channel_name: null, tv_program: null });
    }
    // Philips w czuwaniu odpowiada w sieci — jest dostępny, tylko wyłączony
    this.registry.setAvailability(id, power === 'standby');
  }

  // ------------------------------------------------------------------ LG webOS

  private async lgConnect(id: string): Promise<void> {
    const conn = this.conns.get(id);
    const dev = this.registry.get(id);
    if (!conn || conn.kind !== 'lg' || !dev?.ip_address || conn.connecting) return;
    conn.connecting = true;
    const client = new LgWebosClient({
      ip: dev.ip_address,
      clientKey: dev.tv_client_key,
      transport: dev.tv_api === 'ws' || dev.tv_api === 'wss' ? dev.tv_api : null,
      connectTimeoutMs: 4000,
    });
    client.on('error', () => undefined);
    try {
      if (!dev.tv_client_key) throw new Error('Telewizor nie jest sparowany — sparuj go w sekcji Telewizory.');
      await client.connect();
      if (this.conns.get(id) !== conn) {
        client.close();
        return;
      }
      conn.client = client;
      client.on('close', () => {
        if (this.conns.get(id) !== conn) return;
        conn.client = null;
        this.markOff(id);
        this.lgSchedule(id);
      });
      if (client.transport && client.transport !== dev.tv_api) this.registry.upsert(id, { tv_api: client.transport }, { silent: true });
      if (client.clientKey && client.clientKey !== dev.tv_client_key) this.registry.upsert(id, { tv_client_key: client.clientKey }, { silent: true });
      this.registry.setAvailability(id, true);
      this.registry.applyState(id, { state: 'ON', tv_power: 'on' });
      this.registry.upsert(id, { last_error: null }, { silent: true });
      await this.lgInitialRead(id, conn, client);
    } catch (err) {
      client.close();
      const msg = err instanceof Error ? err.message : String(err);
      this.markOff(id);
      // Brak odpowiedzi to zwykle wyłączony telewizor — nie traktujemy tego jak błędu
      if (!/ECONNREFUSED|EHOSTUNREACH|ETIMEDOUT|timeout|Opening handshake|nie odpowiada/i.test(msg)) {
        this.registry.upsert(id, { last_error: `LG: ${msg}` }, { silent: true });
      }
      this.lgSchedule(id);
    } finally {
      conn.connecting = false;
    }
  }

  private lgSchedule(id: string): void {
    const conn = this.conns.get(id);
    if (!conn || conn.timer || !this.running) return;
    conn.timer = setTimeout(() => {
      conn.timer = null;
      void this.lgConnect(id);
    }, LG_RETRY_MS);
  }

  private async lgInitialRead(id: string, conn: LgConn, c: LgWebosClient, subscribe = true): Promise<void> {
    const safe = async (uri: string) => {
      try {
        return await c.request(uri);
      } catch {
        return null;
      }
    };
    const info = await safe('ssap://system/getSystemInfo');
    if (info?.['modelName']) this.registry.upsert(id, { model: `LG ${String(info['modelName'])}` }, { silent: true });

    const inputs = await safe('ssap://tv/getExternalInputList');
    const devices = Array.isArray(inputs?.['devices']) ? (inputs!['devices'] as Array<Record<string, unknown>>) : [];
    conn.inputs = devices.map((d) => ({ id: String(d['id']), title: String(d['label'] || d['id']), connected: Boolean(d['connected']) }));
    conn.inputByApp = new Map(devices.filter((d) => d['appId']).map((d) => [String(d['appId']), { id: String(d['id']), title: String(d['label'] || d['id']) }]));

    const launch = await safe('ssap://com.webos.applicationManager/listLaunchPoints');
    const points = Array.isArray(launch?.['launchPoints']) ? (launch!['launchPoints'] as Array<Record<string, unknown>>) : [];
    conn.apps = points
      .filter((p) => p['id'] && !conn.inputByApp.has(String(p['id'])))
      .map((p) => ({ id: String(p['id']), title: String(p['title'] || p['id']) }))
      .slice(0, 80);
    this.registry.applyState(id, { tv_inputs: conn.inputs, tv_apps: conn.apps }, { cached: true });
    if (!subscribe) return;

    c.subscribe('ssap://audio/getVolume', (p) => {
      const vol = (p['volumeStatus'] as Record<string, unknown> | undefined) ?? p;
      const state: Record<string, unknown> = {};
      if (typeof vol['volume'] === 'number') state['tv_volume'] = vol['volume'];
      if (typeof vol['muted'] === 'boolean') state['tv_muted'] = vol['muted'];
      if (typeof vol['muteStatus'] === 'boolean') state['tv_muted'] = vol['muteStatus'];
      if (typeof vol['maxVolume'] === 'number') state['tv_volume_max'] = vol['maxVolume'];
      if (typeof vol['soundOutput'] === 'string') state['tv_sound_output'] = vol['soundOutput'];
      if (Object.keys(state).length) this.registry.applyState(id, state);
    });
    c.subscribe('ssap://audio/getSoundOutput', (p) => {
      if (typeof p['soundOutput'] === 'string') this.registry.applyState(id, { tv_sound_output: p['soundOutput'] });
    });
    c.subscribe('ssap://com.webos.applicationManager/getForegroundAppInfo', (p) => {
      const appId = typeof p['appId'] === 'string' ? p['appId'] : '';
      if (!appId && p['returnValue'] === undefined) return;
      const input = conn.inputByApp.get(appId);
      const app = conn.apps.find((a) => a.id === appId);
      const state: Record<string, unknown> = {
        state: 'ON',
        tv_power: 'on',
        tv_app: appId || null,
        tv_app_title: input?.title ?? app?.title ?? (appId === 'com.webos.app.livetv' ? 'Telewizja' : appId || null),
        tv_input: input?.id ?? (appId === 'com.webos.app.livetv' ? 'TV' : null),
      };
      if (appId !== 'com.webos.app.livetv') Object.assign(state, { tv_channel: null, tv_channel_name: null, tv_program: null });
      this.registry.applyState(id, state);
      if (appId === 'com.webos.app.livetv') void this.lgReadProgram(id, c);
    });
    c.subscribe('ssap://tv/getCurrentChannel', (p) => {
      if (p['returnValue'] === false) return;
      this.registry.applyState(id, {
        tv_channel: p['channelNumber'] != null ? String(p['channelNumber']) : null,
        tv_channel_name: typeof p['channelName'] === 'string' ? p['channelName'] : null,
      });
      void this.lgReadProgram(id, c);
    });
  }

  private async lgReadProgram(id: string, c: LgWebosClient): Promise<void> {
    try {
      const p = await c.request('ssap://tv/getChannelProgramInfo');
      const list = Array.isArray(p['programList']) ? (p['programList'] as Array<Record<string, unknown>>) : [];
      const now = Date.now();
      const current =
        list.find((x) => {
          const s = Date.parse(String(x['localStartTime'] ?? x['startTime'] ?? ''));
          const e = Date.parse(String(x['localEndTime'] ?? x['endTime'] ?? ''));
          return Number.isFinite(s) && Number.isFinite(e) && s <= now && now < e;
        }) ?? list[0];
      if (current?.['programName']) this.registry.applyState(id, { tv_program: String(current['programName']) });
    } catch {
      // brak EPG — zostawiamy
    }
  }

  private async lgCommand(dev: Device, conn: LgConn, command: Record<string, unknown>): Promise<string[]> {
    const done: string[] = [];
    const wantOn = isOn(command['state']) || command['tv_power'] === 'on';
    const wantOff = isOff(command['state']) || command['tv_power'] === 'off';
    if (wantOn && !conn.client) {
      if (!dev.mac_address) throw new Error('Brak adresu MAC — nie da się włączyć telewizora przez sieć.');
      await wakeTv(dev.mac_address, dev.ip_address);
      setTimeout(() => void this.lgConnect(dev.ieee_address), 4000);
      this.checkWake(dev.ieee_address);
      done.push('Wysłano Wake-on-LAN (telewizor musi mieć włączone „Włączanie przez sieć”)');
      return done;
    }
    const c = conn.client;
    if (!c) throw new Error('Telewizor jest wyłączony albo poza siecią.');
    if (wantOff) {
      await c.request('ssap://system/turnOff');
      done.push('wyłączono');
    }
    if (typeof command['tv_volume'] === 'number') {
      await c.request('ssap://audio/setVolume', { volume: clamp(Math.round(command['tv_volume']), 0, 100) });
      done.push(`głośność ${command['tv_volume']}`);
    }
    if (typeof command['tv_volume_step'] === 'number') {
      const n = Math.max(1, Math.min(10, Math.abs(Math.round(command['tv_volume_step']))));
      for (let i = 0; i < n; i++) await c.request(command['tv_volume_step'] > 0 ? 'ssap://audio/volumeUp' : 'ssap://audio/volumeDown');
      done.push(`głośność ${command['tv_volume_step'] > 0 ? '+' : '−'}${n}`);
    }
    if (typeof command['tv_muted'] === 'boolean') {
      await c.request('ssap://audio/setMute', { mute: command['tv_muted'] });
      done.push(command['tv_muted'] ? 'wyciszono' : 'włączono dźwięk');
    }
    if (typeof command['tv_input'] === 'string' && command['tv_input']) {
      if (command['tv_input'] === 'TV') await c.request('ssap://system.launcher/launch', { id: 'com.webos.app.livetv' });
      else await c.request('ssap://tv/switchInput', { inputId: command['tv_input'] });
      done.push(`wejście ${command['tv_input']}`);
    }
    if (typeof command['tv_app'] === 'string' && command['tv_app']) {
      await c.request('ssap://system.launcher/launch', { id: command['tv_app'] });
      done.push(`aplikacja ${command['tv_app']}`);
    }
    if (typeof command['tv_channel_step'] === 'number' && command['tv_channel_step'] !== 0) {
      await c.request(command['tv_channel_step'] > 0 ? 'ssap://tv/channelUp' : 'ssap://tv/channelDown');
      done.push(command['tv_channel_step'] > 0 ? 'kanał +' : 'kanał −');
    }
    if (typeof command['tv_channel'] === 'string' && command['tv_channel']) {
      await c.request('ssap://tv/openChannel', { channelNumber: command['tv_channel'] });
      done.push(`kanał ${command['tv_channel']}`);
    }
    if (typeof command['tv_media'] === 'string') {
      const m = MEDIA[command['tv_media']];
      if (!m) throw new Error(`Nieznane polecenie odtwarzania: ${command['tv_media']}`);
      await c.request(m.lg);
      done.push(command['tv_media']);
    }
    if (typeof command['tv_key'] === 'string') {
      const k = REMOTE_KEYS[command['tv_key']]?.lg ?? command['tv_key'];
      await c.button(k);
      done.push(`przycisk ${command['tv_key']}`);
    }
    if (typeof command['tv_toast'] === 'string' && command['tv_toast'].trim()) {
      await c.request('ssap://system.notifications/createToast', { message: command['tv_toast'].trim().slice(0, 200) });
      done.push('wysłano powiadomienie na ekran');
    }
    return done;
  }

  // ------------------------------------------------------------------ Philips

  private philipsSchedule(id: string, ms: number): void {
    const conn = this.conns.get(id);
    if (!conn || !this.running) return;
    if (conn.timer) clearTimeout(conn.timer);
    conn.timer = setTimeout(() => {
      conn.timer = null;
      void this.philipsPoll(id);
    }, ms);
  }

  private async philipsPoll(id: string): Promise<void> {
    const conn = this.conns.get(id);
    if (!conn || conn.kind !== 'philips') return;
    const c = conn.client;
    let on = false;
    try {
      let power = 'On';
      if (c.api === '6') {
        const ps = await c.get<Record<string, unknown>>('powerstate');
        power = String(ps['powerstate'] ?? 'On');
      }
      on = power.toLowerCase() === 'on';
      this.registry.upsert(id, { last_error: null }, { silent: true });
      if (!on) {
        this.markOff(id, 'standby');
      } else {
        this.registry.setAvailability(id, true);
        const state: Record<string, unknown> = { state: 'ON', tv_power: 'on' };
        const vol = await c.get<Record<string, unknown>>('audio/volume');
        if (typeof vol['current'] === 'number') state['tv_volume'] = vol['current'];
        if (typeof vol['max'] === 'number') state['tv_volume_max'] = vol['max'];
        if (typeof vol['muted'] === 'boolean') state['tv_muted'] = vol['muted'];
        if (c.api === '6') {
          if (!conn.appsLoaded) await this.philipsLoadApps(id, conn);
          const cur = await c.get<Record<string, unknown>>('activities/current').catch(() => ({}) as Record<string, unknown>);
          const comp = (cur['component'] as Record<string, unknown> | undefined) ?? {};
          const pkg = String(comp['packageName'] ?? '');
          const app = (this.registry.get(id)?.tv_apps ?? []).find((a) => a.id.split('/')[0] === pkg);
          const isTv = pkg === 'org.droidtv.playtv' || pkg === 'org.droidtv.channels';
          state['tv_app'] = pkg || null;
          state['tv_app_title'] = isTv ? 'Telewizja' : app?.title ?? (pkg || null);
          if (isTv) {
            const tv = await c.get<Record<string, unknown>>('activities/tv').catch(() => ({}) as Record<string, unknown>);
            const ch = (tv['channel'] as Record<string, unknown> | undefined) ?? {};
            state['tv_channel'] = ch['preset'] != null ? String(ch['preset']) : null;
            state['tv_channel_name'] = typeof ch['name'] === 'string' ? ch['name'] : null;
          } else {
            state['tv_channel'] = null;
            state['tv_channel_name'] = null;
          }
          const amb = await c.get<Record<string, unknown>>('ambilight/power').catch(() => null);
          if (amb && typeof amb['power'] === 'string') state['tv_ambilight'] = amb['power'].toLowerCase() === 'on';
        }
        this.registry.applyState(id, state);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.markOff(id);
      if (/401|sparowania/.test(msg)) this.registry.upsert(id, { last_error: `Philips: ${msg}` }, { silent: true });
    }
    this.philipsSchedule(id, on ? PHILIPS_POLL_ON_MS : PHILIPS_POLL_OFF_MS);
  }

  private async philipsLoadApps(id: string, conn: PhilipsConn): Promise<void> {
    try {
      const res = await conn.client.get<Record<string, unknown>>('applications');
      const list = Array.isArray(res['applications']) ? (res['applications'] as Array<Record<string, unknown>>) : [];
      conn.intents.clear();
      const apps: TvSource[] = [];
      for (const a of list) {
        const intent = a['intent'] as Record<string, unknown> | undefined;
        const comp = (intent?.['component'] as Record<string, unknown> | undefined) ?? {};
        const appId = `${String(comp['packageName'] ?? a['id'] ?? '')}/${String(comp['className'] ?? '')}`;
        if (!intent || !comp['packageName']) continue;
        conn.intents.set(appId, intent);
        apps.push({ id: appId, title: String(a['label'] ?? comp['packageName']) });
      }
      apps.sort((x, y) => x.title.localeCompare(y.title, 'pl'));
      conn.appsLoaded = true;
      this.registry.applyState(id, { tv_apps: apps.slice(0, 120) }, { cached: true });
    } catch {
      // spróbujemy przy kolejnym odczycie
    }
  }

  private async philipsCommand(dev: Device, conn: PhilipsConn, command: Record<string, unknown>): Promise<string[]> {
    const c = conn.client;
    const done: string[] = [];
    const key = (k: string) => c.post('input/key', { key: k });
    const wantOn = isOn(command['state']) || command['tv_power'] === 'on';
    const wantOff = isOff(command['state']) || command['tv_power'] === 'off';
    if (wantOn) {
      try {
        await c.post('powerstate', { powerstate: 'On' });
        done.push('włączono');
      } catch {
        if (!dev.mac_address) throw new Error('Telewizor nie odpowiada, a bez adresu MAC nie da się go wybudzić.');
        await wakeTv(dev.mac_address, dev.ip_address);
        this.checkWake(dev.ieee_address);
        done.push('Wysłano Wake-on-LAN (wymaga „Włączanie z Wi-Fi” w ustawieniach TV)');
      }
    }
    if (wantOff) {
      if (c.api === '6') await c.post('powerstate', { powerstate: 'Standby' }).catch(() => key('Standby'));
      else await key('Standby');
      done.push('wyłączono');
    }
    if (typeof command['tv_volume'] === 'number' || typeof command['tv_muted'] === 'boolean') {
      const cur = await c.get<Record<string, unknown>>('audio/volume');
      const max = typeof cur['max'] === 'number' ? cur['max'] : 60;
      const body = {
        current: typeof command['tv_volume'] === 'number' ? clamp(Math.round(command['tv_volume']), 0, max) : cur['current'],
        muted: typeof command['tv_muted'] === 'boolean' ? command['tv_muted'] : cur['muted'],
      };
      await c.post('audio/volume', body);
      done.push(`głośność ${String(body.current)}${body.muted ? ' (wyciszono)' : ''}`);
    }
    if (typeof command['tv_volume_step'] === 'number') {
      const n = Math.max(1, Math.min(10, Math.abs(Math.round(command['tv_volume_step']))));
      for (let i = 0; i < n; i++) await key(command['tv_volume_step'] > 0 ? 'VolumeUp' : 'VolumeDown');
      done.push(`głośność ${command['tv_volume_step'] > 0 ? '+' : '−'}${n}`);
    }
    if (typeof command['tv_app'] === 'string' && command['tv_app']) {
      if (!conn.appsLoaded) await this.philipsLoadApps(dev.ieee_address, conn);
      const intent = conn.intents.get(command['tv_app']);
      if (!intent) throw new Error('Nie znam tej aplikacji — odśwież listę aplikacji.');
      await c.post('activities/launch', { intent });
      done.push(`aplikacja ${command['tv_app'].split('/')[0]}`);
    }
    if (command['tv_input'] === 'TV') {
      await key('WatchTV');
      done.push('telewizja');
    }
    if (typeof command['tv_channel_step'] === 'number' && command['tv_channel_step'] !== 0) {
      await key(command['tv_channel_step'] > 0 ? 'ChannelStepUp' : 'ChannelStepDown');
      done.push(command['tv_channel_step'] > 0 ? 'kanał +' : 'kanał −');
    }
    if (typeof command['tv_media'] === 'string') {
      const m = MEDIA[command['tv_media']];
      if (!m) throw new Error(`Nieznane polecenie odtwarzania: ${command['tv_media']}`);
      await key(m.philips);
      done.push(command['tv_media']);
    }
    if (typeof command['tv_key'] === 'string') {
      await key(REMOTE_KEYS[command['tv_key']]?.philips ?? command['tv_key']);
      done.push(`przycisk ${command['tv_key']}`);
    }
    if (typeof command['tv_ambilight'] === 'boolean') {
      await c.post('ambilight/power', { power: command['tv_ambilight'] ? 'On' : 'Off' });
      done.push(command['tv_ambilight'] ? 'Ambilight wł.' : 'Ambilight wył.');
    }
    if (typeof command['tv_toast'] === 'string') throw new Error('Philips nie pozwala wyświetlać powiadomień na ekranie.');
    // Stan po poleceniu odczytujemy od razu, bez czekania na kolejny cykl
    this.philipsSchedule(dev.ieee_address, 800);
    return done;
  }

  // ------------------------------------------------------------------ Android TV Remote v2

  private async atvConnect(id: string): Promise<void> {
    const conn = this.conns.get(id);
    const dev = this.registry.get(id);
    if (!conn || conn.kind !== 'androidtv' || !dev?.ip_address || conn.connecting) return;
    if (!dev.tv_cert || !dev.tv_client_key) {
      this.registry.upsert(id, { last_error: 'Telewizor nie jest sparowany — sparuj go w sekcji Telewizory.' }, { silent: true });
      return;
    }
    conn.connecting = true;
    const remote = new AtvRemote(dev.ip_address, { cert: dev.tv_cert, key: dev.tv_client_key });
    try {
      await remote.connect();
      if (this.conns.get(id) !== conn) {
        remote.close();
        return;
      }
      conn.remote = remote;
      remote.on('state', (s: Record<string, unknown>) => this.atvApply(id, s));
      remote.on('close', () => {
        if (this.conns.get(id) !== conn) return;
        conn.remote = null;
        // Zerwanie zaraz po połączeniu albo po wybudzeniu to zwykle restart usługi pilota — szybki powrót
        const quick = conn.quickReconnect === true;
        conn.quickReconnect = false;
        if (!quick) this.markOff(id);
        this.atvSchedule(id, quick ? 3000 : ATV_RETRY_MS);
      });
      conn.quickReconnect = false;
      const st = remote.state;
      const model = [st.vendor, st.model].filter(Boolean).join(' ');
      this.registry.upsert(id, { last_error: null, ...(model ? { model } : {}) }, { silent: true });
      this.registry.setAvailability(id, true);
      const known = this.registry.get(id)?.tv_apps ?? [];
      const missing = new Set(this.registry.get(id)?.tv_apps_missing ?? []);
      const apps = [...ATV_COMMON_APPS, ...known.filter((a) => !ATV_COMMON_APPS.some((c) => c.id === a.id) && !ATV_SYSTEM_APPS[a.id])].filter((a) => !missing.has(a.id));
      this.registry.applyState(id, { tv_inputs: ATV_INPUTS, tv_apps: apps }, { cached: true });
      this.atvApply(id, { ...st });
    } catch (err) {
      remote.close();
      const msg = err instanceof Error ? err.message : String(err);
      this.markOff(id);
      if (!/ECONNREFUSED|EHOSTUNREACH|ETIMEDOUT|nie odpowiada/i.test(msg)) this.registry.upsert(id, { last_error: `Android TV: ${msg}` }, { silent: true });
      this.atvSchedule(id);
    } finally {
      conn.connecting = false;
    }
  }

  private atvSchedule(id: string, delay = ATV_RETRY_MS): void {
    const conn = this.conns.get(id);
    if (!conn || conn.timer || !this.running) return;
    conn.timer = setTimeout(() => {
      conn.timer = null;
      void this.atvConnect(id);
    }, delay);
  }

  /** Czy telewizor zgłosił daną aplikację na ekranie w ciągu kilku sekund. */
  private async atvAppOpened(id: string, app: string, timeoutMs = 6000): Promise<boolean> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (this.registry.get(id)?.tv_app === app) return true;
      await new Promise((r) => setTimeout(r, 250));
    }
    return this.registry.get(id)?.tv_app === app;
  }

  /** Stan z protokołu pilota -> atrybuty panelu. Telewizor w czuwaniu zostaje w sieci (power=false). */
  private atvApply(id: string, s: Record<string, unknown>): void {
    const state: Record<string, unknown> = {};
    if (typeof s['power'] === 'boolean') {
      state['state'] = s['power'] ? 'ON' : 'OFF';
      state['tv_power'] = s['power'] ? 'on' : 'standby';
      this.registry.setAvailability(id, true);
    }
    if (typeof s['volume'] === 'number') state['tv_volume'] = s['volume'];
    if (typeof s['volumeMax'] === 'number' && s['volumeMax'] > 0) state['tv_volume_max'] = s['volumeMax'];
    if (typeof s['muted'] === 'boolean') state['tv_muted'] = s['muted'];
    if (typeof s['app'] === 'string') {
      const dev = this.registry.get(id);
      const apps = dev?.tv_apps ?? [];
      const known = apps.find((a) => a.id === s['app']);
      const system = ATV_SYSTEM_APPS[s['app']];
      const title = system ?? ((s['appLabel'] as string | undefined) || known?.title || prettyPackage(s['app']));
      state['tv_app'] = s['app'];
      state['tv_app_title'] = isLiveTv(s['app']) ? 'Telewizja' : title;
      state['tv_input'] = isLiveTv(s['app']) ? 'TV' : null;
      // Lista aplikacji rośnie o te, które telewizor faktycznie uruchamiał (bez ekranu głównego i ustawień)
      if (!known && !system && !isLiveTv(s['app'])) state['tv_apps'] = [...apps, { id: s['app'], title }].slice(0, 120);
      if (dev?.tv_apps_missing?.includes(s['app'])) state['tv_apps_missing'] = dev.tv_apps_missing.filter((a) => a !== s['app']);
    }
    if (Object.keys(state).length) this.registry.applyState(id, state);
  }

  private async atvCommand(dev: Device, conn: AtvConn, command: Record<string, unknown>): Promise<string[]> {
    const done: string[] = [];
    const wantOn = isOn(command['state']) || command['tv_power'] === 'on';
    const wantOff = isOff(command['state']) || command['tv_power'] === 'off';
    const r = conn.remote;
    if (!r) {
      if (wantOn && dev.mac_address) {
        await wakeTv(dev.mac_address, dev.ip_address);
        setTimeout(() => void this.atvConnect(dev.ieee_address), 5000);
        this.checkWake(dev.ieee_address);
        return ['Wysłano Wake-on-LAN'];
      }
      throw new Error('Telewizor jest wyłączony albo poza siecią.');
    }
    const key = (name: string) => {
      const code = ATV_KEYS[name];
      if (code === undefined) throw new Error(`Nieznany przycisk: ${name}`);
      r.key(code);
    };
    // Wiele telewizorów (np. Philips) ignoruje WAKEUP/SLEEP — działa tylko POWER, który przełącza stan.
    // Wysyłamy go wyłącznie wtedy, gdy telewizor sam zgłasza stan inny niż oczekiwany.
    if (wantOn) {
      if (r.state.power === true) done.push('telewizor już jest włączony');
      else {
        key('power');
        conn.quickReconnect = true;
        done.push('włączono');
      }
    }
    if (wantOff) {
      if (r.state.power === false) done.push('telewizor już jest w czuwaniu');
      else {
        key('power');
        done.push('wyłączono');
      }
    }
    if (typeof command['tv_volume'] === 'number') {
      const cur = r.state.volume ?? 0;
      const target = clamp(Math.round(command['tv_volume']), 0, r.state.volumeMax || 100);
      const steps = Math.min(30, Math.abs(target - cur));
      for (let i = 0; i < steps; i++) key(target > cur ? 'volume_up' : 'volume_down');
      done.push(`głośność ${target}`);
    }
    if (typeof command['tv_volume_step'] === 'number') {
      const n = Math.max(1, Math.min(10, Math.abs(Math.round(command['tv_volume_step']))));
      for (let i = 0; i < n; i++) key(command['tv_volume_step'] > 0 ? 'volume_up' : 'volume_down');
      done.push(`głośność ${command['tv_volume_step'] > 0 ? '+' : '−'}${n}`);
    }
    if (typeof command['tv_muted'] === 'boolean' && command['tv_muted'] !== Boolean(r.state.muted)) {
      key('mute');
      done.push(command['tv_muted'] ? 'wyciszono' : 'włączono dźwięk');
    } else if (typeof command['tv_muted'] === 'boolean') {
      done.push(command['tv_muted'] ? 'już wyciszony' : 'dźwięk już włączony');
    }
    if (typeof command['tv_input'] === 'string' && command['tv_input']) {
      const m = /^HDMI_(\d)$/.exec(command['tv_input']);
      key(command['tv_input'] === 'TV' ? 'tv' : m ? `hdmi${m[1]}` : 'input');
      done.push(`wejście ${command['tv_input']}`);
    }
    if (typeof command['tv_app'] === 'string' && command['tv_app']) {
      const app = command['tv_app'];
      const link = /^[a-z]+:\/\//i.test(app);
      if (!link && this.registry.get(dev.ieee_address)?.tv_app === app) done.push(`aplikacja ${app} już działa`);
      else {
        r.launch(link ? app : (ATV_APP_LINKS[app] ?? `market://launch?id=${app}`));
        // Telewizor przyjmuje każde polecenie bez odpowiedzi — sprawdzamy, czy aplikacja naprawdę się otworzyła
        if (!link && !(await this.atvAppOpened(dev.ieee_address, app))) {
          // Lista startowa to popularne aplikacje, nie zainstalowane — tej telewizor nie ma, znika z listy
          const cur = this.registry.get(dev.ieee_address);
          const title = (cur?.tv_apps ?? []).find((a) => a.id === app)?.title ?? prettyPackage(app);
          this.registry.upsert(dev.ieee_address, {
            tv_apps_missing: [...new Set([...(cur?.tv_apps_missing ?? []), app])].slice(-50),
            tv_apps: (cur?.tv_apps ?? []).filter((a) => a.id !== app),
          }, { silent: true });
          throw new Error(`Telewizor nie otworzył aplikacji ${title} — pewnie nie jest zainstalowana. Usunąłem ją z listy.`);
        }
        done.push(`aplikacja ${app}`);
      }
    }
    if (typeof command['tv_channel'] === 'string' && /^\d{1,4}$/.test(command['tv_channel'])) {
      // Numer kanału cyframi z pilota (telewizor przełącza po chwili sam)
      for (const ch of command['tv_channel']) key(`digit_${ch}`);
      done.push(`kanał ${command['tv_channel']}`);
    }
    if (typeof command['tv_channel_step'] === 'number' && command['tv_channel_step'] !== 0) {
      key(command['tv_channel_step'] > 0 ? 'channel_up' : 'channel_down');
      done.push(command['tv_channel_step'] > 0 ? 'kanał +' : 'kanał −');
    }
    if (typeof command['tv_media'] === 'string') {
      key(command['tv_media']);
      done.push(command['tv_media']);
    }
    if (typeof command['tv_key'] === 'string') {
      key(command['tv_key']);
      done.push(`przycisk ${command['tv_key']}`);
    }
    if (typeof command['tv_toast'] === 'string') throw new Error('Android TV nie pozwala wyświetlać komunikatów przez ten protokół.');
    return done;
  }

  // ------------------------------------------------------------------ Driver

  async sendCommand(dev: Device, command: Record<string, unknown>): Promise<CommandResult> {
    const conn = this.conns.get(dev.ieee_address);
    if (!conn) return { success: false, message: 'Telewizor nie jest skonfigurowany (brak IP lub parowania).' };
    try {
      const done =
        conn.kind === 'lg'
          ? await this.lgCommand(dev, conn, command)
          : conn.kind === 'androidtv'
            ? await this.atvCommand(dev, conn, command)
            : await this.philipsCommand(dev, conn, command);
      if (done.length === 0) return { success: false, message: 'Telewizor nie obsługuje tego polecenia.' };
      return { success: true, message: done.join(', ') };
    } catch (err) {
      return { success: false, message: err instanceof Error ? err.message : String(err) };
    }
  }

  async refresh(dev: Device): Promise<CommandResult> {
    const conn = this.conns.get(dev.ieee_address);
    if (!conn) return { success: false, message: 'Telewizor nie jest skonfigurowany.' };
    if (conn.kind === 'androidtv') {
      if (conn.remote) return { success: true, message: 'Połączenie aktywne — stan przychodzi na bieżąco.' };
      if (conn.timer) clearTimeout(conn.timer);
      conn.timer = null;
      await this.atvConnect(dev.ieee_address);
      return conn.remote ? { success: true, message: 'Połączono z telewizorem.' } : { success: false, message: 'Telewizor jest wyłączony albo poza siecią.' };
    }
    if (conn.kind === 'philips') {
      conn.appsLoaded = false;
      await this.philipsPoll(dev.ieee_address);
      return { success: true, message: 'Odczytano stan telewizora.' };
    }
    if (!conn.client) {
      if (conn.timer) clearTimeout(conn.timer);
      conn.timer = null;
      await this.lgConnect(dev.ieee_address);
      return conn.client ? { success: true, message: 'Połączono z telewizorem.' } : { success: false, message: 'Telewizor jest wyłączony albo poza siecią.' };
    }
    await this.lgInitialRead(dev.ieee_address, conn, conn.client, false);
    return { success: true, message: 'Odczytano stan telewizora.' };
  }

  isConnected(id: string): boolean {
    const conn = this.conns.get(id);
    if (conn?.kind === 'lg') return Boolean(conn.client?.connected);
    if (conn?.kind === 'androidtv') return Boolean(conn.remote?.connected);
    return this.registry.get(id)?.available === true;
  }
}

function isOn(v: unknown): boolean {
  return v === true || (typeof v === 'string' && v.toUpperCase() === 'ON');
}

function isOff(v: unknown): boolean {
  return v === false || (typeof v === 'string' && v.toUpperCase() === 'OFF');
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function signatureOf(dev: Device): string {
  return [dev.tv_brand, dev.ip_address, dev.tv_api, dev.tv_client_key, dev.tv_auth_user, dev.tv_auth_key, dev.tv_cert].join('|');
}

/** Ekrany systemowe Android TV — czytelna nazwa, bez dopisywania do listy aplikacji. */
const ATV_SYSTEM_APPS: Record<string, string> = {
  'com.google.android.tvlauncher': 'Ekran główny',
  'com.google.android.apps.tv.launcherx': 'Ekran główny',
  'com.android.tv.settings': 'Ustawienia',
  'com.google.android.tvrecommendations': 'Ekran główny',
  'com.android.systemui': 'System',
  'com.google.android.katniss': 'Asystent Google',
  'org.droidtv.settings': 'Ustawienia',
  'org.droidtv.home': 'Ekran główny',
  'com.google.android.backdrop': 'Wygaszacz ekranu',
};

/** Telewizja naziemna/satelitarna w Android TV (różne pakiety producentów). */
function isLiveTv(pkg: string): boolean {
  return /(^|\.)(tv\.live|livetv|playtv|channels|tvinput|tvplayer|dtv|atv\.tv)/i.test(pkg) || pkg === 'com.google.android.tv';
}

/** com.google.android.youtube.tv -> Youtube */
function prettyPackage(pkg: string): string {
  const parts = pkg.split('.').filter((p) => !['com', 'org', 'tv', 'android', 'app', 'google', 'www', 'pl', 'net'].includes(p));
  const name = parts[0] ?? pkg;
  return name.charAt(0).toUpperCase() + name.slice(1);
}
