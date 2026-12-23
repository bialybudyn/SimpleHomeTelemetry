/**
 * Sterowanie piecem (kotłem gazowym) przez przekaźnik z suchym stykiem (np. SONOFF MINI-ZBD
 * na zaciskach termostatu pokojowego). Współdzielone przez backend (HeatingService) i frontend.
 */

/** Punkt harmonogramu: od tej godziny obowiązuje ta temperatura (do następnego punktu). */
export interface HeatingSchedulePoint {
  time: string; // HH:MM
  temp: number;
}

export type HeatingMode = 'auto' | 'manual' | 'off' | 'vacation';

/** Skąd brać zapotrzebowanie na ciepło. */
export type HeatingDemandSource = 'sensors' | 'trv' | 'both';

export interface HeatingController {
  id: string;
  name: string;
  enabled: boolean;
  /** Przekaźnik sterujący piecem. */
  boilerId: string;

  /** Czujniki temperatury w pomieszczeniach. */
  sensorIds: string[];
  /** Jak liczyć temperaturę z kilku czujników. */
  aggregate: 'avg' | 'min';
  /**
   * Przy średniej: najniższa dopuszczalna temperatura w pojedynczym pomieszczeniu (null = nie pilnuj).
   * Gdy któryś czujnik spadnie poniżej, piec grzeje, nawet jeśli średnia mówi, że jest ciepło.
   * Nigdy powyżej bieżącej temperatury zadanej.
   */
  roomMinTemp: number | null;
  /** Piec rusza, gdy temperatura spadnie o tyle poniżej zadanej (°C). */
  hysteresis: number;

  mode: HeatingMode;
  manualTemp: number;
  /** Harmonogram tygodniowy: indeks 0 = niedziela … 6 = sobota. */
  schedule: HeatingSchedulePoint[][];
  /** Nazwane temperatury do szybkiego wstawiania w harmonogram. */
  presets: { comfort: number; eco: number; night: number };

  /** Boost: podniesienie temperatury do podanej chwili. */
  boostUntil: string | null;
  boostDelta: number;
  boostMinutes: number;
  /** Urlop: do tej daty utrzymuj vacationTemp. */
  vacationUntil: string | null;
  vacationTemp: number;

  // --- bezpieczeństwo ---
  /** Ochrona przed zamarzaniem: poniżej tej temperatury piec grzeje zawsze. */
  frostTemp: number;
  /** Ochrona przed taktowaniem (s). */
  minOnSec: number;
  minOffSec: number;
  /** Powiadomienie, gdy piec pracuje bez przerwy dłużej (min). */
  maxRunMin: number;
  /** Brak odczytów dłużej niż tyle minut = czujnik uznany za martwy. */
  sensorTimeoutMin: number;
  /** Co robić, gdy żaden czujnik nie podaje temperatury. */
  failsafe: 'off' | 'duty';
  /** Tryb awaryjny „duty”: procent każdej godziny pracy pieca. */
  failsafeDutyPercent: number;
  /** Sygnał „żyję”: załączanie z on_time, odnawiane przez panel. Gdy panel padnie, przekaźnik sam się wyłączy. */
  heartbeat: boolean;
  heartbeatMin: number;
  /** Powiadomienie, gdy piec grzeje od dłuższego czasu, a temperatura nie rośnie (min, 0 = wyłączone). */
  noRiseAlertMin: number;

