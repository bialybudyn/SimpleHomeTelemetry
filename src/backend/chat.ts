import { existsSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from './db';
import type { AccountStore } from './accounts';
import { GROUP_THREAD, dmThread, type ChatMedia, type ChatMediaKind, type ChatMessage, type ChatThread } from '../app/models/chat.models';

/**
 * Komunikator rodzinny: jedna grupa „wszyscy" (wszystkie konta) oraz czaty 1:1 między kontami.
 * Uczestnicy = konta (AccountStore); etykieta = username (konto nie ma osobnego display-name).
 * Autoryzacja po stronie serwera: do DM ma dostęp tylko jego uczestnik.
 * Typy publiczne (ChatMessage/ChatThread, GROUP_THREAD, dmThread) żyją w app/models/chat.models.
 */

export { GROUP_THREAD, dmThread };
export type { ChatMessage, ChatThread };

const MAX_MESSAGES = 5000;
const MAX_BODY = 4000;

/** Limit miejsca na media na jedno konto (1 GiB). Po przekroczeniu rotacja — kasowane najstarsze. */
export const MEDIA_QUOTA_BYTES = 1024 * 1024 * 1024;
/** Górne limity pojedynczego pliku wg rodzaju (zdjęcia idą już skompresowane z przeglądarki). */
const MAX_FILE_BYTES: Record<ChatMediaKind, number> = {
  image: 25 * 1024 * 1024,
  audio: 50 * 1024 * 1024,
  video: 200 * 1024 * 1024,
};
const KINDS: ChatMediaKind[] = ['image', 'audio', 'video'];

export class ChatError extends Error {}

interface MsgRow {
  id: number;
  thread: string;
  from_account: number;
  body: string;
  ts: number;
}

interface MediaRow {
  id: number;
  message_id: number;
  account: number;
  kind: ChatMediaKind;
  mime: string;
  name: string;
  size: number;
  ts: number;
}

/** Druga strona wątku DM dla konta `me`, albo null gdy to nie jego DM lub wątek nie jest DM-em. */
function dmOther(thread: string, me: number): number | null {
  const m = /^dm:(\d+):(\d+)$/.exec(thread);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (me !== a && me !== b) return null;
  return me === a ? b : a;
}

export class ChatService {
  constructor(
    private readonly db: Db,
    private readonly accounts: AccountStore,
    /** Katalog na pliki mediów (poza bazą). Puste = media wyłączone. */
    private readonly mediaDir: string | null = null,
    /** Limit miejsca na media na konto (bajty). Mniejszy pomaga w testach rotacji. */
    private readonly quota: number = MEDIA_QUOTA_BYTES,
  ) {
    this.db.sql.exec(`
      CREATE TABLE IF NOT EXISTS chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread TEXT NOT NULL,
        from_account INTEGER NOT NULL,
        body TEXT NOT NULL,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS chat_messages_thread ON chat_messages (thread, id);
      CREATE TABLE IF NOT EXISTS chat_reads (
        account INTEGER NOT NULL,
        thread TEXT NOT NULL,
        last_read_ts INTEGER NOT NULL,
        PRIMARY KEY (account, thread)
      );
      CREATE TABLE IF NOT EXISTS chat_media (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id INTEGER NOT NULL,
        account INTEGER NOT NULL,
        kind TEXT NOT NULL,
        mime TEXT NOT NULL,
        name TEXT NOT NULL,
        size INTEGER NOT NULL,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS chat_media_account ON chat_media (account, id);
      CREATE INDEX IF NOT EXISTS chat_media_message ON chat_media (message_id);
    `);
    if (this.mediaDir && !existsSync(this.mediaDir)) mkdirSync(this.mediaDir, { recursive: true });
  }

  private mediaEnabled(): boolean {
    return !!this.mediaDir;
  }

  /** Limit miejsca na media na konto (bajty). */
  quotaBytes(): number {
    return this.quota;
  }

  private filePath(id: number): string {
    return join(this.mediaDir!, String(id));
  }

  private name(id: number): string {
    return this.accounts.get(id)?.username ?? `#${id}`;
  }

  /** Czy konto `me` ma dostęp do wątku: grupa = każdy; DM = uczestnik, a druga strona musi istnieć. */
  canAccess(me: number, thread: string): boolean {
    if (thread === GROUP_THREAD) return true;
    const other = dmOther(thread, me);
    if (other === null) return false;
    return this.accounts.get(other) !== null;
  }

  private toMsg(r: MsgRow, me: number, media: ChatMedia | null = null): ChatMessage {
    return { id: r.id, thread: r.thread, from: r.from_account, fromName: this.name(r.from_account), body: r.body, ts: r.ts, mine: r.from_account === me, media };
  }

  private static toMedia(m: MediaRow): ChatMedia {
    return { id: m.id, kind: m.kind, mime: m.mime, name: m.name, size: m.size };
  }

  /** Mapa message_id → załącznik dla zestawu wiadomości (jeden załącznik na wiadomość). */
  private mediaByMessage(messageIds: number[]): Map<number, ChatMedia> {
    const out = new Map<number, ChatMedia>();
    if (!messageIds.length) return out;
    const ph = messageIds.map(() => '?').join(',');
    const rows = this.db.sql.prepare(`SELECT * FROM chat_media WHERE message_id IN (${ph}) ORDER BY id ASC`).all(...messageIds) as unknown as MediaRow[];
    for (const m of rows) if (!out.has(m.message_id)) out.set(m.message_id, ChatService.toMedia(m));
    return out;
  }

  /** Wyślij wiadomość (waliduje dostęp i treść). Zwraca zapisaną wiadomość. */
  send(from: number, thread: string, body: string): ChatMessage {
    const text = (body ?? '').trim();
    if (!text) throw new ChatError('Pusta wiadomość.');
    if (text.length > MAX_BODY) throw new ChatError(`Wiadomość za długa (maks. ${MAX_BODY} znaków).`);
    if (!this.canAccess(from, thread)) throw new ChatError('Brak dostępu do tej rozmowy.');
    const ts = Date.now();
    const info = this.db.sql.prepare('INSERT INTO chat_messages (thread, from_account, body, ts) VALUES (?, ?, ?, ?)').run(thread, from, text, ts);
    // Nadawca ma od razu „przeczytane" do tej chwili.
    this.markRead(from, thread, ts);
    this.trim();
    return { id: Number(info.lastInsertRowid), thread, from, fromName: this.name(from), body: text, ts, mine: true, media: null };
  }

  /** Zajęte miejsce na media przez konto (bajty). */
  usage(account: number): number {
    const row = this.db.sql.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM chat_media WHERE account = ?').get(account) as { n: number };
    return row.n;
  }

  /** Kasuje jeden załącznik (plik + wiersz) i jego wiadomość, jeśli była pusta i bez innych mediów. */
  private deleteMedia(m: MediaRow): void {
    try {
      if (this.mediaDir) unlinkSync(this.filePath(m.id));
    } catch {
      /* pliku mogło już nie być */
    }
    this.db.sql.prepare('DELETE FROM chat_media WHERE id = ?').run(m.id);
    const msg = this.db.sql.prepare('SELECT * FROM chat_messages WHERE id = ?').get(m.message_id) as MsgRow | undefined;
    if (!msg) return;
    const others = this.db.sql.prepare('SELECT COUNT(*) AS n FROM chat_media WHERE message_id = ?').get(m.message_id) as { n: number };
    if (!msg.body.trim() && others.n === 0) this.db.sql.prepare('DELETE FROM chat_messages WHERE id = ?').run(m.message_id);
  }

  /** Rotacja: kasuj najstarsze media konta, aż zmieści się jeszcze `incoming` bajtów w limicie. */
  private rotateFor(account: number, incoming: number): void {
    let used = this.usage(account);
    while (used + incoming > this.quota) {
      const oldest = this.db.sql.prepare('SELECT * FROM chat_media WHERE account = ? ORDER BY id ASC LIMIT 1').get(account) as MediaRow | undefined;
      if (!oldest) break;
      this.deleteMedia(oldest);
      used -= oldest.size;
    }
  }

  /**
   * Zapisz załącznik: tworzy wiadomość (treść opcjonalna) + plik medium. Pilnuje dostępu, rodzaju i limitu
   * (rotacja najstarszych). Zwraca wiadomość z załącznikiem.
   */
  addMedia(from: number, thread: string, kind: ChatMediaKind, mime: string, name: string, bytes: Buffer, caption = ''): ChatMessage {
    if (!this.mediaEnabled()) throw new ChatError('Wysyłanie plików jest wyłączone.');
    if (!KINDS.includes(kind)) throw new ChatError('Nieznany rodzaj pliku.');
    if (!this.canAccess(from, thread)) throw new ChatError('Brak dostępu do tej rozmowy.');
    const size = bytes.length;
    if (size <= 0) throw new ChatError('Pusty plik.');
    if (size > MAX_FILE_BYTES[kind]) throw new ChatError(`Plik za duży (maks. ${Math.round(MAX_FILE_BYTES[kind] / 1024 / 1024)} MB dla rodzaju „${kind}").`);
    if (size > this.quota) throw new ChatError('Plik przekracza limit miejsca.');
    const text = (caption ?? '').trim().slice(0, MAX_BODY);
    const cleanName = (name || `${kind}`).replace(/[\r\n\t]+/g, ' ').slice(0, 120);
    const cleanMime = String(mime || 'application/octet-stream').replace(/[^\w.+/-]/g, '').slice(0, 100);
    this.rotateFor(from, size);
    const ts = Date.now();
    const msgInfo = this.db.sql.prepare('INSERT INTO chat_messages (thread, from_account, body, ts) VALUES (?, ?, ?, ?)').run(thread, from, text, ts);
    const messageId = Number(msgInfo.lastInsertRowid);
    const mediaInfo = this.db.sql
      .prepare('INSERT INTO chat_media (message_id, account, kind, mime, name, size, ts) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(messageId, from, kind, cleanMime, cleanName, size, ts);
    const mediaId = Number(mediaInfo.lastInsertRowid);
    try {
      writeFileSync(this.filePath(mediaId), bytes);
    } catch (e) {
      // Nie udało się zapisać pliku — wycofaj wiersze, żeby nie zostały „martwe" media.
      this.db.sql.prepare('DELETE FROM chat_media WHERE id = ?').run(mediaId);
      this.db.sql.prepare('DELETE FROM chat_messages WHERE id = ?').run(messageId);
      throw new ChatError(`Nie udało się zapisać pliku: ${e instanceof Error ? e.message : String(e)}`);
    }
    this.markRead(from, thread, ts);
    this.trim();
    const media: ChatMedia = { id: mediaId, kind, mime: cleanMime, name: cleanName, size };
    return { id: messageId, thread, from, fromName: this.name(from), body: text, ts, mine: true, media };
  }

  /** Dane załącznika do pobrania: ścieżka pliku + metadane; null gdy brak lub konto `me` nie ma dostępu do wątku. */
  mediaForDownload(me: number, id: number): { path: string; mime: string; name: string } | null {
    if (!this.mediaDir) return null;
    const m = this.db.sql.prepare('SELECT * FROM chat_media WHERE id = ?').get(id) as MediaRow | undefined;
    if (!m) return null;
    const msg = this.db.sql.prepare('SELECT thread FROM chat_messages WHERE id = ?').get(m.message_id) as { thread: string } | undefined;
    if (!msg || !this.canAccess(me, msg.thread)) return null;
    const path = this.filePath(id);
    if (!existsSync(path)) return null;
    return { path, mime: m.mime, name: m.name };
  }

  private trim(): void {
    // Najpierw skasuj pliki mediów przy wiadomościach, które wypadają z limitu historii.
    const staleMedia = this.db.sql
      .prepare('SELECT id FROM chat_media WHERE message_id NOT IN (SELECT id FROM chat_messages ORDER BY id DESC LIMIT ?)')
      .all(MAX_MESSAGES) as { id: number }[];
    for (const s of staleMedia) {
      try {
        if (this.mediaDir) unlinkSync(this.filePath(s.id));
      } catch {
        /* plik mógł już nie istnieć */
      }
    }
    this.db.sql.prepare('DELETE FROM chat_media WHERE message_id NOT IN (SELECT id FROM chat_messages ORDER BY id DESC LIMIT ?)').run(MAX_MESSAGES);
    this.db.sql.prepare('DELETE FROM chat_messages WHERE id NOT IN (SELECT id FROM chat_messages ORDER BY id DESC LIMIT ?)').run(MAX_MESSAGES);
  }

  /** Wiadomości wątku najstarsze→najnowsze (max `limit`); starsze niż id `before`, gdy podane. */
  messages(me: number, thread: string, before: number | null, limit = 50): ChatMessage[] {
    if (!this.canAccess(me, thread)) throw new ChatError('Brak dostępu do tej rozmowy.');
    const lim = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    const rows = (before && before > 0
      ? this.db.sql.prepare('SELECT * FROM chat_messages WHERE thread = ? AND id < ? ORDER BY id DESC LIMIT ?').all(thread, before, lim)
      : this.db.sql.prepare('SELECT * FROM chat_messages WHERE thread = ? ORDER BY id DESC LIMIT ?').all(thread, lim)) as unknown as MsgRow[];
    const ordered = rows.reverse();
    const mediaMap = this.mediaByMessage(ordered.map((r) => r.id));
    return ordered.map((r) => this.toMsg(r, me, mediaMap.get(r.id) ?? null));
  }

  private lastReadTs(me: number, thread: string): number {
    const row = this.db.sql.prepare('SELECT last_read_ts FROM chat_reads WHERE account = ? AND thread = ?').get(me, thread) as { last_read_ts: number } | undefined;
    return row?.last_read_ts ?? 0;
  }

  private unreadCount(me: number, thread: string): number {
    const since = this.lastReadTs(me, thread);
    const row = this.db.sql.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE thread = ? AND ts > ? AND from_account != ?').get(thread, since, me) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /** Oznacz wątek jako przeczytany do `ts` (domyślnie teraz); nie cofa znacznika. */
  markRead(me: number, thread: string, ts = Date.now()): void {
    this.db.sql
      .prepare('INSERT INTO chat_reads (account, thread, last_read_ts) VALUES (?, ?, ?) ON CONFLICT(account, thread) DO UPDATE SET last_read_ts = MAX(last_read_ts, excluded.last_read_ts)')
      .run(me, thread, ts);
  }

  private lastOf(thread: string): MsgRow | undefined {
    return this.db.sql.prepare('SELECT * FROM chat_messages WHERE thread = ? ORDER BY id DESC LIMIT 1').get(thread) as MsgRow | undefined;
  }

  /** Podgląd ostatniej wiadomości na liście wątków: treść albo etykieta załącznika. */
  private lastPreview(row: MsgRow | undefined): string | null {
    if (!row) return null;
    if (row.body.trim()) return row.body;
    const m = this.db.sql.prepare('SELECT kind FROM chat_media WHERE message_id = ? ORDER BY id ASC LIMIT 1').get(row.id) as { kind: ChatMediaKind } | undefined;
    if (!m) return null;
    return m.kind === 'image' ? '📷 Zdjęcie' : m.kind === 'audio' ? '🎙️ Nagranie' : '🎬 Wideo';
  }

  /** Lista wątków dla konta: grupa „wszyscy" na początku + po jednym DM na każde inne konto (aktywne najpierw). */
  threads(me: number): ChatThread[] {
    const g = this.lastOf(GROUP_THREAD);
    const group: ChatThread = {
      thread: GROUP_THREAD, kind: 'group', title: 'Wszyscy', otherAccount: null,
      lastBody: this.lastPreview(g), lastTs: g?.ts ?? null, lastFromName: g ? this.name(g.from_account) : null,
      unread: this.unreadCount(me, GROUP_THREAD),
    };
    const dms: ChatThread[] = [];
    for (const acc of this.accounts.list()) {
      if (acc.id === me) continue;
      const thread = dmThread(me, acc.id);
      const last = this.lastOf(thread);
      dms.push({
        thread, kind: 'dm', title: acc.username, otherAccount: acc.id,
        lastBody: this.lastPreview(last), lastTs: last?.ts ?? null, lastFromName: last ? this.name(last.from_account) : null,
        unread: this.unreadCount(me, thread),
      });
    }
    dms.sort((a, b) => (b.lastTs ?? 0) - (a.lastTs ?? 0) || a.title.localeCompare(b.title, 'pl'));
    return [group, ...dms];
  }
}
