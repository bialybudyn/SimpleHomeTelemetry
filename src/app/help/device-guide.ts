import type { Device, DeviceCategory, Z2mExpose } from '../models/telemetry.models';
import { flattenExposes } from '../../backend/state-mapper';

/**
 * Baza wiedzy o urządzeniach w „Instrukcji obsługi": co dany model pokazuje i co można w nim ustawić.
 * Lista pól pochodzi z samych urządzeń (exposes Zigbee2MQTT albo zgłoszony stan), a stąd bierzemy tylko opisy,
 * więc pole, które doszło po aktualizacji, pojawia się w instrukcji samo.
 */

/** Pole (albo kilka pól tworzących jedno ustawienie). */
interface FieldGuide {
  props: string[];
  label: string;
  text: string;
  /** Gdzie się to ustawia; brak = tylko odczyt. */
  where?: string;
  /** Urządzenie to potrafi, ale panel tej opcji nie ma. */
  notInPanel?: true;
}

const TRV = 'Kafelek → Opcje zaawansowane głowicy';
const RELAY = 'Kafelek → Ustawienia przekaźnika';
const SENSOR = 'Kafelek → Ustawienia czujnika';
const DIN = 'Monitor Energii → Ustawienia przekaźnika';
const TILE = 'Kafelek';

