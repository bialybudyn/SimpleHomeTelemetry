/**
 * Web Push (VAPID) — wysyłka powiadomień na urządzenia (telefony) z zainstalowanym PWA.
 * Klucze VAPID i subskrypcje trzymane w settings. Używane przez Notifier jako trzeci kanał.
 */
import webpush from 'web-push';
import type { Db } from './db';

export interface PushSub {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}
interface Vapid {
  publicKey: string;
  privateKey: string;
}

export class PushService {
  constructor(private readonly db: Db) {
    this.vapid(); // wygeneruj klucze przy pierwszym uruchomieniu
  }

  private vapid(): Vapid {
    let v = this.db.getSetting<Vapid | null>('push_vapid', null);
    if (!v || !v.publicKey || !v.privateKey) {
      v = webpush.generateVAPIDKeys();
      this.db.setSetting('push_vapid', v);
    }
    return v;
  }
  publicKey(): string {
    return this.vapid().publicKey;
  }

  private subs(): PushSub[] {
    const s = this.db.getSetting<PushSub[]>('push_subs', []);
    return Array.isArray(s) ? s : [];
  }
  private saveSubs(s: PushSub[]): void {
    this.db.setSetting('push_subs', s);
  }
  count(): number {
    return this.subs().length;
  }

  subscribe(sub: PushSub): void {
    if (!sub?.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) return;
    const subs = this.subs().filter((s) => s.endpoint !== sub.endpoint);
    subs.push({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } });
    this.saveSubs(subs);
  }
  unsubscribe(endpoint: string): void {
    this.saveSubs(this.subs().filter((s) => s.endpoint !== endpoint));
  }

  /** Wysyła powiadomienie do wszystkich subskrypcji; usuwa martwe (404/410). Zwraca liczbę dostarczonych. */
  async send(payload: { title: string; body: string; level?: string; tag?: string; image?: string; url?: string }): Promise<number> {
    const subs = this.subs();
    if (subs.length === 0) return 0;
    const v = this.vapid();
    const opts: webpush.RequestOptions = {
      vapidDetails: { subject: 'mailto:admin@simplehome.local', publicKey: v.publicKey, privateKey: v.privateKey },
      TTL: 600,
    };
    const body = JSON.stringify(payload);
    const dead: string[] = [];
    let sent = 0;
    await Promise.all(
      subs.map(async (s) => {
        try {
          await webpush.sendNotification(s, body, opts);
          sent++;
        } catch (e: unknown) {
          const code = (e as { statusCode?: number })?.statusCode;
          if (code === 404 || code === 410) dead.push(s.endpoint);
          else console.warn(`[PUSH] błąd wysyłki (${code ?? '?'}): ${e instanceof Error ? e.message : String(e)}`);
        }
      }),
    );
    if (dead.length) this.saveSubs(this.subs().filter((s) => !dead.includes(s.endpoint)));
    return sent;
  }
}
