/**
 * Automatyczne odświeżanie Local Key urządzeń Tuya z chmury.
 *
 * Po imporcie kodem QR zapisujemy logowanie do chmury Tuya (access_token + refresh_token — SEKRET,
 * trzymany w ustawieniach panelu, nigdy nie wysyłany do przeglądarki). Dzięki temu panel sam pobiera
 * aktualne klucze lokalne — bez ponownego skanu QR — gdy:
 *   - urządzenie zostało przeparowane (zmienił się Local Key) i uporczywie nie łączy,
 *   - cyklicznie (co kilka godzin), żeby klucze pozostały świeże,
 *   - na żądanie (przycisk w panelu).
 *
 * Token odnawiany jest przez refreshTuyaToken(), gdy jest blisko wygaśnięcia albo gdy pobranie
 * urządzeń zwróci błąd autoryzacji. Gdy i refresh_token wygaśnie — oznaczamy „zaloguj ponownie QR".
 */
import type { Db } from './db';
import type { DeviceRegistry } from './registry';
import type { Device } from '../app/models/telemetry.models';
import { tuyaId, type TuyaDriver } from './drivers/tuya';
import { fetchTuyaDevices, refreshTuyaToken, tuyaCategory, type TuyaAuth } from './drivers/tuya-cloud';
import { hasDpMap } from './drivers/tuya-protocol';

const AUTH_KEY = 'tuya.cloud';
const META_KEY = 'tuya.cloud.meta';
/** Cykliczne odświeżanie co 6 h. */
const PERIOD_MS = 6 * 60 * 60_000;
/** Pierwsze odświeżanie wkrótce po starcie (niech sieć zdąży wstać). */
const START_DELAY_MS = 90_000;
/** Minimalny odstęp między odświeżeniami wyzwalanymi błędem urządzenia (debounce). */
const MIN_GAP_MS = 10 * 60_000;

export interface TuyaCloudStatus {
  connected: boolean;
  username?: string;
  lastSyncAt?: number;
  lastResult?: string;
  needsLogin?: boolean;
}

export interface RefreshResult {
  ok: boolean;
  updated: number;
  added: number;
  message: string;
}

interface Meta {
  lastSyncAt?: number;
  lastResult?: string;
  needsLogin?: boolean;
}

export class TuyaCloudSync {
  private timer: ReturnType<typeof setInterval> | null = null;
  private startTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private busy = false;
  private lastRunAt = 0;

