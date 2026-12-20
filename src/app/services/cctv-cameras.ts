import { Injectable, PLATFORM_ID, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import type { VendorApi } from '../models/cctv-vendor.models';
import type { CameraSchedule, ScheduleState } from '../models/cctv-schedule.models';

/** Kamera CCTV tak, jak widzi ją przeglądarka (adresy z ukrytym hasłem). */
export interface CctvCamera {
  id: string;
  name: string;
  /** Adres MAC (zapamiętany przez panel) — po nim kamera jest znajdowana pod nowym adresem IP. */
  mac?: string;
  /** false = nie szukaj kamery pod nowym adresem. */
  find_moved?: boolean;
  url: string;
  sub_url: string;
  enabled: boolean;
  /** Kamera obrotowa (ONVIF PTZ). */
  ptz?: boolean;
  onvif_port?: number;
  /** Odwrócona oś pozioma obrotu (kamera jedzie w lewo zamiast w prawo). */
  ptz_invert_pan?: boolean;
  /** Odwrócona oś pionowa (obraz obrócony o 180°). */
  ptz_invert_tilt?: boolean;
  /** Najniżej w dół (stopnie); brak = pełny zakres kamery. */
  ptz_tilt_min?: number;
  /** Zapisane hasło lokalnego API Sonoff (samo hasło nigdy nie przychodzi z serwera). */
  sonoff_api?: boolean;
  /** API producenta (Hikvision/Hanwha): okno ustawień i wykrycia kamery. */
  vendor_api?: VendorApi;
  /** Alarm, gdy kamera wykryje osobę. Dawne godziny czuwania od–do (zastępuje je alarm_schedule). */
  person_alarm?: boolean;
  person_alarm_from?: string;
  person_alarm_to?: string;
  /** Kiedy kamera czuwa i kiedy nagrywa (brak = całą dobę) oraz ich stan teraz (z serwera). */
  alarm_schedule?: CameraSchedule;
  record_schedule?: CameraSchedule;
  alarm_state?: ScheduleState;
  /** Kiedy kamera działa (poza tym obraz niedostępny) i stan teraz. */
  active_schedule?: CameraSchedule;
  active_state?: ScheduleState;
  record_state?: ScheduleState;
  /** Nagrywanie na serwerze (brak = wyłączone) i strumień do nagrywania. */
  record?: 'continuous' | 'events';
  record_quality?: 'main' | 'sub';
}

/** Lista kamer CCTV wspólna dla Pulpitu (przypisanie do czujników ruchu) i okienek podglądu. */
@Injectable({ providedIn: 'root' })
export class CctvCameras {
  private readonly http = inject(HttpClient);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  readonly cameras = signal<CctvCamera[]>([]);
  private loading: Promise<void> | null = null;
  private loadedAt = 0;

  /** Pobiera listę (najwyżej raz na minutę, chyba że `force`). */
  load(force = false): Promise<void> {
    if (!this.browser) return Promise.resolve();
    if (this.loading) return this.loading;
    if (!force && this.loadedAt && Date.now() - this.loadedAt < 60_000) return Promise.resolve();
    this.loading = firstValueFrom(this.http.get<{ cameras: CctvCamera[] }>('/api/cctv'))
      .then((res) => {
        this.cameras.set(res.cameras ?? []);
        this.loadedAt = Date.now();
      })
      .catch(() => undefined)
      .finally(() => (this.loading = null));
    return this.loading;
  }

  /** Zapisane pozycje kamer obrotowych (do przypisania czujnikom); pobierane raz na kamerę. */
  readonly presets = signal<Record<string, { id: string; name: string }[]>>({});
  private readonly presetsAsked = new Set<string>();

  loadPresets(cameraId: string, force = false): void {
    if (!this.browser || !cameraId || (!force && this.presetsAsked.has(cameraId))) return;
    this.presetsAsked.add(cameraId);
    firstValueFrom(this.http.get<{ state: { presets?: { id: string; name: string }[] } }>(`/api/cctv/cameras/${encodeURIComponent(cameraId)}/ptz/state`))
      .then((res) => this.presets.update((m) => ({ ...m, [cameraId]: (res.state?.presets ?? []).map((p) => ({ id: p.id, name: p.name })) })))
      .catch(() => this.presetsAsked.delete(cameraId));
  }

  /** Zakładka CCTV zmieniła listę — reszta panelu dostaje ją od razu. */
  set(list: CctvCamera[]): void {
    this.cameras.set(list);
    this.loadedAt = Date.now();
  }
}
