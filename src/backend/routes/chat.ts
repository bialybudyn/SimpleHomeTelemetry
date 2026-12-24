import { Router, type Request } from 'express';
import type { Backend } from '../context';
import { ChatError } from '../chat';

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

  return r;
}
