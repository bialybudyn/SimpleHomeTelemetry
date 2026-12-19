import { Router } from 'express';
import type { Backend } from '../context';

/** Uzbrojenie domu: stan i przełącznik (przycisk na Pulpicie). */
export function armRouter(b: Backend): Router {
  const r = Router();
  r.get('/api/alarm/arm', (_req, res) => {
    res.json(b.arm.get());
  });
  r.post('/api/alarm/arm', (req, res) => {
    const armed = (req.body ?? {})['armed'];
    if (typeof armed !== 'boolean') return void res.status(400).json({ success: false, message: 'Podaj armed: true albo false.' });
    res.json({ success: true, state: b.arm.set(armed, 'panel') });
  });
  r.get('/api/alarm/status', (_req, res) => {
    res.json({ arm: b.arm.get(), status: b.alarm.status(), config: b.alarm.config() });
  });
  r.put('/api/alarm/config', (req, res) => {
    res.json({ success: true, config: b.alarm.saveConfig(req.body ?? {}) });
  });
  r.post('/api/alarm/silence', (_req, res) => {
    res.json({ success: true, status: b.alarm.silence() });
  });
  return r;
}