  // --- dodatki ---
  /** Kontaktrony okien: otwarte dłużej niż windowDelaySec wstrzymuje grzanie. */
  windowSensorIds: string[];
  windowDelaySec: number;
  /** Głowice termostatyczne (np. SONOFF TRVZB). */
  trvIds: string[];
  demandSource: HeatingDemandSource;
  /** Ustawiaj temperaturę zadaną głowic zgodnie z harmonogramem pieca. */
  syncTrvSetpoints: boolean;
  /**
   * Własne harmonogramy pojedynczych głowic (id głowicy → tydzień jak `schedule`).
   * Głowica z własnym harmonogramem dostaje z niego temperaturę w trybie harmonogramu
   * (także gdy syncTrvSetpoints jest wyłączone); urlop, wyłączenie, okno i tryb letni działają jak dla domu.
   */
  trvSchedules?: Record<string, HeatingSchedulePoint[][]>;
  /**
   * Ogranicz wołanie pojedynczych głowic (demandSource 'trv'/'both') do wybranych godzin.
   * Poza oknem głowica nie załącza pieca — liczy się tylko średnia/harmonogram domu.
   */
  trvWindowEnabled: boolean;
  /** Okno godzin, w których głowice mogą załączać piec: 7 dni (0 = niedziela) × 24 godziny, true = wolno. */
  trvWindow: boolean[][];
  /** Tryb letni: powyżej tej temperatury zewnętrznej nie grzej (null = wyłączony). */
  summerCutoff: number | null;
  /** Czujnik zewnętrzny; bez niego temperatura z prognozy dla lokalizacji z automatyzacji. */
  outdoorSensorId: string | null;
  /** Wcześniejszy start: panel uczy się tempa nagrzewania i włącza piec tak, by zdążyć na godzinę z harmonogramu. */
  optimumStart: boolean;
  maxPreheatMin: number;
  /** Do statystyk: moc kotła (kW) i cena (zł za kWh gazu). */
  boilerKw: number;
  pricePerKwh: number;
}

/** Bieżący stan regulatora (liczony na serwerze). */
export interface HeatingStatus {
  id: string;
  currentTemp: number | null;
  /** Temperatury z poszczególnych czujników (null = brak świeżego odczytu). */
  sensors: { id: string; name: string; temp: number | null; stale: boolean }[];
  targetTemp: number | null;
  /** Dlaczego taki cel / taka decyzja (do pokazania użytkownikowi). */
  reason: string;
  /** Regulator chce grzać. */
  demand: boolean;
  /** Stan przekaźnika wg urządzenia. */
  relayOn: boolean | null;
  relaySince: string | null;
  /** Decyzja czeka na minimalny czas pracy/postoju. */
  waitingSec: number;
  windowOpen: string[];
  trvDemand: string[];
  /** Piec grzeje WYŁĄCZNIE dlatego, że głowica woła o ciepło (średnia/harmonogram już zaspokojone). */
  trvOnly?: boolean;
  outdoorTemp: number | null;
  summer: boolean;
  preheat: boolean;
  sensorFailure: boolean;
  nextChange: { at: string; temp: number } | null;
  /** Wyuczone tempo nagrzewania (°C/h). */
  heatRate: number;
  boostUntil: string | null;
  /** Temperatura wysyłana do każdej głowicy (own = z jej własnego harmonogramu). */
  trvTargets?: { id: string; name: string; target: number | null; own: boolean; preheat: boolean }[];
  updatedAt: string;
}

export interface HeatingDayStat {
  day: string; // YYYY-MM-DD
  onMs: number;
  starts: number;
}

export function defaultSchedule(p = { comfort: 21, eco: 18, night: 17 }): HeatingSchedulePoint[][] {
  const workday = [
    { time: '00:00', temp: p.night },
    { time: '05:30', temp: p.comfort },
    { time: '08:00', temp: p.eco },
    { time: '15:30', temp: p.comfort },
    { time: '22:30', temp: p.night },
  ];
  const weekend = [
    { time: '00:00', temp: p.night },
    { time: '07:30', temp: p.comfort },
    { time: '23:00', temp: p.night },
  ];
  return [weekend, workday, workday, workday, workday, workday, weekend].map((d) => d.map((x) => ({ ...x })));
}

/** Puste okno godzin głowic: wszystkie godziny dozwolone (7 dni × 24 h). */
export function fullTrvWindow(): boolean[][] {
  return Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => true));
}

