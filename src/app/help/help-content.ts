/** Treść instrukcji obsługi. Jedno źródło dla modułu „Instrukcja obsługi" i ikon „i" przy kafelkach. */

export interface HelpTopic {
  title: string;
  icon: string;
  /** Akapity — krótkie, pisane do użytkownika domu (nie do administratora). */
  body: string[];
}

export const HELP_TOPICS: Record<string, HelpTopic> = {
  dashboard: {
    title: 'Układanie Pulpitu',
    icon: 'swap_vert',
    body: [
      'Menu ☰ → „Ułóż Pulpit". Przeciągnij sekcje i pomieszczenia za uchwyt po lewej, a okiem schowaj to, czego nie używasz.',
      'Kafelki urządzeń przesuwasz w obrębie pomieszczenia (albo rodzaju) za uchwyt w prawym górnym rogu.',
      'Układ zapisuje się sam na Twoim koncie: widzisz go na każdym swoim urządzeniu, a inni domownicy mają własny.',
    ],
  },
  arm: {
    title: 'Uzbrojenie i alarm',
    icon: 'shield',
    body: [
      'Uzbrojenie domu włącza alarm oraz automatyzacje oznaczone „tylko gdy dom uzbrojony" (np. syrena w kamerze).',
      'Przy uzbrojonym domu otwarcie wybranego okna lub drzwi albo ruch na czujniku alarmu wywołuje alarm: głośne, pełnoekranowe powiadomienie na telefonie i powiadomienia zewnętrzne.',
      'Rozbrojenie wymaga PIN-u, jeśli został ustawiony. Czujniki alarmu i PIN wybierzesz w Ustawieniach serwera → Alarm (dom musi być rozbrojony). Dom uzbroisz i rozbroisz w menu ☰; przy uzbrojonym domu aplikacja zaraz po włączeniu prosi o PIN, a „Zostaw uzbrojony" zamyka to pytanie.',
      'Głosem: powiedz „uzbrój alarm" lub „rozbrój alarm".',
    ],
  },
  alarmSensors: {
    title: 'Czujniki alarmu i zdjęcia',
    icon: 'sensors',
    body: [
      'Zaznacz, które czujniki (okna, drzwi, ruch, zalanie) mają wyzwalać alarm po uzbrojeniu. Dla każdego możesz włączyć osobno alarm pełnoekranowy.',
      'Możesz też włączyć „Alarm dźwiękowy" na pojedynczym urządzeniu — wtedy alarm pełnoekranowy zadziała niezależnie od uzbrojenia (np. gdy zostanie otwarta bramka).',
      'Przy uzbrojonym domu ruch lub otwarcie na czujniku i wykrycie przez kamerę robi serię zdjęć, które zobaczysz na Pulpicie i w powiadomieniach.',
    ],
  },
  sensorCamera: {
    title: 'Kamera przy czujniku',
    icon: 'videocam',
    body: [
      'Po ruchu lub otwarciu na Pulpicie otwiera się okienko z podglądem przypisanej kamery, a zdjęcie trafia do CCTV → Zdjęcia. „Kiedy" ogranicza to do uzbrojonego domu albo wybranych godzin.',
      'Kamera obrotowa może pojechać na zapisaną pozycję; zdjęcie robi po dojechaniu. Powrót do pozycji domowej liczy się od ostatniego wyzwolenia. Przez minutę po ręcznym sterowaniu czujnik nie obraca kamery.',
      '„Moment zdjęcia" → „Kalibruj": poczekaj, aż panel zbierze obraz, wyzwól czujnik jak w prawdziwej sytuacji i wybierz klatkę (5 sprzed wyzwolenia, 5 po nim). Jeśli czujnik już pokazuje ruch lub otwarcie, poczekaj najpierw, aż wróci do spoczynku. Kamera obrotowa robi potem jedno zdjęcie, w wybranej chwili.',
      'Tak samo ustawisz moment zdjęcia w akcjach automatyzacji; liczy się on od wykonania akcji, czyli po jej opóźnieniu.',
      'Kamera z momentem wcześniejszym niż 4 s po wyzwoleniu jest stale połączona z serwerem, gdy zdjęcie może akurat powstać. Serwer trzyma w pamięci tylko ostatnie kilkanaście sekund obrazu.',
      'Zdjęcia alarmowe przy uzbrojonym domu powstają niezależnie od tych ustawień.',
    ],
  },
  hotword: {
    title: 'Sterowanie głosem „hej dom"',
    icon: 'mic',
    body: [
      'W aplikacji na telefon włącz „Nasłuch „hej dom" w tle": zakładka „Głos" (mikrofon) → „Otwórz ustawienia aplikacji". Powiedz „hej dom", a po sygnale wydaj polecenie — np. „włącz światło w salonie".',
      'Rozpoznawaniem mowy zajmuje się serwer w domu (offline), telefon tylko przesyła dźwięk. Działa też, gdy aplikacja jest w tle. Wymaga zgody na mikrofon i zużywa trochę baterii.',
      'W panelu w przeglądarce sterowanie głosem działa przyciskiem mikrofonu i tym samym słowem „hej dom".',
      'Głosem nie przełączysz przekaźników na szynie DIN ani pieca (poza „boost"). Gdy dwie kamery usłyszą to samo polecenie, wykonujemy je tylko raz.',
    ],
  },
  notifications: {
    title: 'Powiadomienia',
    icon: 'notifications',
    body: [
      'W Ustawieniach → Powiadomienia włączasz lub wyłączasz każdy rodzaj osobno (alarm, kamery, bateria, odkurzacz, dostępność, falownik, piec, pogoda). Główny wyłącznik rodzaju działa na kanały zewnętrzne; zdarzenie i tak trafia na listę powiadomień w panelu.',
      'Kanały: powiadomienia push w aplikacji przez ntfy (działają też przy zamkniętej apce), a także e-mail (SMTP) i Telegram, jeśli je skonfigurujesz. Alarmy pokazują się głośno i na pełnym ekranie; na telefonie wymagają zainstalowania panelu jako aplikacji i zgody na powiadomienia.',
      'Po podaniu adresu panelu powiadomienie dostaje przycisk „Otwórz panel" (przy alarmie od razu na kamery). Token akcji z „Konta → Tokeny API" dokłada przycisk „Wycisz alarm"; PIN-u nigdy nie wysyłamy w powiadomieniu.',
      'Zdjęcia ze zdarzenia czujnika z przypisaną kamerą mogą iść od razu jako push (z miniaturą) i na Telegram. Przy uzbrojonym domu przychodzą jako zdjęcia alarmowe, więc się nie dublują.',
    ],
  },
  heating: {
    title: 'Ogrzewanie',
    icon: 'thermostat',
    body: [
      'Ogrzewaniem steruje harmonogram i tryby ustawione w panelu. Głowice (TRV) w pokojach utrzymują swoją temperaturę niezależnie.',
      'Głosem możesz włączyć lub wyłączyć „boost". Tryb i temperaturę ogrzewania zmienisz w panelu.',
    ],
  },
  uptime: {
    title: 'Dostępność',
    icon: 'lan',
    body: [
      'Zakładka Dostępność pilnuje, czy ważne urządzenia i usługi w sieci odpowiadają.',
      'Dla każdego monitora możesz włączyć „Powiadamiaj" — dostaniesz powiadomienie, gdy coś przestanie odpowiadać i gdy wróci.',
      'Powiadomienia idą tymi samymi kanałami co reszta panelu (lista, push, e-mail, Telegram). Przy braku internetu e-mail i Telegram przychodzą po powrocie łącza — z długością przerwy.',
    ],
  },
  inverter: {
    title: 'Falownik i energia',
    icon: 'solar_power',
    body: [
      'Panel pokazuje na żywo produkcję z paneli, stan baterii oraz pobór i oddawanie do sieci.',
      'Dostaniesz powiadomienie, gdy falownik przestanie odpowiadać, a także gdy zgłosi nieprawidłową pracę (stan Alarm lub Błąd) mimo łączności.',
      'Sterowanie falownikiem zapisuje zmienione pola wprost do rejestrów (Modbus, bez hasła) i odczytuje je z powrotem do dziennika. Ustawienia baterii są tylko do odczytu.',
      '„Automatyczne godziny letnie i zimowe” przesuwa popołudniowe ładowanie baterii zgodnie z taryfą G12 w PGE: od kwietnia na 15–17, od października na 13–15. Działa, gdy harmonogram jest włączony, a ładowanie z sieci zaczyna się dokładnie o 13:00 albo 15:00. Po zmianie dostaniesz powiadomienie.',
      'Harmonogram działa według zegara falownika. Przy włączonej opcji panel ostrzeże, gdy zegar różni się o ponad 15 minut, np. po zmianie czasu.',
      'Logger ma adres z DHCP; gdy przestanie odpowiadać, panel sam odnajduje go w sieci po numerze seryjnym. Wygodna jest rezerwacja adresu na routerze.',
    ],
  },
  app: {
    title: 'Aplikacja na telefon',
    icon: 'smartphone',
    body: [
      'Aplikacja łączy się z domem lokalnie lub przez ZeroTier — podaj oba adresy z portem (zwykle :3000), a sama wybierze działający.',
      'Nowe wersje instalują się z panelu jednym kliknięciem. Dla niezawodnych alarmów zezwól na powiadomienia, alarmy pełnoekranowe i brak ograniczeń baterii (aplikacja podpowie).',
    ],
  },
  devices: {
    title: 'Urządzenia',
    icon: 'devices_other',
    body: [
      'Pełny rejestr urządzeń domu w trzech grupach: Aktywne (na pulpicie), Niepołączone (zgłoszone jako niedostępne lub dawno bez danych) oraz Usunięte z pulpitu (ukryte, ale z zachowaną historią pomiarów).',
      'Kliknięcie kafelka otwiera ustawienia urządzenia: pomieszczenie, nazwę, harmonogramy i opcje zapisywane wprost w urządzeniu. Wszystkie zmiany są zapisywane na serwerze ze znacznikiem czasu.',
      'Co pokazuje i co ma do ustawienia każde urządzenie, znajdziesz na górze tej instrukcji, w części „Twoje urządzenia". Ikona „i" przy modelu na kafelku otwiera od razu właściwy opis.',
    ],
  },
  rooms: {
    title: 'Pomieszczenia',
    icon: 'meeting_room',
    body: [
      'Lista pomieszczeń domu. Pomieszczenie przypiszesz urządzeniu w jego okienku (kliknij kafelek), a automatyzacjom i scenom — w ich edytorze.',
      'Pomieszczenia pozwalają sterować głosem („włącz światło w salonie") i grupować urządzenia na pulpicie. Zmiana nazwy przenosi przypisane urządzenia i automatyzacje.',
      'Piętro pomieszczenia ustawisz na liście — głos rozumie też „góra/piętro", „dół/parter" i „strych/poddasze".',
    ],
  },
  accounts: {
    title: 'Konta i logowanie',
    icon: 'manage_accounts',
    body: [
      'Możesz ustawić hasło administratora, zarządzać zalogowanymi urządzeniami i zakładać konta domownikom z ograniczonym dostępem (np. tylko wybrane pomieszczenia).',
      'Token API służy do logowania aplikacji, widżetów i skryptów bez hasła (nagłówek „Authorization: Bearer <token>") — ma te same uprawnienia co konto i działa, aż go usuniesz, więc traktuj go jak hasło.',
      'Konto ograniczone nie widzi automatyzacji, ustawień, sterowania głosem ani urządzeń bez przypisanego pomieszczenia. Może włączać i wyłączać swoje urządzenia, ale nie zmieni ich nazwy, pomieszczenia ani alarmów.',
    ],
  },
  backup: {
    title: 'Kopia zapasowa',
    icon: 'settings_backup_restore',
    body: [
      'Zapisuje i odtwarza urządzenia Zigbee i Wi-Fi, ich klucze, adresy IP oraz ustawienia powiadomień. Historia pomiarów nie jest częścią kopii.',
      'Uwaga: w pliku kopii klucze urządzeń i hasła są zapisane jawnym tekstem — przechowuj go w bezpiecznym miejscu.',
    ],
  },
  weather: {
    title: 'Pogoda i ostrzeżenia',
    icon: 'cloud',
    body: [
      'Dane pochodzą z IMGW-PIB: pomiary, stan rzek, prognoza i oficjalne ostrzeżenia. Wybierz swój powiat, aby panel pilnował ostrzeżeń (burze, upał, mróz, wiatr, opady).',
      'Ostrzeżenia mogą być czytane na telewizorze i głosem (Automatyzacje → Komunikaty głosowe). Wyładowania burzowe pochodzą z systemu PERUN — alarm jest jeden na burzę.',
    ],
  },
  cctv: {
    title: 'Kamery (CCTV)',
    icon: 'videocam',
    body: [
      'Podgląd na żywo idzie z serwera do przeglądarki tylko wtedy, gdy ktoś ogląda. Nagrania (wg harmonogramu kamery) i zdjęcia ze zdarzeń z ostatnich 48 h trzyma serwer.',
      'Najstarsze nagrania są kasowane automatycznie po przekroczeniu limitu miejsca lub wieku. Kamery PTZ można obracać i ustawiać ich pozycje oraz trasy wg harmonogramu.',
    ],
  },
  analytics: {
    title: 'Rejestr i wykresy',
    icon: 'analytics',
    body: [
      'Chronologiczna oś zdarzeń z wybranych czujników (ruch, drzwi, zalanie) oraz wykresy z czujników temperatury. Dane pochodzą wprost z bazy — nic nie jest sztucznie dogenerowane.',
      'Gdy w wybranym zakresie czasu nie było zmian, lista bywa pusta — to znaczy, że czujnik nic nie zarejestrował, a nie że dane zginęły.',
    ],
  },
  topology: {
    title: 'Mapa sieci',
    icon: 'hub',
    body: [
      'Pokazuje urządzenia wokół koordynatora Zigbee, z podziałem na strefę Zigbee 3.0 oraz Wi-Fi w sieci lokalnej.',
      'Linie pokazują przynależność, a nie rzeczywiste trasy w sieci mesh.',
    ],
  },
  tv: {
    title: 'Telewizor i komunikaty',
    icon: 'tv',
    body: [
      'Komunikat głosowy przerywa to, co gra na telewizorze, pokazuje treść na ekranie i czyta ją na głos, a potem zamyka odtwarzacz. Wyłączony telewizor panel najpierw budzi (Wake-on-LAN).',
      'Taki komunikat można też dodać jako akcję w Automatyzacjach. Obsługiwane są LG webOS, Philips oraz Android TV / Google TV.',
    ],
  },
  scenes: {
    title: 'Sceny',
    icon: 'touch_app',
    body: [
      'Scena to przycisk na Pulpicie, który wykonuje kilka akcji naraz. Zakładasz ją w Automatyzacje → „Nowa scena".',
      '„Zakończ automatycznie" zamienia scenę w tryb na żądanie, np. dogrzanie pokoju: w akcjach włącz grzejnik (przez gniazdko) albo wentylator z grzaniem, a jako warunek końca wybierz czujnik i temperaturę, np. ≥ 21. Gdy czujnik ją pokaże, panel wyłączy to, co scena włączyła, a nastawy głowic wrócą do poprzednich.',
      'Trwająca scena świeci na pomarańczowo i pokazuje odczyt czujnika oraz godzinę, o której skończy się najpóźniej. Ponowne naciśnięcie kończy ją od razu. Kończy się też, gdy ręcznie wyłączysz jej urządzenia.',
      'Limit czasu działa zawsze. Gdy minie, zanim warunek się spełni, albo gdy czujnik zamilknie na 10 minut, panel wyłącza urządzenia i wysyła powiadomienie. Dostaniesz je też, gdy czegoś nie da się wyłączyć; panel próbuje wtedy dalej.',
      'Scena nie ruszy, gdy warunek końca jest już spełniony albo czujnik nie odpowiada. Wybierz czujnik stojący z dala od grzejnika, bo inaczej scena skończy się za wcześnie.',
    ],
  },
  zigbeeBind: {
    title: 'Przycisk połączony wprost z lampą',
    icon: 'hub',
    body: [
      'Po połączeniu w sieci Zigbee przycisk steruje lampą sam, także wtedy, gdy serwer nie działa. Dotyczy to pojedynczego kliknięcia. Przycisk na baterii śpi, więc kliknij go tuż przed połączeniem albo zapisem.',
      'W SONOFF SNZB-01P od wersji 2.2.2 podwójne kliknięcie i przytrzymanie nadal obsługuje panel. W starszej wersji po połączeniu panel nie reaguje na żadne kliknięcie, żeby nie przełączać dwa razy.',
      '„Kliknięcie wprost do lampy" (na kafelku przycisku) mówi, co wysyła pojedyncze kliknięcie. „Przełącz" pasuje do jednej lampy: zawsze zmienia jej stan. „Włącz / wyłącz" pasuje do kilku lamp: wszystkie dostają to samo polecenie. Jeśli lampę w międzyczasie przełączył ktoś inny, jedno kliknięcie może nic nie zmienić.',
      'Bez takiego połączenia to ustawienie nic nie zmienia, a automatyzacje przycisku działają jak dotąd.',
    ],
  },
  firmwareFeatures: {
    title: 'Nowe funkcje po aktualizacji',
    icon: 'system_update',
    body: [
      'Urządzenie ma już nowe oprogramowanie, ale jego nowe funkcje nie zostały jeszcze odczytane, więc panel ich nie pokazuje.',
      'Wybudź urządzenie (kliknij przycisk albo naciśnij przycisk z tyłu czujnika) i od razu wybierz „Odczytaj". Jeśli się nie uda, powtórz.',
    ],
  },
  assistant: {
    title: 'Asystent AI',
    icon: 'smart_toy',
    body: [
      'Pytasz zwykłym zdaniem, a asystent szuka odpowiedzi w danych domu, np. „czemu wczoraj poszło tyle prądu?" albo „co działo się na tarasie w nocy?". Potrafi też przygotować automatyzację lub scenę z opisu.',
      'Niczego nie włącza i nie zmienia ustawień. Automatyzacja od AI to szkic: zobaczysz go w Automatyzacje → „Szkice AI". Naciśnij „Sprawdź", popraw, co trzeba, i zapisz. Dopiero wtedy działa. Pieca, głowic, przekaźników na szynie DIN i rozbrajania alarmu szkic nie może dotykać.',
      'Czat w panelu: potrzebny jest klucz API z Claude Console (platform.claude.com) i środki na tamtym koncie. Administrator wkleja go w Ustawienia serwera → „Asystent AI". Potem w czacie pojawia się rozmowa „Asystent". Każde konto ma własną rozmowę i pyta tylko o pomieszczenia i działy, do których ma dostęp.',
      'Koszt zależy od modelu i liczby pytań. Panel liczy wydatki według cennika z 10 grudnia 2026 i po przekroczeniu miesięcznego limitu przestaje pytać. Dokładne kwoty i drugi, niezależny limit znajdziesz w Claude Console.',
      'Aplikacja Claude: wtyczka działa bez klucza, w ramach Twojego abonamentu. Otwórz nową sesję Claude Code w folderze panelu na tym serwerze, zgódź się na wtyczkę „simplehome" i pytaj o dom.',
      'Do firmy Anthropic trafia pytanie oraz dane potrzebne do odpowiedzi: nazwy urządzeń i pomieszczeń, odczyty, wpisy dziennika, a przy automatyzacjach także nazwy kont. Nie trafiają zdjęcia z kamer, hasła, klucze, czat rodzinny, kalendarz ani położenie.',
      'Rozmowa w panelu znika po „Nowa rozmowa", po 20 pytaniach i po ponownym uruchomieniu panelu. Asystent może się pomylić, więc ważne rzeczy sprawdź na wykresach.',
    ],
  },
  presence: {
    title: 'Obecność (geofencing)',
    icon: 'home_pin',
    body: [
      'Dom rozpoznaje, kto jest w środku, po sieci: gdy telefon jest w zasięgu domowego Wi‑Fi, panel widzi jego adres z domowej podsieci i uznaje osobę za „w domu". Połączenie spoza domu (ZeroTier, internet) oznacza „poza domem". Nie używa GPS ani lokalizacji w tle.',
      'Najpierw w Ustawieniach → Obecność podaj podsieć domową (zwykle /24) — najprościej przyciskiem „Użyj mojej sieci", gdy jesteś w domu. Bez tego obecność jest wyłączona.',
      'Obecność jest „bezpiecznie trwała": osoba przestaje być „w domu" dopiero po realnym połączeniu spoza domu, więc uśpiony w domu telefon nie zgłasza fałszywego wyjścia. Opcjonalny „czas do poza domem" może dodatkowo uznać wyjście po dłuższej ciszy.',
      'W Automatyzacjach dochodzi wyzwalacz „Obecność" (np. „ktokolwiek: wyjście" → uzbrój alarm i obniż ogrzewanie; „ktoś: przyjście" → komfort) oraz warunek-strażnik „Obecność" (np. akcja tylko, gdy nikogo nie ma). „Ktokolwiek" reaguje na opustoszenie i ponowne zajęcie domu.',
      'Każde konto to jedna osoba — dodaj konta w Ustawieniach → Konta, by rozróżniać domowników. Dokładne wykrywanie wyjścia (promień, wyprzedzenie) dojdzie z wariantem GPS.',
    ],
  },
};
