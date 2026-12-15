import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import type { Backend } from '../context';
import type { Automation } from '../../app/models/automation.models';

const OPS = new Set(['<', '<=', '>', '>=', '==', '!=', 'changed']);

/** Walidacja kształtu automatyzacji z żądania (dane z UI/zewnątrz — nie ufamy im). */
function validate(body: unknown): { ok: true; value: Omit<Automation, 'id'> } | { ok: false; error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const name = typeof b['name'] === 'string' ? b['name'].trim() : '';
  if (!name) return { ok: false, error: 'Nazwa jest wymagana.' };
  const trigger = b['trigger'] as Record<string, unknown> | undefined;
  const kind = trigger?.['kind'];
  if (kind === 'device_state' || kind === 'inverter') {
    if (!OPS.has(String(trigger?.['op']))) return { ok: false, error: 'Nieprawidłowy operator wyzwalacza.' };
  } else if (kind === 'schedule') {
    if (!/^\d{1,2}:\d{2}$/.test(String(trigger?.['time']))) return { ok: false, error: 'Nieprawidłowa godzina harmonogramu.' };
  } else if (kind === 'button') {
    if (typeof trigger?.['deviceId'] !== 'string' || !trigger['deviceId']) return { ok: false, error: 'Wybierz przycisk.' };
    if (typeof trigger?.['action'] !== 'string' || !/^[a-z0-9_]{1,30}$/i.test(trigger['action'])) return { ok: false, error: 'Wybierz rodzaj kliknięcia.' };
  } else if (kind === 'storm_near') {
    // bez parametrów: promień z ustawień alarmu burzowego
  } else if (kind === 'weather_warning') {
    if (![1, 2, 3].includes(Number(trigger?.['minLevel']))) return { ok: false, error: 'Wybierz stopień ostrzeżenia (1–3).' };
    trigger!['minLevel'] = Number(trigger!['minLevel']);
    trigger!['match'] = String(trigger?.['match'] ?? '').trim().slice(0, 40);
  } else if (kind === 'sun') {
    if (trigger?.['event'] !== 'sunrise' && trigger?.['event'] !== 'sunset') return { ok: false, error: 'Nieprawidłowe zdarzenie słoneczne.' };
  } else {
    return { ok: false, error: 'Nieprawidłowy typ wyzwalacza.' };
  }
  const actions = Array.isArray(b['actions']) ? (b['actions'] as unknown[]) : [];
  if (actions.length === 0) return { ok: false, error: 'Dodaj co najmniej jedną akcję.' };
  for (const act of actions as Record<string, unknown>[]) {
    if (act?.['kind'] !== 'cctv_ptz') continue;
    if (!act['cameraId']) return { ok: false, error: 'Wybierz kamerę w akcji obrotu.' };
    if (!['preset', 'tour', 'stop_tour', 'home'].includes(String(act['op']))) return { ok: false, error: 'Nieznane polecenie obrotu kamery.' };
    if ((act['op'] === 'preset' || act['op'] === 'tour') && !act['target']) return { ok: false, error: 'Wybierz pozycję albo trasę kamery.' };
  }
  const conditions =
    b['conditions'] && typeof b['conditions'] === 'object'
      ? (b['conditions'] as Automation['conditions'])
      : { logic: 'AND' as const, items: [] };
  const value: Omit<Automation, 'id'> = {
    name,
    enabled: b['enabled'] !== false,
    trigger: trigger as Automation['trigger'],
    conditions,
    actions: actions as Automation['actions'],
    cooldownSec: typeof b['cooldownSec'] === 'number' ? b['cooldownSec'] : undefined,
    lastRun: null,
    lastResult: null,
  };
  return { ok: true, value };
}

/** Automatyzacje (reguły): CRUD + ręczne uruchomienie. */
export function rulesRouter(b: Backend): Router {
  const r = Router();
  const rules = b.rules;

  r.get('/api/automations', (_req, res) => {
    res.json({ automations: rules.list(), location: rules.getLocation() });
  });

  r.post('/api/automations', (req, res) => {
    const v = validate(req.body);
    if (!v.ok) return void res.status(400).json({ success: false, message: v.error });
    const automation = rules.create({ id: randomUUID(), ...v.value });
    res.json({ success: true, automation });
  });

  r.put('/api/automations/:id', (req, res) => {
    const id = String(req.params['id'] ?? '');
    if (!rules.get(id)) return void res.status(404).json({ success: false, message: 'Nie znaleziono automatyzacji.' });
    const v = validate(req.body);
    if (!v.ok) return void res.status(400).json({ success: false, message: v.error });
    const automation = rules.update(id, v.value);
    res.json({ success: true, automation });
  });

  r.delete('/api/automations/:id', (req, res) => {
    const ok = rules.remove(String(req.params['id'] ?? ''));
    res.status(ok ? 200 : 404).json({ success: ok });
  });

  r.post('/api/automations/:id/run', async (req, res) => {
    const out = await rules.runNow(String(req.params['id'] ?? ''));
    res.status(out.success ? 200 : 404).json(out);
  });

  return r;
}
