import { Injectable, Injector, PLATFORM_ID, effect, inject } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Auth } from './auth';

interface PushConfig {
  enabled: boolean;
  url?: string;
  topic?: string;
  token?: string;
}

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Konfiguracja powiadomień push/alarmów w aplikacji mobilnej (Capacitor).
 * Gdy panel działa w apce i użytkownik jest zalogowany, pobiera dane ntfy z /api/app/push-config
 * i przekazuje je natywnej wtyczce AlarmPush, która uruchamia usługę nasłuchu alarmów w tle.
 * W zwykłej przeglądarce nie robi nic.
 */
@Injectable({ providedIn: 'root' })
export class AlarmPush {
  private readonly platformId = inject(PLATFORM_ID);
  private readonly http = inject(HttpClient);
  private readonly auth = inject(Auth);
  private readonly injector = inject(Injector);
  private done = false;

  start(): void {
    if (!isPlatformBrowser(this.platformId)) return;
    if (!this.capacitor()) return; // tylko w aplikacji natywnej
    effect(
      () => {
        const user = this.auth.user();
        const enabled = this.auth.enabled();
        if (this.done) return;
        if (enabled && !user) return; // logowanie włączone — czekamy aż ktoś się zaloguje
        this.done = true;
        void this.configure();
      },
      { injector: this.injector },
    );
  }

  private async configure(): Promise<void> {
    try {
      const cfg = await firstValueFrom(this.http.get<PushConfig>('/api/app/push-config'));
      if (!cfg?.enabled || !cfg.url || !cfg.topic) return;
      const plugin = this.plugin();
      if (!plugin) return;
      await plugin.configure({ url: cfg.url, topic: cfg.topic, token: cfg.token ?? '' });
    } catch {
      // brak sieci, brak wtyczki albo nie w apce — pomijamy po cichu
    }
  }

  private capacitor(): any {
    const cap = (window as any).Capacitor;
    if (!cap) return null;
    const native = cap.isNativePlatform ? cap.isNativePlatform() : true;
    return native ? cap : null;
  }

  private plugin(): any {
    const cap = this.capacitor();
    if (!cap) return null;
    if (cap.Plugins?.AlarmPush) return cap.Plugins.AlarmPush;
    try {
      return cap.registerPlugin ? cap.registerPlugin('AlarmPush') : null;
    } catch {
      return null;
    }
  }
}
