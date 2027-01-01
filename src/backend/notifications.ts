import nodemailer from 'nodemailer';
import type { Db } from './db';
import type { EventBus } from './events';
import type { PushService } from './push';
import type { Device, SystemNotification } from '../app/models/telemetry.models';

export interface NotificationConfig {
  email_enabled: boolean;
  smtp_host: string;
  smtp_port: number;
  smtp_user: string;
  smtp_pass: string;
  email_from: string;
  email_to: string;
  telegram_enabled: boolean;
  telegram_token: string;
  telegram_chat_id: string;
  /** Zdjęcia z kamer przy ruchu / otwarciu czujnika (te z okienek na Pulpicie) od razu na Telegram. */
  telegram_sensor_photos: boolean;
  /** Najwyżej jedno zdjęcie z tego samego czujnika na tyle sekund (bez zalewania przy ciągłym ruchu). */
  telegram_sensor_cooldown_sec: number;
  push_enabled: boolean;
  /** Powiadomienia przez ntfy (self-hosted lub ntfy.sh) — kanał push dla aplikacji na telefonie. */
  ntfy_enabled: boolean;
  /** Adres serwera ntfy, np. https://ntfy.mojdom.pl (bez tematu na końcu). */
  ntfy_url: string;
  /** Temat ntfy, na który publikujemy (subskrybowany w aplikacji). */
  ntfy_topic: string;
  /** Token dostępu ntfy (dla tematów chronionych); pusty = temat publiczny. */
  ntfy_token: string;
  /** Adres panelu (lokalny lub ZeroTier) wstawiany w przyciski akcji powiadomienia; pusty = bez przycisków. */
  ntfy_panel_url: string;
  /** Token API panelu (Bearer) dla akcji sterujących w powiadomieniu (np. „Wycisz alarm"); pusty = tylko „Otwórz panel". */
  ntfy_action_token: string;
  /** Główne wyłączniki per rodzaj powiadomienia (ekran „Które powiadomienia wysyłać"); brak klucza = włączone. Wyłączenie wstrzymuje WSZYSTKIE kanały zewnętrzne dla danego rodzaju (wpis w panelu zostaje). */
  categories: Record<string, boolean>;
  /** Per rodzaj powiadomienia: na które kanały ma iść. Brak klucza kanału = włączony. „app" = ntfy + web-push (apka). Działa W RAMACH `categories` — gdy kategoria wyłączona, nic nie idzie. */
  channels: Record<string, { telegram?: boolean; app?: boolean; email?: boolean }>;
}

const DEFAULT_CONFIG: NotificationConfig = {
  email_enabled: false,
  smtp_host: '',
  smtp_port: 587,
  smtp_user: '',
  smtp_pass: '',
  email_from: '',
  email_to: '',
  telegram_enabled: false,
  telegram_token: '',
  telegram_chat_id: '',
  telegram_sensor_photos: false,
  telegram_sensor_cooldown_sec: 60,
  push_enabled: false,
  ntfy_enabled: false,
  ntfy_url: '',
  ntfy_topic: '',
  ntfy_token: '',
  ntfy_panel_url: '',
  ntfy_action_token: '',
  categories: {},
  channels: {},
};

/** Kategorie powiadomień dla głównych wyłączników (ekran „Które powiadomienia wysyłać"). */
export type NotifyCategory = 'alarm' | 'camera' | 'battery' | 'uptime' | 'system' | 'inverter' | 'heating' | 'weather' | 'arm' | 'automation' | 'voice' | 'calendar' | 'vacuum';
export const NOTIFY_CATEGORIES: NotifyCategory[] = ['alarm', 'camera', 'battery', 'uptime', 'system', 'inverter', 'heating', 'weather', 'arm', 'automation', 'voice', 'calendar', 'vacuum'];

