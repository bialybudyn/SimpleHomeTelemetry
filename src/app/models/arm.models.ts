import type { Device } from './telemetry.models';

/** Uzbrojenie domu: armed + od kiedy i kto (panel, głos, automatyzacja). */
export interface ArmState {
  armed: boolean;
  since: string | null;
  by: string | null;
}

/** Czujnik w alarmie: otwarcie/ruch przy uzbrojonym domu wywołuje alarm (opóźniony — po czasie na wejście). */
export interface AlarmSensor {
  id: string;
  /** Drzwi wejściowe: najpierw odliczanie na rozbrojenie, potem alarm. Okna: od razu. */
  delayed: boolean;
  /** Pełnoekranowy, głośny alarm na telefonie dla tego czujnika (domyślnie tak). */
  fullscreen: boolean;
}

export interface AlarmConfig {
  /** Wszystkie czujniki otwarcia (także dodane później) — poza wykluczonymi. */
  allContacts: boolean;
  /** Czujniki otwarcia wyłączone z „wszystkich”. */
  excluded: string[];
  /** Czujniki wybrane ręcznie (ruch) i ustawienie „wejście” (także dla czujników z „wszystkich”). */
  sensors: AlarmSensor[];
  /** Czas na wyjście po uzbrojeniu (czujniki nie działają). */
  exitDelaySec: number;
  /** Czas na rozbrojenie po wejściu (czujnik opóźniony). */
  entryDelaySec: number;
  /** Jak długo trwa syrena (potem dom zostaje uzbrojony). */
  sirenSec: number;
  /** Kamery z alarmem dźwiękowym (odstraszanie albo wyjście alarmowe). */
  cameraIds: string[];
  /** Alarm we wszystkich kamerach, które go mają (także dodanych później); inaczej tylko `cameraIds`. */
  allAlarmCameras: boolean;
  /** Syrena i czerwony ekran w panelach (przeglądarki z otwartym panelem). */
  panelSiren: boolean;
  /** Komunikat „Alarm!” na telewizorach (Ustawienia → Komunikaty). */
  announce: boolean;
  /** Zdjęcia z kamer przy każdym zdarzeniu w uzbrojonym domu (czujnik albo wykrycie przez kamerę). */
  photos: boolean;
  /** Zdjęcia ze wszystkich kamer (także dodanych później); inaczej tylko z `photoCameraIds`. */
  photoAllCameras: boolean;
  photoCameraIds: string[];
}

export const ALARM_DEFAULTS: AlarmConfig = { allContacts: true, excluded: [], sensors: [], exitDelaySec: 30, entryDelaySec: 30, sirenSec: 180, cameraIds: [], allAlarmCameras: false, panelSiren: true, announce: true, photos: true, photoAllCameras: true, photoCameraIds: [] };

/**
 * Faza alarmu: off — rozbrojony, exit — odliczanie na wyjście, armed — czuwa,
 * entry — wejście wykryte (czas na rozbrojenie), alarm — syrena.
 */
export type AlarmPhase = 'off' | 'exit' | 'armed' | 'entry' | 'alarm';

export interface AlarmStatus {
  phase: AlarmPhase;
  /** Koniec odliczania (exit/entry) albo syreny (alarm). */
  until: string | null;
  /** Czujnik, który wywołał wejście/alarm. */
  sensor: string | null;
  /** Ostatni alarm (zostaje do rozbrojenia). */
  lastAlarm: { at: string; sensor: string } | null;
  /** Czujniki alarmu otwarte teraz (np. okno zostawione przy uzbrajaniu). */
  open: string[];
  /** Rozbrojenie i wyciszenie wymagają PIN-u. */
  pin: boolean;
  /** Za dużo błędnych PIN-ów: blokada do tej chwili. */
  lockedUntil: string | null;
}

const isContact = (d: Device) => typeof d.contact === 'boolean' && typeof d.occupancy !== 'boolean';
/** Drzwi wejściowe po nazwie — domyślnie z czasem na rozbrojenie. */
export const looksLikeEntry = (name: string) => /drzwi|wej[sś]|furtk|brama|gara/i.test(name);

/** Czujniki, które naprawdę uzbrajają: wybrane ręcznie + wszystkie czujniki otwarcia (gdy włączone). */
export function effectiveAlarmSensors(cfg: AlarmConfig, devices: Device[]): AlarmSensor[] {
  const out = new Map<string, AlarmSensor>();
  // Znormalizuj flagi (stare konfiguracje bez `fullscreen` → domyślnie pełny ekran).
  for (const s of cfg.sensors) out.set(s.id, { id: s.id, delayed: s.delayed === true, fullscreen: s.fullscreen !== false });
  if (cfg.allContacts) {
    for (const d of devices) {
      if (!isContact(d) || cfg.excluded.includes(d.ieee_address) || out.has(d.ieee_address)) continue;
      out.set(d.ieee_address, { id: d.ieee_address, delayed: looksLikeEntry(d.friendly_name), fullscreen: true });
    }
  }
  for (const id of cfg.excluded) out.delete(id);
  return [...out.values()];
}

/** Zdjęcie z kamery przy uzbrojonym domu (ws „alarm_photo”); obraz: /api/cctv/snapshots/:id. */
export interface AlarmPhoto {
  id: number;
  camera_id: string;
  camera_name: string;
  label: string;
  ts: string;
  critical: boolean;
}

/** Ile zdjęć robi jedno zdarzenie przy uzbrojonym domu. */
export const ALARM_PHOTO_BURST = 3;
