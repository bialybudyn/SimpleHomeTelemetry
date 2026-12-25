import { HttpClient } from '@angular/common/http';
import { Injectable, PLATFORM_ID, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { firstValueFrom } from 'rxjs';
import type { FloorPlanFeature, FloorPlanRoom } from '../models/floorplan.models';

interface PlanResponse {
  rooms: FloorPlanRoom[];
  features?: FloorPlanFeature[];
}

/** Plan domu (wielokąty pomieszczeń + elementy): odczyt i zapis, wspólny dla edytora i Pulpitu. */
@Injectable({ providedIn: 'root' })
export class FloorPlan {
  private readonly http = inject(HttpClient);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  readonly rooms = signal<FloorPlanRoom[]>([]);
  readonly features = signal<FloorPlanFeature[]>([]);
  private loaded: Promise<void> | null = null;

  /** Wczytuje plan raz (kolejne wywołania czekają na to samo); `force` wymusza ponowny odczyt. */
  load(force = false): Promise<void> {
    if (!this.browser) return Promise.resolve();
    if (!this.loaded || force) {
      this.loaded = firstValueFrom(this.http.get<PlanResponse>('/api/floorplan'))
        .then((r) => {
          this.rooms.set(Array.isArray(r.rooms) ? r.rooms : []);
          this.features.set(Array.isArray(r.features) ? r.features : []);
        })
        .catch(() => undefined);
    }
    return this.loaded;
  }

  /** Zapis całego planu (pomieszczenia + elementy). */
  async save(rooms: FloorPlanRoom[], features: FloorPlanFeature[]): Promise<{ ok: boolean; message: string }> {
    try {
      const r = await firstValueFrom(this.http.put<PlanResponse>('/api/floorplan', { rooms, features }));
      this.rooms.set(Array.isArray(r.rooms) ? r.rooms : []);
      this.features.set(Array.isArray(r.features) ? r.features : []);
      return { ok: true, message: 'Zapisano plan domu.' };
    } catch (err) {
      const msg = (err as { error?: { message?: string } })?.error?.message;
      return { ok: false, message: msg || 'Nie udało się zapisać planu domu.' };
    }
  }
}
