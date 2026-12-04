import { Router } from 'express';
import type { Backend } from '../context';
import type { PushSub } from '../push';

/** Web Push: klucz publiczny VAPID, (od)subskrypcja urządzenia, test. */
export function pushRouter(b: Backend): Router {
  const r = Router();
  const push = b.push;

  r.get('/api/push/key', (_req, res) => {
    res.json({ publicKey: push.publicKey(), count: push.count() });
  });

  r.post('/api/push/subscribe', (req, res) => {
    const sub = req.body as PushSub;
    if (!sub?.endpoint || !sub.keys?.p256dh) return void res.status(400).json({ success: false, message: 'Nieprawidłowa subskrypcja.' });
    push.subscribe(sub);
    b.notifier.updateConfig({ push_enabled: true }); // włącz kanał push
    res.json({ success: true, count: push.count() });
  });

  r.post('/api/push/unsubscribe', (req, res) => {
    const endpoint = String(req.body?.endpoint ?? '');
    if (endpoint) push.unsubscribe(endpoint);
    res.json({ success: true, count: push.count() });
  });

  r.post('/api/push/test', async (_req, res) => {
    const sent = await push.send({ title: 'SimpleHome — test', body: 'Powiadomienia push działają ✅', level: 'warning', tag: 'simplehome-test' });
    res.json({ success: true, sent });
  });

  return r;
}
