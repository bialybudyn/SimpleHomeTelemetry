import { Router } from 'express';
import type { Backend } from '../context';

const AUDIT_DEVICE = { ieee_address: 'system', friendly_name: 'System' };

/** Wersja panelu, sprawdzanie i uruchamianie aktualizacji z GitHuba. */
export function updateRouter(b: Backend): Router {
  const r = Router();

  r.get('/api/system/version', async (_req, res) => {
    res.json(await b.update.version());
  });

  r.get('/api/system/update/check', async (req, res) => {
    res.json(await b.update.check(req.query['force'] === '1'));
  });

  r.get('/api/system/update/status', (_req, res) => {
    res.json(b.update.status());
  });

  r.post('/api/system/update/run', async (_req, res) => {
    const v = await b.update.version();
    if (!v.updater) {
      return void res.status(400).json({
        success: false,
        message: 'Aktualizacja z panelu nie jest skonfigurowana. Uruchom raz ręcznie: git pull && sudo ./install.sh',
      });
    }
    try {
      const result = b.update.request();
      if (result.success) b.registry.audit('control', AUDIT_DEVICE, 'Zlecono aktualizację panelu z poziomu ustawień serwera.');
      res.status(result.success ? 200 : 409).json(result);
    } catch (err) {
      res.status(500).json({ success: false, message: err instanceof Error ? err.message : String(err) });
    }
  });

  return r;
}
