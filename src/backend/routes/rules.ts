import { validOffset } from '../../app/models/snapshot-calibration.models';
import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import type { Backend } from '../context';
import { APPROACH_RADIUS_M, MAX_ACTION_DELAY_SEC, MAX_MIN_AWAY_MIN, MAX_SUN_OFFSET_MIN, DEFAULT_SCENE_ICON, SCENE_ICONS, SCENE_MAX_MIN, type Automation, type SceneEnd, type SceneEndCondition } from '../../app/models/automation.models';

const OPS = new Set(['<', '<=', '>', '>=', '==', '!=', 'changed']);

/** Automatyczny koniec sceny: odczyty urządzeń i limit czasu. */
function validateEnd(raw: unknown): { value: SceneEnd } | { error: string } {
  const u = raw as Record<string, unknown>;
  const maxMin = Math.round(Number(u['maxMin'] ?? SCENE_MAX_MIN.default));
  if (!Number.isFinite(maxMin) || maxMin < SCENE_MAX_MIN.min || maxMin > SCENE_MAX_MIN.max) return { error: `Limit czasu sceny: od ${SCENE_MAX_MIN.min} do ${SCENE_MAX_MIN.max} min.` };
  const items: SceneEndCondition[] = [];
  for (const c of (Array.isArray(u['items']) ? u['items'] : []).slice(0, 10) as Record<string, unknown>[]) {
    if (typeof c?.['deviceId'] !== 'string' || !c['deviceId'] || typeof c['attribute'] !== 'string' || !c['attribute']) return { error: 'Wybierz czujnik, który kończy scenę.' };
    const op = String(c['op']);
    if (!OPS.has(op) || op === 'changed') return { error: 'Koniec sceny: nieprawidłowe porównanie.' };
    const numeric = op.startsWith('<') || op.startsWith('>');
    const text = typeof c['value'] === 'string' ? c['value'].trim().replace(',', '.') : c['value'];
    if (text === '' || text === undefined || text === null || (numeric && !Number.isFinite(Number(text)))) return { error: 'Koniec sceny: podaj wartość.' };
    items.push({ kind: 'device_state', deviceId: c['deviceId'], attribute: c['attribute'], op: op as SceneEndCondition['op'], value: numeric ? Number(text) : (text as string | number | boolean) });
  }
  return { value: { logic: u['logic'] === 'AND' ? 'AND' : 'OR', items, maxMin } };
}

