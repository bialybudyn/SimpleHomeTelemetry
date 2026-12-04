import { Injectable, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';

function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const b64 = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  const arr = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
  return arr;
}

/** Klient Web Push: zgoda, subskrypcja urządzenia w PushManagerze i wysyłka do backendu. */
@Injectable({ providedIn: 'root' })
export class PushClient {
  private readonly http = inject(HttpClient);

  readonly supported = signal<boolean>(false);
  readonly enabled = signal<boolean>(false);
  readonly permission = signal<string>('default');
  readonly busy = signal<boolean>(false);

  constructor() {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof window !== 'undefined' && 'PushManager' in window && typeof Notification !== 'undefined') {
      this.supported.set(true);
      this.permission.set(Notification.permission);
      void this.refresh();
    }
  }

  private async refresh(): Promise<void> {
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      this.enabled.set(!!sub);
    } catch {
      this.enabled.set(false);
    }
  }

  /** Włącza push na tym urządzeniu. Zwraca komunikat błędu lub null przy sukcesie. */
  async enable(): Promise<string | null> {
    if (!this.supported()) return 'To urządzenie/przeglądarka nie wspiera powiadomień push.';
    this.busy.set(true);
    try {
      const perm = await Notification.requestPermission();
      this.permission.set(perm);
      if (perm !== 'granted') return 'Nie udzielono zgody na powiadomienia.';
      const key = await firstValueFrom(this.http.get<{ publicKey: string }>('/api/push/key'));
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(key.publicKey) as unknown as BufferSource });
      await firstValueFrom(this.http.post('/api/push/subscribe', sub.toJSON()));
      this.enabled.set(true);
      return null;
    } catch (e: unknown) {
      return e instanceof Error ? e.message : 'Nie udało się włączyć powiadomień push.';
    } finally {
      this.busy.set(false);
    }
  }

  async disable(): Promise<void> {
    this.busy.set(true);
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await firstValueFrom(this.http.post('/api/push/unsubscribe', { endpoint: sub.endpoint })).catch(() => undefined);
        await sub.unsubscribe();
      }
    } catch {
      /* ignore */
    } finally {
      this.enabled.set(false);
      this.busy.set(false);
    }
  }

  async test(): Promise<number> {
    const r = await firstValueFrom(this.http.post<{ sent: number }>('/api/push/test', {}));
    return r?.sent ?? 0;
  }
}
