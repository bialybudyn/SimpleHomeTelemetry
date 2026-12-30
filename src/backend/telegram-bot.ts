import type { NotificationConfig, TelegramChat } from './notifications';
import { telegramError } from './notifications';
import type { OneShotAction, OneShotJob } from './telegram/one-shot';

/**
 * Bot Telegram: komendy z czatu właściciela (Chat ID z ustawień powiadomień) i zdjęcia z kamer.
 * Odbiera wiadomości przez długie odpytywanie getUpdates (bez webhooka, bez otwierania portów).
 * Wiadomości z innych czatów są ignorowane — tylko zapamiętane do „Znajdź mój Chat ID”.
 * Sterowanie, syrena i podsłuch oraz zlecenia „o HH:MM” działają tylko gdy wpięto odpowiednie zależności.
 */

export interface BotCamera {
  id: string;
  name: string;
}

/** Urządzenie, które da się włączyć/wyłączyć z czatu. */
export interface BotDevice {
  id: string;
  name: string;
  /** Bieżący stan (true=włączone, false=wyłączone, null=nieznany). */
  on: boolean | null;
}

export interface TelegramBotDeps {
  config: () => NotificationConfig;
  cameras: () => BotCamera[];
  /** Zdjęcie JPEG z kamery albo opis błędu. */
  snapshot: (id: string) => Promise<Buffer | { error: string }>;
  /** Urządzenia sterowalne (gniazda, przełączniki, wentylatory) do /wlacz, /wylacz, /urzadzenia. */
  devices?: () => BotDevice[];
  /** Włącza/wyłącza urządzenie; zwraca krótki wynik. */
  setPower?: (id: string, on: boolean) => Promise<string>;
  /** Syrena/alarm dźwiękowy kamery (/syrena). */
  cameraAlarm?: (id: string, on: boolean) => Promise<string>;
  /** Nagranie dźwięku z mikrofonu kamery (/podsluch) — bufor OGG/Opus albo błąd. */
  listen?: (id: string, seconds: number) => Promise<Buffer | { error: string }>;
  /** Zaplanuj zlecenie o danej godzinie (repeat='daily' → codziennie). */
  scheduleOnce?: (at: number, label: string, action: OneShotAction, repeat?: 'daily') => OneShotJob;
  /** Lista zaplanowanych zleceń (/plan). */
  pendingJobs?: () => OneShotJob[];
  /** Anuluj wszystkie zaplanowane zlecenia; zwraca ile. */
  cancelJobs?: () => number;
  /** Czy dom jest uzbrojony. */
  armed?: () => boolean;
  /** Uzbrój/rozbrój dom (/uzbroj, /rozbroj); zwraca potwierdzenie. */
  setArmed?: (on: boolean) => string;
  /** Komunikat głosowy na telewizorze (/powiedz); zwraca wynik. */
  announce?: (text: string) => Promise<string>;
  /** Gotowy tekst podsumowania domu (/status). */
  homeStatus?: () => string;
  /** Gotowy tekst stanu falownika (/falownik). */
  inverterText?: () => string;
  /** Gotowy tekst ogrzewania (/temperatura). */
  heatingText?: () => string;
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
  { command: 'wlacz', description: 'Włącz urządzenie (albo: /wlacz Ganek o 18:00)' },
  { command: 'wylacz', description: 'Wyłącz urządzenie (albo: /wylacz Ganek o 23:00)' },
  { command: 'urzadzenia', description: 'Lista urządzeń i ich stan' },
  { command: 'syrena', description: 'Włącz syrenę kamery (/syrena Taras, /syrena Taras stop)' },
  { command: 'podsluch', description: 'Nagraj dźwięk z kamery (/podsluch Taras 8)' },
  { command: 'status', description: 'Podsumowanie domu' },
  { command: 'uzbroj', description: 'Uzbrój alarm' },
  { command: 'rozbroj', description: 'Rozbrój alarm' },
  { command: 'falownik', description: 'Fotowoltaika: produkcja, bateria, sieć' },
  { command: 'temperatura', description: 'Ogrzewanie: temperatury i czy piec grzeje' },
  { command: 'powiedz', description: 'Komunikat na telewizorze (/powiedz Kolacja)' },
  { command: 'plan', description: 'Zaplanowane zlecenia (/plan anuluj — skasuj)' },
  { command: 'pomoc', description: 'Co umiem' },
];