const FIELDS: FieldGuide[] = [
  // Zasilanie i łączność
  { props: ['battery'], label: 'Bateria', text: 'Poziom naładowania w procentach. Po wymianie baterii nowy odczyt może przyjść dopiero po kilku godzinach.' },
  { props: ['battery_voltage'], label: 'Napięcie baterii', text: 'W miliwoltach. Spada razem ze zużyciem baterii.' },
  { props: ['battery_low'], label: 'Słaba bateria', text: 'Czujnik sam zgłasza, że bateria jest prawie pusta.' },
  { props: ['linkquality'], label: 'Siła sygnału Zigbee (LQI)', text: 'Od 0 do 255, im więcej, tym lepiej. Widać ją na dole kafelka.' },
  { props: ['rssi'], label: 'Siła sygnału Wi‑Fi', text: 'W dBm. Im bliżej zera, tym lepiej: −50 to dobry sygnał, −80 słaby.' },

  // Pomiary
  { props: ['temperature'], label: 'Temperatura', text: 'Bieżący pomiar. Kliknij kafelek, żeby zobaczyć wykres.' },
  { props: ['humidity'], label: 'Wilgotność', text: 'Wilgotność względna powietrza w procentach.' },
  { props: ['pressure'], label: 'Ciśnienie', text: 'Ciśnienie w miejscu czujnika. Bez przeliczenia na poziom morza jest niższe niż w prognozie pogody.' },
  { props: ['dew_point'], label: 'Punkt rosy', text: 'Temperatura, przy której para wodna zaczyna się skraplać. Jeśli ściana albo szyba jest chłodniejsza, pojawi się na niej wilgoć. Panel wylicza go z temperatury i wilgotności.' },
  { props: ['vpd'], label: 'Niedosyt pary (VPD)', text: 'Jak mocno powietrze wysusza. Przydaje się głównie przy roślinach. Wyliczany z temperatury i wilgotności.' },
  { props: ['power'], label: 'Moc', text: 'Pobór prądu w tej chwili, w watach.' },
  { props: ['current'], label: 'Prąd', text: 'Natężenie w amperach.' },
  { props: ['voltage'], label: 'Napięcie w sieci', text: 'W woltach.' },
  { props: ['energy'], label: 'Zużycie energii', text: 'Suma w kWh. Gdy gniazdko nie ma własnego licznika, panel liczy ją z mocy.' },
  { props: ['energy_today', 'energy_yesterday', 'energy_month', 'total_energy'], label: 'Zużycie energii', text: 'Dziś, wczoraj, w tym miesiącu i łącznie, w kWh. Licznik jest w samym urządzeniu.' },
  { props: ['output_energy_today', 'output_energy_month', 'total_output_energy'], label: 'Energia oddana', text: 'Energia płynąca w drugą stronę, np. z fotowoltaiki. Przy zwykłym odbiorniku wynosi zero.' },

  // Zdarzenia
  { props: ['occupancy'], label: 'Ruch', text: 'Czy czujnik wykrył ruch.' },
  { props: ['contact'], label: 'Otwarte / zamknięte', text: 'Stan drzwi albo okna, z historią otwarć po kliknięciu kafelka.' },
  { props: ['tamper'], label: 'Sabotaż', text: 'Czujnik zgłasza, że zdjęto go z podstawy.' },
  { props: ['action'], label: 'Kliknięcia', text: 'Rodzaj ostatniego kliknięcia i jego godzina. Każdemu rodzajowi przypiszesz inną automatyzację.' },

  // Przekaźniki
  { props: ['state'], label: 'Włączanie i wyłączanie', text: 'Z kafelka, planu domu i w automatyzacjach. Światła i zwykłe gniazdka także głosem.', where: TILE },
  { props: ['power_on_behavior'], label: 'Stan po powrocie zasilania', text: 'Co ma zrobić po przerwie w prądzie: zostać wyłączony, włączyć się, wrócić do stanu sprzed przerwy albo go odwrócić.', where: RELAY },
  { props: ['external_trigger_mode'], label: 'Rodzaj włącznika na ścianie', text: 'Zwykły łącznik, przycisk dzwonkowy albo styk, który ma działać zgodnie z łącznikiem lub odwrotnie.', where: RELAY },
  { props: ['detach_relay_mode'], label: 'Odłączenie włącznika od przekaźnika', text: 'Włącznik na ścianie tylko zgłasza naciśnięcie, a lampą steruje panel lub automatyzacja. Gdy serwer nie działa, włącznik nic wtedy nie przełączy.', where: RELAY },
  { props: ['inching_control_set'], label: 'Tryb impulsowy', text: 'Po włączeniu przekaźnik sam się wyłącza po ustawionym czasie (albo odwrotnie). Przydatne do bramy.', where: RELAY },
  { props: ['delayed_power_on_state', 'delayed_power_on_time'], label: 'Opóźnione załączenie', text: 'Po powrocie prądu przekaźnik czeka z włączeniem przez ustawiony czas.', where: RELAY },
  { props: ['turbo_mode'], label: 'Tryb turbo radia', text: 'Mocniejszy sygnał Zigbee, gdy zasięg jest słaby.', where: RELAY },
  { props: ['network_indicator'], label: 'Dioda sieci', text: 'Włącza lub gasi niebieską diodę na urządzeniu.', where: RELAY },
  { props: ['outlet_control_protect'], label: 'Ochrona przeciążeniowa wyjścia', text: 'Ogólne zabezpieczenie wyjścia przed przeciążeniem.', where: DIN },
  { props: ['ac_current_max_overload', 'ac_current_max_overload_enable'], label: 'Ochrona nadprądowa', text: 'Własny próg prądu dla zabezpieczenia. Najpierw ją włącz, potem ustaw próg.', where: DIN },
  { props: ['ac_voltage_max_overload', 'ac_voltage_max_overload_enable'], label: 'Ochrona nadnapięciowa', text: 'Własny próg napięcia dla zabezpieczenia.', where: DIN },
  { props: ['ac_power_max_overload', 'ac_power_max_overload_enable'], label: 'Ochrona mocy', text: 'Własny próg mocy dla zabezpieczenia.', where: DIN },
  { props: ['read_electricity_records', 'read_all_electricity_records', 'electricity_records', 'all_electricity_records'], label: 'Historia zużycia z pamięci urządzenia', text: 'Panel zapisuje własną historię, więc tej nie pobiera.', notInPanel: true },
  { props: ['clear_history'], label: 'Kasowanie historii zużycia', text: 'Usuwa historię z pamięci urządzenia. Celowo pominięte, bo nie da się tego cofnąć.', notInPanel: true },

  // Głowice
  { props: ['occupied_heating_setpoint'], label: 'Temperatura zadana', text: 'Przyciskami − i + co 0,5°C.', where: TILE },
  { props: ['system_mode'], label: 'Tryb pracy', text: 'Heat trzyma zadaną temperaturę, Auto działa według harmonogramu tygodniowego, Off wyłącza grzanie (zostaje ochrona przed mrozem).', where: TILE },
  { props: ['child_lock'], label: 'Blokada przycisków', text: 'Nikt nie zmieni temperatury na samej głowicy. Z panelu nadal można.', where: TILE },
  { props: ['local_temperature'], label: 'Temperatura przy głowicy', text: 'Pomiar tuż przy kaloryferze, więc zwykle wyższy niż w pokoju.' },
  { props: ['running_state'], label: 'Czy grzeje', text: '„Grzeje" znaczy, że głowica otworzyła zawór. Nie mówi, czy piec pracuje.' },
  { props: ['weekly_schedule_monday', 'weekly_schedule_tuesday', 'weekly_schedule_wednesday', 'weekly_schedule_thursday', 'weekly_schedule_friday', 'weekly_schedule_saturday', 'weekly_schedule_sunday'], label: 'Harmonogram tygodniowy', text: 'Do 6 zmian na dobę, osobno na każdy dzień, np. „00:00/18 06:00/21". Pierwsza musi zaczynać się o 00:00. Działa w trybie Auto.', where: TRV },
  { props: ['local_temperature_calibration'], label: 'Korekta temperatury', text: 'Dodaje lub odejmuje stopnie, gdy głowica źle mierzy.', where: TRV },
  { props: ['open_window'], label: 'Wykrywanie otwartego okna', text: 'Zamyka zawór, gdy temperatura spadnie o ponad 1,5°C w 4,5 minuty.', where: TRV },
  { props: ['frost_protection_temperature'], label: 'Ochrona przed mrozem', text: 'W trybie Off głowica i tak zacznie grzać poniżej tej temperatury, żeby nie zamarzły rury.', where: TRV },
  { props: ['temporary_mode_select', 'temporary_mode_duration', 'timer_mode_target_temp'], label: 'Tryb tymczasowy', text: 'Boost grzeje na maksimum, Timer trzyma wybraną temperaturę. Po ustawionym czasie głowica wraca do poprzedniego trybu.', where: TRV },
  { props: ['smart_temperature_control'], label: 'Kontrola PID', text: 'Głowica sama dobiera otwarcie zaworu. Stopień otwarcia i dokładność regulacji są wtedy nieczynne.', where: TRV },
  { props: ['temperature_accuracy'], label: 'Dokładność regulacji', text: 'O ile temperatura musi spaść, żeby zawór znów się otworzył. Przy −1°C i zadanych 21°C otworzy się przy 20°C.', where: TRV },
  { props: ['valve_opening_degree', 'valve_closing_degree'], label: 'Stopień otwarcia i zamknięcia zaworu', text: 'Jak mocno zawór się otwiera i zamyka. Fabrycznie po 100%. Mniejsze otwarcie ogranicza przepływ przez kaloryfer.', where: TRV },
  { props: ['idle_steps', 'closing_steps', 'valve_opening_limit_voltage', 'valve_closing_limit_voltage', 'valve_motor_running_voltage'], label: 'Dane silnika zaworu', text: 'Kroki i napięcia silnika. Przydają się tylko do szukania usterki.' },
  { props: ['screen_orientation'], label: 'Obrót ekranu', text: 'Normalnie albo do góry nogami, zależnie od położenia głowicy.', where: 'Kafelek → Ustawienia ekranu' },
  { props: ['external_temperature_input'], label: 'Temperatura z czujnika w pokoju', text: 'Wybierz czujnik w „Reguluj według czujnika w pokoju", a panel będzie przesyłał jego odczyt. Gdy czujnik zamilknie na 1,5 godziny, głowica wróci do własnego pomiaru.', where: TRV },

  // Czujniki z ekranem
  { props: ['external_temperature', 'external_humidity', 'source_1_temperature', 'source_1_humidity', 'source_1_temperature_state', 'source_1_humidity_state', 'source_2_temperature', 'source_2_humidity', 'source_2_temperature_state', 'source_2_humidity_state', 'remote_source_status'], label: 'Odczyt innego czujnika na ekranie', text: 'Wybierz czujnik w „Na ekranie pokaż", np. temperaturę na zewnątrz. Od wersji 1.0.5 można pokazać dwa czujniki.', where: TILE },
  { props: ['comfort_temperature_min', 'comfort_temperature_max', 'comfort_humidity_min', 'comfort_humidity_max'], label: 'Zakres komfortu', text: 'Granice temperatury i wilgotności. Poza nimi ekran i kafelek pokazują ikonę: za zimno, za ciepło, za sucho, za wilgotno.', where: SENSOR },
  { props: ['temperature_units'], label: 'Jednostka na ekranie', text: '°C albo °F. Panel zawsze pokazuje °C.', where: SENSOR },
  { props: ['temperature_calibration'], label: 'Korekta temperatury', text: 'Dodaje lub odejmuje stopnie, gdy czujnik źle mierzy.', where: SENSOR },
  { props: ['humidity_calibration'], label: 'Korekta wilgotności', text: 'Dodaje lub odejmuje punkty procentowe.', where: SENSOR },
  { props: ['pressure_calibration'], label: 'Korekta ciśnienia', text: 'Dodaje lub odejmuje hPa, np. żeby odczyt zgadzał się z prognozą.', where: SENSOR },

  // Przycisk
  { props: ['switch_actions'], label: 'Kliknięcie wprost do lampy', text: 'Co wysyła pojedyncze kliknięcie, gdy przycisk jest połączony z lampą w sieci Zigbee. Bez takiego połączenia nic nie zmienia.', where: 'Kafelek → Ustawienia przycisku' },

  // Wentylator
  { props: ['fan_speed'], label: 'Bieg nawiewu', text: 'Przyciskami − i +.', where: TILE },
  { props: ['fan_mode'], label: 'Tryb nawiewu', text: 'Do wyboru są tryby, które zgłasza wentylator.', where: TILE },
  { props: ['fan_oscillation'], label: 'Obrót', text: 'Wentylator obraca się na boki.', where: TILE },
  { props: ['fan_ionizer'], label: 'Jonizator', text: 'Włącza i wyłącza jonizację powietrza.', where: TILE },
  { props: ['fan_humidifier'], label: 'Nawilżacz', text: 'Włącza i wyłącza nawilżanie.', where: TILE },
  { props: ['fan_uv'], label: 'Lampa UV', text: 'Włącza i wyłącza lampę UV.', where: TILE },
  { props: ['fan_heat', 'fan_target_temp'], label: 'Grzanie', text: 'Włącza grzanie i ustawia temperaturę, do której ma dojść.', where: TILE },
  { props: ['fan_beep'], label: 'Dźwięk przycisków', text: 'Włącza i wycisza piknięcia.', where: TILE },

  // Odkurzacz
  { props: ['vacuum_status'], label: 'Co robi odkurzacz', text: 'Sprząta, wraca do bazy, ładuje się albo stoi.' },
  { props: ['vacuum_time', 'vacuum_area'], label: 'Czas i metraż', text: 'Dla trwającego sprzątania. Wcześniejsze są w historii po kliknięciu kafelka.' },
  { props: ['vacuum_fault'], label: 'Usterka', text: 'Gdy odkurzacz utknie albo coś się zablokuje, kafelek napisze, co sprawdzić.' },
  { props: ['vacuum_mode'], label: 'Tryb sprzątania', text: 'Uruchamia sprzątanie w wybranym trybie, np. krawędzie albo punktowo.', where: TILE },
  { props: ['vacuum_suction'], label: 'Siła ssania', text: 'Od delikatnej do mocnej.', where: TILE },
  { props: ['vacuum_edge_brush', 'vacuum_roll_brush', 'vacuum_filter'], label: 'Zużycie szczotek i filtra', text: 'Ile zostało do wymiany. Po wymianie części wybierz przy niej „Resetuj".', where: TILE },

  // Telewizor
  { props: ['tv_volume', 'tv_muted'], label: 'Głośność i wyciszenie', text: 'Suwakiem lub przyciskami.', where: TILE },
  { props: ['tv_input', 'tv_inputs'], label: 'Wejście', text: 'Przełącza między wejściami, np. HDMI.', where: TILE },
  { props: ['tv_app', 'tv_apps', 'tv_app_title'], label: 'Aplikacje', text: 'Pokazuje, co jest włączone, i uruchamia aplikacje.', where: TILE },
  { props: ['tv_channel', 'tv_channel_name', 'tv_program'], label: 'Kanał i program', text: 'Co leci w telewizji, o ile telewizor to podaje.' },
  { props: ['tv_sound_output'], label: 'Wyjście dźwięku', text: 'Skąd leci dźwięk, np. z głośników telewizora.' },
  { props: ['tv_ambilight'], label: 'Ambilight', text: 'Włącza i gasi podświetlenie za telewizorem.', where: TILE },
];

