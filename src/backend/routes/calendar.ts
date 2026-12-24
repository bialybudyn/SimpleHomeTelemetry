import { Router } from 'express';
import type { Backend } from '../context';
import type { CalendarConfig } from '../../app/models/calendar.models';

/** Kalendarz domowy: migawka (Pulpit/widget) + konfiguracja źródeł iCal (Ustawienia, zmiana tylko admin). */
export function calendarRouter(b: Backend): Router {
  const r = Router();
  const calendar = b.calendar;

  r.get('/api/calendar', (_req, res) => {
    res.json(calendar.snapshot());
  });

  // Konfiguracja bez sekretnych adresów iCal (url puste — panel wkleja nowy link, by zmienić).
  r.get('/api/calendar/config', (req, res) => {
    if (!req.account) return void res.status(401).json({ success: false, message: 'Wymagane logowanie.' });
    res.json(calendar.config());
  });

  r.put('/api/calendar/config', (req, res) => {
    if (req.account && req.account.role !== 'admin') {
      return void res.status(403).json({ success: false, message: 'Tylko administrator może zmieniać kalendarz.' });
    }
    const config = calendar.setConfig((req.body ?? {}) as Partial<CalendarConfig>);
    res.json({ success: true, config });
  });

  r.post('/api/calendar/refresh', async (req, res) => {
    if (!req.account) return void res.status(401).json({ success: false, message: 'Wymagane logowanie.' });
    const snapshot = await calendar.refreshNow();
    res.json({ success: true, snapshot });
  });

  return r;
}
