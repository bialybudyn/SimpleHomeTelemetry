import { Injectable, PLATFORM_ID, inject } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';

/**
 * W aplikacji: po wejściu w domowe WiFi samoczynnie przełącza panel ze zdalnego adresu (ZeroTier)
 * na szybki lokalny (LAN), bez restartu apki. Serwer podaje swoje adresy LAN (`/api/net/lan-ips`,
 * bez ZeroTier); jeśli któryś jest OSIĄGALNY, a nie jesteśmy na nim — przeładowujemy panel na ten adres.
 * Tylko w apce (skorupa Capacitora ufa lokalnej CA); w przeglądarce nie ruszamy adresu.
 */
const CHECK_MS = 20_000;
const PROBE_TIMEOUT_MS = 1500;

@Injectable({ providedIn: 'root' })
export class LocalSwitch {
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  private started = false;
  private switching = false;

  start(): void {
    if (!this.browser || this.started) return;
    this.started = true;
    const tick = () => void this.check();
    tick();
    setInterval(tick, CHECK_MS);
    // Reaguj też na odzyskanie sieci i powrót apki na wierzch (wejście w domowe WiFi).
    window.addEventListener('online', tick);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) tick();
    });
  }

  private async check(): Promise<void> {
    if (this.switching) return;
    let ips: string[] = [];
    try {
      const res = await fetch('/api/net/lan-ips', { cache: 'no-store' });
      if (!res.ok) return;
      ips = (await res.json())?.ips ?? [];
    } catch {
      return;
    }
    if (!Array.isArray(ips) || !ips.length) return;
    // Już jesteśmy na jednym z lokalnych adresów domowych → nic nie rób.
    if (ips.includes(location.hostname)) return;
    const port = location.port ? `:${location.port}` : '';
    for (const ip of ips) {
      const base = `${location.protocol}//${ip}${port}`;
      if (await this.reachable(base)) {
        this.switching = true;
        location.replace(base + location.pathname + location.search + location.hash);
        return;
      }
    }
  }

  /** Szybki, cichy test osiągalności lokalnego adresu (self-signed → no-cors, liczy się brak błędu sieci). */
  private reachable(base: string): Promise<boolean> {
    return new Promise((resolve) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
      fetch(base + '/api/health', { mode: 'no-cors', cache: 'no-store', signal: ctrl.signal })
        .then(() => resolve(true))
        .catch(() => resolve(false))
        .finally(() => clearTimeout(timer));
    });
  }
}
