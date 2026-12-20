/**
 * Obrót kamer (PTZ): zapamiętane pozycje, trasy (sekwencje pozycji, także w pętli) i stan sterowania.
 * Współdzielone przez backend (PtzControl) i panel (krzyżak, edytor tras, harmonogram).
 */

/** Pozycja absolutna w jednostkach kamery (Sonoff: stopnie). */
export interface PtzPosition {
  pan: number;
  tilt: number;
}

/**
 * Zapamiętana pozycja. Z pan/tilt — trzymana przez serwer (kamera z ruchem absolutnym);
 * z token — zapisana w samej kamerze (ONVIF SetPreset, kamery bez ruchu absolutnego).
 */
export interface PtzSavedPreset {
  id: string;
  name: string;
  pan?: number;
  tilt?: number;
  token?: string;
}

export interface PtzTourStep {
  presetId: string;
  /** Ile sekund kamera patrzy w tę stronę po dojechaniu. */
  dwellSec: number;
}

/** Trasa: kolejne pozycje z czasem postoju; w pętli zaczyna od nowa po ostatniej. */
export interface PtzTour {
  id: string;
  name: string;
  loop: boolean;
  steps: PtzTourStep[];
}

export interface PtzRunning {
  tourId: string;
  name: string;
  /** Numer bieżącego kroku (od 0). */
  step: number;
  /** Ręczne sterowanie wstrzymuje trasę do tej chwili (ISO); potem trasa rusza dalej. */
  pausedUntil: string | null;
}

export interface PtzState {
  /** absolute — pozycje i trasy liczone przez serwer; continuous — tylko ruch ciągły i pozycje kamery. */
  mode: 'absolute' | 'continuous';
  /** Gdzie kamera patrzy (śledzone przez serwer); null = nie wiadomo, np. po restarcie. */
  position: PtzPosition | null;
  presets: PtzSavedPreset[];
  tours: PtzTour[];
  running: PtzRunning | null;
  /** Pozycja domowa ustawiona w panelu; null = środek zakresu (albo kamera trzyma ją sama). */
  home?: PtzPosition | null;
  /** Tylko z API panelu (kamera z obrotem na współrzędne). */
  tracking?: PtzTracking;
  /** Białe światło kamery Sonoff (tryb noktowizji); brak = kamera go nie ma. */
  light?: boolean;
}

/** Polecenie dla kamery z automatyzacji / harmonogramu. */
export type PtzActionOp = 'preset' | 'tour' | 'stop_tour' | 'home';

export const PTZ_OP_LABELS: Record<PtzActionOp, string> = {
  preset: 'Obróć na pozycję',
  tour: 'Uruchom trasę',
  stop_tour: 'Zatrzymaj trasę',
  home: 'Pozycja domowa',
};

/** Ręczne sterowanie wstrzymuje trasę na tyle sekund. */
export const PTZ_MANUAL_PAUSE_SEC = 120;

/** Śledzenie ruchu: panel obraca kamerę za ruchem w obrazie (człowiek, pies…). */
export type TrackSensitivity = 'low' | 'medium' | 'high';
/** Kto śledzi: kamera (wbudowane śledzenie człowieka, API Sonoff) albo panel (każdy ruch, też pies). */
export type TrackMode = 'camera' | 'panel';

export interface PtzTracking {
  enabled: boolean;
  mode: TrackMode;
  /** Kamera ma wbudowane śledzenie dostępne przez API (np. Sonoff CAM-PT2 z hasłem panelu). */
  cameraAvailable: boolean;
  sensitivity: TrackSensitivity;
  /** Powrót po tylu sekundach bez ruchu (0 = zostaje). */
  returnSec: number;
  /** 'home' albo id zapisanej pozycji. */
  returnTo: string;
  /** Gdy jedzie trasa: po tylu sekundach bez ruchu trasa rusza dalej. */
  tourResumeSec: number;
  /** Obserwacja obrazu działa. */
  active: boolean;
  lastMotionAt: string | null;
  lastAimAt: string | null;
  /** Dlaczego chwilowo nie śledzi (trasa, sterowanie ręczne). */
  paused: string | null;
}
export const TRACK_RETURN_OPTIONS = [0, 30, 60, 120, 300, 600];
export const TOUR_RESUME_OPTIONS = [10, 20, 30, 60, 120, 300, 600];
