/**
 * Obecność domowników (geofencing). Trzy źródła:
 *  - SIEĆ: „dom” = konto łączy się z panelem z adresu w domowej podsieci (LAN); spoza = poza domem.
 *  - Wi-Fi: aplikacja zgłasza SSID/BSSID bieżącej sieci (zgodny z domowym AP = pewnie w domu).
 *  - GPS: aplikacja zgłasza wejście/wyjście z geofence domowego i (opcjonalnie) pozycję na mapę.
 * Sygnał z telefonu (Wi-Fi/GPS) ma priorytet nad siecią, gdy świeży. Model współdzielony: backend + panel.
 */

/** Ustawienia wykrywania obecności. */
export interface PresenceConfig {
  /** Podsieci (CIDR, np. „10.0.0.0/24”) uznawane za „dom”. Puste = wariant sieciowy wyłączony. */
  homeCidrs: string[];
  /**
   * Po ilu minutach ciszy z domowej sieci uznać osobę za „poza domem”.
   * 0 = nigdy (wtedy „poza domem” tylko po realnym połączeniu spoza domu) — bezpieczne,
   * bo nie zgłasza wyjścia, gdy telefon po prostu śpi w domu.
   */
  awayTimeoutMin: number;
  /** Środek geofence domowego (GPS). null = użyj lokalizacji domu z automatyzacji (słońce). */
  homeLat?: number | null;
  homeLon?: number | null;
  /** Promień geofence domowego w metrach. */
  homeRadiusM?: number;
  /** Domowe sieci Wi-Fi (SSID) — podłączenie = pewne „w domu”. */
  homeSsids: string[];
  /** Domowe punkty dostępu (BSSID, MAC AP) — pewniejsze niż SSID (trudniej podrobić). */
  homeBssids: string[];
}

export const DEFAULT_HOME_RADIUS_M = 150;
export const MIN_HOME_RADIUS_M = 50;
export const MAX_HOME_RADIUS_M = 2000;

export const DEFAULT_PRESENCE_CONFIG: PresenceConfig = {
  homeCidrs: [],
  awayTimeoutMin: 0,
  homeLat: null,
  homeLon: null,
  homeRadiusM: DEFAULT_HOME_RADIUS_M,
  homeSsids: [],
  homeBssids: [],
};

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
  /** Źródło ostatniego ustalenia stanu: 'wifi' | 'gps' | 'network' | null. */
  source: 'wifi' | 'gps' | 'network' | null;
  /** Czy osoba udostępnia pozycję (do mapy). */
  sharing: boolean;
  /** Ostatnia pozycja (gdy udostępnia) — null = brak. */
  lat: number | null;
  lon: number | null;
  accuracyM: number | null;
  /**
   * Ostatnia ZNANA pozycja — zostaje także po wyłączeniu udostępniania (sharing=false),
   * żeby pokazać na mapie „ostatnie miejsce" czerwoną pinezką. null = nigdy nie znana.
   */
  lastLat: number | null;
  lastLon: number | null;
  /** Kiedy zarejestrowano ostatnią znaną pozycję (ISO) albo null. */
  lastFix: string | null;
  /** Odległość od domu w metrach (gdy znana pozycja i geofence). */
  distanceM: number | null;
  /** Od kiedy w bieżącym stanie (ISO) albo null. */
  since: string | null;
  /** Ostatnio widziane w domu / poza domem (ISO) albo null. */
  lastHome: string | null;
  lastAway: string | null;
}

/** Geofence domowy (środek + promień) rozwiązany przez serwer, do rysowania na mapie. */
export interface HomeGeofence {
  lat: number;
  lon: number;
  radiusM: number;
}

/** Migawka obecności dla panelu. */
export interface PresenceSnapshot {
  /** Czy skonfigurowano wykrywanie (podsieć domowa lub geofence GPS). */
  configured: boolean;
  /** Czy ktokolwiek jest w domu. */
  anyoneHome: boolean;
  /** Ile osób w domu. */
  homeCount: number;
  /** Geofence domowy, jeśli znany (do mapy) — inaczej null. */
  home: HomeGeofence | null;
  people: PersonPresence[];
}

/** Raport z aplikacji: Wi-Fi, geofence i/lub pozycja. */
export interface PresenceReport {
  /** SSID bieżącej sieci Wi-Fi (nazwa). */
  ssid?: string;
  /** BSSID bieżącej sieci Wi-Fi (MAC punktu dostępu) — pewniejszy niż SSID. */
  bssid?: string;
  /** Czy telefon jest w ogóle połączony z Wi-Fi (false = komórka; nie jest dowodem „poza”). */
  wifi?: boolean;
  /** Zdarzenie geofence (natywne) — wiarygodne wejście/wyjście z domu. */
  event?: 'enter' | 'exit';
  /** Pozycja (gdy udostępniana / do weryfikacji geofence). */
  lat?: number;
  lon?: number;
  accuracyM?: number;
  /** Ile sekund temu powstał ten odczyt (brak = teraz). */
  ageSec?: number;
  /** Odczyty z czasu, gdy telefon nie miał łączności z panelem (od najstarszego). */
  backlog?: { lat: number; lon: number; accuracyM?: number; ageSec: number }[];
  /** Czy udostępniać pozycję na mapie (opt-in). false = wyczyść pozycję. */
  sharing?: boolean;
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
