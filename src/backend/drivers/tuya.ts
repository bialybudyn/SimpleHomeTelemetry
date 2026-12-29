import TuyAPI from 'tuyapi';
import type { CommandResult, DeviceRegistry, Driver } from '../registry';
import { commandToDps, effectiveDpMap, normalizeTuyaDps } from './tuya-protocol';
import type { Device } from '../../app/models/telemetry.models';
import { macForIp } from '../net/arp';

const MIN_BACKOFF_MS = 10_000;
const MAX_BACKOFF_MS = 5 * 60_000;
/**
 * Po tylu nieudanych próbach połączenia z zapamiętanym adresem zaczynamy go szukać na nowo:
 * nasłuch rozgłoszeń UDP urządzenia (dopasowanie po Device ID — pewniejsze niż MAC). Dzięki temu
 * urządzenie, któremu router po restarcie dał inny adres z DHCP, samo wraca, bez „nie ma w sieci”.
 */
const FAILS_BEFORE_REDISCOVER = 2;

interface Conn {
  api: TuyAPI;
  connected: boolean;
  backoff: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** Kolejne nieudane próby połączenia (po progu wymuszają szukanie adresu po Device ID). */
  fails: number;
  /** Odcisk konfiguracji — zmiana klucza/IP/wersji wymusza ponowne połączenie. */
  signature: string;
}

/** Urządzenie Tuya znalezione pod nowym adresem IP (DHCP po restarcie) — do powiadomienia. */
export type TuyaMovedHandler = (dev: Device, oldIp: string, newIp: string) => void;

export const tuyaId = (devId: string) => `tuya_${devId}`;

/**
 * Sterownik urządzeń Tuya Wi-Fi (protokół lokalny 3.1–3.5) przez TuyAPI.
 * Utrzymuje jedno stałe połączenie na urządzenie: zmiany stanu (także z aplikacji Smart Life
 * czy z pilota) przychodzą od razu jako zdarzenia, bez odpytywania.
 */
export class TuyaDriver implements Driver {
  readonly name = 'tuya' as const;
  private conns = new Map<string, Conn>();
  private running = false;

  /** Wywoływane, gdy urządzenie uporczywie nie łączy (podejrzenie zmienionego Local Key po przeparowaniu). */
  onConnectTrouble?: () => void;
  /** Każda wiadomość z urządzenia, po uwzględnieniu jej w stanie (dziennik sprzątań robota). */
  onMessage?: (dev: Device, payload: unknown) => void;

  constructor(
    private readonly registry: DeviceRegistry,
    /** Wywoływane, gdy urządzenie odnaleziono pod nowym adresem IP (powiadomienie o DHCP). */
    private readonly onMoved?: TuyaMovedHandler,
  ) {}

  start(): void {
    this.running = true;
    for (const dev of this.registry.byDriver('tuya')) this.ensure(dev);
  }

  stop(): void {
    this.running = false;
    for (const id of [...this.conns.keys()]) this.drop(id);
  }

  /** Wywoływane po zmianie konfiguracji urządzenia (klucz, IP, wersja) lub dodaniu nowego. */
  sync(dev: Device): void {
    if (!this.running) return;
    const existing = this.conns.get(dev.ieee_address);
    if (existing && existing.signature !== signatureOf(dev)) this.drop(dev.ieee_address);
    this.ensure(dev);
  }

  forget(id: string): void {
    this.drop(id);
  }

