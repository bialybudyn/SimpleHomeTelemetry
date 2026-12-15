import { Router } from 'express';
import type { Backend } from '../context';
import { WeatherAlertError, alertsSummary, powiatAt, powiatList } from '../weather/alerts';
import { StormError } from '../weather/storm';
import { lightningTileTemplate } from '../weather/lightning';
import type { StormMapData } from '../../app/models/storm.models';

const AUDIT_DEVICE = { ieee_address: 'weather_alerts', friendly_name: 'Ostrzeżenia IMGW' };
const STORM_DEVICE = { ieee_address: 'storm_alarm', friendly_name: 'Alarm burzowy' };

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

/** Alarm burzowy (wyładowania PERUN) i dane do mapy. */
export function stormRouter(b: Backend): Router {
  const r = Router();
  const fail = (res: import('express').Response, err: unknown) =>
    res.status(err instanceof StormError ? 400 : 500).json({ success: false, message: err instanceof Error ? err.message : String(err) });

  r.get('/api/storm', (_req, res) => {
    res.json(b.storm.status());
  });

  r.put('/api/storm', (req, res) => {
    try {
      const s = b.storm.setSettings(req.body ?? {});
      b.registry.audit('control', STORM_DEVICE, `Alarm burzowy: ${s.enabled ? `włączony, ${s.radiusKm} km` : 'wyłączony'}`);
      res.json({ success: true, ...b.storm.status() });
    } catch (err) {
      fail(res, err);
    }
  });

  r.put('/api/storm/home', (req, res) => {
    try {
      const body = (req.body ?? {}) as { lat?: unknown; lon?: unknown };
      b.storm.setHome(body.lat, body.lon);
      b.registry.audit('control', STORM_DEVICE, 'Zapisano położenie domu');
      void b.storm.check();
      res.json({ success: true, ...b.storm.status() });
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/api/storm/map', async (_req, res) => {
    try {
      const stamps = await b.storm.source.recentStamps(6);
      const rdt = await b.storm.source.rdt().catch(() => null);
      const st = b.storm.status();
      const iso = (s: string) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:00Z`;
      const data: StormMapData = {
        tiles: stamps.map((s) => ({ time: iso(s), url: lightningTileTemplate(s) })),
        rdt,
        home: st.home ? { lat: st.home.lat, lon: st.home.lon } : null,
        radiusKm: st.settings.enabled ? st.settings.radiusKm : null,
      };
      res.json(data);
    } catch (err) {
      fail(res, err);
    }
  });

  return r;
}
