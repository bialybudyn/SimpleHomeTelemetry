/**
 * Obecność domowników (geofencing). Wersja sieciowa: „dom” = urządzenie konta łączy się
 * z panelem z adresu w domowej podsieci (LAN); „poza domem” = z adresu spoza niej (ZeroTier,
 * internet). Model współdzielony między backendem (PresenceService) a panelem (Pulpit, Ustawienia).
 */

/** Ustawienia wykrywania obecności. */
export interface PresenceConfig {
  /** Podsieci (CIDR, np. „10.0.0.0/24”) uznawane za „dom”. Puste = obecność wyłączona. */
  homeCidrs: string[];
  /**
   * Po ilu minutach ciszy z domowej sieci uznać osobę za „poza domem”.
   * 0 = nigdy (wtedy „poza domem” tylko po realnym połączeniu spoza domu) — bezpieczne,
   * bo nie zgłasza wyjścia, gdy telefon po prostu śpi w domu.
   */
  awayTimeoutMin: number;
}

export const DEFAULT_PRESENCE_CONFIG: PresenceConfig = { homeCidrs: [], awayTimeoutMin: 0 };

/** Najdłuższy timeout ciszy (min). */
export const MAX_PRESENCE_TIMEOUT_MIN = 1440;

/** Stan obecności jednej osoby (konta). */
export interface PersonPresence {
  accountId: number;
  name: string;
  /** Czy teraz w domu. */
  home: boolean;
  /** Czy kiedykolwiek widziano to konto (false = jeszcze nieznane). */
  seen: boolean;
  /** Od kiedy w bieżącym stanie (ISO) albo null. */
  since: string | null;
  /** Ostatnio widziane w domu / poza domem (ISO) albo null. */
  lastHome: string | null;
  lastAway: string | null;
}

/** Migawka obecności dla panelu. */
export interface PresenceSnapshot {
  /** Czy skonfigurowano podsieć domową (bez tego obecność nie działa). */
  configured: boolean;
  /** Czy ktokolwiek jest w domu. */
  anyoneHome: boolean;
  /** Ile osób w domu. */
  homeCount: number;
  people: PersonPresence[];
}

/** Zdarzenie zmiany obecności (na żywo do panelu). */
export interface PresenceChangedEvent {
  type: 'presence';
  accountId: number;
  name: string;
  home: boolean;
  anyoneHome: boolean;
  homeCount: number;
}