  /**
   * „Szukaj teraz”: wymusza natychmiastowe odnalezienie adresu urządzenia po Device ID
   * (nasłuch rozgłoszeń UDP), bez czekania na automatyczny cykl ponawiania. Zwraca wynik dla panelu.
   */
  async rediscover(id: string): Promise<CommandResult> {
    const dev = this.registry.get(id);
    if (!dev?.tuya_dev_id || !dev.local_key) return { success: false, message: 'Brak Device ID lub Local Key — uzupełnij konfigurację.' };
    let conn = this.conns.get(id);
    if (!conn) {
      // Sterownik jeszcze nie utrzymuje połączenia (np. urządzenie dodane przed chwilą) — utwórz je.
      this.ensure(dev);
      conn = this.conns.get(id);
      if (!conn) return { success: false, message: 'Nie udało się przygotować połączenia z urządzeniem Tuya.' };
    }
    if (conn.connected && dev.ip_address) return { success: true, message: `Urządzenie jest już połączone pod adresem ${dev.ip_address}.` };
    try {
      const api = conn.api as unknown as { device: { ip?: string } };
      const oldIp = dev.ip_address;
      api.device.ip = undefined;
      await conn.api.find({ timeout: 20 });
      const ip = api.device.ip;
      if (!ip) {
        return { success: false, message: 'Nie znaleziono urządzenia w sieci — brak rozgłoszeń UDP. Sprawdź, czy jest zasilane i w tej samej sieci; w razie potrzeby wpisz adres IP ręcznie.' };
      }
      if (ip !== oldIp) {
        this.registry.upsert(id, { ip_address: ip }, { silent: true });
        if (oldIp) this.onMoved?.(this.registry.get(id) ?? dev, oldIp, ip);
      }
      conn.fails = 0;
      if (!conn.connected) await conn.api.connect();
      return { success: true, message: ip !== oldIp ? `Znaleziono urządzenie pod nowym adresem ${ip}.` : `Urządzenie odpowiada pod adresem ${ip}.` };
    } catch (err) {
      conn.fails++;
      return { success: false, message: `Nie udało się połączyć po odnalezieniu: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  private ensure(dev: Device): void {
    if (dev.is_deleted || this.conns.has(dev.ieee_address)) return;
    if (!dev.tuya_dev_id || !dev.local_key) {
      this.registry.upsert(dev.ieee_address, { last_error: 'Brak Device ID lub Local Key — zaimportuj urządzenie kodem QR albo uzupełnij ręcznie.' }, { silent: true });
      return;
    }
    const api = new TuyAPI({
      id: dev.tuya_dev_id,
      key: dev.local_key,
      ip: dev.ip_address || undefined,
      version: dev.tuya_protocol_version || '3.3',
      issueRefreshOnConnect: true,
    });
    const conn: Conn = { api, connected: false, backoff: MIN_BACKOFF_MS, timer: null, fails: 0, signature: signatureOf(dev) };
    this.conns.set(dev.ieee_address, conn);
    const id = dev.ieee_address;

    const onData = (data: { dps?: Record<string, unknown> }) => {
      const current = this.registry.get(id);
      if (data?.dps) this.registry.applyState(id, normalizeTuyaDps(data.dps, current ? effectiveDpMap(current) : null));
      if (current && data) this.onMessage?.(current, data.dps ?? data);
    };
    api.on('data', onData);
    api.on('dp-refresh', onData);
    api.on('connected', () => {
      conn.connected = true;
      conn.backoff = MIN_BACKOFF_MS;
      conn.fails = 0;
      this.registry.setAvailability(id, true);
      void this.rememberMac(id);
    });
    api.on('disconnected', () => {
      conn.connected = false;
      this.registry.setAvailability(id, false);
      this.scheduleReconnect(id);
    });
    api.on('error', (err: Error) => {
      this.registry.upsert(id, { last_error: `Tuya: ${err.message}` }, { silent: true });
    });

    void this.connect(id);
  }

  private async connect(id: string): Promise<void> {
    const conn = this.conns.get(id);
    if (!conn) return;
    try {
      const dev = this.registry.get(id);
      const oldIp = dev?.ip_address;
      // Bez IP albo po kilku nieudanych próbach: szukamy adresu nasłuchem rozgłoszeń UDP urządzenia
      // (pasywnie, bez skanowania sieci). Dopasowanie po Device ID, więc łapiemy urządzenie także
      // pod nowym adresem z DHCP. find() wraca od razu, gdy IP jest już znane — dlatego je czyścimy.
      if (!oldIp || conn.fails >= FAILS_BEFORE_REDISCOVER) {
        const api = conn.api as unknown as { device: { ip?: string } };
        api.device.ip = undefined;
        await conn.api.find({ timeout: 20 });
        const ip = api.device.ip;
        if (ip && ip !== oldIp) {
          this.registry.upsert(id, { ip_address: ip }, { silent: true });
          if (oldIp) this.onMoved?.(this.registry.get(id) ?? dev!, oldIp, ip);
        }
      }
      await conn.api.connect();
    } catch (err) {
      conn.fails++;
      const msg = err instanceof Error ? err.message : String(err);
      this.registry.upsert(id, { last_error: `Brak połączenia z urządzeniem Tuya: ${msg}`, connection_status: 'offline' });
      this.scheduleReconnect(id);
      // Po próbie ponownego odnalezienia (rediscover) i dalszym braku łączności: podejrzenie
      // zmienionego Local Key (np. po przeparowaniu) — poproś o odświeżenie kluczy z chmury.
      if (conn.fails >= FAILS_BEFORE_REDISCOVER) {
        try {
          this.onConnectTrouble?.();
        } catch {
          /* nieistotne dla połączenia */
        }
      }
    }
  }

  /** Zapamiętuje MAC urządzenia z tablicy ARP (adres był właśnie odpytany przy łączeniu). */
  private async rememberMac(id: string): Promise<void> {
    try {
      const dev = this.registry.get(id);
      const mac = await macForIp(dev?.ip_address);
      if (mac && mac !== dev?.mac) this.registry.upsert(id, { mac }, { silent: true });
    } catch {
      // brak tablicy ARP (np. inny system) — MAC jest pomocniczy, pomijamy
    }
  }

  private scheduleReconnect(id: string): void {
    const conn = this.conns.get(id);
    if (!conn || conn.timer || !this.running) return;
    conn.timer = setTimeout(() => {
      conn.timer = null;
      void this.connect(id);
    }, conn.backoff);
    conn.backoff = Math.min(conn.backoff * 2, MAX_BACKOFF_MS);
  }

  private drop(id: string): void {
    const conn = this.conns.get(id);
    if (!conn) return;
    if (conn.timer) clearTimeout(conn.timer);
    conn.api.removeAllListeners();
    try {
      conn.api.disconnect();
    } catch {
      // ignorujemy
    }
    this.conns.delete(id);
  }

  async sendCommand(dev: Device, command: Record<string, unknown>): Promise<CommandResult> {
    const conn = this.conns.get(dev.ieee_address);
    if (!conn?.connected) return { success: false, message: 'Brak połączenia z urządzeniem Tuya (sprawdź IP, Local Key i wersję protokołu).' };
    const dps = commandToDps(command, effectiveDpMap(dev), dev.raw_state);
    if (Object.keys(dps).length === 0) {
      return { success: false, message: 'Nie znam numeru DP dla tego polecenia — uzupełnij mapę DP urządzenia.' };
    }
    try {
      await conn.api.set({ multiple: true, data: dps as Record<string, string | number | boolean> });
      return { success: true, message: `Wysłano DP: ${JSON.stringify(dps)}` };
    } catch (err) {
      return { success: false, message: `Błąd wysyłania do Tuya: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  async refresh(dev: Device): Promise<CommandResult> {
    const conn = this.conns.get(dev.ieee_address);
    if (!conn?.connected) return { success: false, message: 'Brak połączenia z urządzeniem Tuya.' };
    try {
      const res = await conn.api.get({ schema: true });
      if (res && typeof res === 'object' && 'dps' in res) {
        this.registry.applyState(dev.ieee_address, normalizeTuyaDps((res as { dps: Record<string, unknown> }).dps, effectiveDpMap(dev)));
      }
      return { success: true, message: 'Odczytano stan urządzenia.' };
    } catch (err) {
      return { success: false, message: `Błąd odczytu Tuya: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  isConnected(id: string): boolean {
    return Boolean(this.conns.get(id)?.connected);
  }
}

function signatureOf(dev: Device): string {
  return [dev.tuya_dev_id, dev.local_key, dev.ip_address, dev.tuya_protocol_version].join('|');
}
