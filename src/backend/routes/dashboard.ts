import { Router } from 'express';
import type { Backend } from '../context';
import { normalizeLayout, type DashboardLayout } from '../../app/models/dashboard.models';

/** Układ Pulpitu per konto (konto 0 = panel bez logowania). `null` = konto jeszcze nic nie układało. */
export function dashboardRouter(b: Backend): Router {
  const r = Router();
  const key = (id: number | undefined) => `dashboard.layout:${id ?? 0}`;

  r.get('/api/dashboard/layout', (req, res) => {
    const saved = b.db.getSetting<DashboardLayout | null>(key(req.account?.id), null);
    res.json({ layout: saved ? normalizeLayout(saved) : null });
  });

  r.put('/api/dashboard/layout', (req, res) => {
    const layout = normalizeLayout(req.body);
    b.db.setSetting(key(req.account?.id), layout);
    res.json({ layout });
  });

  return r;
}
