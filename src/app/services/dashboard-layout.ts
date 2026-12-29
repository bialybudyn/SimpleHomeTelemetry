import { Injectable, PLATFORM_ID, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { EMPTY_LAYOUT, normalizeLayout, type DashboardLayout as Layout } from '../models/dashboard.models';

const SAVE_DELAY_MS = 500;
/** Kopia ostatniego układu: Pulpit od razu rysuje się po swojemu, zanim odpowie serwer. */
const CACHE_KEY = 'dashboard_layout';
/** Dawne kolejności kafelków, trzymane tylko w przeglądarce. */
const LEGACY_KEYS = ['z2m_zigbee_custom_order', 'z2m_wifi_custom_order'];

/** Układ Pulpitu zalogowanego konta: wczytanie, tryb układania i samoczynny zapis. */
@Injectable({ providedIn: 'root' })
export class DashboardLayout {
  private readonly http = inject(HttpClient);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Rośnie przy każdej zmianie: spóźniona odpowiedź serwera nie nadpisze świeższego układu. */
  private revision = 0;

  readonly layout = signal<Layout>(EMPTY_LAYOUT);
  readonly editing = signal(false);
  readonly saveState = signal<'idle' | 'saving' | 'saved' | 'error'>('idle');

  constructor() {
    if (!this.browser) return;
    this.layout.set(this.read(CACHE_KEY) ? normalizeLayout(this.read(CACHE_KEY)) : this.legacy());
    void this.load();
    // Ten sam użytkownik mógł w międzyczasie zmienić układ na innym urządzeniu; przy chowaniu aplikacji zapisz od razu
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (this.timer) void this.save();
      } else if (!this.editing()) void this.load();
    });
  }

  async load(): Promise<void> {
    if (!this.browser || this.timer || this.saveState() === 'saving' || this.saveState() === 'error') return;
    const rev = this.revision;
    try {
      const { layout } = await firstValueFrom(this.http.get<{ layout: Layout | null }>('/api/dashboard/layout'));
      if (rev !== this.revision) return;
      this.layout.set(layout ? normalizeLayout(layout) : this.legacy());
      this.cache(layout ? this.layout() : null);
    } catch {
      // brak odpowiedzi — zostaje układ z pamięci przeglądarki
    }
  }

  patch(p: Partial<Layout>): void {
    this.revision++;
    this.layout.update((l) => ({ ...l, ...p }));
    this.cache(this.layout());
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.save(), SAVE_DELAY_MS);
  }

  reset(): void {
    this.patch({ ...EMPTY_LAYOUT });
  }

  async save(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const rev = this.revision;
    this.saveState.set('saving');
    let ok = true;
    try {
      await firstValueFrom(this.http.put('/api/dashboard/layout', this.layout()));
    } catch {
      ok = false;
    }
    if (rev === this.revision) this.saveState.set(ok ? 'saved' : 'error');
  }

  private legacy(): Layout {
    const tiles = LEGACY_KEYS.flatMap((k) => (this.read(k) as string[] | null) ?? []);
    return normalizeLayout({ tiles });
  }

  private read(key: string): unknown {
    try {
      return JSON.parse(localStorage.getItem(key) ?? 'null');
    } catch {
      return null;
    }
  }

  private cache(l: Layout | null): void {
    try {
      if (l) localStorage.setItem(CACHE_KEY, JSON.stringify(l));
      else localStorage.removeItem(CACHE_KEY);
    } catch {
      // brak localStorage — układ i tak jest na serwerze
    }
  }
}
