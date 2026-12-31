import { Router, type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import type { Backend } from '../context';
import { newHeatingController, type HeatingController } from '../../app/models/heating.models';
import type { SwitchLink, SwitchLinkRule } from '../../app/models/switch-link.models';
import { sanitizeController } from '../heating/logic';

const MODES = new Set(['toggle', 'on', 'off', 'follow', 'mirror']);

function sanitizeLink(body: unknown): { ok: true; value: Omit<SwitchLink, 'id'> } | { ok: false; error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const name = typeof b['name'] === 'string' ? b['name'].trim().slice(0, 80) : '';
  if (!name) return { ok: false, error: 'Podaj nazwę.' };
  const sourceId = typeof b['sourceId'] === 'string' ? b['sourceId'] : '';
  if (!sourceId) return { ok: false, error: 'Wybierz włącznik.' };
  const targetIds = Array.isArray(b['targetIds']) ? (b['targetIds'] as unknown[]).filter((x): x is string => typeof x === 'string' && !!x && x !== sourceId) : [];
  if (targetIds.length === 0) return { ok: false, error: 'Wybierz co najmniej jeden sterownik.' };
  const rules: SwitchLinkRule[] = [];
  for (const raw of Array.isArray(b['rules']) ? (b['rules'] as Record<string, unknown>[]) : []) {
    const t = (raw?.['trigger'] ?? {}) as Record<string, unknown>;
    const mode = String(raw?.['mode']);
    if (!MODES.has(mode)) continue;
    if (t['kind'] === 'action' && typeof t['action'] === 'string' && t['action'].trim()) {
      rules.push({ trigger: { kind: 'action', action: t['action'].trim().slice(0, 40) }, mode: mode as SwitchLinkRule['mode'] });
    } else if (t['kind'] === 'state') {
      rules.push({ trigger: { kind: 'state' }, mode: mode as SwitchLinkRule['mode'] });
    }
  }
  if (rules.length === 0) return { ok: false, error: 'Dodaj co najmniej jedną regułę.' };
  return { ok: true, value: { name, enabled: b['enabled'] !== false, sourceId, targetIds, rules, zigbeeBound: b['zigbeeBound'] === true } };
}

/** Szablony automatyzacji: piec (regulator) i włącznik → sterownik dopuszkowy. */
export function heatingRouter(b: Backend): Router {
  const r = Router();
  const heating = b.heating;
  const links = b.switchLinks;

  // Nastawę pieca (tworzenie, konfiguracja, sterowanie, źródło czujnika) zmienia TYLKO admin.
  // Pozostałe konta mają podgląd (GET) — nastawę wybiera admin i propaguje się na wszystkich.
  const requireAdmin = (req: Request, res: Response): boolean => {
    if ((req.account?.role ?? 'admin') !== 'admin') {
      res.status(403).json({ success: false, message: 'Ustawienia ogrzewania może zmieniać tylko administrator.' });
      return false;
    }
    return true;
  };

  // --- Piec ---
  r.get('/api/heating', (_req, res) => {
    res.json({ controllers: heating.list(), statuses: heating.statuses(), fireplace: heating.fireplace() });
  });

  // --- Kominek (przed /:id, żeby „fireplace” nie było brane za id pieca) ---
  r.get('/api/heating/fireplace', (_req, res) => {
    res.json({ success: true, fireplace: heating.fireplace() });
  });

  r.post('/api/heating/fireplace', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const fireplace = await heating.startFireplace({
        temp: Number(body['temp']),
        minutes: Number(body['minutes']),
        ...(typeof body['pauseBoiler'] === 'boolean' ? { pauseBoiler: body['pauseBoiler'] } : {}),
      });
      res.json({ success: true, fireplace, statuses: heating.statuses() });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(err instanceof RangeError ? 400 : 500).json({ success: false, message });
    }
  });

  r.delete('/api/heating/fireplace', async (_req, res) => {
    const fireplace = await heating.stopFireplace();
    res.json({ success: true, fireplace, statuses: heating.statuses() });
  });

  r.post('/api/heating', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const v = sanitizeController(req.body, newHeatingController());
    if (!v.ok) return void res.status(400).json({ success: false, message: v.error });
    if (heating.list().some((c) => c.boilerId === v.value.boilerId)) {
      return void res.status(400).json({ success: false, message: 'Ten przekaźnik steruje już innym piecem.' });
    }
    const controller = heating.create({ id: randomUUID(), ...v.value });
    await heating.evaluateAll();
    res.json({ success: true, controller, status: heating.statuses().find((s) => s.id === controller.id) ?? null });
  });

  r.put('/api/heating/:id', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const id = String(req.params['id'] ?? '');
    const cur = heating.get(id);
    if (!cur) return void res.status(404).json({ success: false, message: 'Nie znaleziono.' });
    const v = sanitizeController({ ...cur, ...(req.body ?? {}) }, cur);
    if (!v.ok) return void res.status(400).json({ success: false, message: v.error });
    if (heating.list().some((c) => c.id !== id && c.boilerId === v.value.boilerId)) {
      return void res.status(400).json({ success: false, message: 'Ten przekaźnik steruje już innym piecem.' });
    }
    const controller = await heating.update(id, v.value);
    res.json({ success: true, controller, status: heating.statuses().find((s) => s.id === id) ?? null });
  });

  r.delete('/api/heating/:id', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const ok = await heating.remove(String(req.params['id'] ?? ''));
    res.status(ok ? 200 : 404).json({ success: ok });
  });

  /** Szybkie sterowanie z okienka: tryb, boost, urlop. */
  r.post('/api/heating/:id/control', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const id = String(req.params['id'] ?? '');
    const c = heating.get(id);
    if (!c) return void res.status(404).json({ success: false, message: 'Nie znaleziono.' });
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: Partial<HeatingController> = {};
    if (body['mode'] !== undefined) {
      if (!['auto', 'manual', 'off'].includes(String(body['mode']))) return void res.status(400).json({ success: false, message: 'Nieznany tryb.' });
      patch.mode = body['mode'] as HeatingController['mode'];
      patch.vacationUntil = null;
    }
    if (body['manualTemp'] !== undefined) patch.manualTemp = Number(body['manualTemp']);
    // Szybka zmiana źródła zapotrzebowania wprost z karty „Sterowanie” (walidacja w sanitizeController)
    if (body['demandSource'] !== undefined) {
      if (!['sensors', 'trv', 'both'].includes(String(body['demandSource']))) return void res.status(400).json({ success: false, message: 'Nieznane źródło zapotrzebowania.' });
      patch.demandSource = body['demandSource'] as HeatingController['demandSource'];
    }
    if (body['boost'] === true) patch.boostUntil = new Date(Date.now() + c.boostMinutes * 60_000).toISOString();
    if (body['boost'] === false) patch.boostUntil = null;
    if (body['vacationUntil'] !== undefined) {
      const until = body['vacationUntil'] === null ? null : String(body['vacationUntil']);
      if (until !== null && !(Date.parse(until) > Date.now())) return void res.status(400).json({ success: false, message: 'Data końca urlopu musi być w przyszłości.' });
      patch.vacationUntil = until === null ? null : new Date(until).toISOString();
      patch.mode = until === null ? 'auto' : 'vacation';
      if (body['vacationTemp'] !== undefined) patch.vacationTemp = Number(body['vacationTemp']);
    }
    const v = sanitizeController({ ...c, ...patch }, c);
    if (!v.ok) return void res.status(400).json({ success: false, message: v.error });
    const controller = await heating.update(id, v.value);
    res.json({ success: true, controller, status: heating.statuses().find((s) => s.id === id) ?? null });
  });

  /** Temperatura zadana (maska na wykresie), temperatura sterująca i ocena dogrzania. */
  r.get('/api/heating/:id/target-history', (req, res) => {
    const hours = Math.max(1, Math.min(24 * 30, Number(req.query['hours']) || 24));
    const h = heating.targetHistory(String(req.params['id'] ?? ''), hours);
    if (!h) return void res.status(404).json({ success: false, message: 'Nie znaleziono.' });
    res.json(h);
  });

  r.get('/api/heating/:id/stats', (req, res) => {
    const days = Math.max(1, Math.min(60, Number(req.query['days']) || 7));
    const c = heating.get(String(req.params['id'] ?? ''));
    if (!c) return void res.status(404).json({ success: false, message: 'Nie znaleziono.' });
    res.json({ days: heating.dailyStats(c.id, days), heatRate: heating.heatRate(c.id), boilerKw: c.boilerKw, pricePerKwh: c.pricePerKwh });
  });

  // --- Odczyt czujnika → głowica / wyświetlacz ---
  r.get('/api/sensor-feeds', (_req, res) => {
    res.json({ feeds: b.sensorFeeds.list() });
  });

  r.put('/api/sensor-feeds/:targetId', async (req, res) => {
    const targetId = String(req.params['targetId'] ?? '');
    const raw = req.body?.sourceId;
    const sourceId = typeof raw === 'string' && raw ? raw : null;
    try {
      const feed = await b.sensorFeeds.set(targetId, sourceId, req.body?.slot === 2 ? 2 : 1);
      const target = b.registry.get(targetId);
      const source = sourceId ? b.registry.get(sourceId) : null;
      if (target)
        b.registry.audit(
          'control',
          target,
          source
            ? `${feed?.kind === 'display' ? 'Ekran pokazuje' : 'Reguluje według'} czujnika „${source.friendly_name}”`
            : 'Wrócono do własnego pomiaru temperatury',
        );
      res.json({ success: true, feed, feeds: b.sensorFeeds.list() });
    } catch (err) {
      res.status(400).json({ success: false, message: err instanceof Error ? err.message : String(err) });
    }
  });

  // --- Włącznik → sterownik ---
  r.get('/api/switch-links', (_req, res) => {
    res.json({ links: links.list() });
  });

  r.post('/api/switch-links', (req, res) => {
    const v = sanitizeLink(req.body);
    if (!v.ok) return void res.status(400).json({ success: false, message: v.error });
    res.json({ success: true, link: links.create({ id: randomUUID(), ...v.value, zigbeeBound: false }) });
  });

  r.put('/api/switch-links/:id', (req, res) => {
    const id = String(req.params['id'] ?? '');
    const cur = links.get(id);
    if (!cur) return void res.status(404).json({ success: false, message: 'Nie znaleziono.' });
    const v = sanitizeLink({ ...req.body, zigbeeBound: cur.zigbeeBound });
    if (!v.ok) return void res.status(400).json({ success: false, message: v.error });
    res.json({ success: true, link: links.update(id, v.value) });
  });

  r.delete('/api/switch-links/:id', async (req, res) => {
    const id = String(req.params['id'] ?? '');
    const cur = links.get(id);
    if (!cur) return void res.status(404).json({ success: false });
    // Usunięte połączenie nie może dalej działać w sieci Zigbee
    if (cur.zigbeeBound) await bindAll(cur, 'unbind');
    links.remove(id);
    res.json({ success: true });
  });

  /** Bezpośrednie połączenie w sieci Zigbee (bind): działa bez panelu. */
  const bindAll = async (l: SwitchLink, op: 'bind' | 'unbind') => {
    const src = b.registry.get(l.sourceId);
    const results: { target: string; success: boolean; message: string }[] = [];
    for (const tid of l.targetIds) {
      const dst = b.registry.get(tid);
      if (!src || !dst || src.driver !== 'zigbee2mqtt' || dst.driver !== 'zigbee2mqtt') {
        results.push({ target: dst?.friendly_name ?? tid, success: false, message: 'Bind działa tylko między urządzeniami Zigbee.' });
        continue;
      }
      const res = await b.z2m.bridgeRequest(`device/${op}`, { from: src.friendly_name, to: dst.friendly_name, clusters: ['genOnOff'] });
      results.push({ target: dst.friendly_name, ...res });
    }
    return results;
  };

  r.post('/api/switch-links/:id/bind', async (req, res) => {
    const l = links.get(String(req.params['id'] ?? ''));
    if (!l) return void res.status(404).json({ success: false, message: 'Nie znaleziono.' });
    const op = req.body?.['unbind'] === true ? 'unbind' : 'bind';
    const results = await bindAll(l, op);
    const ok = results.length > 0 && results.every((x) => x.success);
    if (ok) links.update(l.id, { zigbeeBound: op === 'bind' });
    res.status(ok ? 200 : 502).json({
      success: ok,
      link: links.get(l.id),
      message: results.map((x) => `${x.target}: ${x.success ? 'OK' : x.message}`).join('; '),
    });
  });

  return r;
}
