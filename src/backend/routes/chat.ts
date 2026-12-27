import { Router, type Request, raw } from 'express';
import { createReadStream } from 'node:fs';
import type { Backend } from '../context';
import { ChatError } from '../chat';
import type { ChatMediaKind } from '../../app/models/chat.models';

/** Największy dopuszczalny plik po stronie HTTP (ponad limit wideo, z zapasem na narzut). */
const MAX_UPLOAD_BYTES = 210 * 1024 * 1024;
const MEDIA_KINDS: ChatMediaKind[] = ['image', 'audio', 'video'];

/** Komunikator rodzinny: wątki, wiadomości, wysyłka, oznaczanie jako przeczytane. Wymaga zalogowania. */
export function chatRouter(b: Backend): Router {
  const r = Router();
  const me = (req: Request): number | null => (typeof req.account?.id === 'number' ? req.account.id : null);

  r.get('/api/chat/threads', (req, res) => {
    const id = me(req);
    if (id === null) return void res.status(403).json({ error: 'Czat wymaga zalogowania.' });
    res.json({ threads: b.chat.threads(id) });
  });

  r.get('/api/chat/messages', (req, res) => {
    const id = me(req);
    if (id === null) return void res.status(403).json({ error: 'Czat wymaga zalogowania.' });
    const thread = String(req.query['thread'] ?? '');
    const beforeRaw = req.query['before'];
    const before = beforeRaw != null && beforeRaw !== '' && Number.isFinite(Number(beforeRaw)) ? Number(beforeRaw) : null;
    const limit = Number(req.query['limit']) || 50;
    try {
      res.json({ messages: b.chat.messages(id, thread, before, limit) });
    } catch (e) {
      res.status(e instanceof ChatError ? 403 : 500).json({ error: e instanceof Error ? e.message : 'Błąd czatu.' });
    }
  });

  r.post('/api/chat/send', (req, res) => {
    const id = me(req);
    if (id === null) return void res.status(403).json({ error: 'Czat wymaga zalogowania.' });
    const body = (req.body ?? {}) as { thread?: unknown; body?: unknown };
    try {
      const msg = b.chat.send(id, String(body.thread ?? ''), String(body.body ?? ''));
      res.json({ message: msg });
    } catch (e) {
      res.status(e instanceof ChatError ? 400 : 500).json({ error: e instanceof Error ? e.message : 'Błąd czatu.' });
    }
  });

  r.post('/api/chat/read', (req, res) => {
    const id = me(req);
    if (id === null) return void res.status(403).json({ error: 'Czat wymaga zalogowania.' });
    const thread = String((req.body as { thread?: unknown } | undefined)?.thread ?? '');
    if (!b.chat.canAccess(id, thread)) return void res.status(403).json({ error: 'Brak dostępu do tej rozmowy.' });
    b.chat.markRead(id, thread);
    res.json({ ok: true });
  });

  /** Zajęte miejsce na media przez konto (do paska limitu w panelu). */
  r.get('/api/chat/usage', (req, res) => {
    const id = me(req);
    if (id === null) return void res.status(403).json({ error: 'Czat wymaga zalogowania.' });
    res.json({ used: b.chat.usage(id), quota: b.chat.quotaBytes() });
  });

  /**
   * Wysyłka załącznika: surowe bajty pliku w ciele, metadane w query (thread, kind, name, mime, caption).
   * Zdjęcia przychodzą już skompresowane z przeglądarki. Zwraca utworzoną wiadomość z załącznikiem.
   */
  r.post('/api/chat/upload', raw({ type: '*/*', limit: MAX_UPLOAD_BYTES }), (req, res) => {
    const id = me(req);
    if (id === null) return void res.status(403).json({ error: 'Czat wymaga zalogowania.' });
    const q = req.query;
    const thread = String(q['thread'] ?? '');
    const kind = String(q['kind'] ?? '') as ChatMediaKind;
    if (!MEDIA_KINDS.includes(kind)) return void res.status(400).json({ error: 'Nieznany rodzaj pliku.' });
    // Express rozkodowuje już wartości query, więc bierzemy je wprost.
    const name = typeof q['name'] === 'string' ? q['name'] : '';
    const mime = typeof q['mime'] === 'string' ? q['mime'] : '';
    const caption = typeof q['caption'] === 'string' ? q['caption'] : '';
    const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    try {
      const message = b.chat.addMedia(id, thread, kind, mime, name, bytes, caption);
      res.json({ message });
    } catch (e) {
      res.status(e instanceof ChatError ? 400 : 500).json({ error: e instanceof Error ? e.message : 'Błąd wysyłki.' });
    }
  });

  /** Pobranie załącznika (strumień). Dostęp: tylko uczestnik wątku (grupa = każdy domownik). */
  r.get('/api/chat/media/:id', (req, res) => {
    const id = me(req);
    if (id === null) return void res.status(403).json({ error: 'Czat wymaga zalogowania.' });
    const mediaId = Number(req.params['id']);
    if (!Number.isInteger(mediaId) || mediaId <= 0) return void res.status(400).json({ error: 'Zły identyfikator.' });
    const info = b.chat.mediaForDownload(id, mediaId);
    if (!info) return void res.status(404).json({ error: 'Nie znaleziono pliku.' });
    res.setHeader('Content-Type', info.mime || 'application/octet-stream');
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(info.name)}`);
    const stream = createReadStream(info.path);
    stream.on('error', () => {
      if (!res.headersSent) res.status(404).end();
      else res.end();
    });
    stream.pipe(res);
  });

  return r;
}
