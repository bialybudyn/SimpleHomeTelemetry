import { HttpClient } from '@angular/common/http';
import { Injectable, PLATFORM_ID, computed, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { firstValueFrom } from 'rxjs';
import {
  type CalendarConfig,
  type CalendarEvent,
  type CalendarSnapshot,
  type CalendarSourceStatus,
} from '../models/calendar.models';

/** Kalendarz domowy po stronie panelu: migawka najbliższych wydarzeń + konfiguracja źródeł iCal. */
@Injectable({ providedIn: 'root' })
export class Calendar {
  private readonly http = inject(HttpClient);
  private readonly platformId = inject(PLATFORM_ID);

  private readonly snapshot = signal<CalendarSnapshot | null>(null);
  readonly config = signal<CalendarConfig | null>(null);
  readonly saving = signal<boolean>(false);

  readonly enabled = computed<boolean>(() => this.snapshot()?.enabled ?? false);
  readonly events = computed<CalendarEvent[]>(() => this.snapshot()?.events ?? []);
  readonly sources = computed<CalendarSourceStatus[]>(() => this.snapshot()?.sources ?? []);
  /** Najbliższe wydarzenie (do podglądu w zwiniętym nagłówku). */
  readonly next = computed<CalendarEvent | null>(() => this.events()[0] ?? null);

  async load(): Promise<void> {
    if (!isPlatformBrowser(this.platformId)) return;
    try {
      const snap = await firstValueFrom(this.http.get<CalendarSnapshot>('/api/calendar'));
      this.snapshot.set(snap);
    } catch {
      /* zostaw poprzednią migawkę */
    }
  }

  async loadConfig(): Promise<void> {
    if (!isPlatformBrowser(this.platformId)) return;
    try {
      const cfg = await firstValueFrom(this.http.get<CalendarConfig>('/api/calendar/config'));
      this.config.set(cfg);
    } catch {
      /* brak uprawnień / błąd — zostaw */
    }
  }

  async saveConfig(patch: Partial<CalendarConfig>): Promise<boolean> {
    if (!isPlatformBrowser(this.platformId)) return false;
    this.saving.set(true);
    try {
      const res = await firstValueFrom(
        this.http.put<{ success: boolean; config: CalendarConfig }>('/api/calendar/config', patch),
      );
      if (res?.config) this.config.set(res.config);
      await this.load();
      return !!res?.success;
    } catch {
      return false;
    } finally {
      this.saving.set(false);
    }
  }

  async refresh(): Promise<void> {
    if (!isPlatformBrowser(this.platformId)) return;
    try {
      const res = await firstValueFrom(
        this.http.post<{ success: boolean; snapshot: CalendarSnapshot }>('/api/calendar/refresh', {}),
      );
      if (res?.snapshot) this.snapshot.set(res.snapshot);
    } catch {
      /* ignoruj */
    }
  }
}
