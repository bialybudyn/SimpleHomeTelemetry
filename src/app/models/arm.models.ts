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
}

export interface AlarmConfig {
  sensors: AlarmSensor[];
  /** Czas na wyjście po uzbrojeniu (czujniki nie działają). */
  exitDelaySec: number;
  /** Czas na rozbrojenie po wejściu (czujnik opóźniony). */
  entryDelaySec: number;
  /** Jak długo trwa syrena (potem dom zostaje uzbrojony). */
  sirenSec: number;
  /** Kamery z alarmem dźwiękowym (Sonoff — odstraszanie, Hanwha — wyjście alarmowe). */
  cameraIds: string[];
  /** Syrena i czerwony ekran w panelach (przeglądarki z otwartym panelem). */
  panelSiren: boolean;
  /** Komunikat „Alarm!” na telewizorach (Ustawienia → Komunikaty). */
  announce: boolean;
}

export const ALARM_DEFAULTS: AlarmConfig = { sensors: [], exitDelaySec: 30, entryDelaySec: 30, sirenSec: 180, cameraIds: [], panelSiren: true, announce: true };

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
}
