/**
 * Model automatyzacji (reguł): wyzwalacz → warunki (AND/OR) → akcje.
 * Współdzielony między backendem (silnik RulesService) a frontendem (widok + modal).
 */
import type { PtzActionOp } from './cctv-ptz.models';

/** Operatory porównania wartości. `changed` = reaguj na każdą zmianę. */
export type AutomationOp = '<' | '<=' | '>' | '>=' | '==' | '!=' | 'changed';

/** Metryki falownika dostępne jako wyzwalacz/warunek (z InverterLive). */
export type InverterMetric = 'pv_power' | 'battery_soc' | 'load_power' | 'grid_power' | 'battery_power';

/** Co uruchamia ewaluację reguły. */
export type AutomationTrigger =
  | { kind: 'device_state'; deviceId: string; attribute: string; op: AutomationOp; value?: number | string | boolean }
  | { kind: 'schedule'; time: string /* HH:MM */; days: number[] /* 0=niedziela…6=sobota; [] = codziennie */ }
  | { kind: 'sun'; event: 'sunrise' | 'sunset'; offsetMin: number }
  | { kind: 'inverter'; metric: InverterMetric; op: AutomationOp; value: number }
  /** Kliknięcie przycisku/pilota (np. SNZB-01P): każde kliknięcie danego rodzaju, także kilka takich samych z rzędu. */
  | { kind: 'button'; deviceId: string; action: string }
  /**
   * Nowe ostrzeżenie IMGW dla powiatu domu (ustawienia: Pogoda → Ostrzeżenia), od danego stopnia.
   * match: tylko zjawiska zawierające ten tekst (np. „burz”); puste = każde.
   */
  | { kind: 'weather_warning'; minLevel: 1 | 2 | 3; match?: string }
  /** Burza w pobliżu: wyładowanie w promieniu alarmu burzowego (raz na burzę). */
  | { kind: 'storm_near' }
  /** Uzbrojenie (armed: true) albo rozbrojenie domu — z menu, głosem albo z innej automatyzacji. */
  | { kind: 'arm'; armed: boolean }
  /** Alarm wywołany (czujnik alarmu przy uzbrojonym domu, Ustawienia alarmu). */
  | { kind: 'alarm' }
  /** Ruch albo otwarcie na którymkolwiek z czujników (brak ruchu → ruch, zamknięte → otwarte). */
  | { kind: 'motion'; deviceIds: string[] }
  /**
   * Obecność domowników (geofencing). who: id konta albo 'anyone' (ktokolwiek).
   * 'arrive' = przyjście, 'leave' = wyjście. Dla 'anyone': 'arrive' odpala, gdy dom był pusty
   * i ktoś wrócił; 'leave' — gdy wyszła ostatnia osoba (dom opustoszał).
   * 'approach' = podjazd: telefon wjeżdża w strefę `radiusM` metrów wokół domu (GPS).
   * `minAwayMin` (przyjście i podjazd): działa tylko, gdy osoby nie było co najmniej tyle minut —
   * chroni przed skokami GPS, które na chwilę „wyprowadzają” telefon z domu.
   */
  | { kind: 'presence'; who: 'anyone' | number; event: 'arrive' | 'leave' | 'approach'; minAwayMin?: number; radiusM?: number }
  /** Nic nie uruchamia jej samoczynnie: tylko przycisk sceny na Pulpicie, głos albo „Uruchom”. */
  | { kind: 'manual' };

/** Strefa podjazdu wokół domu (m) i minimalna nieobecność (min). */
export const APPROACH_RADIUS_M = { min: 100, max: 5000, default: 500 };
export const DEFAULT_MIN_AWAY_MIN = 15;
export const MAX_MIN_AWAY_MIN = 1440;

/**
 * Wstawki w treści komunikatu i powiadomienia z automatyzacji.
 * Ostrzeżenie (tylko wyzwalacz „ostrzeżenie IMGW”): {zjawisko} {stopien} {od} {do} {tresc} {ostrzezenie}.
 * Zawsze: {godzina} {data} {ostrzezenia} (wszystkie aktualne ostrzeżenia dla powiatu).
 */