export function newHeatingController(): HeatingController {
  const presets = { comfort: 21, eco: 18, night: 17 };
  return {
    id: '',
    name: 'Piec',
    enabled: true,
    boilerId: '',
    sensorIds: [],
    aggregate: 'avg',
    roomMinTemp: null,
    hysteresis: 0.3,
    mode: 'auto',
    manualTemp: 20,
    schedule: defaultSchedule(presets),
    presets,
    boostUntil: null,
    boostDelta: 1,
    boostMinutes: 60,
    vacationUntil: null,
    vacationTemp: 12,
    frostTemp: 7,
    minOnSec: 300,
    minOffSec: 300,
    maxRunMin: 240,
    sensorTimeoutMin: 45,
    failsafe: 'off',
    failsafeDutyPercent: 30,
    heartbeat: true,
    heartbeatMin: 15,
    noRiseAlertMin: 90,
    windowSensorIds: [],
    windowDelaySec: 120,
    trvIds: [],
    demandSource: 'sensors',
    syncTrvSetpoints: false,
    trvSchedules: {},
    trvWindowEnabled: false,
    trvWindow: fullTrvWindow(),
    summerCutoff: 16,
    outdoorSensorId: null,
    optimumStart: true,
    maxPreheatMin: 120,
    boilerKw: 24,
    pricePerKwh: 0.3,
  };
}

/**
 * Tryb „Kominek” (kominek z wężownicą grzeje wodę w instalacji): na wybrany czas wszystkie
 * termostaty/głowice dostają jedną temperaturę, a piec gazowy może stać (ochrona przed zamarzaniem
 * działa dalej). Po końcu głowice wracają do nastaw sprzed włączenia.
 */
export interface FireplaceDevice {
  id: string;
  name: string;
  /** Nastawa i tryb sprzed włączenia — przywracane po końcu. */
  previousSetpoint: number | null;
  previousMode: string | null;
}

export interface FireplaceMode {
  active: boolean;
  temp: number;
  /** Koniec trybu (ISO). */
  until: string | null;
  startedAt: string | null;
  /** Wstrzymaj piec gazowy na czas kominka. */
  pauseBoiler: boolean;
  devices: FireplaceDevice[];
}

export const FIREPLACE_OFF: FireplaceMode = { active: false, temp: 22, until: null, startedAt: null, pauseBoiler: true, devices: [] };

/** Gotowe czasy trwania trybu kominka (godziny). */
export const FIREPLACE_HOURS = [1, 2, 3, 4, 6, 8, 12];
/** Najdłużej (godziny) — dłużej to już nie „palenie w kominku”, tylko zapomniany tryb. */
export const FIREPLACE_MAX_HOURS = 24;

/** Odcinek stałej temperatury zadanej (do maski na wykresie i oceny dogrzania). */
export interface HeatingTargetSegment {
  from: number; // ms
  to: number; // ms
  /** null = piec wyłączony (brak temperatury zadanej). */
  target: number | null;
  /** true = odtworzone z harmonogramu (sprzed zapisu historii nastaw). */
  estimated: boolean;
}

/** Ocena odcinka: czy temperatura z czujników doszła do zadanej. */
export interface HeatingTargetAssessment {
  from: number;
  to: number;
  target: number;
  estimated: boolean;
  /** Odcinek trwa (obejmuje teraz). */
  ongoing: boolean;
  startTemp: number | null;
  lastTemp: number | null;
  minTemp: number | null;
  maxTemp: number | null;
  /** Kiedy temperatura pierwszy raz doszła do zadanej (null = nie doszła). */
  reachedAt: number | null;
  /** Na początku odcinka było już ciepło (np. obniżenie na noc). */
  alreadyWarm: boolean;
}

export interface HeatingTargetHistory {
  segments: HeatingTargetSegment[];
  /** Temperatura sterująca (średnia albo minimum czujników) co 5 min. */
  temps: { ts: number; value: number }[];
  /** Odcinki z ostatniej doby, najnowszy pierwszy. */
  report: HeatingTargetAssessment[];
  hysteresis: number;
}