/** Walidacja kształtu automatyzacji z żądania (dane z UI/zewnątrz — nie ufamy im). */
export function validateAutomation(body: unknown): { ok: true; value: Omit<Automation, 'id'> } | { ok: false; error: string } {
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
  } else if (kind === 'motion') {
    const ids = Array.isArray(trigger?.['deviceIds']) ? (trigger!['deviceIds'] as unknown[]).filter((x): x is string => typeof x === 'string' && !!x) : [];
    if (!ids.length) return { ok: false, error: 'Wybierz co najmniej jeden czujnik ruchu.' };
    trigger!['deviceIds'] = [...new Set(ids)].slice(0, 50);
  } else if (kind === 'storm_near') {
    // bez parametrów: promień z ustawień alarmu burzowego
  } else if (kind === 'weather_warning') {
    if (![1, 2, 3].includes(Number(trigger?.['minLevel']))) return { ok: false, error: 'Wybierz stopień ostrzeżenia (1–3).' };
    trigger!['minLevel'] = Number(trigger!['minLevel']);
    trigger!['match'] = String(trigger?.['match'] ?? '').trim().slice(0, 40);
  } else if (kind === 'arm') {
    trigger!['armed'] = trigger?.['armed'] === true;
  } else if (kind === 'manual') {
    // bez parametrów: uruchamia przycisk na Pulpicie albo głos
  } else if (kind === 'alarm') {
    // bez parametrów: czujniki w ustawieniach alarmu
  } else if (kind === 'sun') {
    if (trigger?.['event'] !== 'sunrise' && trigger?.['event'] !== 'sunset') return { ok: false, error: 'Nieprawidłowe zdarzenie słoneczne.' };
  } else if (kind === 'presence') {
    const t = trigger as Record<string, unknown>;
    if (t['who'] !== 'anyone' && !(Number.isInteger(Number(t['who'])) && Number(t['who']) > 0)) return { ok: false, error: 'Wybierz osobę.' };
    if (t['who'] !== 'anyone') t['who'] = Number(t['who']);
    if (!['arrive', 'leave', 'approach'].includes(String(t['event']))) return { ok: false, error: 'Wybierz: przyjście, wyjście albo podjazd.' };
    const away = Number(t['minAwayMin'] ?? 0);
    if (!Number.isFinite(away) || away < 0 || away > MAX_MIN_AWAY_MIN) return { ok: false, error: `Czas poza domem: od 0 do ${MAX_MIN_AWAY_MIN} min.` };
    if (t['event'] !== 'leave' && Math.round(away)) t['minAwayMin'] = Math.round(away);
    else delete t['minAwayMin'];
    if (t['event'] === 'approach') {
      const r = Number(t['radiusM'] ?? APPROACH_RADIUS_M.default);
      if (!Number.isFinite(r) || r < APPROACH_RADIUS_M.min || r > APPROACH_RADIUS_M.max) return { ok: false, error: `Odległość od domu: od ${APPROACH_RADIUS_M.min} do ${APPROACH_RADIUS_M.max} m.` };
      t['radiusM'] = Math.round(r);
    } else delete t['radiusM'];
  } else {
    return { ok: false, error: 'Nieprawidłowy typ wyzwalacza.' };
  }
  const actions = Array.isArray(b['actions']) ? (b['actions'] as unknown[]) : [];
  if (actions.length === 0) return { ok: false, error: 'Dodaj co najmniej jedną akcję.' };
  for (const act of actions as Record<string, unknown>[]) {
    if (act && typeof act === 'object' && act['delaySec'] !== undefined) {
      const delay = Number(act['delaySec']);
      if (!Number.isFinite(delay) || delay < 0 || delay > MAX_ACTION_DELAY_SEC) return { ok: false, error: `Opóźnienie akcji: od 0 do ${MAX_ACTION_DELAY_SEC} s.` };
      if (delay >= 1) act['delaySec'] = Math.round(delay);
      else delete act['delaySec'];
    }
  }
  for (const act of actions as Record<string, unknown>[]) {
    if (act?.['kind'] !== 'cctv_ptz') continue;
    if (!act['cameraId']) return { ok: false, error: 'Wybierz kamerę w akcji obrotu.' };
    if (!['preset', 'tour', 'stop_tour', 'home'].includes(String(act['op']))) return { ok: false, error: 'Nieznane polecenie obrotu kamery.' };
    if ((act['op'] === 'preset' || act['op'] === 'tour') && !act['target']) return { ok: false, error: 'Wybierz pozycję albo trasę kamery.' };
    const ret = Number(act['returnAfterSec'] ?? 0);
    if (!Number.isFinite(ret) || ret < 0 || ret > 86_400) return { ok: false, error: 'Powrót kamery: od 0 do 86400 s.' };
    if (act['op'] === 'preset' && ret > 0) act['returnAfterSec'] = Math.round(ret);
    else delete act['returnAfterSec'];
    if (act['op'] === 'preset' && act['snapshot'] === true) act['snapshot'] = true;
    else delete act['snapshot'];
    const at = act['snapshot'] ? validOffset(act['snapshotOffsetMs']) : null;
    if (at !== null) act['snapshotOffsetMs'] = at;
    else delete act['snapshotOffsetMs'];
  }
  for (const act of actions as Record<string, unknown>[]) {
    if (act?.['kind'] === 'arm') act['armed'] = act['armed'] === true;
    if (act?.['kind'] === 'floor_power') {
      if (typeof act['floor'] !== 'string' || !act['floor'].trim()) return { ok: false, error: 'Wybierz piętro w akcji.' };
      act['floor'] = act['floor'].trim().slice(0, 30);
      act['on'] = act['on'] === true;
      act['what'] = act['what'] === 'all' ? 'all' : 'lights';
    }
    if (act?.['kind'] === 'telegram_photo') {
      const ids = Array.isArray(act['cameraIds']) ? [...new Set((act['cameraIds'] as unknown[]).filter((x): x is string => typeof x === 'string' && !!x))].slice(0, 20) : [];
      if (!ids.length) return { ok: false, error: 'Wybierz co najmniej jedną kamerę do zdjęcia na Telegram.' };
      act['cameraIds'] = ids;
      act['caption'] = typeof act['caption'] === 'string' ? act['caption'].trim().slice(0, 200) : '';
      const raw = (act['offsets'] ?? {}) as Record<string, unknown>;
      const offsets = Object.fromEntries(ids.flatMap((id) => { const ms = validOffset(raw[id]); return ms === null ? [] : [[id, ms]]; }));
      if (Object.keys(offsets).length) act['offsets'] = offsets;
      else delete act['offsets'];
    }
    if (act?.['kind'] === 'cctv_alarm') {
      if (typeof act['cameraId'] !== 'string' || !act['cameraId']) return { ok: false, error: 'Wybierz kamerę w akcji alarmu.' };
      act['on'] = act['on'] === true;
    }
  }
  let active: Automation['active'];
  const aw = b['active'] as Record<string, unknown> | undefined;
  if (aw && aw['mode'] === 'window') {
    const hhmm = /^([01]?\d|2[0-3]):[0-5]\d$/;
    if (!hhmm.test(String(aw['from'])) || !hhmm.test(String(aw['to']))) return { ok: false, error: 'Harmonogram zadziałania: podaj godziny od i do.' };
    const days = Array.isArray(aw['days']) ? [...new Set((aw['days'] as unknown[]).map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort() : [];
    active = { mode: 'window', from: String(aw['from']), to: String(aw['to']), days };
  }
  const conditions =
    b['conditions'] && typeof b['conditions'] === 'object'
      ? (b['conditions'] as Automation['conditions'])
      : { logic: 'AND' as const, items: [] };
  for (const c of (Array.isArray(conditions.items) ? conditions.items : []) as unknown as Record<string, unknown>[]) {
    if (c?.['kind'] !== 'sun') continue;
    if (c['is'] !== 'dark' && c['is'] !== 'light') return { ok: false, error: 'Warunek słońca: wybierz „po zachodzie” albo „za dnia”.' };
    const off = Number(c['offsetMin'] ?? 0);
    if (!Number.isFinite(off) || Math.abs(off) > MAX_SUN_OFFSET_MIN) return { ok: false, error: `Zapas przy warunku słońca: od −${MAX_SUN_OFFSET_MIN} do ${MAX_SUN_OFFSET_MIN} min.` };
    if (Math.round(off)) c['offsetMin'] = Math.round(off);
    else delete c['offsetMin'];
  }
  // Przycisk sceny wykonuje same akcje — przy wyzwalaczu „tylko przyciskiem” warunki i harmonogram nic by nie robiły
  const manual = kind === 'manual';
  const scene = b['scene'] as Record<string, unknown> | null | undefined;
  let until: SceneEnd | null = null;
  if (scene && typeof scene === 'object' && b['until'] && typeof b['until'] === 'object') {
    const end = validateEnd(b['until']);
    if ('error' in end) return { ok: false, error: end.error };
    until = end.value;
  }
  const value: Omit<Automation, 'id'> = {
    name,
    enabled: b['enabled'] !== false,
    trigger: trigger as Automation['trigger'],
    conditions: manual ? { logic: 'AND', items: [] } : conditions,
    actions: actions as Automation['actions'],
    active: manual ? undefined : active,
    cooldownSec: typeof b['cooldownSec'] === 'number' ? b['cooldownSec'] : undefined,
    scene: scene && typeof scene === 'object' ? { icon: SCENE_ICONS.some((i) => i.icon === scene['icon']) ? String(scene['icon']) : DEFAULT_SCENE_ICON } : null,
    until,
    armedOnly: b['armedOnly'] === true && !manual ? true : undefined,
    cancelOnRevert: typeof b['cancelOnRevert'] === 'boolean' ? (b['cancelOnRevert'] as boolean) : undefined,
    room: typeof b['room'] === 'string' && b['room'].trim() ? b['room'].trim().replace(/\s+/g, ' ').slice(0, 40) : null,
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
    res.json({ automations: rules.list(), location: rules.getLocation(), running: rules.scenes.list() });
  });

  r.post('/api/automations', (req, res) => {
    const v = validateAutomation(req.body);
    if (!v.ok) return void res.status(400).json({ success: false, message: v.error });
    const automation = rules.create({ id: randomUUID(), ...v.value, room: b.rooms.ensure(v.value.room ?? null) });
    res.json({ success: true, automation });
  });

  r.put('/api/automations/:id', (req, res) => {
    const id = String(req.params['id'] ?? '');
    if (!rules.get(id)) return void res.status(404).json({ success: false, message: 'Nie znaleziono automatyzacji.' });
    const v = validateAutomation(req.body);
    if (!v.ok) return void res.status(400).json({ success: false, message: v.error });
    const automation = rules.update(id, { ...v.value, room: b.rooms.ensure(v.value.room ?? null) });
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

  /** Koniec trwającej sceny na żądanie (ponowne naciśnięcie przycisku). */
  r.post('/api/automations/:id/stop', async (req, res) => {
    res.json({ success: await rules.scenes.stop(String(req.params['id'] ?? ''), 'przerwano przyciskiem') });
  });

  return r;
}