export const TEXT_VARS: { v: string; label: string; warningOnly?: boolean; stormOnly?: boolean }[] = [
  { v: '{ostrzezenie}', label: 'całe ostrzeżenie (zdanie do przeczytania)', warningOnly: true },
  { v: '{zjawisko}', label: 'nazwa zjawiska, np. Burze z gradem', warningOnly: true },
  { v: '{stopien}', label: 'stopień ostrzeżenia', warningOnly: true },
  { v: '{od}', label: 'od kiedy', warningOnly: true },
  { v: '{do}', label: 'do kiedy', warningOnly: true },
  { v: '{tresc}', label: 'opis IMGW', warningOnly: true },
  { v: '{burza}', label: 'komunikat o burzy (zdanie do przeczytania)', stormOnly: true },
  { v: '{odleglosc}', label: 'odległość wyładowania od domu (km)', stormOnly: true },
  { v: '{ostrzezenia}', label: 'wszystkie aktualne ostrzeżenia IMGW dla powiatu' },
  { v: '{godzina}', label: 'bieżąca godzina' },
  { v: '{data}', label: 'dzisiejsza data' },
];

/** Rodzaje kliknięć przycisków (wartości „action” z Zigbee2MQTT) z polskimi nazwami. */
export const BUTTON_ACTION_LABELS: Record<string, string> = {
  single: 'pojedyncze kliknięcie',
  double: 'podwójne kliknięcie',
  triple: 'potrójne kliknięcie',
  long: 'długie przytrzymanie',
  hold: 'przytrzymanie',
  release: 'puszczenie',
  // Włącznik ścienny podłączony do przekaźnika (SONOFF ZBMINIR2)
  toggle: 'naciśnięcie włącznika',
  double_click: 'podwójne kliknięcie',
  long_press: 'długie przytrzymanie',
  switch_on: 'włącznik włączony',
  switch_off: 'włącznik wyłączony',
};

/** Warunek-strażnik sprawdzany przed wykonaniem akcji. */
export type AutomationCondition =
  | { kind: 'device_state'; deviceId: string; attribute: string; op: AutomationOp; value?: number | string | boolean }
  | { kind: 'inverter'; metric: InverterMetric; op: AutomationOp; value: number }
  | { kind: 'time_between'; from: string /* HH:MM */; to: string /* HH:MM */ }
  /**
   * Pora dnia według słońca: 'dark' = od zachodu do wschodu, 'light' = od wschodu do zachodu.
   * offsetMin wydłuża ciemność (np. 30 = ciemno już 30 min przed zachodem i jeszcze 30 min po wschodzie);
   * ujemny skraca.
   */
  | { kind: 'sun'; is: 'dark' | 'light'; offsetMin?: number }
  /** Obecność: czy dana osoba (id konta) albo ktokolwiek ('anyone') jest w domu. */
  | { kind: 'presence'; who: 'anyone' | number; state: 'home' | 'away' };

/** Największy zapas przy warunku słońca (min). */
export const MAX_SUN_OFFSET_MIN = 180;

/** Grupa warunków łączonych AND lub OR (v1: jedna płaska grupa; pusta = brak strażników). */
export interface AutomationConditionGroup {
  logic: 'AND' | 'OR';
  items: AutomationCondition[];
}

/**
 * Co robi reguła po spełnieniu wyzwalacza i warunków. Scena = wiele akcji device_command.
 * delaySec: akcja wykonuje się tyle sekund później (np. zgaś światło 60 s po zamknięciu drzwi).
 * Odliczanie zaczyna się od nowa przy kolejnym odpaleniu, a znika, gdy wyzwalacz przestanie być
 * spełniony (drzwi znów otwarte) albo — przy ruchu — przesuwa się, dopóki ruch trwa.
 */
