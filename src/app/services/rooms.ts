import { HttpClient } from '@angular/common/http';
import { Injectable, PLATFORM_ID, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { firstValueFrom } from 'rxjs';
import { Telemetry } from './telemetry';
import type { Floor } from '../models/floors.models';

/** Pomieszczenia domu (Ustawienia → Pomieszczenia): lista i przypisywanie urządzeń. */
@Injectable({ providedIn: 'root' })
export class Rooms {
  private readonly http = inject(HttpClient);
  private readonly telemetry = inject(Telemetry);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  readonly list = signal<string[]>([]);
  /** Piętra z pomieszczeniami (kolejność = kolejność na Pulpicie). */
  readonly floors = signal<Floor[]>([]);
  private loaded: Promise<void> | null = null;

  /** Wczytuje listę raz (kolejne wywołania czekają na to samo). */
  load(force = false): Promise<void> {
    if (!this.browser) return Promise.resolve();
    if (!this.loaded || force) {
      this.loaded = firstValueFrom(this.http.get<{ rooms: string[]; floors?: Floor[] }>('/api/rooms'))
        .then((r) => {
          this.list.set(r.rooms ?? []);
          this.floors.set(r.floors ?? []);
        })
        .catch(() => undefined);
    }
    return this.loaded;
  }

  /** Zapis listy; `renames` przenosi urządzenia i automatyzacje ze starej nazwy na nową. */
  async save(rooms: string[], renames: Record<string, string>, floors?: Floor[]): Promise<{ ok: boolean; message: string }> {
    try {
      const r = await firstValueFrom(
        this.http.put<{ rooms: string[]; devices: number; automations: number; floors: Floor[] }>('/api/rooms', { rooms, renames, floors }),
      );
      this.list.set(r.rooms);
      this.floors.set(r.floors ?? []);
      this.telemetry.fetchDevices();
      const moved = r.devices + r.automations;
      return { ok: true, message: moved ? `Zapisano. Zmienione przypisania: ${moved}.` : 'Zapisano.' };
    } catch (err) {
      const msg = (err as { error?: { message?: string } })?.error?.message;
      return { ok: false, message: msg || 'Nie udało się zapisać pomieszczeń.' };
    }
  }

  /** Przypisuje urządzenie do pomieszczenia (null = bez pomieszczenia). */
  async assign(ieee: string, room: string | null): Promise<boolean> {
    const ok = await this.telemetry.sendDeviceCommand(ieee, { room });
    if (ok) {
      this.telemetry.devices.update((list) => list.map((d) => (d.ieee_address === ieee ? { ...d, room } : d)));
      if (room && !this.list().includes(room)) void this.load(true);
    }
    return ok;
  }
}
