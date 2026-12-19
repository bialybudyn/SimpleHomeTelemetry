/** Nagrywanie kamer na serwerze: ustawienia rotacji, oś czasu i zajętość dysku. */

/** off = nie nagrywaj, continuous = całą dobę, events = tylko minuty wokół zdarzeń i alarmów. */
export type RecordMode = 'off' | 'continuous' | 'events';

export interface RecordingSettings {
  /** Łączny limit miejsca na nagrania wszystkich kamer (GB) — po przekroczeniu znikają najstarsze. */
  maxGb: number;
  /** Nagrania starsze niż tyle dni są usuwane. */
  maxDays: number;
  /** Tryb „tylko zdarzenia”: tyle sekund przed i po zdarzeniu zostaje. */
  eventPadSec: number;
}

/**
 * person = kamera wykryła osobę, motion = kamera wykryła ruch, line/zone/face/tamper = przekroczenie linii,
 * wtargnięcie w strefę, twarz, zasłonięcie (API Hikvision/Hanwha), sensor = czujnik ruchu lub otwarcia przypisany
 * do kamery, alarm = alarm panelu.
 */
export type RecordingEventKind = 'person' | 'motion' | 'line' | 'zone' | 'face' | 'tamper' | 'sensor' | 'alarm';

export interface RecordingEvent {
  at: string;
  kind: RecordingEventKind;
  label: string;
}

export interface RecordingSegment {
  file: string;
  start: string;
  end: string;
  size: number;
  /** Plik jest właśnie zapisywany. */
  live: boolean;
}

export interface RecordingTimeline {
  segments: RecordingSegment[];
  events: RecordingEvent[];
  recording: boolean;
  /** Dlaczego nie nagrywa (ostatni błąd ffmpeg), gdy powinno. */
  error: string | null;
}

export interface RecordingUsage {
  totalBytes: number;
  freeBytes: number | null;
  cameras: { id: string; bytes: number; oldest: string | null; recording: boolean; error: string | null }[];
  settings: RecordingSettings;
}

/**
 * Zdjęcie z rejestru (48 h): motion = czujnik ruchu/otwarcia z przypisaną kamerą, person = kamera wykryła
 * osobę, automation = zdjęcie z automatyzacji (np. po obrocie kamery na drzwi).
 */
export interface SnapshotEntry {
  id: number;
  camera_id: string;
  /** ms od epoki */
  ts: number;
  kind: 'motion' | 'person' | 'automation' | 'alarm';
  label: string;
}
