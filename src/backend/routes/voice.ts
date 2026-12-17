import { norm } from '../voice/parse';
import express, { Router, type Response } from 'express';
import type { Backend } from '../context';
import { MAX_AUDIO_BYTES, SttError } from '../voice/stt';
import type { VoiceReply } from '../voice/service';

/**
 * Sterowanie głosem z panelu: nagranie (PCM 16 kHz mono) → rozpoznanie offline → polecenie → odpowiedź
 * tekstem i (opcjonalnie) głosem Piper jako MP3 w base64.
 */
export function voiceRouter(b: Backend): Router {
  const r = Router();

  const respond = async (res: Response, heard: string, speak: boolean, extra: Record<string, unknown> = {}) => {
    const out: VoiceReply = heard.trim()
      ? await b.voice.handle(heard.slice(0, 300))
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
      await respond(res, heard, req.query['speak'] === '1', { free: stt.free });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(err instanceof SttError ? 400 : 500).json({ success: false, message });
    }
  });

  /** Polecenie wpisane tekstem (to samo co głosem — do testów i gdy mikrofon nie działa). */
  r.post('/api/voice/command', async (req, res) => {
    try {
      const text = String((req.body as { text?: unknown } | undefined)?.text ?? '').trim();
      await respond(res, text, (req.body as { speak?: unknown } | undefined)?.speak === true);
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

  return r;
}
