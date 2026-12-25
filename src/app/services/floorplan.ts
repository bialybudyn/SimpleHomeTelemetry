import { HttpClient } from '@angular/common/http';
import { Injectable, PLATFORM_ID, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { firstValueFrom } from 'rxjs';
import type { FloorPlanRoom } from '../models/floorplan.models';

/** Plan domu (wielokąty pomieszczeń): odczyt i zapis, wspólny dla edytora i widoku na Pulpicie. */
@Injectable({ providedIn: 'root' })
export class FloorPlan {
  private readonly http = inject(HttpClient);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  readonly rooms = signal<FloorPlanRoom[]>([]);
  private loaded: Promise<void> | null = null;

  /** Wczytuje plan raz (kolejne wywołania czekają na to samo); `force` wymusza ponowny odczyt. */
  load(force = false): Promise<void> {
    if (!this.browser) return Promise.resolve();
    if (!this.loaded || force) {
      this.loaded = firstValueFrom(this.http.get<{ rooms: FloorPlanRoom[] }>('/api/floorplan'))
        .then((r) => {
          this.rooms.set(Array.isArray(r.rooms) ? r.rooms : []);
        })
        .catch(() => undefined);
    }
    return this.loaded;
  }

  /** Zapis całego planu. */
  async save(rooms: FloorPlanRoom[]): Promise<{ ok: boolean; message: string }> {
    try {
      const r = await firstValueFrom(this.http.put<{ rooms: FloorPlanRoom[] }>('/api/floorplan', { rooms }));
      this.rooms.set(Array.isArray(r.rooms) ? r.rooms : []);
      return { ok: true, message: 'Zapisano plan domu.' };
    } catch (err) {
      const msg = (err as { error?: { message?: string } })?.error?.message;
      return { ok: false, message: msg || 'Nie udało się zapisać planu domu.' };
    }
  }
}