export type AutomationAction = (
  | { kind: 'device_command'; deviceId: string; command: Record<string, unknown> }
  | { kind: 'notification'; level: 'info' | 'warning' | 'critical'; subject: string; message: string }
  /**
   * Obrót kamery: pozycja, trasa (sekwencja pozycji), stop trasy, pozycja domowa.
   * returnAfterSec: po tylu sekundach od ostatniego odpalenia kamera wraca do pozycji domowej (0/brak = zostaje).
   * snapshot: po dojechaniu na pozycję zdjęcie z kamery (okienko na Pulpicie, jak przy czujniku z kamerą).
   * snapshotOffsetMs: zdjęcie w wybranym momencie względem wykonania akcji (z kalibracji) zamiast po dojechaniu.
   */
  | { kind: 'cctv_ptz'; cameraId: string; op: PtzActionOp; target?: string; returnAfterSec?: number; snapshot?: boolean; snapshotOffsetMs?: number }
  /** Komunikat głosowy na telewizorach (Chromecast); brak targets = telewizory z ustawień komunikatów. */
  | { kind: 'announce'; text: string; targets?: string[] }
  /** Uzbrój / rozbrój dom (np. przyciskiem przy drzwiach). */
  | { kind: 'arm'; armed: boolean }
  /**
   * Alarm dźwiękowy kamery. Sonoff: włącza/wyłącza odstraszanie (syrena i światło, gdy kamera sama
   * wykryje ruch albo człowieka). Hanwha: przekaźnik wyjścia alarmowego (podłączona syrena).
   */
  | { kind: 'cctv_alarm'; cameraId: string; on: boolean }
  /** Całe piętro (Ustawienia → Pomieszczenia → Piętra): światła albo wszystkie urządzenia (bez pieca i styczników). */
  | { kind: 'floor_power'; floor: string; on: boolean; what: 'lights' | 'all' }
  /**
   * Zdjęcia z kamer na Telegram (czat z ustawień powiadomień); caption obsługuje wstawki jak powiadomienie.
   * offsets: moment zdjęcia danej kamery względem wykonania akcji (ms, ujemny = wcześniej; z kalibracji).
   */
  | { kind: 'telegram_photo'; cameraIds: string[]; caption: string; offsets?: Record<string, number> }
) & { delaySec?: number };

/** Najdłuższe opóźnienie akcji (s) — doba. */
export const MAX_ACTION_DELAY_SEC = 86_400;

/**
 * Kiedy automatyzacja może zadziałać. Brak / mode 'always' = zawsze.
 * 'window': od–do (przez północ też, np. 22:00–06:00) w wybrane dni; dzień liczy się od początku okna
 * (noc z piątku na sobotę należy do piątku). days [] = codziennie.
 */
export interface AutomationActiveWindow {
  mode: 'always' | 'window';
  from: string; // HH:MM
  to: string; // HH:MM
  days: number[]; // 0=niedziela…6=sobota
}

/** Opis harmonogramu zadziałania po polsku, np. „22:00–06:00 · Pn,Wt”. */
export function activeWindowLabel(w: AutomationActiveWindow | undefined): string {
  if (!w || w.mode !== 'window') return 'zawsze';
  const names = ['Nd', 'Pn', 'Wt', 'Śr', 'Cz', 'Pt', 'So'];
  const order = [1, 2, 3, 4, 5, 6, 0];
  const days = order.filter((d) => w.days?.includes(d)).map((d) => names[d]);
  return `${w.from}–${w.to}${days.length && days.length < 7 ? ' · ' + days.join(',') : ''}`;
}