/** Wybór źródła pomiaru jest częścią opisu „czujnik w pokoju” / „na ekranie”, więc nie ma osobnej pozycji. */
const COVERED_ELSEWHERE = new Set(['temperature_sensor_select']);

const FIELD_BY_PROP = new Map(FIELDS.flatMap((f) => f.props.map((p) => [p, f] as const)));

/** Opis modelu; rodzaj baterii tylko tam, gdzie jest pewny. */
const MODELS: Record<string, { name: string; about: string; tips?: string[] }> = {
  'SNZB-01P': { name: 'Przycisk bezprzewodowy', about: 'Mały przycisk, który można położyć lub przykleić gdziekolwiek. Sam niczego nie mierzy, tylko zgłasza kliknięcia.', tips: ['Bateria: CR2477.', 'Śpi między kliknięciami. Przed zapisem ustawień kliknij go raz.'] },
  'SNZB-02': { name: 'Czujnik temperatury i wilgotności', about: 'Prosty czujnik bez ekranu. Nie ma w nim żadnych ustawień.', tips: ['Bateria: CR2450.'] },
  'SNZB-02LD': { name: 'Termometr z ekranem i sondą', about: 'Mierzy tylko temperaturę, sondą na przewodzie, więc nadaje się na zewnątrz.', tips: ['Bateria: CR2477.'] },
  'SNZB-02DR2': { name: 'Czujnik z dużym ekranem', about: 'Mierzy temperaturę i wilgotność. Na ekranie może pokazać także odczyt innego czujnika.', tips: ['Przed zapisem ustawień naciśnij krótko przycisk z tyłu, żeby go obudzić.'] },
  'SNZB-02M': { name: 'Czujnik temperatury, wilgotności i ciśnienia', about: 'Czujnik z barometrem.', tips: ['Bateria: CR2477.', 'Przed zapisem ustawień naciśnij krótko przycisk z tyłu, żeby go obudzić.'] },
  'SNZB-03': { name: 'Czujnik ruchu', about: 'Wykrywa ruch. Nie ma w nim ustawień czułości.', tips: ['Reaguje na ruch, a nie na samą obecność: przy kimś, kto siedzi bez ruchu, zgłosi „brak ruchu".'] },
  'SNZB-04': { name: 'Czujnik otwarcia', about: 'Dwie części z magnesem na drzwi lub okno. Nie ma w nim żadnych ustawień.' },
  'SNZB-04PR2': { name: 'Czujnik otwarcia z ochroną', about: 'Oprócz otwarcia zgłasza też zdjęcie z podstawy (sabotaż).', tips: ['Baterie: 2 × AAA.', 'Zdjęty z podstawy zgłasza sabotaż, dopóki nie wróci na miejsce.'] },
  TRVZB: { name: 'Głowica na kaloryfer', about: 'Otwiera i zamyka zawór kaloryfera, żeby utrzymać zadaną temperaturę.', tips: ['Baterie: 3 × AA.', 'Najlepiej grzeje według czujnika w pokoju, bo sama mierzy tuż przy kaloryferze.'] },
  ZBMINIL2: { name: 'Przekaźnik do puszki, bez przewodu N', about: 'Steruje światłem zza włącznika na ścianie. Włącznik działa dalej, także bez serwera.', tips: ['Nie mierzy zużycia prądu.'] },
  ZBMINIR2: { name: 'Przekaźnik do puszki', about: 'Steruje światłem lub gniazdkiem zza włącznika na ścianie. Ma więcej ustawień niż ZBMINIL2.', tips: ['Nie mierzy zużycia prądu.', 'Wzmacnia sieć Zigbee dla sąsiednich urządzeń.'] },
  'MINI-ZBD': { name: 'Przekaźnik ze stykiem bez napięcia', about: 'Zwiera i rozwiera styk, nie podając na niego prądu. Służy do sterowania piecem lub bramą.', tips: ['Nie mierzy zużycia prądu.', 'Wzmacnia sieć Zigbee dla sąsiednich urządzeń.'] },
  'BASIC-ZB1GSP': { name: 'Stycznik na szynę z pomiarem prądu', about: 'Przekaźnik do rozdzielnicy (do 32 A) z licznikiem energii i zabezpieczeniami.', tips: ['Wyłączenie odcina prąd od wszystkiego, co jest do niego podłączone.', 'Panel nie przełącza go głosem.', 'Wzmacnia sieć Zigbee dla sąsiednich urządzeń.'] },
  S60TPF: { name: 'Gniazdko Wi‑Fi z pomiarem prądu', about: 'Włącza i wyłącza sprzęt oraz mierzy, ile pobiera.', tips: ['Panel steruje nim w domowej sieci, bez chmury.'] },
};