const HELP = [
  'SimpleHome — komendy:',
  '/status — podsumowanie domu',
  '/foto [nazwa] — zdjęcia z kamer',
  '/kamery — lista kamer',
  '/wlacz <nazwa> — włącz urządzenie (np. /wlacz Ganek)',
  '/wylacz <nazwa> — wyłącz urządzenie',
  '  …dopisz „o 18:00”, by zrobić to dziś; „codziennie o 18:00” — co dzień',
  '/urzadzenia — lista urządzeń i stan',
  '/uzbroj, /rozbroj — alarm',
  '/falownik — fotowoltaika',
  '/temperatura — ogrzewanie',
  '/syrena <kamera> [stop] — syrena kamery',
  '/podsluch <kamera> [sekundy] — nagraj dźwięk z kamery',
  '/powiedz <tekst> [o 18:00] — komunikat na telewizorze',
  '/plan — zaplanowane zlecenia; /plan anuluj — skasuj wszystkie',
].join('\n');

const fold = (s: string) => s.toLocaleLowerCase('pl-PL').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ł/g, 'l');

/** Bieżąca godzina i minuta w strefie Europe/Warsaw. */
function warsawHm(now: Date): { h: number; m: number } {
  const [h, m] = new Intl.DateTimeFormat('pl-PL', { timeZone: 'Europe/Warsaw', hour: '2-digit', minute: '2-digit', hour12: false })
    .format(now)
    .split(':')
    .map(Number);
  return { h, m };
}

interface Parsed {
  rest: string;
  at: number | null;
  past: boolean;
  hhmm: string;
  repeat: 'daily' | null;
}

/**
 * Wyłuskuje godzinę „o 18”, „o 18:30”, „o 18.30” oraz słowo „codziennie”/„co dzień” i liczy czas w strefie Warszawy.
 * at = ms epoch (jednorazowo dziś lub, dla codziennie po minionej godzinie, jutro); past = true gdy jednorazowa godzina już minęła.
 */
function parseWhen(arg: string, now: Date): Parsed {
  const tokens = arg.trim().split(/\s+/).filter(Boolean);
  let repeat: 'daily' | null = null;
  const kept: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const f = fold(tokens[i]);
    if (f === 'co' && i + 1 < tokens.length && /^dzie(n|nie)?$/.test(fold(tokens[i + 1]))) {
      repeat = 'daily';
      i++;
      continue;
    }
    if (/^(codziennie|codzien|codzienne|codzienny)$/.test(f)) {
      repeat = 'daily';
      continue;
    }
    kept.push(tokens[i]);
  }
  const a = kept.join(' ');
  const m = /\bo\s+(\d{1,2})(?:[:.](\d{2}))?\s*$/i.exec(a);
  if (!m) return { rest: a.trim(), at: null, past: false, hhmm: '', repeat };
  const H = Number(m[1]);
  const M = m[2] ? Number(m[2]) : 0;
  if (H > 23 || M > 59) return { rest: a.trim(), at: null, past: false, hhmm: '', repeat };
  const rest = a.slice(0, m.index).trim();
  const hhmm = `${String(H).padStart(2, '0')}:${String(M).padStart(2, '0')}`;
  const cur = warsawHm(now);
  let delta = H * 60 + M - (cur.h * 60 + cur.m);
  if (delta <= 0) {
    if (repeat === 'daily') return { rest, at: now.getTime() + (delta + 1440) * 60_000, past: false, hhmm, repeat };
    return { rest, at: null, past: true, hhmm, repeat };
  }
  return { rest, at: now.getTime() + delta * 60_000, past: false, hhmm, repeat };
}

/** „dziś o 18:00” / „codziennie o 18:00”. */
const whenLabel = (repeat: 'daily' | null, hhmm: string) => `${repeat ? 'codziennie' : 'dziś'} o ${hhmm}`;

