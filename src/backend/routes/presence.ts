import { Router } from 'express';
import type { Backend } from '../context';
import type { PresenceConfig, PresenceReport } from '../../app/models/presence.models';

/** Obecność domowników: migawka (Pulpit) + ustawienia podsieci domowej (Ustawienia, tylko admin). */
export function presenceRouter(b: Backend): Router {
  const r = Router();
  const presence = b.presence;

  r.get('/api/presence', (_req, res) => {
    res.json(presence.snapshot());
  });

  r.get('/api/presence/config', (_req, res) => {
    res.json(presence.config());
  });

  // Podpowiedź podsieci domowej na podstawie adresu, z którego pyta panel (przycisk „Użyj mojej sieci”).
  r.get('/api/presence/suggest', (req, res) => {
    const ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const m = ip.match(/^(\d+)\.(\d+)\.(\d+)\.\d+$/);
    res.json({ ip, cidr: m ? `${m[1]}.${m[2]}.${m[3]}.0/24` : null });
  });

  // Raport obecności z aplikacji (GPS): wejście/wyjście z geofence i/lub pozycja na mapę.
  r.post('/api/presence/report', (req, res) => {
    if (!req.account) return void res.status(401).json({ success: false, message: 'Wymagane logowanie.' });
    const body = (req.body ?? {}) as PresenceReport;
    // Diagnostyka: potwierdza, że raport pozycji z aplikacji realnie dociera (konto + czy jest pozycja).
    console.log(`[PRESENCE/REPORT] konto=${req.account.id} sharing=${body.sharing} pozycja=${body.lat != null && body.lon != null}`);
    presence.report(req.account.id, body);
    // Telefon dostosowuje częstość odczytów GPS do odległości od domu
    res.json({ success: true, tracking: presence.trackingHint(req.account.id) });
  });

  r.put('/api/presence/config', (req, res) => {
    if (req.account && req.account.role !== 'admin') {
      return void res.status(403).json({ success: false, message: 'Tylko administrator może zmieniać ustawienia obecności.' });
    }
    const config = presence.setConfig((req.body ?? {}) as Partial<PresenceConfig>);
    res.json({ success: true, config });
  });

  return r;
}