const CATEGORIES: Record<DeviceCategory, { name: string; icon: string; about: string; panel: string[] }> = {
  climate: { name: 'Głowica', icon: 'thermostat', about: 'Reguluje temperaturę kaloryfera.', panel: ['Alarm, gdy temperatura wyjdzie poza ustawiony zakres (Kafelek → Alarm dźwiękowy).'] },
  sensor: { name: 'Czujnik', icon: 'device_thermostat', about: 'Mierzy warunki w pomieszczeniu.', panel: ['Alarm, gdy temperatura wyjdzie poza ustawiony zakres (Kafelek → Alarm dźwiękowy).', 'Odczyt może sterować głowicą w pokoju i uruchamiać automatyzacje, np. „wilgotność powyżej 65%".'] },
  occupancy: { name: 'Czujnik ruchu', icon: 'directions_run', about: 'Wykrywa ruch.', panel: ['Alarm po wykryciu ruchu, z godzinami, w których ma działać (Kafelek → Alarm dźwiękowy).', 'Kamera, która pokaże się po wykryciu ruchu, z kalibracją momentu zdjęcia (Kafelek → Kamera przy ruchu).', 'Automatyzacje, np. zapalanie światła na kilka minut.'] },
  contact: { name: 'Czujnik otwarcia', icon: 'sensor_door', about: 'Pilnuje drzwi lub okna.', panel: ['Alarm po otwarciu, z godzinami, w których ma działać (Kafelek → Alarm dźwiękowy).', 'Kamera, która pokaże się po otwarciu, z kalibracją momentu zdjęcia (Kafelek → Kamera przy otwarciu).', 'Automatyzacje, np. światło na ganku po otwarciu drzwi.'] },
  water_leak: { name: 'Czujnik zalania', icon: 'water_drop', about: 'Wykrywa wodę.', panel: ['Alarm po wykryciu wody (Kafelek → Alarm dźwiękowy).'] },
  smoke: { name: 'Czujka dymu', icon: 'detector_smoke', about: 'Wykrywa dym.', panel: [] },
  switch: { name: 'Przekaźnik', icon: 'toggle_on', about: 'Włącza i wyłącza obwód.', panel: ['Automatyzacje i sceny: włączanie o godzinie, po zachodzie słońca, po ruchu lub kliknięciu przycisku.', 'Połączenie z przyciskiem albo innym włącznikiem (Automatyzacje → Włącznik → sterownik).'] },
  plug: { name: 'Gniazdko', icon: 'power', about: 'Włącza i wyłącza sprzęt.', panel: ['Wykres mocy i zużycia po kliknięciu kafelka.', 'Automatyzacje i sceny, także według pobieranej mocy.'] },
  button: { name: 'Przycisk', icon: 'radio_button_checked', about: 'Zgłasza kliknięcia.', panel: ['Osobna automatyzacja dla każdego rodzaju kliknięcia.', 'Połączenie z lampą, także bezpośrednie, które działa bez serwera (Automatyzacje → Włącznik → sterownik).'] },
  fan: { name: 'Wentylator', icon: 'air', about: 'Wentylator sterowany w domowej sieci, bez chmury.', panel: ['Automatyzacje i sceny: bieg, nawiew, grzanie z temperaturą, lampa UV i obrót. „Tylko ustaw" zmienia ustawienia bez włączania wentylatora.'] },
  vacuum: { name: 'Odkurzacz', icon: 'cleaning_services', about: 'Robot sterowany w domowej sieci, bez chmury.', panel: ['Start, pauza, powrót do bazy i „Znajdź" (odkurzacz się odezwie).', 'Harmonogram sprzątania i historia po kliknięciu kafelka.', 'Powiadomienie, gdy przez 5 minut stoi poza bazą albo zamilknie w trakcie sprzątania.', 'Mapki panel nie pokazuje.'] },
  tv: { name: 'Telewizor', icon: 'tv', about: 'Telewizor sterowany w domowej sieci.', panel: ['Pilot i wiadomość na ekran.', 'Komunikaty głosowe i alarmy czytane przez telewizor.', 'Sceny i automatyzacje.'] },
  valve: { name: 'Zawór wody', icon: 'shower', about: 'Otwiera i zamyka dopływ wody.', panel: ['Otwarcie na czas: zawór sam się zamknie.'] },
};

