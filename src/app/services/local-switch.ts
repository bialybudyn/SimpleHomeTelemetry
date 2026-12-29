import { Injectable, PLATFORM_ID, inject } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { chooseHost, type PanelHosts } from '../utils/panel-host';

/** Jak często sprawdzać łączność, gdy wszystko działa, i jak często, gdy panel nie odpowiada. */
const CHECK_MS = 10_000;
const RETRY_MS = 1_500;
const PROBE_TIMEOUT_MS = 1_500;
const ADDRESSES_TTL_MS = 5 * 60_000;
const STORE_KEY = 'simplehome.hosts';

/**
 * W aplikacji: pilnuje, żeby panel działał pod osiągalnym adresem — w domu lokalnym, poza domem przez
 * ZeroTier — i sam przeładowuje go na właściwy, bez restartu apki. Adresy podaje serwer (`/api/net/lan-ips`);
 * zapamiętujemy je, bo po wyjściu z domu nie ma już kogo zapytać.
 * Tylko w apce (skorupa Capacitora ufa lokalnej CA); w przeglądarce nie ruszamy adresu.
 */
@Injectable({ providedIn: 'root' })
export class LocalSwitch {
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  private started = false;
  private switching = false;
  private busy = false;
  private again = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private hosts: PanelHosts | null = null;
  private hostsAt = 0;

  start(): void {
    if (!this.browser || this.started) return;
    this.started = true;
    try {
      this.hosts = JSON.parse(localStorage.getItem(STORE_KEY) ?? 'null') as PanelHosts | null;
    } catch {
      // brak zapisu — adresy przyjdą z serwera
    }
    const now = () => void this.check();
    now();
    // Zmiana sieci (Wi-Fi ↔ komórkowa) i powrót apki na wierzch: sprawdzamy od razu
    window.addEventListener('online', now);
    window.addEventListener('offline', now);
    (navigator as unknown as { connection?: EventTarget }).connection?.addEventListener?.('change', now);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) now();
    });
  }

  private async check(): Promise<void> {
    if (this.switching) return;
    if (this.busy) {
      this.again = true; // sieć zmieniła się w trakcie sprawdzania
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (document.hidden) return; // wznowi nas powrót na wierzch
    this.busy = true;
    let next = CHECK_MS;
    try {
      if (!this.hosts || Date.now() - this.hostsAt > ADDRESSES_TTL_MS) await this.loadHosts();
      if (this.hosts) {
        const r = await chooseHost(location.hostname, this.hosts, (h) => this.reachable(h));
        if ('offline' in r) next = RETRY_MS;
        else if ('host' in r && !(this.hosts.local.includes(r.host) && this.editing() && (await this.reachable(location.hostname)))) return this.go(r.host);
      }
    } finally {
      this.busy = false;
      if (!this.switching) {
        if (this.again) next = 0;
        this.again = false;
        this.timer = setTimeout(() => void this.check(), next);
      }
    }
  }

  private async loadHosts(): Promise<void> {
    try {
      const res = await fetch('/api/net/lan-ips', { cache: 'no-store', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      if (!res.ok) return;
      const d = (await res.json()) as { ips?: string[]; remote?: string[] };
      this.hosts = { local: d.ips ?? [], remote: d.remote ?? [] };
      this.hostsAt = Date.now();
      localStorage.setItem(STORE_KEY, JSON.stringify(this.hosts));
    } catch {
      // serwer nieosiągalny pod tym adresem — zostają zapamiętane adresy
    }
  }

  private base(host: string): string {
    return `${location.protocol}//${host}${location.port ? `:${location.port}` : ''}`;
  }

  private go(host: string): void {
    this.switching = true;
    // sessionStorage nie przechodzi między adresami, więc znacznik „jestem w apce” wieziemy w adresie
    const q = new URLSearchParams(location.search);
    const home = sessionStorage.getItem('apphome');
    if (home) q.set('apphome', home);
    const search = q.toString();
    location.replace(`${this.base(host)}${location.pathname}${search ? `?${search}` : ''}${location.hash}`);
    // Gdyby nawigacja się nie powiodła, wracamy do pilnowania
    setTimeout(() => {
      this.switching = false;
      void this.check();
    }, 15_000);
  }

  /** Ktoś właśnie pisze — przejście na szybszy adres może poczekać. */
  private editing(): boolean {
    const el = document.activeElement as HTMLElement | null;
    return !!el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
  }

  /** Cichy test osiągalności (inny adres = no-cors, liczy się brak błędu sieci). */
  private reachable(host: string): Promise<boolean> {
    return fetch(`${this.base(host)}/api/health`, { mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) }).then(
      () => true,
      () => false,
    );
  }
}
