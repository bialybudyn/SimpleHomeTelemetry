import { connect as netConnect } from 'node:net';
import type { Db } from '../db';
import type { DeviceRegistry } from '../registry';
import type { Device } from '../../app/models/telemetry.models';
import { DEFAULT_ANNOUNCE, type AnnounceInfo, type AnnounceSettings, type AnnounceTarget } from '../../app/models/announce.models';
import { CAST_PORT, CastSession, type CastConnect } from './cast';
import type { MediaServer } from './media-server';
import { MAX_TEXT, type Tts } from './tts';
import { inAlarmHours } from '../cctv/person-alarm';
import { wakeTv } from '../drivers/tv/tv';

export const ANNOUNCE_KEY = 'announce';
/** Ten sam alarm nie jest powtarzany na telewizorze częściej niż co tyle. */
const ALARM_REPEAT_MS = 2 * 60_000;

export class AnnounceError extends Error {}

export interface AnnouncerOptions {
  castConnect?: CastConnect;
  /** Sprawdzenie, czy port Chromecasta odpowiada (podmienialne w testach). */
  probe?: (ip: string) => Promise<boolean>;
  wake?: (mac: string, ip?: string | null) => Promise<void>;
  now?: () => Date;
  /** Ile czekać na Chromecasta po Wake-on-LAN. */
  wakeWaitMs?: number;
}

