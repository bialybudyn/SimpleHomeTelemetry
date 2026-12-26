import { HttpClient } from '@angular/common/http';
import { Injectable, PLATFORM_ID, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { firstValueFrom } from 'rxjs';
import type { HeatingController, HeatingStatus } from '../models/heating.models';

/** Lista skonfigurowanych pieców (regulatorów) i ich stan — dla edytora planu i widoku domu. */
@Injectable({ providedIn: 'root' })
export class Heating {
  private readonly http = inject(HttpClient);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  readonly controllers = signal<HeatingController[]>([]);
  readonly statuses = signal<HeatingStatus[]>([]);
  private loaded: Promise<void> | null = null;

  load(force = false): Promise<void> {
    if (!this.browser) return Promise.resolve();
    if (!this.loaded || force) {
      this.loaded = firstValueFrom(this.http.get<{ controllers: HeatingController[]; statuses: HeatingStatus[] }>('/api/heating'))
        .then((r) => {
          this.controllers.set(Array.isArray(r.controllers) ? r.controllers : []);
          this.statuses.set(Array.isArray(r.statuses) ? r.statuses : []);
        })
        .catch(() => undefined);
    }
    return this.loaded;
  }

  statusOf(id: string): HeatingStatus | null {
    return this.statuses().find((s) => s.id === id) ?? null;
  }
}