  constructor(
    private readonly db: Db,
    private readonly registry: DeviceRegistry,
    private readonly tuya: TuyaDriver,
    /** Powiadomienie dla użytkownika po udanym automatycznym odświeżeniu (opcjonalne). */
    private readonly notify?: (title: string, body: string) => void,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.startTimer = setTimeout(() => {
      if (this.hasAuth()) void this.refreshKeys({ reason: 'start' });
    }, START_DELAY_MS);
    this.timer = setInterval(() => {
      if (this.hasAuth()) void this.refreshKeys({ reason: 'harmonogram' });
    }, PERIOD_MS);
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
    }
  }

  hasAuth(): boolean {
    return !!this.getAuth()?.refresh_token;
  }

  private getAuth(): TuyaAuth | null {
    return this.db.getSetting<TuyaAuth | null>(AUTH_KEY, null);
  }
  private getMeta(): Meta {
    return this.db.getSetting<Meta>(META_KEY, {});
  }
  private setMeta(patch: Partial<Meta>): void {
    this.db.setSetting(META_KEY, { ...this.getMeta(), ...patch });
  }

  /** Zapisz logowanie z importu QR, aby później odświeżać klucze bez ponownego skanu. */
  saveAuth(raw: Record<string, unknown> | null | undefined): void {
    if (!raw) return;
    const expSec = Number(raw['expire_time'] ?? raw['expireTime'] ?? 0);
    const serverT = Number(raw['t']) || Date.now();
    const auth: TuyaAuth = {
      endpoint: raw['endpoint'] ? String(raw['endpoint']) : undefined,
      access_token: String(raw['access_token'] ?? ''),
      refresh_token: String(raw['refresh_token'] ?? ''),
      uid: raw['uid'] != null ? String(raw['uid']) : undefined,
      username: raw['username'] != null ? String(raw['username']) : undefined,
      expire_at: expSec ? serverT + expSec * 1000 : undefined,
    };
    if (!auth.refresh_token) return;
    this.db.setSetting(AUTH_KEY, auth);
    this.setMeta({ needsLogin: false, lastResult: 'Zapisano logowanie do chmury Tuya — klucze będą odświeżane automatycznie.' });
  }

  status(): TuyaCloudStatus {
    const a = this.getAuth();
    const m = this.getMeta();
    return {
      connected: !!a?.refresh_token && !m.needsLogin,
      username: a?.username,
      lastSyncAt: m.lastSyncAt,
      lastResult: m.lastResult,
      needsLogin: !!m.needsLogin,
    };
  }

  /** Wyzwalane przez sterownik Tuya, gdy urządzenie uporczywie nie łączy (z debounce). */
  onDeviceTrouble(): void {
    if (!this.hasAuth() || this.busy) return;
    if (Date.now() - this.lastRunAt < MIN_GAP_MS) return;
    void this.refreshKeys({ reason: 'błąd urządzenia' });
  }

  /** Pobierz aktualne Local Key z chmury i zaktualizuj urządzenia w panelu. */
  async refreshKeys(opts: { reason?: string } = {}): Promise<RefreshResult> {
    if (this.busy) return { ok: false, updated: 0, added: 0, message: 'Odświeżanie kluczy Tuya już trwa.' };
    let auth = this.getAuth();
    if (!auth?.refresh_token) {
      return { ok: false, updated: 0, added: 0, message: 'Brak zapisanego logowania do chmury Tuya — zaimportuj urządzenia kodem QR.' };
    }
    this.busy = true;
    this.lastRunAt = Date.now();
    try {
      // 1) proaktywne odświeżenie tokenu, gdy znamy czas wygaśnięcia i jest blisko
      if (needsTokenRefresh(auth)) {
        const refreshed = await refreshTuyaToken(auth);
        if (refreshed) {
          auth = refreshed;
          this.db.setSetting(AUTH_KEY, auth);
        }
      }

      // 2) pobranie urządzeń; przy błędzie (być może token wygasł) — odśwież token i spróbuj raz jeszcze
      let { devices, error } = await fetchTuyaDevices(auth);
      if (error && devices.length === 0) {
        const refreshed = await refreshTuyaToken(auth);
        if (!refreshed) {
          const message = 'Sesja chmury Tuya wygasła — zaloguj się ponownie kodem QR, aby wznowić automatyczne odświeżanie kluczy.';
          this.setMeta({ needsLogin: true, lastResult: message });
          return { ok: false, updated: 0, added: 0, message };
        }
        auth = refreshed;
        this.db.setSetting(AUTH_KEY, auth);
        ({ devices, error } = await fetchTuyaDevices(auth));
      }

      // 3) upsert kluczy — bez wskrzeszania urządzeń usuniętych w panelu
      let updated = 0;
      let added = 0;
      for (const d of devices) {
        if (!d.local_key) continue;
        const id = tuyaId(d.id);
        const existing = this.registry.get(id);
        if (existing?.is_deleted) continue;
        if (existing) {
          if (existing.local_key === d.local_key && !existing.last_error) continue; // nic się nie zmieniło
          // uwaga: registry.upsert mutuje obiekt existing, więc zmianę klucza sprawdzamy PRZED zapisem
          const keyChanged = existing.local_key !== d.local_key;
          const patch: Partial<Device> = { local_key: d.local_key, last_error: null };
          if (hasDpMap(d.dp_map)) patch.tuya_dp_map = d.dp_map;
          const dev = this.registry.upsert(id, patch);
          this.tuya.sync(dev);
          if (keyChanged) updated++;
        } else {
          const dev = this.registry.upsert(id, {
            driver: 'tuya',
            protocol: 'wifi',
            friendly_name: d.name,
            model: d.product_name || 'Tuya Wi-Fi',
            vendor: 'Tuya',
            category: tuyaCategory(d.category),
            tuya_dev_id: d.id,
            tuya_product_name: d.product_name,
            local_key: d.local_key,
            tuya_dp_map: hasDpMap(d.dp_map) ? d.dp_map : null,
            tuya_protocol_version: '3.3',
            is_deleted: false,
            last_error: null,
          });
          this.tuya.sync(dev);
          added++;
        }
      }

      const base = `Chmura Tuya: zaktualizowano kluczy ${updated}, dodano urządzeń ${added}.`;
      const message = error ? `${base} Część danych nie dotarła: ${error}.` : base;
      this.setMeta({ lastSyncAt: Date.now(), lastResult: message, needsLogin: false });
      // O automatycznym odzyskaniu po błędzie urządzenia warto dać znać użytkownikowi.
      if ((updated || added) && opts.reason === 'błąd urządzenia') {
        this.notify?.('Odświeżono klucze Tuya', `Panel sam pobrał aktualne klucze z chmury. ${base}`);
      }
      return { ok: true, updated, added, message };
    } catch (err) {
      const message = `Błąd odświeżania kluczy Tuya: ${err instanceof Error ? err.message : String(err)}`;
      this.setMeta({ lastResult: message });
      return { ok: false, updated: 0, added: 0, message };
    } finally {
      this.busy = false;
    }
  }
}

function needsTokenRefresh(auth: TuyaAuth): boolean {
  if (!auth.expire_at) return false; // nieznane — odświeżymy leniwie przy błędzie pobierania
  return Date.now() >= auth.expire_at - 60_000;
}
