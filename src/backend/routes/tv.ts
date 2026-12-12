import * as crypto from 'node:crypto';
import { Router } from 'express';
import type { Backend } from '../context';
import type { Device, TvBrand } from '../../app/models/telemetry.models';
import { discoverTvs, identifyTv, macFor, type DiscoveredTv } from '../drivers/tv/discovery';
import { LgWebosClient } from '../drivers/tv/lg-webos';
import { philipsPairGrant, philipsPairRequest, type PhilipsPairing } from '../drivers/tv/philips';
import { AtvPairing, generateClientCert } from '../drivers/tv/androidtv';
import { tvCapabilities, tvId } from '../drivers/tv/tv';

/**
 * Parowanie telewizorów — wspólna procedura dla wszystkich obsługiwanych modeli:
 *   1. wyszukanie w sieci (albo ręczne IP) i rozpoznanie marki/API,
 *   2. start parowania: LG wyświetla pytanie o zgodę, Philips (JointSPACE) — 4-cyfrowy PIN,
 *      inne Android/Google TV — 6-znakowy kod (protokół pilota Google TV),
 *   3. LG: panel czeka na akceptację; Philips i Android TV: użytkownik wpisuje kod,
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
  atv?: AtvPairing;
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
        s.atv?.close();
        sessions.delete(id);
      }
    }
  };

  const publicSession = (s: PairSession) => ({
    id: s.id,
    status: s.status,
    message: s.message,
    pin_format: s.tv.brand === 'androidtv' ? 'hex6' : 'digits4',
    tv: s.tv,
    device: s.device ? b.registry.toPublic(s.device) : undefined,
  });

  /** Zapis sparowanego telewizora (nowy albo istniejący — np. ponowne parowanie). */
  const saveTv = (tv: DiscoveredTv, secrets: Partial<Device>): Device => {
    const mac = tv.mac ?? macFor(tv.ip);
    const existing = b.registry.byDriver('tv').find((d) => (mac && d.mac_address === mac) || d.ip_address === tv.ip);
    const id = existing?.ieee_address ?? tvId(mac ?? tv.ip);
    const brandName = tv.brand === 'lg' ? 'LG' : tv.brand === 'philips' ? 'Philips' : 'Android TV';
    const dev = b.registry.upsert(id, {
      driver: 'tv',
      protocol: 'wifi',
      category: 'tv',
      vendor: brandName,
      friendly_name: existing?.friendly_name ?? (tv.brand === 'androidtv' ? tv.name : `Telewizor ${brandName}`),
      model: tv.model ? `${tv.brand === 'androidtv' ? '' : `${brandName} `}${tv.model}` : tv.name,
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
    b.registry.audit('created', dev, `Sparowano telewizor ${brandName} (${tv.ip}).`);
    console.log(`[TV] Sparowano ${brandName} ${tv.ip} (${id})`);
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
    console.log(`[TV] Start parowania ${ip.trim()}: ${tv ? `${tv.brand} (${tv.api})` : 'nie rozpoznano'}`);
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

    if (brand === 'androidtv') {
      try {
        const creds = await generateClientCert();
        const atv = new AtvPairing(tv.ip, creds);
        s.atv = atv;
        await atv.start();
        s.status = 'waiting_pin';
        s.message = 'Wpisz 6-znakowy kod (cyfry i litery A–F), który pojawił się na ekranie telewizora.';
      } catch (err) {
        s.atv?.close();
        s.status = 'error';
        s.message = err instanceof Error ? err.message : String(err);
        console.warn(`[TV] Parowanie Android TV ${tv.ip}: ${s.message}`);
      }
      return void res.json({ success: s.status !== 'error', session: publicSession(s) });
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
        console.warn(`[TV] Parowanie LG ${tv.ip}: ${s.message}`);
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
    if (!s || (!s.philips && !s.atv)) return void res.status(404).json({ success: false, message: 'Sesja parowania wygasła — zacznij od nowa.' });
    const pin = String(req.body?.pin ?? '').trim().toUpperCase();
    if (s.atv) {
      if (!/^[0-9A-F]{6}$/.test(pin)) return void res.status(400).json({ success: false, message: 'Kod to 6 znaków (0–9, A–F) z ekranu telewizora.' });
      try {
        await s.atv.finish(pin);
        s.device = saveTv(s.tv, { tv_cert: s.atv.creds.cert, tv_client_key: s.atv.creds.key });
        s.status = 'paired';
        s.message = 'Sparowano telewizor.';
        s.atv.close();
      } catch (err) {
        // Zły kod: telewizor zwykle zamyka parowanie — trzeba zacząć od nowa (nowy kod na ekranie)
        s.status = 'error';
        s.message = err instanceof Error ? err.message : String(err);
        console.warn(`[TV] Parowanie Android TV ${s.tv.ip}: ${s.message}`);
        s.atv.close();
      }
      return void res.json({ success: s.status === 'paired', session: publicSession(s) });
    }
    if (!/^\d{4}$/.test(pin)) return void res.status(400).json({ success: false, message: 'PIN to 4 cyfry z ekranu telewizora.' });
    try {
      const auth = await philipsPairGrant(s.tv.ip, s.philips!, pin);
      s.device = saveTv(s.tv, { tv_auth_user: auth.user, tv_auth_key: auth.key });
      s.status = 'paired';
      s.message = 'Sparowano telewizor.';
    } catch (err) {
      s.status = 'error';
      s.message = err instanceof Error ? err.message : String(err);
      console.warn(`[TV] Parowanie Philips ${s.tv.ip}: ${s.message}`);
    }
    res.json({ success: s.status === 'paired', session: publicSession(s) });
  });

  r.delete('/api/tv/pair/:id', (req, res) => {
    const s = sessions.get(req.params['id']);
    s?.lg?.close();
    s?.atv?.close();
    sessions.delete(req.params['id']);
    res.json({ success: true });
  });

  return r;
}