/** Typ powiadomienia (np. z notifier.system) → kategoria wyłącznika. */
export function categoryOf(type: string): NotifyCategory {
  if (type === 'alarm') return 'alarm';
  if (type === 'arm') return 'arm';
  if (type === 'automation') return 'automation';
  if (type === 'heating') return 'heating';
  if (type === 'uptime') return 'uptime';
  if (type === 'voice_reminder') return 'voice';
  if (type === 'calendar') return 'calendar';
  if (type.startsWith('vacuum')) return 'vacuum';
  if (type === 'storm' || type === 'weather_warning') return 'weather';
  if (type.startsWith('inverter')) return 'inverter';
  if (type.startsWith('bridge') || type.startsWith('devices')) return 'system';
  return 'system';
}

/** Opcje wysyłki zewnętrznej: marker pełnego ekranu w apce + kategoria dla głównego wyłącznika. */
type ExternalOpts = { alarm?: boolean; category?: NotifyCategory };

const SECRET_FIELDS: (keyof NotificationConfig)[] = ['smtp_pass', 'telegram_token', 'ntfy_token', 'ntfy_action_token'];
export const SECRET_MASK = '********';

/** Klucz PIN-u alarmu w ustawieniach (odbicie stałej z alarm.ts) — wyciszenie z PIN-em robi się w panelu, nie z powiadomienia. */
const ALARM_PIN_KEY = 'alarm.pin';

