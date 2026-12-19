import { Router, type Response } from 'express';
import type { Backend } from '../context';
import { AlarmPinError } from '../alarm';

function fail(res: Response, err: unknown): void {
  if (err instanceof AlarmPinError) return void res.status(err.status).json({ success: false, message: err.message });
  console.warn('[ALARM] Błąd:', err);
  res.status(500).json({ success: false, message: 'Błąd alarmu.' });
}

/** Uzbrojenie domu i alarm: stan, przełącznik (rozbrojenie z PIN-em), ustawienia, PIN. */
export function armRouter(b: Backend): Router {
  const r = Router();
  r.get('/api/alarm/arm', (_req, res) => {
    res.json(b.arm.get());
  });
  r.post('/api/alarm/arm', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const armed = body['armed'];
    if (typeof armed !== 'boolean') return void res.status(400).json({ success: false, message: 'Podaj armed: true albo false.' });
    try {
      // Uzbroić może każdy; rozbroić tylko z PIN-em (gdy ustawiony)
      if (!armed && b.arm.armed()) await b.alarm.authorize(body['pin']);
      res.json({ success: true, state: b.arm.set(armed, 'panel') });
    } catch (err) {
      fail(res, err);
    }
  });
  r.get('/api/alarm/status', (_req, res) => {
    res.json({ arm: b.arm.get(), status: b.alarm.status(), config: b.alarm.config() });
  });
  r.put('/api/alarm/config', (req, res) => {
    try {
      res.json({ success: true, config: b.alarm.saveConfig(req.body ?? {}) });
    } catch (err) {
      fail(res, err);
    }
  });
  r.post('/api/alarm/silence', async (req, res) => {
    try {
      res.json({ success: true, status: await b.alarm.silence((req.body ?? {})['pin']) });
    } catch (err) {
      fail(res, err);
    }
  });
  r.put('/api/alarm/pin', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const pin = await b.alarm.setPin(body['pin'], body['current']);
      res.json({ success: true, pin });
    } catch (err) {
      fail(res, err);
    }
  });
  // zapomniany PIN: tylko administrator (auth.ts → ADMIN_ONLY)
  r.delete('/api/alarm/pin', (_req, res) => {
    b.alarm.resetPin();
    res.json({ success: true, pin: false });
  });
  return r;
}
