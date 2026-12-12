import * as crypto from 'node:crypto';
import { Router } from 'express';
import type { Backend } from '../context';
import type { Device, TvBrand } from '../../app/models/telemetry.models';
import { discoverTvs, identifyTv, macFor, type DiscoveredTv } from '../drivers/tv/discovery';
import { LgWebosClient } from '../drivers/tv/lg-webos';
import { philipsPairGrant, philipsPairRequest, type PhilipsPairing } from '../drivers/tv/philips';
import { tvCapabilities, tvId } from '../drivers/tv/tv';

/**
 * Parowanie telewizorów — wspólna procedura dla wszystkich obsługiwanych modeli:
 *   1. wyszukanie w sieci (albo ręczne IP) i rozpoznanie marki/API,
 *   2. start parowania: LG wyświetla pytanie o zgodę, Philips Android TV — 4-cyfrowy PIN,
 *   3. LG: panel czeka na akceptację; Philips: użytkownik wpisuje PIN,
 *   4. zapis urządzenia z kluczem i uruchomienie sterownika.
 * Starsze Philipsy (API 1/5) nie wymagają parowania — krok 2–3 jest pomijany.
 */

type PairStatus = 'waiting_accept' | 'waiting_pin' | 'paired' | 'error';

interface PairSession {
  id: string;
  tv: DiscoveredTv;
  status: PairStatus;
  message: string;
  created: number;
  device?: Device;
  philips?: PhilipsPairing;
  lg?: LgWebosClient;
}

const SESSION_TTL_MS = 5 * 60_000;
const IP_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function validIp(ip: unknown): ip is string {
  if (typeof ip !== 'string') return false;
  const m = IP_RE.exec(ip.trim());
  return Boolean(m && m.slice(1).every((x) => Number(x) <= 255));
}

