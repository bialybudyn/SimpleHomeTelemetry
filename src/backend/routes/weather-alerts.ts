import { Router } from 'express';
import type { Backend } from '../context';
import { WeatherAlertError, alertsSummary, powiatAt, powiatList } from '../weather/alerts';

const AUDIT_DEVICE = { ieee_address: 'weather_alerts', friendly_name: 'Ostrzeżenia IMGW' };

/** Ostrzeżenia IMGW dla powiatu domu: lista, ustawienia, wybór powiatu i odczyt na TV. */
export function weatherAlertsRouter(b: Backend): Router {
  const r = Router();

  r.get('/api/weather-alerts', (_req, res) => {
    res.json(b.weatherAlerts.info());
  });

  r.get('/api/weather-alerts/powiaty', (req, res) => {
    const lat = Number(req.query['lat']);
    const lon = Number(req.query['lon']);
    const near = Number.isFinite(lat) && Number.isFinite(lon) && req.query['lat'] !== undefined ? powiatAt(lat, lon) : null;
    res.json({ powiaty: powiatList(), near });
  });

  r.put('/api/weather-alerts', async (req, res) => {
    try {
      const s = await b.weatherAlerts.setSettings(req.body ?? {});
      b.registry.audit('control', AUDIT_DEVICE, `Ostrzeżenia IMGW: ${s.teryt ? b.weatherAlerts.info().powiat : 'wyłączone'}`);
      res.json({ success: true, ...b.weatherAlerts.info() });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(err instanceof WeatherAlertError ? 400 : 500).json({ success: false, message });
    }
  });

  /** Przeczytaj aktualne ostrzeżenia na telewizorach (przycisk w panelu). */
  r.post('/api/weather-alerts/say', async (_req, res) => {
    try {
      const out = await b.announcer.say(alertsSummary(b.weatherAlerts.active()), { title: 'Ostrzeżenia IMGW' });
      res.json({ success: true, targets: out.targets });
    } catch (err) {
      res.status(400).json({ success: false, message: err instanceof Error ? err.message : String(err) });
    }
  });

  return r;
}
