/**
 * Harmonogram kamery — kiedy nagrywa i kiedy czuwa (wykrycia, alarm).
 *  - always: całą dobę,
 *  - hours: od–do (GG:MM), przez północ też działa,
 *  - night: od zachodu do wschodu słońca, day: od wschodu do zachodu (lokalizacja z automatyzacji).
 * offset_min (night/day): zapas w minutach, dodatni wydłuża okno z obu stron, ujemny skraca.
 * days: dni tygodnia startu okna (0 = niedziela … 6 = sobota); brak = codziennie.
 * Okno nocne zaczęte w piątek trwa do sobotniego rana, choć sobota nie jest zaznaczona.
 */
export type ScheduleKind = 'always' | 'hours' | 'night' | 'day';

export interface CameraSchedule {
  kind: ScheduleKind;
  from?: string;
  to?: string;
  offset_min?: number;
  days?: number[];
}

export const SCHEDULE_KINDS: ScheduleKind[] = ['always', 'hours', 'night', 'day'];

/** Stan harmonogramu wyliczony na serwerze (do przeglądarki). */
export interface ScheduleState {
  active: boolean;
  /** Najbliższa zmiana (włączenie/wyłączenie) w ciągu tygodnia; null = brak (np. całą dobę). */
  next: string | null;
}

export interface SunInfo {
  sunrise: string | null;
  sunset: string | null;
}
