import { Injectable, PLATFORM_ID, inject } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';

/** Co ile sprawdzać, czy serwer ma nowszą wersję panelu. */
const CHECK_MS = 3 * 60_000;
/** Przeładowanie dopiero po tylu ms bez dotyku, myszy i klawiatury. */
const IDLE_MS = 2 * 60_000;

/**
 * Samoczynne przeładowanie po aktualizacji serwera. Ekrany na ścianie (kiosk) mają stronę
 * otwartą tygodniami i bez tego nigdy nie dostają nowych funkcji. Przeładowanie czeka,
 * aż nikt nie korzysta z ekranu i żadne pole formularza nie jest aktywne.
 */
@Injectable({ providedIn: 'root' })
export class AppRefresh {
  private readonly http = inject(HttpClient);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  private loaded: string | null = null;
  private pending = false;
  private lastInput = Date.now();
  private started = false;

  start(): void {
    if (!this.browser || this.started) return;
    this.started = true;
    const touch = () => (this.lastInput = Date.now());
    for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart']) window.addEventListener(ev, touch, { passive: true, capture: true });
    void this.check();
    setInterval(() => void this.check(), CHECK_MS);
    setInterval(() => this.maybeReload(), 15_000);
    // Po powrocie do karty sprawdź od razu (telefon wybudzony po nocy)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void this.check();
    });
  }

  private async check(): Promise<void> {
    if (this.pending) return;
    try {
      const v = await firstValueFrom(this.http.get<{ commit: string | null; built_at: string | null }>('/api/system/version'));
      const id = `${v.commit ?? ''}|${v.built_at ?? ''}`;
      if (id === '|') return;
      if (this.loaded === null) this.loaded = id;
      else if (id !== this.loaded) {
        this.pending = true;
        this.maybeReload();
      }
    } catch {
      // serwer w trakcie restartu albo brak logowania — spróbujemy później
    }
  }

  private maybeReload(): void {
    if (!this.pending) return;
    const el = document.activeElement as HTMLElement | null;
    const editing = !!el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
    const idle = Date.now() - this.lastInput >= IDLE_MS;
    if (document.visibilityState === 'hidden' || (idle && !editing)) location.reload();
  }
}