/** Przycisk akcji w powiadomieniu ntfy: „view" otwiera adres, „http" woła API panelu. */
export interface NtfyAction {
  action: 'view' | 'http';
  label: string;
  url: string;
  clear?: boolean;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

/**
 * Przyciski akcji dołączane do powiadomienia ntfy. „Otwórz panel" (view) zawsze, gdy podano adres panelu;
 * „Wycisz alarm" (http z tokenem Bearer) tylko dla alarmu i tylko bez ustawionego PIN-u — z PIN-em
 * wyciszenie i tak zwróciłoby 403, a PIN-u nie wysyłamy w powiadomieniu.
 */
export function buildNtfyActions(
  cfg: Pick<NotificationConfig, 'ntfy_panel_url' | 'ntfy_action_token'>,
  opts: { alarm: boolean; pinSet: boolean },
): NtfyAction[] {
  const panel = (cfg.ntfy_panel_url ?? '').trim().replace(/\/+$/, '');
  if (!panel || !/^https?:\/\//i.test(panel)) return [];
  const actions: NtfyAction[] = [{ action: 'view', label: 'Otwórz panel', url: opts.alarm ? `${panel}/?tab=cctv` : `${panel}/`, clear: false }];
  const token = (cfg.ntfy_action_token ?? '').trim();
  if (opts.alarm && token && !opts.pinSet) {
    actions.push({ action: 'http', label: 'Wycisz alarm', method: 'POST', url: `${panel}/api/alarm/silence`, headers: { Authorization: `Bearer ${token}` }, body: '{}', clear: true });
  }
  return actions;
}

/** Minimalny odstęp między powtórzeniami tego samego alarmu (powiadomienie w panelu i e-mail/Telegram). */
const ALARM_COOLDOWN_MS = 10 * 60_000;
const BATTERY_COOLDOWN_MS = 12 * 3600_000;

export interface TelegramChat {
  id: string;
  type: string;
  name: string;
}

/** Typowe błędy konfiguracji wychwycone przed wysłaniem (z polską podpowiedzią). */
export function telegramPrecheck(cfg: Pick<NotificationConfig, 'telegram_token' | 'telegram_chat_id'>): void {
  const chat = (cfg.telegram_chat_id ?? '').trim();
  if (!cfg.telegram_token || !chat) throw new Error('Brak tokenu bota lub Chat ID.');
  if (chat === cfg.telegram_token.split(':')[0]) {
    throw new Error('Chat ID to identyfikator samego bota (początek tokenu). Wpisz ID swojego czatu: napisz /start do bota i kliknij „Znajdź mój Chat ID”.');
  }
}

/** Odpowiedź błędu Telegrama → zrozumiały komunikat. */
export function telegramError(status: number, body: string): string {
  let desc = body;
  try {
    desc = (JSON.parse(body) as { description?: string }).description ?? body;
  } catch {
    /* zostaje surowa treść */
  }
  const hints: [RegExp, string][] = [
    [/can't send messages to the bot|bots can't send messages to bots/i, 'Chat ID wskazuje na bota, a nie na Twój czat'],
    [/bot was blocked by the user/i, 'Bot jest zablokowany w Telegramie — odblokuj go i napisz /start'],
    [/chat not found/i, 'Nie znaleziono czatu — napisz /start do bota i sprawdź Chat ID'],
    [/user is deactivated/i, 'Konto Telegram odbiorcy jest usunięte'],
    [/Unauthorized/i, 'Nieprawidłowy token bota'],
    [/Too Many Requests/i, 'Telegram ogranicza liczbę wiadomości — spróbuj za chwilę'],
  ];
  const hint = hints.find(([re]) => re.test(desc))?.[1];
  return `${hint ? `${hint}. ` : ''}Telegram HTTP ${status}: ${desc}`;
}

/** Sprawdzenie konfiguracji ntfy przed wysłaniem (z polską podpowiedzią). */
export function ntfyPrecheck(cfg: Pick<NotificationConfig, 'ntfy_url' | 'ntfy_topic'>): void {
  const url = (cfg.ntfy_url ?? '').trim();
  const topic = (cfg.ntfy_topic ?? '').trim();
  if (!url || !topic) throw new Error('Brak adresu serwera ntfy lub tematu.');
  if (!/^https?:\/\//i.test(url)) throw new Error('Adres ntfy musi zaczynać się od http:// lub https://.');
}

/** Priorytet ntfy (1–5) wg poziomu powiadomienia. */
function ntfyPriority(level: SystemNotification['level']): number {
  return level === 'critical' ? 5 : level === 'warning' ? 4 : 3;
}

/** Tag (emoji) ntfy wg poziomu powiadomienia. */
function ntfyTag(level: SystemNotification['level']): string {
  return level === 'critical' ? 'rotating_light' : level === 'warning' ? 'warning' : 'information_source';
}

/** Nagłówki HTTP muszą być ASCII — tytuł/treść ntfy z polskimi znakami kodujemy RFC 2047 (ntfy to dekoduje). */
export function rfc2047(s: string): string {
  return /^[\x20-\x7E]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

/** Zdjęcie dołączone do powiadomienia: adres w panelu (push) i obraz (Telegram / e-mail). */
export interface NotificationPhoto {
  url: string;
  jpeg: Buffer;
}

export class Notifier {
  private cooldowns = new Map<string, number>();

  constructor(
    private readonly db: Db,
    private readonly events: EventBus,
    private readonly push: PushService,
  ) {}

  getConfig(): NotificationConfig {
    return { ...DEFAULT_CONFIG, ...this.db.getSetting<Partial<NotificationConfig>>('notifications', {}) };
  }

  /** Konfiguracja do wyświetlenia w przeglądarce — bez haseł i tokenów. */
  getPublicConfig(): NotificationConfig {
    const cfg = this.getConfig();
    for (const f of SECRET_FIELDS) {
      if (cfg[f]) (cfg as unknown as Record<string, unknown>)[f] = SECRET_MASK;
    }
    return cfg;
  }

  updateConfig(patch: Partial<NotificationConfig>): NotificationConfig {
    const current = this.getConfig();
    const next: NotificationConfig = { ...current };
    for (const key of Object.keys(DEFAULT_CONFIG) as (keyof NotificationConfig)[]) {
      const v = patch[key];
      if (v === undefined) continue;
      // Zamaskowana wartość z formularza oznacza "bez zmian"
      if (SECRET_FIELDS.includes(key) && v === SECRET_MASK) continue;
      if (key === 'telegram_sensor_cooldown_sec') {
        const n = Math.round(Number(v));
        next.telegram_sensor_cooldown_sec = Number.isFinite(n) ? Math.min(3600, Math.max(0, n)) : 60;
        continue;
      }
      if (key === 'telegram_sensor_photos') {
        next.telegram_sensor_photos = v === true;
        continue;
      }
      if (key === 'categories') {
        const inc = v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
        const clean: Record<string, boolean> = { ...current.categories };
        for (const [k, on] of Object.entries(inc)) clean[k] = on !== false;
        next.categories = clean;
        continue;
      }
      if (key === 'channels') {
        const inc = v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
        const clean: Record<string, { telegram?: boolean; app?: boolean; email?: boolean }> = { ...current.channels };
        for (const [cat, chans] of Object.entries(inc)) {
          if (!chans || typeof chans !== 'object') continue;
          const c = chans as Record<string, unknown>;
          clean[cat] = { telegram: c['telegram'] !== false, app: c['app'] !== false, email: c['email'] !== false };
        }
        next.channels = clean;
        continue;
      }
      (next as unknown as Record<string, unknown>)[key] = key === 'smtp_port' ? Number(v) || 587 : v;
    }
    this.db.setSetting('notifications', next);
    return next;
  }

  list(limit = 200): SystemNotification[] {
    const rows = this.db.sql
      .prepare('SELECT * FROM notifications ORDER BY id DESC LIMIT ?')
      .all(limit) as Array<{ id: number; ts: number; device: string | null; type: string; level: string; message: string; data: string | null; acknowledged: number }>;
    return rows.map((r) => {
      const data = r.data ? (JSON.parse(r.data) as Record<string, unknown>) : {};
      return {
        id: r.id,
        device_ieee: r.device ?? '',
        device_name: String(data['device_name'] ?? r.device ?? ''),
        type: r.type,
        level: r.level as SystemNotification['level'],
        message: r.message,
        battery: typeof data['battery'] === 'number' ? data['battery'] : undefined,
        timestamp: new Date(r.ts).toISOString(),
        acknowledged: r.acknowledged === 1,
      };
    });
  }

  acknowledge(id: number): boolean {
    return this.db.sql.prepare('UPDATE notifications SET acknowledged = 1 WHERE id = ?').run(id).changes > 0;
  }

  clear(): void {
    this.db.sql.exec('DELETE FROM notifications');
  }

  /** Alarm urządzenia: wpis w panelu + zdarzenie na żywo + e-mail/Telegram (z ograniczeniem częstotliwości). */
  private readonly alarmListeners: ((dev: Device, type: string, message: string) => void)[] = [];

  /** Słuchacz alarmów (np. komunikat głosowy na telewizorze) — po ograniczeniu częstotliwości. */
  onAlarm(fn: (dev: Device, type: string, message: string) => void): void {
    this.alarmListeners.push(fn);
  }

  alarm(dev: Device, type: string, message: string): void {
    const key = `${dev.ieee_address}:${type}`;
    const now = Date.now();
    if (now - (this.cooldowns.get(key) ?? 0) < ALARM_COOLDOWN_MS) return;
    this.cooldowns.set(key, now);
    this.store(dev, type, 'critical', message);
    this.events.broadcast({
      type: 'device_alarm',
      device_ieee: dev.ieee_address,
      friendly_name: dev.friendly_name,
      alarm_type: type,
      message,
      timestamp: new Date(now).toISOString(),
    });
    void this.sendExternal(`${dev.friendly_name}: ${message}`, `Alarm: ${dev.friendly_name}`, 'critical', undefined, { alarm: true, category: 'alarm' });
    for (const fn of this.alarmListeners) {
      try {
        fn(dev, type, message);
      } catch (err) {
        console.warn('[ALARM] Słuchacz alarmu:', err);
      }
    }
  }

  battery(dev: Device, level: number): void {
    const key = `${dev.ieee_address}:battery`;
    const now = Date.now();
    if (now - (this.cooldowns.get(key) ?? 0) < BATTERY_COOLDOWN_MS) return;
    this.cooldowns.set(key, now);
    const message = `Niski poziom baterii (${level}%) w urządzeniu ${dev.friendly_name}.`;
    this.store(dev, 'battery_low', 'warning', message, { battery: level });
    this.events.broadcast({
      type: 'battery_alert',
      device_ieee: dev.ieee_address,
      friendly_name: dev.friendly_name,
      battery: level,
      message,
      timestamp: new Date(now).toISOString(),
    });
    void this.sendExternal(message, `Bateria: ${dev.friendly_name}`, 'warning', undefined, { category: 'battery' });
  }

  /**
   * Powiadomienie systemowe (np. urządzenia przestały odpowiadać, Zigbee2MQTT nie działa):
   * wpis w panelu + zdarzenie na żywo + e-mail/Telegram. O powtórzeniach decyduje wywołujący.
   */
  system(type: string, level: SystemNotification['level'], subject: string, message: string, photo?: NotificationPhoto, opts: ExternalOpts = {}): void {
    this.store(null, type, level, message, { device_name: subject, ...(photo ? { image: photo.url } : {}) });
    this.events.broadcast({ type: 'system_alert', alert_type: type, level, message, timestamp: new Date().toISOString() });
    void this.sendExternal(message, subject, level, photo, { ...opts, category: opts.category ?? categoryOf(type) });
  }

  private store(dev: Device | null, type: string, level: string, message: string, extra: Record<string, unknown> = {}): void {
    this.db.sql
      .prepare('INSERT INTO notifications (ts, device, type, level, message, data) VALUES (?, ?, ?, ?, ?, ?)')
      .run(Date.now(), dev?.ieee_address ?? null, type, level, message, JSON.stringify({ device_name: dev?.friendly_name, ...extra }));
    // Trzymamy ostatnie 1000 wpisów
    this.db.sql.exec('DELETE FROM notifications WHERE id NOT IN (SELECT id FROM notifications ORDER BY id DESC LIMIT 1000)');
  }

  async sendExternal(text: string, subject: string, level: SystemNotification['level'] = 'critical', photo?: NotificationPhoto, opts: ExternalOpts = {}): Promise<void> {
    const cfg = this.getConfig();
    // Główny wyłącznik rodzaju (ekran „Które powiadomienia wysyłać") — wstrzymuje wszystkie kanały zewnętrzne.
    if (opts.category && cfg.categories?.[opts.category] === false) return;
    // Per rodzaj: na które kanały ma iść („app" = ntfy + web-push). Brak wpisu kanału = włączony.
    const ch = opts.category ? cfg.channels?.[opts.category] : undefined;
    const emailOn = cfg.email_enabled && ch?.email !== false;
    const telegramOn = cfg.telegram_enabled && ch?.telegram !== false;
    const appOn = ch?.app !== false;
    // Push tylko dla poziomów krytyczny/ostrzeżenie (wybór użytkownika); e-mail/Telegram jak dotąd.
    const pushOn = cfg.push_enabled && appOn && (level === 'critical' || level === 'warning');
    const results = await Promise.allSettled([
      emailOn ? this.sendEmail(cfg, subject, text, photo?.jpeg) : Promise.resolve(),
      telegramOn ? (photo ? this.sendTelegramPhoto(cfg, text, photo.jpeg) : this.sendTelegram(cfg, text)) : Promise.resolve(),
      pushOn ? this.push.send({ title: subject, body: text, level, tag: subject, ...(photo ? { image: photo.url, url: '/' } : {}) }) : Promise.resolve(),
      cfg.ntfy_enabled && appOn ? (photo ? this.sendNtfyPhoto(cfg, subject, text, level, photo.jpeg, opts) : this.sendNtfy(cfg, text, subject, level, opts)) : Promise.resolve(),
    ]);
    // Nieudana wysyłka nie może przepaść bez śladu — trafia do dziennika usługi (journalctl -u simplehome)
    const channels = ['e-mail', 'Telegram', 'push', 'ntfy'];
    results.forEach((r, i) => {
      if (r.status === 'rejected') {
        const reason = r.reason instanceof Error ? r.reason.message : String(r.reason);
        console.warn(`[POWIADOMIENIA] Nie wysłano (${channels[i]}) "${subject}": ${reason}`);
      }
    });
  }

  /** Zdjęcie na Telegram (gdy włączony); błąd trafia do dziennika usługi. */
  async telegramPhoto(text: string, jpeg: Buffer): Promise<void> {
    const cfg = this.getConfig();
    if (!cfg.telegram_enabled) return;
    try {
      await this.sendTelegramPhoto(cfg, text, jpeg);
    } catch (err) {
      console.warn(`[POWIADOMIENIA] Nie wysłano zdjęcia (Telegram): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Publikacja powiadomienia na temat ntfy (JSON — poprawnie obsługuje polskie znaki). */
  async sendNtfy(cfg: NotificationConfig, text: string, subject: string, level: SystemNotification['level'] = 'critical', opts: { alarm?: boolean } = {}): Promise<void> {
    ntfyPrecheck(cfg);
    const base = cfg.ntfy_url.trim().replace(/\/+$/, '');
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (cfg.ntfy_token.trim()) headers['Authorization'] = `Bearer ${cfg.ntfy_token.trim()}`;
    const pinSet = !!this.db.getSetting<string | null>(ALARM_PIN_KEY, null);
    const actions = buildNtfyActions(cfg, { alarm: opts.alarm === true, pinSet });
    const res = await fetch(base, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        topic: cfg.ntfy_topic.trim(),
        title: subject,
        message: text,
        priority: ntfyPriority(level),
        // Marker 'alarm' TYLKO dla prawdziwego alarmu (uzbrojony dom) — apka odpala na niego pełny
        // ekran. Zwykłe krytyczne (piec, falownik) też mają priorytet 5, ale bez tego markera.
        tags: opts.alarm ? [ntfyTag(level), 'alarm'] : [ntfyTag(level)],
        ...(actions.length ? { actions } : {}),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`ntfy HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }

  /**
   * Publikacja zdjęcia z kamery jako załącznika ntfy: obraz w ciele żądania, metadane w nagłówkach
   * (Title/Message w RFC 2047 dla polskich znaków). Apka pobiera `attachment.url` i pokazuje miniaturę.
   */
  async sendNtfyPhoto(
    cfg: NotificationConfig,
    subject: string,
    text: string,
    level: SystemNotification['level'],
    jpeg: Buffer,
    opts: { alarm?: boolean } = {},
  ): Promise<void> {
    ntfyPrecheck(cfg);
    const base = cfg.ntfy_url.trim().replace(/\/+$/, '');
    const topic = cfg.ntfy_topic.trim();
    const tags = opts.alarm ? ['rotating_light', 'alarm', 'camera'] : ['camera'];
    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      Filename: 'kamera.jpg',
      Title: rfc2047(subject),
      Message: rfc2047(text),
      Priority: String(ntfyPriority(level)),
      Tags: tags.join(','),
    };
    if (cfg.ntfy_token.trim()) headers['Authorization'] = `Bearer ${cfg.ntfy_token.trim()}`;
    const res = await fetch(`${base}/${encodeURIComponent(topic)}`, {
      method: 'POST',
      headers,
      body: new Uint8Array(jpeg),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`ntfy HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }

  /**
   * Zdjęcie z kamery przy ruchu/otwarciu czujnika: push do aplikacji (ntfy z miniaturą) ORAZ Telegram —
   * oba kanały niezależnie (user wybrał „zawsze oba"). Błąd jednego kanału nie blokuje drugiego; trafia do dziennika.
   */
  async cameraPhoto(subject: string, text: string, jpeg: Buffer, level: SystemNotification['level'] = 'warning'): Promise<void> {
    const cfg = this.getConfig();
    if (cfg.categories?.['camera'] === false) return;
    const ch = cfg.channels?.['camera'];
    const jobs: Promise<void>[] = [];
    const channels: string[] = [];
    if (cfg.ntfy_enabled && ch?.app !== false) {
      jobs.push(this.sendNtfyPhoto(cfg, subject, text, level, jpeg));
      channels.push('ntfy');
    }
    if (cfg.telegram_enabled && ch?.telegram !== false) {
      jobs.push(this.sendTelegramPhoto(cfg, text, jpeg));
      channels.push('Telegram');
    }
    const results = await Promise.allSettled(jobs);
    results.forEach((r, i) => {
      if (r.status === 'rejected') {
        const reason = r.reason instanceof Error ? r.reason.message : String(r.reason);
        console.warn(`[POWIADOMIENIA] Zdjęcie z kamery (${channels[i]}): ${reason}`);
      }
    });
  }

  async sendEmail(cfg: NotificationConfig, subject: string, text: string, jpeg?: Buffer): Promise<void> {
    if (!cfg.smtp_host || !cfg.email_to) throw new Error('Brak serwera SMTP lub adresu odbiorcy.');
    const transporter = nodemailer.createTransport({
      host: cfg.smtp_host,
      port: cfg.smtp_port,
      secure: cfg.smtp_port === 465,
      auth: cfg.smtp_user ? { user: cfg.smtp_user, pass: cfg.smtp_pass } : undefined,
    });
    await transporter.sendMail({
      from: cfg.email_from || cfg.smtp_user,
      to: cfg.email_to,
      subject: `[SimpleHome] ${subject}`,
      text,
      ...(jpeg ? { attachments: [{ filename: 'zdjecie.jpg', content: jpeg, contentType: 'image/jpeg' }] } : {}),
    });
  }

  async sendTelegram(cfg: NotificationConfig, text: string): Promise<void> {
    telegramPrecheck(cfg);
    const res = await fetch(`https://api.telegram.org/bot${cfg.telegram_token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: cfg.telegram_chat_id.trim(), text: `SimpleHome\n\n${text}` }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(telegramError(res.status, await res.text()));
  }

  /** Czaty, z których ktoś napisał do bota (np. /start) — do wyboru Chat ID w panelu. */
  async findTelegramChats(token: string): Promise<TelegramChat[]> {
    if (!token) throw new Error('Najpierw wpisz token bota.');
    const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates?limit=100`, { signal: AbortSignal.timeout(10_000) });
    const body = await res.text();
    if (!res.ok) throw new Error(telegramError(res.status, body));
    const data = JSON.parse(body) as { result?: Record<string, { chat?: { id: number; type: string; title?: string; first_name?: string; last_name?: string; username?: string } }>[] };
    const chats = new Map<string, TelegramChat>();
    for (const u of data.result ?? []) {
      const chat = (u['message'] ?? u['edited_message'] ?? u['channel_post'] ?? u['my_chat_member'])?.chat;
      if (!chat) continue;
      const name = chat.title ?? ([chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || String(chat.id));
      chats.set(String(chat.id), { id: String(chat.id), type: chat.type, name });
    }
    return [...chats.values()];
  }

  async sendTelegramPhoto(cfg: NotificationConfig, text: string, jpeg: Buffer): Promise<void> {
    telegramPrecheck(cfg);
    const form = new FormData();
    form.append('chat_id', cfg.telegram_chat_id.trim());
    form.append('caption', `SimpleHome\n\n${text}`.slice(0, 1024));
    // Jako dokument, nie „photo”: Telegram nie rekompresuje i nie zmniejsza pliku — pełna jakość klatki.
    form.append('document', new Blob([new Uint8Array(jpeg)], { type: 'image/jpeg' }), 'zdjecie.jpg');
    const res = await fetch(`https://api.telegram.org/bot${cfg.telegram_token}/sendDocument`, { method: 'POST', body: form, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(telegramError(res.status, await res.text()));
  }
}
