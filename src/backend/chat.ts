import type { Db } from './db';
import type { AccountStore } from './accounts';

/**
 * Komunikator rodzinny: jedna grupa „wszyscy" (wszystkie konta) oraz czaty 1:1 między kontami.
 * Uczestnicy = konta (AccountStore); etykieta = username (konto nie ma osobnego display-name).
 * Autoryzacja po stronie serwera: do DM ma dostęp tylko jego uczestnik.
 */

export const GROUP_THREAD = 'group';
const MAX_MESSAGES = 5000;
const MAX_BODY = 4000;

export class ChatError extends Error {}

export interface ChatMessage {
  id: number;
  thread: string;
  from: number;
  fromName: string;
  body: string;
  ts: number;
  /** Czy to wiadomość pytającego konta. */
  mine: boolean;
}

export interface ChatThread {
  thread: string;
  kind: 'group' | 'dm';
  title: string;
  /** Dla DM: id drugiego konta; dla grupy null. */
  otherAccount: number | null;
  lastBody: string | null;
  lastTs: number | null;
  lastFromName: string | null;
  unread: number;
}

interface MsgRow {
  id: number;
  thread: string;
  from_account: number;
  body: string;
  ts: number;
}

/** Klucz wątku 1:1 — posortowana para id (ten sam dla obu stron). */
export function dmThread(a: number, b: number): string {
  const [x, y] = a < b ? [a, b] : [b, a];
  return `dm:${x}:${y}`;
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
    `);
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

  private toMsg(r: MsgRow, me: number): ChatMessage {
    return { id: r.id, thread: r.thread, from: r.from_account, fromName: this.name(r.from_account), body: r.body, ts: r.ts, mine: r.from_account === me };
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
    return { id: Number(info.lastInsertRowid), thread, from, fromName: this.name(from), body: text, ts, mine: true };
  }

  private trim(): void {
    this.db.sql.prepare('DELETE FROM chat_messages WHERE id NOT IN (SELECT id FROM chat_messages ORDER BY id DESC LIMIT ?)').run(MAX_MESSAGES);
  }

  /** Wiadomości wątku najstarsze→najnowsze (max `limit`); starsze niż id `before`, gdy podane. */
  messages(me: number, thread: string, before: number | null, limit = 50): ChatMessage[] {
    if (!this.canAccess(me, thread)) throw new ChatError('Brak dostępu do tej rozmowy.');
    const lim = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    const rows = (before && before > 0
      ? this.db.sql.prepare('SELECT * FROM chat_messages WHERE thread = ? AND id < ? ORDER BY id DESC LIMIT ?').all(thread, before, lim)
      : this.db.sql.prepare('SELECT * FROM chat_messages WHERE thread = ? ORDER BY id DESC LIMIT ?').all(thread, lim)) as unknown as MsgRow[];
    return rows.reverse().map((r) => this.toMsg(r, me));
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

  /** Lista wątków dla konta: grupa „wszyscy" na początku + po jednym DM na każde inne konto (aktywne najpierw). */
  threads(me: number): ChatThread[] {
    const g = this.lastOf(GROUP_THREAD);
    const group: ChatThread = {
      thread: GROUP_THREAD, kind: 'group', title: 'Wszyscy', otherAccount: null,
      lastBody: g?.body ?? null, lastTs: g?.ts ?? null, lastFromName: g ? this.name(g.from_account) : null,
      unread: this.unreadCount(me, GROUP_THREAD),
    };
    const dms: ChatThread[] = [];
    for (const acc of this.accounts.list()) {
      if (acc.id === me) continue;
      const thread = dmThread(me, acc.id);
      const last = this.lastOf(thread);
      dms.push({
        thread, kind: 'dm', title: acc.username, otherAccount: acc.id,
        lastBody: last?.body ?? null, lastTs: last?.ts ?? null, lastFromName: last ? this.name(last.from_account) : null,
        unread: this.unreadCount(me, thread),
      });
    }
    dms.sort((a, b) => (b.lastTs ?? 0) - (a.lastTs ?? 0) || a.title.localeCompare(b.title, 'pl'));
    return [group, ...dms];
  }
}
