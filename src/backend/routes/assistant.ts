import express, { Router, type Request, type Response } from 'express';
import type { Backend } from '../context';
import { clientIp } from '../auth';
import { AssistantError } from '../ai/assistant';
import { AiToolError, type AiCaller } from '../ai/tools';

const LOOPBACK = new Set(['127.0.0.1', '::1']);

/**
 * Wtyczka do aplikacji Claude (scripts/panel-mcp.mjs). Rejestrowana PRZED logowaniem, bo ma własny token;
 * przyjmuje tylko połączenia z tego samego serwera i daje tylko funkcje AI.
 */
export function assistantPluginRouter(b: Backend): Router {
  const r = Router();
  const caller: AiCaller = { role: 'admin', access: null, source: 'plugin' };
  const guard = (req: Request, res: Response): boolean => {
    if (LOOPBACK.has(clientIp(req)) && !req.headers['x-forwarded-for'] && b.ai.pluginToken.matches(req.headers.authorization)) return true;
    res.status(401).json({ error: 'Brak dostępu.' });
    return false;
  };

  r.get('/api/ai-plugin/tools', (req, res) => {
    if (!guard(req, res)) return;
    res.json({ tools: b.ai.tools.list(caller) });
  });

  r.post('/api/ai-plugin/tools/:name', (req, res, next) => void (guard(req, res) && next()), express.json({ limit: '64kb' }), (req, res) => {
    b.ai.assistant.pluginUsedAt = Date.now();
    try {
      res.json({ result: b.ai.tools.call(String(req.params['name']), req.body, caller) });
    } catch (err) {
      if (!(err instanceof AiToolError)) console.warn('[AI] Wtyczka:', err instanceof Error ? err.message : String(err));
      res.status(err instanceof AiToolError ? 400 : 500).json({ error: err instanceof AiToolError ? err.message : 'Błąd funkcji w panelu.' });
    }
  });

  return r;
}

/** Asystent w czacie panelu, jego ustawienia (admin) i szkice automatyzacji (konta bez ograniczeń). */
export function assistantRouter(b: Backend): Router {
  const r = Router();
  const a = b.ai.assistant;
  // Panel bez kont: wszyscy są administratorem i mają jedną wspólną rozmowę
  const me = (req: Request) => req.account ?? { id: 0, role: 'admin' as const, access: null };
  const admin = (req: Request, res: Response): boolean => {
    if (me(req).role === 'admin') return true;
    res.status(403).json({ message: 'Ustawienia asystenta zmienia administrator.' });
    return false;
  };
  const fail = (res: Response, err: unknown) => {
    const known = err instanceof AssistantError;
    if (!known) console.warn('[AI] Ustawienia:', err instanceof Error ? err.message : String(err));
    res.status(known ? 400 : 500).json({ message: known ? err.message : 'Błąd panelu.' });
  };

  r.get('/api/assistant', (req, res) => void res.json(a.thread(me(req).id)));

  r.post('/api/assistant/ask', (req, res) => {
    try {
      void a.ask(me(req), (req.body as { text?: unknown } | undefined)?.text);
      res.status(202).json(a.thread(me(req).id));
    } catch (err) {
      fail(res, err);
    }
  });

  r.delete('/api/assistant', (req, res) => {
    a.reset(me(req).id);
    res.json(a.thread(me(req).id));
  });

  r.get('/api/assistant/config', (req, res) => {
    if (admin(req, res)) res.json(a.config());
  });

  r.put('/api/assistant/config', async (req, res) => {
    if (!admin(req, res)) return;
    try {
      res.json(await a.update(req.body));
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/api/automation-drafts', (_req, res) => void res.json({ drafts: b.ai.drafts.list() }));
  r.delete('/api/automation-drafts/:id', (req, res) => void res.json({ success: b.ai.drafts.remove(String(req.params['id'])) }));

  return r;
}