export function tvRouter(b: Backend): Router {
  const r = Router();
  const sessions = new Map<string, PairSession>();

  const cleanup = () => {
    const now = Date.now();
    for (const [id, s] of sessions) {
      if (now - s.created > SESSION_TTL_MS) {
        s.lg?.close();
        sessions.delete(id);
      }
    }
  };

  const publicSession = (s: PairSession) => ({
    id: s.id,
    status: s.status,
    message: s.message,
    tv: s.tv,
    device: s.device ? b.registry.toPublic(s.device) : undefined,
  });

  /** Zapis sparowanego telewizora (nowy albo istniejący — np. ponowne parowanie). */
  const saveTv = (tv: DiscoveredTv, secrets: Partial<Device>): Device => {
    const mac = tv.mac ?? macFor(tv.ip);
    const existing = b.registry.byDriver('tv').find((d) => (mac && d.mac_address === mac) || d.ip_address === tv.ip);
    const id = existing?.ieee_address ?? tvId(mac ?? tv.ip);
    const dev = b.registry.upsert(id, {
      driver: 'tv',
      protocol: 'wifi',
      category: 'tv',
      vendor: tv.brand === 'lg' ? 'LG' : 'Philips',
      friendly_name: existing?.friendly_name ?? (tv.brand === 'lg' ? `Telewizor LG` : `Telewizor Philips`),
      model: tv.model ? `${tv.brand === 'lg' ? 'LG' : 'Philips'} ${tv.model}` : tv.name,
      tv_brand: tv.brand,
      tv_api: tv.api,
      ip_address: tv.ip,
      mac_address: mac ?? existing?.mac_address ?? null,
      is_deleted: false,
      last_error: null,
      ...secrets,
    } satisfies Partial<Device>);
    b.registry.applyState(id, { tv_caps: tvCapabilities(dev) }, { cached: true });
    b.tv.sync(dev);
    b.registry.audit('created', dev, `Sparowano telewizor ${tv.brand === 'lg' ? 'LG' : 'Philips'} (${tv.ip}).`);
    return dev;
  };

  r.get('/api/tv/discover', async (_req, res) => {
    const found = await discoverTvs();
    const known = b.registry.byDriver('tv').filter((d) => !d.is_deleted);
    res.json({
      success: true,
      tvs: found.map((t) => ({
        ...t,
        device_id: known.find((d) => (t.mac && d.mac_address === t.mac) || d.ip_address === t.ip)?.ieee_address ?? null,
      })),
    });
  });

  r.post('/api/tv/probe', async (req, res) => {
    const ip = req.body?.ip;
    if (!validIp(ip)) return void res.status(400).json({ success: false, message: 'Podaj poprawny adres IP.' });
    const tv = await identifyTv(ip.trim());
    if (!tv) {
      return void res.json({
        success: false,
        message: 'Pod tym adresem nie odpowiada telewizor LG webOS ani Philips. Sprawdź, czy jest włączony i w tej samej sieci.',
      });
    }
    res.json({ success: true, tv });
  });

  r.post('/api/tv/pair/start', async (req, res) => {
    cleanup();
    const ip = req.body?.ip;
    if (!validIp(ip)) return void res.status(400).json({ success: false, message: 'Podaj poprawny adres IP.' });
    const tv = await identifyTv(ip.trim());
    if (!tv) return void res.json({ success: false, message: 'Nie rozpoznano telewizora pod tym adresem.' });
    const brand: TvBrand = tv.brand;
    const s: PairSession = { id: crypto.randomUUID(), tv, status: 'waiting_accept', message: '', created: Date.now() };
    sessions.set(s.id, s);

    if (brand === 'philips' && !tv.needs_pairing) {
      s.device = saveTv(tv, {});
      s.status = 'paired';
      s.message = 'Ten model Philips nie wymaga parowania — dodano telewizor.';
      return void res.json({ success: true, session: publicSession(s) });
    }

    if (brand === 'philips') {
      try {
        s.philips = await philipsPairRequest(tv.ip);
        s.status = 'waiting_pin';
        s.message = 'Wpisz 4-cyfrowy PIN, który pojawił się na ekranie telewizora.';
      } catch (err) {
        s.status = 'error';
        s.message = err instanceof Error ? err.message : String(err);
      }
      return void res.json({ success: s.status !== 'error', session: publicSession(s) });
    }

    // LG: rejestracja bez klucza — na ekranie pojawia się pytanie o zgodę
    const lg = new LgWebosClient({ ip: tv.ip, transport: tv.api === 'wss' ? 'wss' : null, pairTimeoutMs: 90_000 });
    lg.on('error', () => undefined);
    s.lg = lg;
    s.message = 'Zaakceptuj prośbę o połączenie na ekranie telewizora (pilotem).';
    lg.connect()
      .then(() => {
        s.device = saveTv({ ...tv, api: lg.transport ?? tv.api }, { tv_client_key: lg.clientKey, tv_api: lg.transport ?? tv.api });
        s.status = 'paired';
        s.message = 'Sparowano telewizor.';
      })
      .catch((err: unknown) => {
        s.status = 'error';
        s.message = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        lg.close();
        s.lg = undefined;
      });
    res.json({ success: true, session: publicSession(s) });
  });

  r.get('/api/tv/pair/:id', (req, res) => {
    const s = sessions.get(req.params['id']);
    if (!s) return void res.status(404).json({ success: false, message: 'Sesja parowania wygasła — zacznij od nowa.' });
    res.json({ success: true, session: publicSession(s) });
  });

  r.post('/api/tv/pair/:id/pin', async (req, res) => {
    const s = sessions.get(req.params['id']);
    if (!s || !s.philips) return void res.status(404).json({ success: false, message: 'Sesja parowania wygasła — zacznij od nowa.' });
    const pin = String(req.body?.pin ?? '').trim();
    if (!/^\d{4}$/.test(pin)) return void res.status(400).json({ success: false, message: 'PIN to 4 cyfry z ekranu telewizora.' });
    try {
      const auth = await philipsPairGrant(s.tv.ip, s.philips, pin);
      s.device = saveTv(s.tv, { tv_auth_user: auth.user, tv_auth_key: auth.key });
      s.status = 'paired';
      s.message = 'Sparowano telewizor.';
    } catch (err) {
      s.status = 'error';
      s.message = err instanceof Error ? err.message : String(err);
    }
    res.json({ success: s.status === 'paired', session: publicSession(s) });
  });

  r.delete('/api/tv/pair/:id', (req, res) => {
    const s = sessions.get(req.params['id']);
    s?.lg?.close();
    sessions.delete(req.params['id']);
    res.json({ success: true });
  });

  return r;
}
