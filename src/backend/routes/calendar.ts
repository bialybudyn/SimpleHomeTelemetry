import { Router } from 'express';
import type { Backend } from '../context';
import type { CalendarConfig } from '../../app/models/calendar.models';

/**
 * Kalendarz domowy **per konto**: każdy zalogowany użytkownik widzi i konfiguruje własne źródła iCal.
 * Konto 0 = tryb bez logowania (jeden użytkownik). Globalny middleware wymusza logowanie, gdy włączone.
 */
export function calendarRouter(b: Backend): Router {
  const r = Router();
  const calendar = b.calendar;

  r.get('/api/calendar', (req, res) => {
    res.json(calendar.snapshot(req.account?.id ?? 0));
  });

  // Konfiguracja konta bez sekretnych adresów iCal (url puste — panel wkleja nowy link, by zmienić).
  r.get('/api/calendar/config', (req, res) => {
    res.json(calendar.config(req.account?.id ?? 0));
  });

  r.put('/api/calendar/config', (req, res) => {
    const config = calendar.setConfig(req.account?.id ?? 0, (req.body ?? {}) as Partial<CalendarConfig>);
    res.json({ success: true, config });
  });

  r.post('/api/calendar/refresh', async (req, res) => {
    const snapshot = await calendar.refreshAccount(req.account?.id ?? 0);
    res.json({ success: true, snapshot });
  });

  return r;
}