export interface GuideItem {
  label: string;
  text: string;
  /** Zakres z urządzenia, np. „od 4 do 35 °C”. */
  range?: string;
  where?: string;
}

export interface DeviceGuide {
  /** Temat instrukcji (kotwica i ikona „i” na kafelku). */
  key: string;
  icon: string;
  name: string;
  model: string;
  about: string;
  devices: string[];
  reads: GuideItem[];
  settings: GuideItem[];
  missing: GuideItem[];
  panel: string[];
  tips: string[];
}

const slug = (s: string) => s.toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

type GuideDevice = Pick<Device, 'friendly_name' | 'model' | 'category' | 'driver' | 'exposes' | 'raw_state' | 'fan_caps'>;

export function guideKey(d: Pick<Device, 'model' | 'category'>): string {
  return `device-${slug(d.model || d.category || 'inne')}`;
}

const UNITS: Record<string, string> = { seconds: 's', minutes: 'min' };
const num = (v: number) => String(v).replace('.', ',').replace('-', '−');

function rangeOf(e: Z2mExpose | undefined): string | undefined {
  const inner = e?.features?.find((f) => f.value_min !== undefined && f.value_max !== undefined) ?? e;
  if (inner?.value_min === undefined || inner.value_max === undefined) return undefined;
  const unit = inner.unit ? ` ${UNITS[inner.unit] ?? inner.unit}` : '';
  return `od ${num(inner.value_min)} do ${num(inner.value_max)}${unit}`;
}