/** Ikony przycisków scen (nazwy z fontu Material Icons) z kolorem i podpisem do wyboru w edytorze. */
export const SCENE_ICONS: { icon: string; label: string; color: string }[] = [
  { icon: 'nights_stay', label: 'Wieczór', color: '#a5b4fc' },
  { icon: 'local_fire_department', label: 'Dogrzanie', color: '#fb923c' },
  { icon: 'bedtime', label: 'Noc', color: '#818cf8' },
  { icon: 'wb_sunny', label: 'Dzień', color: '#fcd34d' },
  { icon: 'wb_twilight', label: 'Poranek', color: '#fdba74' },
  { icon: 'movie', label: 'Film', color: '#f9a8d4' },
  { icon: 'tv', label: 'Telewizor', color: '#67e8f9' },
  { icon: 'lightbulb', label: 'Światła', color: '#fde047' },
  { icon: 'power_settings_new', label: 'Wyłącz wszystko', color: '#fda4af' },
  { icon: 'home', label: 'Powrót do domu', color: '#6ee7b7' },
  { icon: 'logout', label: 'Wyjście', color: '#cbd5e1' },
  { icon: 'weekend', label: 'Relaks', color: '#c4b5fd' },
  { icon: 'restaurant', label: 'Posiłek', color: '#fdba74' },
  { icon: 'celebration', label: 'Impreza', color: '#f0abfc' },
  { icon: 'cleaning_services', label: 'Sprzątanie', color: '#5eead4' },
  { icon: 'touch_app', label: 'Inne', color: '#7dd3fc' },
];
export const DEFAULT_SCENE_ICON = 'nights_stay';

/** Warunek końca sceny: odczyt urządzenia, np. temperatura z czujnika. */
export type SceneEndCondition = Extract<AutomationCondition, { kind: 'device_state' }>;

/**
 * Automatyczny koniec sceny: po spełnieniu warunków (pusta lista = sam limit czasu) albo po `maxMin`
 * minutach panel wyłącza to, co scena włączyła. Limit jest zawsze — pilnuje np. grzejnika, gdy czujnik zawiedzie.
 */
export interface SceneEnd {
  logic: 'AND' | 'OR';
  items: SceneEndCondition[];
  maxMin: number;
}
export const SCENE_MAX_MIN = { min: 1, max: 1440, default: 120 };

/** Trwająca scena z automatycznym końcem (czasy w ms). */
export interface SceneRunInfo {
  id: string;
  since: number;
  deadline: number;
  /** Powód końca: scena właśnie wyłącza urządzenia. */
  ending?: string;
}

export interface Automation {
  id: string;
  name: string;
  enabled: boolean;
  trigger: AutomationTrigger;
  conditions: AutomationConditionGroup;
  actions: AutomationAction[];
  /** Harmonogram zadziałania (kiedy reguła jest aktywna). */
  active?: AutomationActiveWindow;
  /** Minimalny odstęp między kolejnymi uruchomieniami tej reguły (s). Domyślnie 30. */
  cooldownSec?: number;
  /** Pomieszczenie (Ustawienia → Pomieszczenia): grupowanie i głos („uruchom scenę w salonie”). */
  room?: string | null;
  /** Przycisk w sekcji „Sceny” na Pulpicie; brak = nie pokazuj. */
  scene?: { icon: string } | null;
  /** Automatyczny koniec sceny (tylko z przyciskiem na Pulpicie); brak = scena wykonuje akcje i tyle. */
  until?: SceneEnd | null;
  /** Działa tylko, gdy dom jest uzbrojony (przycisk „Uzbrój alarm” w menu albo głosem). */
  armedOnly?: boolean;
  /**
   * Czy anulować akcję czekającą na opóźnienie, gdy stan wyzwalacza wróci przed jej wykonaniem
   * (np. drzwi się zamkną / ruch ustanie). Domyślnie (undefined): wyzwalacze „stan urządzenia”
   * i „falownik” anulują, „ruch lub otwarcie” nie — zachowanie zgodne z dotychczasowym.
   */
  cancelOnRevert?: boolean;
  /** Ustawiane przez silnik po uruchomieniu. */
  lastRun?: string | null;
  lastResult?: string | null;
}

/** Lokalizacja do obliczeń wschodu/zachodu słońca (domyślnie Warszawa). */
export interface AutomationLocation {
  lat: number;
  lon: number;
}

export const DEFAULT_AUTOMATION_LOCATION: AutomationLocation = { lat: 52.2297, lon: 21.0122 };

/** Zdarzenie rozgłaszane po uruchomieniu reguły (do podglądu na żywo w UI). */
export interface AutomationRanEvent {
  type: 'automation_ran';
  id: string;
  name: string;
  result: string;
  timestamp: string;
}
