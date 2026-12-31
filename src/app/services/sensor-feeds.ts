import { Injectable, PLATFORM_ID, inject, signal } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { isPlatformBrowser } from '@angular/common';
import { firstValueFrom } from 'rxjs';
import { slotOf, type SensorFeed } from '../models/sensor-feed.models';

/** Przekazywanie odczytów czujników do głowic i wyświetlaczy (wspólne dla kart urządzeń). */
@Injectable({ providedIn: 'root' })
export class SensorFeeds {
  private readonly http = inject(HttpClient);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  readonly feeds = signal<SensorFeed[]>([]);
  private loading: Promise<void> | null = null;
  private loadedAt = 0;

  load(force = false): Promise<void> {
    if (!this.browser) return Promise.resolve();
    if (this.loading) return this.loading;
    if (!force && Date.now() - this.loadedAt < 30_000) return Promise.resolve();
    this.loading = firstValueFrom(this.http.get<{ feeds: SensorFeed[] }>('/api/sensor-feeds'))
      .then((r) => {
        this.feeds.set(r.feeds ?? []);
        this.loadedAt = Date.now();
      })
      .catch(() => undefined)
      .finally(() => (this.loading = null));
    return this.loading;
  }

  feedFor(targetId: string, slot: 1 | 2 = 1): SensorFeed | undefined {
    return this.feeds().find((f) => f.targetId === targetId && slotOf(f) === slot);
  }

  /** Ustawia źródło (null = własny pomiar). Zwraca komunikat błędu albo null. */
  async set(targetId: string, sourceId: string | null, slot: 1 | 2 = 1): Promise<string | null> {
    try {
      const r = await firstValueFrom(this.http.put<{ feeds: SensorFeed[] }>(`/api/sensor-feeds/${encodeURIComponent(targetId)}`, { sourceId, slot }));
      this.feeds.set(r.feeds ?? []);
      this.loadedAt = Date.now();
      return null;
    } catch (err) {
      return err instanceof HttpErrorResponse ? (err.error?.message ?? err.message) : String(err);
    }
  }
}
