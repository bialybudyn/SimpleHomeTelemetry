import { Router, type Response } from 'express';
import type { Backend } from '../context';
import { AnnounceError } from '../announce/service';
import { TtsError } from '../announce/tts';
import { CastError } from '../announce/cast';

const AUDIT_DEVICE = { ieee_address: 'announce', friendly_name: 'Komunikaty głosowe' };

/** Komunikaty głosowe na telewizorach: ustawienia, podsłuch w przeglądarce i wysłanie na TV. */
export function announceRouter(b: Backend): Router {
  const r = Router();
  const fail = (res: Response, err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    const user = err instanceof AnnounceError || err instanceof TtsError || err instanceof CastError;
    res.status(user ? 400 : 500).json({ success: false, message });
  };

  r.get('/api/announce', async (_req, res) => {
    try {
      res.json(await b.announcer.info());
    } catch (err) {
      fail(res, err);
    }
  });

  r.put('/api/announce', async (req, res) => {
    try {
      b.announcer.setSettings(req.body ?? {});
      b.registry.audit('control', AUDIT_DEVICE, 'Zmieniono ustawienia komunikatów głosowych');
      res.json({ success: true, ...(await b.announcer.info()) });
    } catch (err) {
      fail(res, err);
    }
  });

  /** Podsłuch: MP3 do odtworzenia w przeglądarce (nic nie idzie na telewizor). */
  r.post('/api/announce/preview', async (req, res) => {
    try {
      const body = (req.body ?? {}) as { text?: unknown; voice?: unknown };
      const mp3 = await b.announcer.preview(String(body.text ?? ''), typeof body.voice === 'string' ? body.voice : undefined);
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.end(mp3);
    } catch (err) {
      fail(res, err);
    }
  });

  /** Powiedz teraz; czeka na koniec, żeby zwrócić błąd telewizora (wyłączony, brak Chromecasta). */
  r.post('/api/announce/say', async (req, res) => {
    try {
      const body = (req.body ?? {}) as { text?: unknown; targets?: unknown };
      const targets = Array.isArray(body.targets) ? body.targets.map(String) : undefined;
      const text = String(body.text ?? '');
      const out = await b.announcer.say(text, { targets, wait: true });
      b.registry.audit('control', AUDIT_DEVICE, `Komunikat na telewizorze: „${text.slice(0, 80)}”`);
      res.json({ success: true, ...out });
    } catch (err) {
      fail(res, err);
    }
  });

  return r;
}