const ACCESS_SET = 0b010;

/** Pola urządzenia: nazwa → opis z Zigbee2MQTT (albo null, gdy znamy tylko zgłoszony stan). */
function propsOf(d: GuideDevice): Map<string, Z2mExpose | null> {
  const out = new Map<string, Z2mExpose | null>();
  if (d.driver === 'zigbee2mqtt') {
    for (const e of flattenExposes(d.exposes)) {
      // Czujniki podają napięcie baterii w mV, a przekaźniki napięcie sieci w V
      if (e.property) out.set(e.property === 'voltage' && e.unit === 'mV' ? 'battery_voltage' : e.property, e);
    }
    // Punkt rosy panel liczy sam, gdy czujnik go nie podaje
    if (out.has('temperature') && out.has('humidity') && !out.has('dew_point')) out.set('dew_point', null);
    return out;
  }
  for (const k of Object.keys(d.raw_state ?? {})) if (FIELD_BY_PROP.has(k)) out.set(k, null);
  // Funkcje, których wentylator nie ma, nie mają też przycisków na kafelku
  if (d.fan_caps) for (const k of [...out.keys()]) if (k.startsWith('fan_') && !['fan_speed', 'fan_mode'].includes(k) && !d.fan_caps.features.includes(k)) out.delete(k);
  return out;
}

