import { Router, type Response } from 'express';
import type { Backend } from '../context';
import { UptimeError } from '../uptime/service';

function fail(res: Response, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  res.status(err instanceof UptimeError ? 400 : 500).json({ success: false, message });
}

/** Zakładka Dostępność: monitory usług, łącze internetowe, pomiar prędkości. */
export function uptimeRouter(b: Backend): Router {
  const r = Router();
  const up = b.uptime;

  // Zgłoszenie monitora push — trasa publiczna (patrz isPublicPath), dostęp przez losowy token
  r.all('/api/uptime/push/:token', (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const ok = up.push(String(req.params['token']), { status: q['status'], msg: q['msg'], ping: q['ping'] });
    if (!ok) return void res.status(404).json({ ok: false, msg: 'Nieznany lub wyłączony monitor.' });
    res.json({ ok: true });
  });

  r.get('/api/uptime', (_req, res) => {
    res.json(up.overview());
  });

  r.post('/api/uptime/monitors', (req, res) => {
    try {
      const monitor = up.create(req.body);
      res.json({ success: true, monitor });
    } catch (err) {
      fail(res, err);
    }
  });

  r.put('/api/uptime/monitors/:id', (req, res) => {
    try {
      const monitor = up.update(req.params['id'], req.body);
      res.json({ success: true, monitor });
    } catch (err) {
      fail(res, err);
    }
  });

  r.delete('/api/uptime/monitors/:id', (req, res) => {
    if (!up.remove(req.params['id'])) return void res.status(404).json({ success: false, message: 'Nie ma takiego monitora.' });
    res.json({ success: true });
  });

  r.post('/api/uptime/monitors/:id/check', async (req, res) => {
    const m = up.get(req.params['id']);
    if (!m) return void res.status(404).json({ success: false, message: 'Nie ma takiego monitora.' });
    try {
      const beat = await up.checkNow(m);
      res.json({ success: true, beat, status: up.status(m) });
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/api/uptime/monitors/:id/history', (req, res) => {
    const m = up.get(req.params['id']);
    if (!m) return void res.status(404).json({ success: false, message: 'Nie ma takiego monitora.' });
    res.json({ beats: up.history(m.id, Number(req.query['hours']) || 24) });
  });

  r.get('/api/uptime/link/history', (req, res) => {
    res.json({ ...up.linkHistory(Number(req.query['hours']) || 24), outages: up.outages(100) });
  });

  r.post('/api/uptime/link/check', async (_req, res) => {
    try {
      res.json({ success: true, link: await up.checkLink() });
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/api/uptime/speedtests', (req, res) => {
    res.json({ results: up.speedResults(1000, Number(req.query['days']) || 30).reverse(), running: up.speedtestRunning });
  });

  r.post('/api/uptime/speedtest', async (_req, res) => {
    try {
      res.json({ success: true, result: await up.speedtest(true) });
    } catch (err) {
      fail(res, err);
    }
  });

  r.put('/api/uptime/settings', (req, res) => {
    try {
      res.json({ success: true, settings: up.updateSettings(req.body) });
    } catch (err) {
      fail(res, err);
    }
  });

  return r;
}
