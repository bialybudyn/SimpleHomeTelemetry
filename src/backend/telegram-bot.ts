import type { NotificationConfig, TelegramChat } from './notifications';
import { telegramError } from './notifications';

/**
 * Bot Telegram: komendy z czatu właściciela (Chat ID z ustawień powiadomień) i zdjęcia z kamer.
 * Odbiera wiadomości przez długie odpytywanie getUpdates (bez webhooka, bez otwierania portów).
 * Wiadomości z innych czatów są ignorowane — tylko zapamiętane do „Znajdź mój Chat ID”.
 */

export interface BotCamera {
  id: string;
  name: string;
}

export interface TelegramBotDeps {
  config: () => NotificationConfig;
  cameras: () => BotCamera[];
  /** Zdjęcie JPEG z kamery albo opis błędu. */
  snapshot: (id: string) => Promise<Buffer | { error: string }>;
  fetch?: typeof fetch;
  now?: () => Date;
}

interface TgMessage {
  chat?: { id: number; type: string; title?: string; first_name?: string; last_name?: string; username?: string };
  text?: string;
}

const COMMANDS = [
  { command: 'foto', description: 'Zdjęcia ze wszystkich kamer (albo: /foto Taras)' },
  { command: 'kamery', description: 'Lista kamer' },
  { command: 'pomoc', description: 'Co umiem' },
];

const fold = (s: string) => s.toLocaleLowerCase('pl-PL').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ł/g, 'l');

export class TelegramBot {
  private running = false;
  private offset = 0;
  private tokenUsed = '';
  private abort: AbortController | null = null;
  private readonly seen = new Map<string, TelegramChat>();
  private lastError = '';
  private readonly f: typeof fetch;

  constructor(private readonly deps: TelegramBotDeps) {
    this.f = deps.fetch ?? fetch;
  }

  /** Czy bot odpytuje Telegram tym tokenem (wtedy getUpdates z panelu kolidowałoby z nim). */
  pollingWith(token: string): boolean {
    return this.running && !!token && token === this.tokenUsed;
  }

  chats(): TelegramChat[] {
    return [...this.seen.values()];
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.loop();
  }

  stop(): void {
    this.running = false;
    this.abort?.abort();
  }

