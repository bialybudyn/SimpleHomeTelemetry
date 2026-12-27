/** Komunikator rodzinny — typy współdzielone przez backend i frontend. */

export const GROUP_THREAD = 'group';

export type ChatMediaKind = 'image' | 'audio' | 'video';

/** Załącznik wiadomości (zdjęcie/audio/wideo). Treść pliku pobierana z /api/chat/media/:id. */
export interface ChatMedia {
  id: number;
  kind: ChatMediaKind;
  mime: string;
  name: string;
  /** Rozmiar w bajtach (po kompresji dla zdjęć). */
  size: number;
}

export interface ChatMessage {
  id: number;
  thread: string;
  /** Id konta-nadawcy. */
  from: number;
  /** Nazwa konta-nadawcy (username). */
  fromName: string;
  body: string;
  ts: number;
  /** Czy to wiadomość pytającego konta. */
  mine: boolean;
  /** Załącznik (jeden na wiadomość) albo null. */
  media?: ChatMedia | null;
}

export interface ChatThread {
  thread: string;
  kind: 'group' | 'dm';
  /** „Wszyscy" dla grupy, username drugiej strony dla DM. */
  title: string;
  /** Dla DM: id drugiego konta; dla grupy null. */
  otherAccount: number | null;
  lastBody: string | null;
  lastTs: number | null;
  lastFromName: string | null;
  unread: number;
}

/** Klucz wątku 1:1 — posortowana para id (ten sam dla obu stron). */
export function dmThread(a: number, b: number): string {
  const [x, y] = a < b ? [a, b] : [b, a];
  return `dm:${x}:${y}`;
}