/** Dopasowanie po nazwie: najpierw dokładnie, potem „zawiera”; sygnalizuje wiele trafień. */
function pickByName<T extends { name: string }>(items: T[], query: string): { hit?: T; many?: T[] } {
  const q = fold(query);
  const exact = items.filter((i) => fold(i.name) === q);
  if (exact.length === 1) return { hit: exact[0] };
  if (exact.length > 1) return { many: exact };
  const inc = items.filter((i) => fold(i.name).includes(q));
  if (inc.length === 1) return { hit: inc[0] };
  if (inc.length > 1) return { many: inc };
  return {};
}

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
    if (cmd === 'wlacz' || cmd === 'wlaczyc' || cmd === 'on') return this.powerCommand(cfg, arg, true);
    if (cmd === 'wylacz' || cmd === 'wylaczyc' || cmd === 'off') return this.powerCommand(cfg, arg, false);
    if (cmd === 'urzadzenia' || cmd === 'lista') return this.devicesCommand(cfg);
    if (cmd === 'syrena' || cmd === 'alarm') return this.sirenCommand(cfg, arg);
    if (cmd === 'podsluch' || cmd === 'nasluch' || cmd === 'dzwiek') return this.listenCommand(cfg, arg);
    if (cmd === 'status' || cmd === 'dom') return void (await this.reply(cfg, this.deps.homeStatus?.() ?? 'Podsumowanie domu jest niedostępne.'));
    if (cmd === 'uzbroj' || cmd === 'uzbrajam' || cmd === 'arm') return this.armCommand(cfg, true);
    if (cmd === 'rozbroj' || cmd === 'rozbrajam' || cmd === 'disarm') return this.armCommand(cfg, false);
    if (cmd === 'falownik' || cmd === 'pv' || cmd === 'fotowoltaika' || cmd === 'solar') return void (await this.reply(cfg, this.deps.inverterText?.() ?? 'Falownik jest niedostępny.'));
    if (cmd === 'temperatura' || cmd === 'temp' || cmd === 'ogrzewanie' || cmd === 'piec') return void (await this.reply(cfg, this.deps.heatingText?.() ?? 'Ogrzewanie jest niedostępne.'));
    if (cmd === 'powiedz' || cmd === 'mow' || cmd === 'komunikat') return this.sayCommand(cfg, arg);
    if (cmd === 'plan' || cmd === 'plany' || cmd === 'zlecenia') return this.planCommand(cfg, arg);
    if (cmd === 'start' || cmd === 'pomoc' || cmd === 'help') return void (await this.reply(cfg, HELP));
    await this.reply(cfg, 'Nie znam tej komendy. Napisz /pomoc.');
  }

  private async photoCommand(cfg: NotificationConfig, arg: string): Promise<void> {
    const cams = this.deps.cameras();
    const { rest, at, past, hhmm, repeat } = parseWhen(arg, this.deps.now?.() ?? new Date());
    let chosen = cams;
    if (rest) {
      const q = fold(rest);
      chosen = cams.filter((c) => fold(c.name) === q);
      if (!chosen.length) chosen = cams.filter((c) => fold(c.name).includes(q));
      if (!chosen.length) return void (await this.reply(cfg, `Nie znam kamery „${rest}”. Kamery: ${cams.map((c) => c.name).join(', ') || 'brak'}.`));
    }
    if (!chosen.length) return void (await this.reply(cfg, 'Brak włączonych kamer.'));
    if (past) return void (await this.reply(cfg, `Godzina ${hhmm} już dziś minęła. Napisz bez godziny, by dostać zdjęcie teraz.`));
    if (at && this.deps.scheduleOnce) {
      const label = `Zdjęcie: ${chosen.map((c) => c.name).join(', ')}`;
      this.deps.scheduleOnce(at, label, { kind: 'photo', cameraIds: chosen.map((c) => c.id) }, repeat ?? undefined);
      return void (await this.reply(cfg, `OK — ${whenLabel(repeat, hhmm)}: ${label}.`));
    }
    await this.api(cfg.telegram_token, 'sendChatAction', { chat_id: cfg.telegram_chat_id.trim(), action: 'upload_photo' }).catch(() => undefined);
    await this.sendCameras(chosen.map((c) => c.id), '', cfg);
  }

  private devicesHint(list: BotDevice[]): string {
    const names = list.map((d) => d.name);
    return names.length ? `Urządzenia: ${names.slice(0, 20).join(', ')}${names.length > 20 ? '…' : ''}` : 'Brak urządzeń sterowalnych.';
  }

  /** /wlacz i /wylacz: natychmiast albo „o HH:MM” jednorazowo dziś. */
  private async powerCommand(cfg: NotificationConfig, arg: string, on: boolean): Promise<void> {
    if (!this.deps.devices || !this.deps.setPower) return void (await this.reply(cfg, 'Sterowanie urządzeniami jest niedostępne.'));
    const list = this.deps.devices();
    const { rest, at, past, hhmm, repeat } = parseWhen(arg, this.deps.now?.() ?? new Date());
    if (!rest) return void (await this.reply(cfg, `Podaj nazwę, np. /${on ? 'wlacz' : 'wylacz'} ${list[0]?.name ?? 'Ganek'}. ${this.devicesHint(list)}`));
    const { hit, many } = pickByName(list, rest);
    if (many) return void (await this.reply(cfg, `Pasuje kilka: ${many.map((d) => d.name).join(', ')}. Dopisz pełną nazwę.`));
    if (!hit) return void (await this.reply(cfg, `Nie znam urządzenia „${rest}”. ${this.devicesHint(list)}`));
    const label = `${hit.name}: ${on ? 'włącz' : 'wyłącz'}`;
    if (past) return void (await this.reply(cfg, `Godzina ${hhmm} już dziś minęła. Napisz bez godziny, by zrobić to teraz.`));
    if (at && this.deps.scheduleOnce) {
      this.deps.scheduleOnce(at, label, { kind: 'power', deviceId: hit.id, on }, repeat ?? undefined);
      return void (await this.reply(cfg, `OK — ${whenLabel(repeat, hhmm)}: ${label}.`));
    }
    const res = await this.deps.setPower(hit.id, on).catch((e: unknown) => `błąd: ${e instanceof Error ? e.message : String(e)}`);
    await this.reply(cfg, `${label}: ${res}`);
  }

  /** /urzadzenia: lista sterowalnych urządzeń ze stanem. */
  private async devicesCommand(cfg: NotificationConfig): Promise<void> {
    if (!this.deps.devices) return void (await this.reply(cfg, 'Sterowanie urządzeniami jest niedostępne.'));
    const list = this.deps.devices();
    if (!list.length) return void (await this.reply(cfg, 'Brak urządzeń sterowalnych.'));
    const line = (d: BotDevice) => `${d.on === true ? '🟢' : d.on === false ? '⚪' : '❔'} ${d.name}`;
    await this.reply(cfg, `Urządzenia:\n${list.map(line).join('\n')}\n\nSterowanie: /wlacz <nazwa> albo /wylacz <nazwa>`);
  }

  /** /syrena <kamera> [stop] [o HH:MM]. */
  private async sirenCommand(cfg: NotificationConfig, arg: string): Promise<void> {
    if (!this.deps.cameraAlarm) return void (await this.reply(cfg, 'Syrena kamery jest niedostępna.'));
    const tokens = arg.trim().split(/\s+/).filter(Boolean);
    let on = true;
    if (tokens.length > 1 && /^(stop|off|wylacz|cisza|koniec)$/i.test(fold(tokens[tokens.length - 1]))) {
      on = false;
      tokens.pop();
    }
    const { rest, at, past, hhmm, repeat } = parseWhen(tokens.join(' '), this.deps.now?.() ?? new Date());
    const cams = this.deps.cameras();
    if (!rest) return void (await this.reply(cfg, cams.length ? `Podaj kamerę. Kamery: ${cams.map((c) => c.name).join(', ')}` : 'Brak włączonych kamer.'));
    const { hit, many } = pickByName(cams, rest);
    if (many) return void (await this.reply(cfg, `Pasuje kilka: ${many.map((c) => c.name).join(', ')}. Dopisz pełną nazwę.`));
    if (!hit) return void (await this.reply(cfg, `Nie znam kamery „${rest}”. Kamery: ${cams.map((c) => c.name).join(', ') || 'brak'}.`));
    const label = `Syrena ${hit.name}: ${on ? 'włącz' : 'wyłącz'}`;
    if (past) return void (await this.reply(cfg, `Godzina ${hhmm} już dziś minęła.`));
    if (at && this.deps.scheduleOnce) {
      this.deps.scheduleOnce(at, label, { kind: 'siren', cameraId: hit.id, on }, repeat ?? undefined);
      return void (await this.reply(cfg, `OK — ${whenLabel(repeat, hhmm)}: ${label}.`));
    }
    const res = await this.deps.cameraAlarm(hit.id, on).catch((e: unknown) => `błąd: ${e instanceof Error ? e.message : String(e)}`);
    await this.reply(cfg, `${label}: ${res}`);
  }

  /** /podsluch <kamera> [sekundy]: nagranie dźwięku z kamery jako wiadomość głosowa. */
  private async listenCommand(cfg: NotificationConfig, arg: string): Promise<void> {
    if (!this.deps.listen) return void (await this.reply(cfg, 'Podsłuch kamery jest niedostępny.'));
    const tokens = arg.trim().split(/\s+/).filter(Boolean);
    let sec = 8;
    if (tokens.length > 1 && /^\d{1,2}$/.test(tokens[tokens.length - 1])) sec = Number(tokens.pop());
    const name = tokens.join(' ');
    const cams = this.deps.cameras();
    if (!name) return void (await this.reply(cfg, cams.length ? `Podaj kamerę, np. /podsluch ${cams[0].name} 8. Kamery: ${cams.map((c) => c.name).join(', ')}` : 'Brak włączonych kamer.'));
    const { hit, many } = pickByName(cams, name);
    if (many) return void (await this.reply(cfg, `Pasuje kilka: ${many.map((c) => c.name).join(', ')}. Dopisz pełną nazwę.`));
    if (!hit) return void (await this.reply(cfg, `Nie znam kamery „${name}”. Kamery: ${cams.map((c) => c.name).join(', ') || 'brak'}.`));
    await this.api(cfg.telegram_token, 'sendChatAction', { chat_id: cfg.telegram_chat_id.trim(), action: 'record_voice' }).catch(() => undefined);
    const r = await this.deps.listen(hit.id, sec).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
    if (!Buffer.isBuffer(r)) return void (await this.reply(cfg, `Nie udało się nagrać dźwięku z „${hit.name}”: ${r.error}`));
    const time = (this.deps.now?.() ?? new Date()).toLocaleTimeString('pl-PL', { timeZone: 'Europe/Warsaw', hour: '2-digit', minute: '2-digit' });
    await this.voice(cfg, r, `${hit.name} · ${time}`);
  }

  /** /uzbroj, /rozbroj: zdalne uzbrajanie alarmu. */
  private async armCommand(cfg: NotificationConfig, on: boolean): Promise<void> {
    if (!this.deps.setArmed) return void (await this.reply(cfg, 'Uzbrajanie alarmu jest niedostępne.'));
    if (this.deps.armed?.() === on) return void (await this.reply(cfg, on ? 'Dom jest już uzbrojony.' : 'Dom jest już rozbrojony.'));
    const res = this.deps.setArmed(on);
    await this.reply(cfg, `🔒 ${res}`);
  }

  /** /powiedz <tekst> [o HH:MM] [codziennie]: komunikat na telewizorze, od razu albo zaplanowany. */
  private async sayCommand(cfg: NotificationConfig, arg: string): Promise<void> {
    if (!this.deps.announce) return void (await this.reply(cfg, 'Komunikaty na telewizorze są niedostępne.'));
    const { rest, at, past, hhmm, repeat } = parseWhen(arg, this.deps.now?.() ?? new Date());
    if (!rest) return void (await this.reply(cfg, 'Podaj treść, np. /powiedz Kolacja gotowa albo /powiedz Pobudka o 7:00.'));
    if (past) return void (await this.reply(cfg, `Godzina ${hhmm} już dziś minęła. Napisz bez godziny, by powiedzieć teraz.`));
    if (at && this.deps.scheduleOnce) {
      this.deps.scheduleOnce(at, `Powiedz: „${rest}”`, { kind: 'announce', text: rest }, repeat ?? undefined);
      return void (await this.reply(cfg, `OK — ${whenLabel(repeat, hhmm)}: powiem „${rest}”.`));
    }
    const res = await this.deps.announce(rest).catch((e: unknown) => `błąd: ${e instanceof Error ? e.message : String(e)}`);
    await this.reply(cfg, `📺 ${res}`);
  }

  /** /plan: lista zaplanowanych zleceń; „/plan anuluj” kasuje wszystkie. */
  private async planCommand(cfg: NotificationConfig, arg: string): Promise<void> {
    const a = fold(arg);
    if (a === 'anuluj' || a === 'skasuj' || a === 'clear' || a === 'wyczysc') {
      const n = this.deps.cancelJobs?.() ?? 0;
      return void (await this.reply(cfg, n ? `Skasowano zaplanowane zlecenia: ${n}.` : 'Nie ma nic do skasowania.'));
    }
    const jobs = this.deps.pendingJobs?.() ?? [];
    if (!jobs.length) return void (await this.reply(cfg, 'Brak zaplanowanych zleceń. Dodaj np. /wlacz Ganek o 18:00.'));
    const fmt = new Intl.DateTimeFormat('pl-PL', { timeZone: 'Europe/Warsaw', hour: '2-digit', minute: '2-digit' });
    const line = (j: OneShotJob) => `• ${fmt.format(new Date(j.at))}${j.repeat === 'daily' ? ' (codziennie)' : ''} — ${j.label}`;
    await this.reply(cfg, `Zaplanowane:\n${jobs.map(line).join('\n')}\n\n/plan anuluj — skasuj wszystkie`);
  }

  /** Wiadomość na czat właściciela (używane też przez harmonogram jednorazowych zleceń). */
  async notifyOwner(text: string): Promise<void> {
    const cfg = this.deps.config();
    if (!cfg.telegram_enabled || !cfg.telegram_token || !cfg.telegram_chat_id.trim()) return;
    await this.reply(cfg, text).catch(() => undefined);
  }

  /**
   * Zdjęcia z kamer na czat właściciela (komenda /foto i akcja automatyzacji). Kilka zdjęć idzie jednym albumem.
   * Zwraca opis do dziennika automatyzacji.
   */
  async sendCameras(ids: string[], caption: string, cfg = this.deps.config(), capture = this.deps.snapshot): Promise<string> {
    if (!cfg.telegram_enabled || !cfg.telegram_token || !cfg.telegram_chat_id.trim()) return 'Telegram wyłączony w ustawieniach powiadomień';
    const names = new Map(this.deps.cameras().map((c) => [c.id, c.name]));
    const time = (this.deps.now?.() ?? new Date()).toLocaleTimeString('pl-PL', { timeZone: 'Europe/Warsaw', hour: '2-digit', minute: '2-digit' });
    const shots = await Promise.all(
      ids.filter((id) => names.has(id)).map(async (id) => {
        const r = await capture(id).catch((err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }));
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
    // Jako dokument: Telegram nie rekompresuje ani nie zmniejsza — pełna jakość zdjęcia z kamery.
    form.append('document', new Blob([new Uint8Array(jpeg)], { type: 'image/jpeg' }), 'kamera.jpg');
    const res = await this.f(`https://api.telegram.org/bot${cfg.telegram_token}/sendDocument`, { method: 'POST', body: form, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(telegramError(res.status, await res.text()));
  }

  private async voice(cfg: NotificationConfig, ogg: Buffer, caption: string): Promise<void> {
    const form = new FormData();
    form.append('chat_id', cfg.telegram_chat_id.trim());
    if (caption) form.append('caption', caption);
    form.append('voice', new Blob([new Uint8Array(ogg)], { type: 'audio/ogg' }), 'kamera.ogg');
    const res = await this.f(`https://api.telegram.org/bot${cfg.telegram_token}/sendVoice`, { method: 'POST', body: form, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(telegramError(res.status, await res.text()));
  }

  private async album(cfg: NotificationConfig, items: { jpeg: Buffer; caption: string }[]): Promise<void> {
    const form = new FormData();
    form.append('chat_id', cfg.telegram_chat_id.trim());
    // Dokumenty, nie „photo”: Telegram nie rekompresuje — pełna jakość każdej klatki.
    form.append('media', JSON.stringify(items.map((it, i) => ({ type: 'document', media: `attach://p${i}`, caption: it.caption }))));
    items.forEach((it, i) => form.append(`p${i}`, new Blob([new Uint8Array(it.jpeg)], { type: 'image/jpeg' }), `kamera${i}.jpg`));
    const res = await this.f(`https://api.telegram.org/bot${cfg.telegram_token}/sendMediaGroup`, { method: 'POST', body: form, signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(telegramError(res.status, await res.text()));
  }
}