/** Opis jednego modelu na podstawie wszystkich jego sztuk w domu. */
function guideFor(devices: GuideDevice[]): DeviceGuide {
  const first = devices[0];
  const props = new Map<string, Z2mExpose | null>();
  for (const d of devices) for (const [k, e] of propsOf(d)) props.set(k, e);

  const reads: GuideItem[] = [];
  const settings: GuideItem[] = [];
  const missing: GuideItem[] = [];
  for (const f of FIELDS) {
    const present = f.props.filter((p) => props.has(p));
    if (!present.length) continue;
    const item: GuideItem = { label: f.label, text: f.text };
    const settable = present.some((p) => {
      const e = props.get(p);
      return !e || typeof e.access !== 'number' || (e.access & ACCESS_SET) !== 0;
    });
    if (f.notInPanel) missing.push(item);
    // Gniazdka Wi-Fi tylko zgłaszają stan diody
    else if (f.where && settable && !(first.driver === 'sonoff' && f.props.includes('network_indicator'))) {
      const isDin = first.model === 'BASIC-ZB1GSP';
      const one = present.map((p) => rangeOf(props.get(p) ?? undefined)).filter((r) => r !== undefined);
      settings.push({ ...item, where: isDin && f.where === RELAY ? DIN : f.where, ...(new Set(one).size === 1 ? { range: one[0] } : {}) });
    } else reads.push(item);
  }
  const unknown = [...props.keys()].filter((p) => !FIELD_BY_PROP.has(p) && !COVERED_ELSEWHERE.has(p));
  if (unknown.length) missing.push({ label: 'Nowe pola bez opisu', text: unknown.join(', ') });

  const cat = CATEGORIES[first.category ?? 'sensor'];
  const m = MODELS[first.model];
  return {
    key: guideKey(first),
    icon: cat.icon,
    name: m?.name ?? cat.name,
    model: first.model,
    about: m?.about ?? cat.about,
    devices: devices.map((d) => d.friendly_name).sort((a, b) => a.localeCompare(b, 'pl')),
    reads,
    settings,
    missing,
    panel: cat.panel,
    tips: m?.tips ?? [],
  };
}

/** Baza wiedzy dla urządzeń w domu: jedna pozycja na model. */
export function buildDeviceGuides(devices: GuideDevice[]): DeviceGuide[] {
  const groups = new Map<string, GuideDevice[]>();
  for (const d of devices) {
    const k = guideKey(d);
    groups.set(k, [...(groups.get(k) ?? []), d]);
  }
  return [...groups.values()].map(guideFor).sort((a, b) => a.name.localeCompare(b.name, 'pl') || a.model.localeCompare(b.model));
}