  private async sleep(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref?.();
      this.abort?.signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
    });
  }

  private async loop(): Promise<void> {
    while (this.running) {
      this.abort = new AbortController();
      const cfg = this.deps.config();
      const token = cfg.telegram_token;
      if (!token) {
        this.tokenUsed = '';
        await this.sleep(30_000);
        continue;
      }
      if (token !== this.tokenUsed) {
        this.tokenUsed = token;
        this.offset = 0;
        await this.api(token, 'setMyCommands', { commands: COMMANDS }).catch(() => undefined);
      }
      try {
        const res = await this.f(`https://api.telegram.org/bot${token}/getUpdates`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ offset: this.offset, timeout: 50, allowed_updates: ['message'] }),
          signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(65_000)]),
        });
        const body = await res.text();
        if (!res.ok) throw new Error(telegramError(res.status, body));
        const data = JSON.parse(body) as { result?: { update_id: number; message?: TgMessage }[] };
        this.lastError = '';
        for (const u of data.result ?? []) {
          this.offset = Math.max(this.offset, u.update_id + 1);
          if (u.message) await this.handle(u.message).catch((err: unknown) => console.warn('[TELEGRAM] Obsługa wiadomości:', err instanceof Error ? err.message : err));
        }
      } catch (err) {
        if (!this.running) break;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg !== this.lastError) console.warn(`[TELEGRAM] Odbieranie wiadomości bota: ${msg}`);
        this.lastError = msg;
        await this.sleep(15_000);
      }
    }
  }

  /** Jedna wiadomość do bota (publiczne dla testów). */
  async handle(msg: TgMessage): Promise<void> {
    const chat = msg.chat;
    if (!chat) return;
    const id = String(chat.id);
    const name = chat.title ?? ([chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || id);
    this.seen.set(id, { id, type: chat.type, name });
    const cfg = this.deps.config();
    // Tylko właściciel: Chat ID z ustawień i włączony Telegram
    if (!cfg.telegram_enabled || id !== cfg.telegram_chat_id.trim()) return;
    const text = (msg.text ?? '').trim();
    const m = /^\/(\w+)(?:@\w+)?\s*(.*)$/s.exec(text);
    if (!m) return;
    const cmd = fold(m[1]);
    const arg = m[2].trim();
    if (cmd === 'foto' || cmd === 'zdjecie' || cmd === 'zdjecia' || cmd === 'kamera') return this.photoCommand(cfg, arg);
    if (cmd === 'kamery') {
      const cams = this.deps.cameras();
      return void (await this.reply(cfg, cams.length ? `Kamery:\n${cams.map((c) => `• ${c.name}`).join('\n')}\n\nZdjęcie: /foto albo /foto ${cams[0].name}` : 'Brak włączonych kamer.'));
    }
    if (cmd === 'start' || cmd === 'pomoc' || cmd === 'help') {
      return void (await this.reply(cfg, 'SimpleHome — komendy:\n/foto — zdjęcia ze wszystkich kamer\n/foto <nazwa> — zdjęcie z jednej kamery\n/kamery — lista kamer'));
    }
    await this.reply(cfg, 'Nie znam tej komendy. Napisz /pomoc.');
  }

  private async photoCommand(cfg: NotificationConfig, arg: string): Promise<void> {
    const cams = this.deps.cameras();
    let chosen = cams;
    if (arg) {
      const q = fold(arg);
      chosen = cams.filter((c) => fold(c.name) === q);
      if (!chosen.length) chosen = cams.filter((c) => fold(c.name).includes(q));
      if (!chosen.length) return void (await this.reply(cfg, `Nie znam kamery „${arg}”. Kamery: ${cams.map((c) => c.name).join(', ') || 'brak'}.`));
    }
    if (!chosen.length) return void (await this.reply(cfg, 'Brak włączonych kamer.'));
    await this.api(cfg.telegram_token, 'sendChatAction', { chat_id: cfg.telegram_chat_id.trim(), action: 'upload_photo' }).catch(() => undefined);
    await this.sendCameras(chosen.map((c) => c.id), '', cfg);
  }

  /**
   * Zdjęcia z kamer na czat właściciela (komenda /foto i akcja automatyzacji). Kilka zdjęć idzie jednym albumem.
   * Zwraca opis do dziennika automatyzacji.
   */
  async sendCameras(ids: string[], caption: string, cfg = this.deps.config()): Promise<string> {
    if (!cfg.telegram_enabled || !cfg.telegram_token || !cfg.telegram_chat_id.trim()) return 'Telegram wyłączony w ustawieniach powiadomień';
    const names = new Map(this.deps.cameras().map((c) => [c.id, c.name]));
    const time = (this.deps.now?.() ?? new Date()).toLocaleTimeString('pl-PL', { timeZone: 'Europe/Warsaw', hour: '2-digit', minute: '2-digit' });
    const shots = await Promise.all(
      ids.filter((id) => names.has(id)).map(async (id) => {
        const r = await this.deps.snapshot(id).catch((err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }));
        return { id, name: names.get(id)!, r };
      }),
    );
    const ok = shots.filter((s): s is { id: string; name: string; r: Buffer } => Buffer.isBuffer(s.r));
    const failed = shots.filter((s) => !Buffer.isBuffer(s.r)).map((s) => `${s.name}: ${(s.r as { error: string }).error}`);
    const head = caption.trim();
    const label = (name: string) => `${head ? `${head}\n` : ''}${name} · ${time}`.slice(0, 1024);
    if (ok.length === 1) {
      await this.photo(cfg, ok[0].r, label(ok[0].name));
    } else if (ok.length > 1) {
      for (let i = 0; i < ok.length; i += 10) await this.album(cfg, ok.slice(i, i + 10).map((s) => ({ jpeg: s.r, caption: label(s.name) })));
    }
    if (failed.length) await this.reply(cfg, `Nie udało się pobrać zdjęcia:\n${failed.join('\n')}`);
    if (!shots.length) return 'brak wybranych kamer';
    return `zdjęcia na Telegram: ${ok.length}${failed.length ? `, nieudane: ${failed.length}` : ''}`;
  }

  private async api(token: string, method: string, payload: unknown): Promise<void> {
    const res = await this.f(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(telegramError(res.status, await res.text()));
  }

  private reply(cfg: NotificationConfig, text: string): Promise<void> {
    return this.api(cfg.telegram_token, 'sendMessage', { chat_id: cfg.telegram_chat_id.trim(), text });
  }

  private async photo(cfg: NotificationConfig, jpeg: Buffer, caption: string): Promise<void> {
    const form = new FormData();
    form.append('chat_id', cfg.telegram_chat_id.trim());
    form.append('caption', caption);
    form.append('photo', new Blob([new Uint8Array(jpeg)], { type: 'image/jpeg' }), 'kamera.jpg');
    const res = await this.f(`https://api.telegram.org/bot${cfg.telegram_token}/sendPhoto`, { method: 'POST', body: form, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(telegramError(res.status, await res.text()));
  }

  private async album(cfg: NotificationConfig, items: { jpeg: Buffer; caption: string }[]): Promise<void> {
    const form = new FormData();
    form.append('chat_id', cfg.telegram_chat_id.trim());
    form.append('media', JSON.stringify(items.map((it, i) => ({ type: 'photo', media: `attach://p${i}`, caption: it.caption }))));
    items.forEach((it, i) => form.append(`p${i}`, new Blob([new Uint8Array(it.jpeg)], { type: 'image/jpeg' }), `kamera${i}.jpg`));
    const res = await this.f(`https://api.telegram.org/bot${cfg.telegram_token}/sendMediaGroup`, { method: 'POST', body: form, signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(telegramError(res.status, await res.text()));
  }
}
