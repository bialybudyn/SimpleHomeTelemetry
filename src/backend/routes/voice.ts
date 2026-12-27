import { norm } from '../voice/parse';
import express, { Router, type Request, type Response } from 'express';
import type { Backend } from '../context';
import { MAX_AUDIO_BYTES, SttError } from '../voice/stt';
import type { VoiceReply } from '../voice/service';
import { probeAudio } from '../voice/camera-listener';

/**
 * Sterowanie głosem z panelu: nagranie (PCM 16 kHz mono) → rozpoznanie offline → polecenie → odpowiedź
 * tekstem i (opcjonalnie) głosem Piper jako MP3 w base64.
 */
export function voiceRouter(b: Backend): Router {
  const r = Router();

  const respond = async (req: Request, res: Response, heard: string, speak: boolean, extra: Record<string, unknown> = {}, spoken = false) => {
    // Dostęp konta wywołującego: polecenie zadziała tylko na pomieszczenia/sekcje, do których ma dostęp.
    const access = req.account?.access ?? null;
    const out: VoiceReply = heard.trim()
      ? await b.voice.handle(heard.slice(0, 300), { spoken, access })
      : { ok: false, reply: 'Nic nie usłyszałem. Spróbuj jeszcze raz, mów wyraźnie po sygnale.', intent: 'unknown', devices: [] };
    let audio: string | null = null;
    if (speak && b.tts.available()) {
      audio = await b.tts
        .synth(out.reply, b.announcer.settings().voice, false)
        .then((buf) => buf.toString('base64'))
        .catch(() => null);
    }
    res.json({ success: true, heard, ...out, audio, ...extra });
  };

  r.get('/api/voice', (_req, res) => {
    res.json({ stt: b.stt.available(), tts: b.tts.available(), rooms: b.voice.rooms() });
  });

  /** Ładuje model mowy z wyprzedzeniem (panel wywołuje przy otwarciu okna mikrofonu). */
  r.post('/api/voice/warmup', (_req, res) => {
    b.stt.warmUp();
    res.json({ success: true });
  });

  /** Nagranie z mikrofonu: surowy PCM s16le 16 kHz mono. */
  r.post('/api/voice/listen', express.raw({ type: 'application/octet-stream', limit: MAX_AUDIO_BYTES + 1024 }), async (req, res) => {
    try {
      const pcm = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const stt = await b.stt.recognize(pcm, await b.voice.grammar(), ['przypomn']);
      // Rozpoznanie ze słownikiem jest dokładniejsze; swobodne gdy słownik nic nie dał
      // albo przy przypomnieniu (jego treść to dowolne słowa)
      const reminder = /przypomn/.test(norm(stt.free));
      const heard = (reminder ? stt.free.trim() : '') || stt.text.trim() || stt.free.trim();
      await respond(req, res, heard, req.query['speak'] === '1', { free: stt.free }, true);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(err instanceof SttError ? 400 : 500).json({ success: false, message });
    }
  });

  /** Błąd nasłuchu „hej dom” zgłoszony przez przeglądarkę (np. brak zgody na mikrofon) — do dziennika serwera. */
  r.post('/api/voice/log', (req, res) => {
    const body = (req.body ?? {}) as { name?: unknown; message?: unknown; agent?: unknown };
    const clean = (v: unknown, n: number) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').slice(0, n);
    console.warn(`[GŁOS/PRZEGLĄDARKA] ${clean(body.name, 30)}: ${clean(body.message, 200)} (${clean(body.agent, 120)})`);
    res.json({ success: true });
  });

  /** Polecenie wpisane tekstem (to samo co głosem — do testów i gdy mikrofon nie działa). */
  r.post('/api/voice/command', async (req, res) => {
    try {
      const text = String((req.body as { text?: unknown } | undefined)?.text ?? '').trim();
      await respond(req, res, text, (req.body as { speak?: unknown } | undefined)?.speak === true);
    } catch (err) {
      res.status(500).json({ success: false, message: err instanceof Error ? err.message : String(err) });
    }
  });

  /** Pomieszczenia wielu urządzeń naraz (edytor pomieszczeń): { rooms: { [ieee]: "Salon" | null } }. */
  r.put('/api/voice/rooms', (req, res) => {
    const rooms = (req.body as { rooms?: unknown } | undefined)?.rooms;
    if (!rooms || typeof rooms !== 'object' || Array.isArray(rooms)) return void res.status(400).json({ success: false, message: 'Brak listy pomieszczeń.' });
    const entries = Object.entries(rooms as Record<string, unknown>);
    if (entries.length > 500) return void res.status(400).json({ success: false, message: 'Za dużo urządzeń.' });
    let changed = 0;
    for (const [id, v] of entries) {
      if (v !== null && (typeof v !== 'string' || v.trim().length > 40)) return void res.status(400).json({ success: false, message: 'Nazwa pomieszczenia: maks. 40 znaków.' });
      const dev = b.registry.get(id);
      if (!dev) continue;
      const room = b.rooms.ensure(typeof v === 'string' && v.trim() ? v.trim().replace(/\s+/g, ' ') : null);
      if ((dev.room ?? null) === room) continue;
      b.registry.upsert(id, { room });
      changed++;
    }
    if (changed) b.registry.audit('control', { ieee_address: 'voice', friendly_name: 'Sterowanie głosem' }, `Zmieniono pomieszczenia ${changed} urządzeń`);
    res.json({ success: true, changed, rooms: b.voice.rooms() });
  });

  /** Kamery z mikrofonem: wynik sprawdzenia trzymamy 10 min (każde sprawdzenie to połączenie z kamerą). */
  const audioCache = new Map<string, { at: number; audio: boolean | null }>();
  const cameraAudio = async () => {
    const cams = b.cctv.configsWithSecrets();
    return Promise.all(
      cams.map(async (c) => {
        const hit = audioCache.get(c.id);
        let audio = hit && Date.now() - hit.at < 10 * 60_000 ? hit.audio : undefined;
        if (audio === undefined) {
          audio = c.enabled === false ? null : await probeAudio(c.url);
          audioCache.set(c.id, { at: Date.now(), audio });
        }
        return { id: c.id, name: c.name, enabled: c.enabled !== false, audio };
      }),
    );
  };

  /** Nasłuch „hej dom” przez mikrofon kamery: ustawienia, stan i ostatnie polecenia. */
  r.get('/api/voice/camera', async (req, res) => {
    const cameras = req.query['probe'] === '1' ? await cameraAudio() : b.cctv.cameras().map((c) => ({ id: c.id, name: c.name, enabled: c.enabled !== false, audio: audioCache.get(c.id)?.audio }));
    res.json({ success: true, settings: b.cameraListener.settings(), status: b.cameraListener.info(), cameras, stt: b.stt.available(), tts: b.tts.available() });
  });

  r.put('/api/voice/camera', (req, res) => {
    try {
      const s = b.cameraListener.setSettings(req.body);
      b.registry.audit('control', { ieee_address: 'voice', friendly_name: 'Sterowanie głosem' }, s.enabled ? 'Włączono nasłuch „hej dom” w kamerze' : 'Wyłączono nasłuch „hej dom” w kamerze');
      res.json({ success: true, settings: s, status: b.cameraListener.info() });
    } catch (err) {
      res.status(400).json({ success: false, message: err instanceof Error ? err.message : String(err) });
    }
  });

  return r;
}