export function probeCast(ip: string, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const s = netConnect({ host: ip, port: CAST_PORT });
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

export function sanitizeAnnounce(input: unknown, cur: AnnounceSettings, voices: string[]): AnnounceSettings {
  const b = (input ?? {}) as Record<string, unknown>;
  const out: AnnounceSettings = { ...cur };
  if (Array.isArray(b['targets'])) out.targets = b['targets'].map(String).filter((x) => x.length < 80).slice(0, 10);
  if (b['voice'] !== undefined) {
    const v = String(b['voice']);
    if (v && !voices.includes(v)) throw new AnnounceError('Nieznany głos.');
    out.voice = v;
  }
  if (b['volume'] !== undefined) {
    if (b['volume'] === null || b['volume'] === '') out.volume = null;
    else {
      const n = Math.round(Number(b['volume']));
      if (!Number.isFinite(n) || n < 5 || n > 100) throw new AnnounceError('Głośność komunikatu: od 5 do 100%.');
      out.volume = n;
    }
  }
  if (typeof b['alarms'] === 'boolean') out.alarms = b['alarms'];
  if (typeof b['wake'] === 'boolean') out.wake = b['wake'];
  for (const k of ['quiet_from', 'quiet_to'] as const) {
    if (b[k] === undefined) continue;
    const t = String(b[k] ?? '').trim();
    if (t && !/^([01]?\d|2[0-3]):[0-5]\d$/.test(t)) throw new AnnounceError('Cisza nocna w formacie GG:MM.');
    out[k] = t ? t.padStart(5, '0') : '';
  }
  if (Boolean(out.quiet_from) !== Boolean(out.quiet_to)) throw new AnnounceError('Podaj obie godziny ciszy nocnej albo żadnej.');
  return out;
}

/**
 * Komunikaty głosowe na telewizorach z Chromecastem: tekst → mowa (Piper) → plik na chwilę
 * na serwerze → telewizor odtwarza go z napisem na ekranie. Komunikaty na jeden telewizor idą
 * po kolei (nie przerywają się nawzajem).
 */
export class Announcer {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly castCache = new Map<string, { ok: boolean; at: number }>();
  private readonly lastAlarm = new Map<string, number>();
  private lastError: string | null = null;
  private readonly probe: (ip: string) => Promise<boolean>;
  private readonly wake: (mac: string, ip?: string | null) => Promise<void>;
  private readonly now: () => Date;

  constructor(
    private readonly db: Db,
    private readonly registry: Pick<DeviceRegistry, 'byDriver' | 'get'> & Partial<Pick<DeviceRegistry, 'driverFor'>>,
    private readonly tts: Pick<Tts, 'synth' | 'voices' | 'available'>,
    private readonly media: Pick<MediaServer, 'publish' | 'port'>,
    private readonly opts: AnnouncerOptions = {},
  ) {
    this.probe = opts.probe ?? ((ip) => probeCast(ip));
    this.wake = opts.wake ?? wakeTv;
    this.now = opts.now ?? (() => new Date());
  }

  settings(): AnnounceSettings {
    return { ...DEFAULT_ANNOUNCE, ...this.db.getSetting<Partial<AnnounceSettings>>(ANNOUNCE_KEY, {}) };
  }

  setSettings(input: unknown): AnnounceSettings {
    const s = sanitizeAnnounce(input, this.settings(), this.tts.voices());
    this.db.setSetting(ANNOUNCE_KEY, s);
    return s;
  }

  private tvs(): Device[] {
    return this.registry.byDriver('tv').filter((d) => !d.is_deleted);
  }

  private async castOk(ip: string | null | undefined): Promise<boolean> {
    if (!ip) return false;
    const c = this.castCache.get(ip);
    if (c && Date.now() - c.at < 60_000) return c.ok;
    const ok = await this.probe(ip);
    this.castCache.set(ip, { ok, at: Date.now() });
    return ok;
  }

  async info(): Promise<AnnounceInfo> {
    const targets: AnnounceTarget[] = await Promise.all(
      this.tvs().map(async (d) => ({
        id: d.ieee_address,
        name: d.friendly_name,
        ip: d.ip_address ?? null,
        cast: await this.castOk(d.ip_address),
        on: d.state === 'ON',
      })),
    );
    return { settings: this.settings(), voices: this.tts.voices(), ready: this.tts.available(), targets, lastError: this.lastError };
  }

  /** MP3 z komunikatem (podsłuch w przeglądarce przed wysłaniem na telewizor). */
  preview(text: string, voice?: string): Promise<Buffer> {
    return this.tts.synth(text, voice || this.settings().voice);
  }

  /**
   * Mówi tekst na telewizorach (domyślnie z ustawień). Zwraca, gdy komunikat został przyjęty do kolejki
   * (`wait` = gdy wszystkie telewizory skończyły).
   */
  async say(text: string, opts: { targets?: string[]; title?: string; wait?: boolean } = {}): Promise<{ targets: string[] }> {
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!clean) throw new AnnounceError('Wpisz treść komunikatu.');
    if (clean.length > MAX_TEXT) throw new AnnounceError(`Komunikat może mieć najwyżej ${MAX_TEXT} znaków.`);
    const s = this.settings();
    const ids = (opts.targets?.length ? opts.targets : s.targets).filter((id) => this.tvs().some((d) => d.ieee_address === id));
    if (!ids.length) throw new AnnounceError('Wybierz telewizor do komunikatów (Komunikaty głosowe → telewizory).');
    const audio = await this.tts.synth(clean, s.voice);
    const jobs = ids.map((id) => this.enqueue(id, () => this.playOn(id, audio, clean, opts.title ?? 'Komunikat', s)));
    if (opts.wait) await Promise.all(jobs);
    else for (const j of jobs) j.catch(() => undefined);
    return { targets: ids };
  }

  /** Ostrzeżenie (np. IMGW) → komunikat na wybranych TV; w ciszy nocnej tylko pilne. */
  sayAlert(text: string, title: string, urgent = false): void {
    const s = this.settings();
    if (!s.targets.length) return;
    if (!urgent && s.quiet_from && s.quiet_to && inAlarmHours(s.quiet_from, s.quiet_to, this.now())) return;
    void this.say(text.slice(0, MAX_TEXT), { title }).catch((err) => {
      this.lastError = err instanceof Error ? err.message : String(err);
      console.warn(`[ANNOUNCE] Ostrzeżenie na telewizorze nieudane: ${this.lastError}`);
    });
  }

  /** Alarm panelu → komunikat (gdy włączone, poza ciszą nocną, bez powtórek co chwilę). */
  onAlarm(dev: Pick<Device, 'ieee_address' | 'friendly_name'>, message: string): void {
    const s = this.settings();
    if (!s.alarms || !s.targets.length) return;
    if (s.quiet_from && s.quiet_to && inAlarmHours(s.quiet_from, s.quiet_to, this.now())) return;
    const key = `${dev.ieee_address}:${message}`;
    const t = this.now().getTime();
    if (t - (this.lastAlarm.get(key) ?? 0) < ALARM_REPEAT_MS) return;
    this.lastAlarm.set(key, t);
    const msg = message.trim().replace(/\.$/, '');
    void this.say(`Uwaga, alarm. ${dev.friendly_name}: ${msg}.`, { title: `Alarm: ${dev.friendly_name}` }).catch((err) => {
      this.lastError = err instanceof Error ? err.message : String(err);
      console.warn(`[ANNOUNCE] Alarm na telewizorze nieudany: ${this.lastError}`);
    });
  }

  private enqueue(id: string, job: () => Promise<void>): Promise<void> {
    const prev = this.queues.get(id) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(job);
    const tail = run.catch(() => undefined);
    this.queues.set(id, tail);
    void tail.then(() => {
      if (this.queues.get(id) === tail) this.queues.delete(id);
    });
    return run;
  }

  private async playOn(id: string, audio: Buffer, text: string, title: string, s: AnnounceSettings): Promise<void> {
    const dev = this.registry.get(id);
    try {
      if (!dev?.ip_address) throw new AnnounceError('Telewizor nie ma adresu IP.');
      let ok = await this.probe(dev.ip_address);
      let wokeByWol = false;
      if (!ok && s.wake && dev.mac_address) {
        wokeByWol = true;
        await this.wake(dev.mac_address, dev.ip_address);
        const until = Date.now() + (this.opts.wakeWaitMs ?? 25_000);
        while (!ok && Date.now() < until) {
          await new Promise((r) => setTimeout(r, 1500));
          ok = await this.probe(dev.ip_address);
        }
      }
      if (!ok) throw new AnnounceError(`${dev.friendly_name}: Chromecast nie odpowiada (telewizor wyłączony z prądu albo bez „Chromecast built-in”).`);
      this.castCache.set(dev.ip_address, { ok: true, at: Date.now() });
      const session = new CastSession(dev.ip_address, this.opts.castConnect);
      await session.open();
      try {
        const local = session.localAddress?.replace(/^::ffff:/, '');
        if (!local) throw new AnnounceError('Nie znam adresu serwera w sieci telewizora.');
        const path = await this.media.publish(audio, 'audio/mpeg', 'mp3');
        const r = await session.play({
          url: `http://${local.includes(':') ? `[${local}]` : local}:${this.media.port}${path}`,
          contentType: 'audio/mpeg',
          title,
          subtitle: text,
          volume: s.volume === null ? undefined : s.volume / 100,
          maxMs: 15_000 + text.length * 150,
        });
        // Telewizor był wyłączony: po komunikacie wraca do czuwania
        if (r.wasStandby || wokeByWol) {
          const driver = this.registry.driverFor?.(dev);
          await driver?.sendCommand(dev, { state: 'OFF' }).catch(() => undefined);
        }
      } finally {
        session.close();
      }
      this.lastError = null;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }
}
