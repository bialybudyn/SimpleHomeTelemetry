# SimpleHomeTelemetry

Lekki panel do domu: czujniki i urządzenia **Zigbee** (przez Zigbee2MQTT), gniazdka **Sonoff Wi-Fi** (eWeLink LAN) i urządzenia **Tuya Wi-Fi** (protokół lokalny). Do tego historia pomiarów, alarmy (e-mail, Telegram) i pogoda IMGW.

Wszystko działa lokalnie. Chmura eWeLink lub Tuya jest potrzebna tylko raz, do pobrania kluczy urządzeń.

## Obsługiwane urządzenia

Stan na grudzień 2026. „Własny widok” znaczy, że panel ma dla modelu dedykowany kafelek lub sekcję (sterowanie, ustawienia, wykresy).
Pozostałe urządzenia Zigbee też działają: kafelek dobiera się do możliwości zgłoszonych przez Zigbee2MQTT,
a każdy atrybut jest widoczny w sekcji „Wszystkie atrybuty”.

### Zigbee (przez Zigbee2MQTT)

Działa każde urządzenie i każdy koordynator, które obsługuje [Zigbee2MQTT](https://www.zigbee2mqtt.io/supported-devices/).

| Rodzaj | Modele z własnym widokiem | Co panel pokazuje i robi |
|---|---|---|
| Czujnik temperatury i wilgotności | SONOFF SNZB-02, SNZB-02D (z wyświetlaczem), SNZB-02DR2 (AirGuard TH, ekran 3,6″), Tuya TS0201 | temperatura, wilgotność, bateria, historia i wykresy, alarm progów temperatury; SNZB-02DR2: strefa komfortu (❄️/🔥, ☀️/💧) na kafelku, ustawienia progów komfortu, jednostki na ekranie i kalibracji |
| Czujnik ruchu / obecności | SONOFF SNZB-03 (PIR), czujniki obecności mmWave (atrybut `presence`) | ruch / brak ruchu, licznik zdarzeń, alarm, **kamera CCTV otwierana po wykryciu ruchu** |
| Czujnik otwarcia (kontaktron) | SONOFF SNZB-04 | otwarte / zamknięte, alarm otwarcia |
| Czujnik zalania | SONOFF SNZB-05 | alarm zalania |
| Czujka dymu | urządzenia z atrybutem `smoke` | alarm dymu, powiadomienie krytyczne |
| Głowica termostatyczna | SONOFF TRVZB | temperatura zadana, tryb, harmonogram tygodniowy, wykrywanie otwartego okna, blokada, kalibracja |
| Gniazdko | SONOFF S26R2ZB, S40ZB, Tuya TS011F | załącz / wyłącz, moc i energia (gdy gniazdko mierzy) |
| Przekaźnik / łącznik | SONOFF BASIC-ZB1GSP (DIN, 32 A), MINI-ZBD (suchy styk), ZBMINIR2, ZBMINIL2 (bez przewodu N), przekaźniki wielokanałowe (np. Tuya TS0002) | załącz / wyłącz, analityka: liczba załączeń, czas włączenia, wykres stanu i lista przełączeń; BASIC-ZB1GSP: potwierdzenie wyłączenia i sekcja w Monitorze Energii (moc, napięcie, prąd, liczniki, ochrony, tryb impulsowy); MINI-ZBD / ZBMINIR2: ustawienia na kafelku (wejście S1/S2, odłączenie łącznika, tryb impulsowy, opóźnione załączenie, turbo radia), MINI-ZBD: stan styku NO–COM i przycisk **impulsu** (np. brama garażowa) |

### Wi-Fi

| Rodzina | Modele | Uwagi |
|---|---|---|
| Sonoff (eWeLink LAN) | S60TPF (UIID 190) — sprawdzony; POWR3 i inne modele z „Sterowaniem LAN”; urządzenia w trybie DIY | sterowanie i stan lokalnie (mDNS + HTTP :8081); moc, napięcie i prąd, jeśli urządzenie podaje je w LAN |
| Tuya / Smart Life (protokół lokalny 3.1, 3.3, 3.4, 3.5) | wentylator 7w1, gniazdka i przełączniki | import kluczy kodem QR; sterowanie przez mapę DP; stałe połączenie TCP :6668 |

### Energia

| Urządzenie | Połączenie | Uwagi |
|---|---|---|
| Falownik Deye SUN-xK-SG04LP3 (hybrydowy, 3 fazy) | logger Wi-Fi Solarman, protokół V5, port 8899 | odczyt co 30 s, historia przez rok, opcjonalne sterowanie (domyślnie wyłączone) |

### Kamery

| Rodzaj | Uwagi |
|---|---|
| Dowolna kamera lub rejestrator z RTSP (np. Hikvision, Dahua, Reolink) | do 9 kamer, podgląd na żywo przez ffmpeg, bez nagrywania; kamerę można przypisać do czujnika ruchu |

Brakuje Twojego urządzenia? Zigbee prawdopodobnie już działa przez widok ogólny. Dla Wi-Fi i dedykowanych widoków zgłoś model w Issues.

## Architektura

```
przeglądarka ──HTTPS/WebSocket──► panel (Node.js, port 3000)
                                   ├─ Zigbee2MQTT driver ──MQTT──► Mosquitto ◄── Zigbee2MQTT ◄── koordynator
                                   ├─ Sonoff driver ── mDNS (stan) + HTTP :8081 (polecenia)
                                   ├─ Tuya driver ── stałe połączenie TCP :6668 (TuyAPI)
                                   └─ SQLite (/var/lib/simplehome/simplehome.db)
```

| Katalog | Zawartość |
|---|---|
| `src/server.ts` | start serwera: Express, Angular SSR, WebSocket |
| `src/backend/` | backend: rejestr urządzeń, historia, powiadomienia, logowanie |
| `src/backend/drivers/` | sterowniki Zigbee2MQTT, Sonoff, Tuya i ich protokoły |
| `scripts/update.sh` | aktualizacja zlecona z panelu (uruchamia ją usługa `simplehome-update`) |
| `src/backend/routes/` | endpointy REST |
| `src/app/` | frontend Angular |

## Instalacja (Debian / Ubuntu / Raspberry Pi OS / LXC)

```bash
git clone https://github.com/bialybudyn/SimpleHomeTelemetry.git
```

```bash
cd SimpleHomeTelemetry && sudo ./install.sh
```

Instalator:
- instaluje Node.js 22, jeśli trzeba,
- buduje panel,
- kopiuje go do `/opt/simplehome`,
- tworzy użytkownika `simplehome` i usługę `simplehome.service`,
- generuje hasło do panelu (wypisuje je na końcu).

**Istniejących instalacji Mosquitto i Zigbee2MQTT nie dotyka.** Na czystym systemie możesz je doinstalować:

```bash
sudo ./install.sh --with-mosquitto --with-z2m
```

Aktualizacja — z panelu: **Ustawienia serwera → Aktualizacja** (patrz niżej), albo ręcznie:

```bash
git pull && sudo ./install.sh
```

Przy przejściu ze starej wersji instalator wyłącza usługę `iot-telemetry`. Katalog `/opt/zigbee-telemetry-panel` możesz potem usunąć ręcznie.

### Ustawienia — `/etc/simplehome/panel.env`

| Zmienna | Domyślnie | Opis |
|---|---|---|
| `PANEL_USER` / `PANEL_PASSWORD` | `admin` / losowe | pierwsze konto administratora, zakładane przy starcie, gdy w bazie nie ma jeszcze kont; potem konta zmieniasz w panelu |
| `MQTT_URL` | `mqtt://127.0.0.1:1883` | broker MQTT |
| `MQTT_USER` / `MQTT_PASSWORD` | puste | dane logowania do brokera |
| `MQTT_TOPIC` | `zigbee2mqtt` | temat bazowy Zigbee2MQTT |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | adres panelu |
| `TLS_CERT` / `TLS_KEY` | `/etc/simplehome/tls/*.pem` | certyfikat HTTPS (instalator tworzy samopodpisany); zwykłe HTTP na tym porcie tylko przekierowuje na HTTPS; puste = HTTP |
| `DATA_DIR` | `/var/lib/simplehome` | baza i cache |
| `RAW_RETENTION_DAYS` | `30` | jak długo trzymać surowe próbki |
| `HOURLY_RETENTION_DAYS` | `730` | jak długo trzymać średnie godzinowe |
| `INVERTER_RETENTION_DAYS` | `366` | jak długo trzymać historię falownika (próbki co 5 min i liczniki dzienne) |

Po zmianie uruchom:

```bash
sudo systemctl restart simplehome
```

## Urządzenia

### Zigbee (Zigbee2MQTT)
- Lista urządzeń i ich możliwości przychodzą z Zigbee2MQTT (`bridge/devices`), a kafelek dobiera się do tych możliwości.
- Zapisywany jest **cały** stan urządzenia. Atrybuty bez dedykowanego widoku są w sekcji „Wszystkie atrybuty” na kafelku.
- Przycisk odczytu stanu wysyła `/get` tylko z atrybutami, które urządzenie pozwala odczytać. Czujniki bateryjne nie odpowiadają na `/get`, bo wysyłają dane same po wybudzeniu.
- Status online/offline najlepiej działa z włączonym `availability` w Zigbee2MQTT (`availability: enabled: true` w `configuration.yaml`).

### Sonoff Wi-Fi (eWeLink LAN)
Protokół jest taki sam jak w integracji [SonoffLAN](https://github.com/AlexxIT/SonoffLAN). S60TPF (UIID 190) obsługuje sterowanie lokalne.

- Gniazdka **ogłaszają się same** przez mDNS (`_ewelink._tcp`). Panel nie skanuje sieci.
- Do sterowania potrzebny jest `devicekey` każdego urządzenia. Jest dostępny tylko w chmurze eWeLink, więc trzeba go raz pobrać.
- Import kluczy idzie przez **OAuth 2.0**. Aplikacje z dev.ewelink.cc (rola Standard) nie mogą logować się hasłem — `/v2/user/login` zwraca błąd 407.
  1. Załóż konto na [dev.ewelink.cc](https://dev.ewelink.cc) i utwórz aplikację.
  2. W aplikacji ustaw Redirect URL `http://<IP-panelu>:3000/api/sonoff/ewelink/oauth/callback`.
  3. W panelu otwórz Wi-Fi → Sonoff, wpisz AppID i AppSecret, a potem kliknij „Zaloguj przez eWeLink”.
  4. Jeśli przekierowanie nie wróci do panelu, wklej adres z paska przeglądarki w pole „Importuj”.
- Alternatywa: wpisz `deviceid` i `devicekey` ręcznie. W trybie DIY klucz nie jest potrzebny.
- **Wymagania sieciowe:**
  - panel i gniazdka w tej samej sieci L2 z działającym multicastem,
  - bez izolacji klientów Wi-Fi i bez drugiego routera po drodze,
  - kontener LXC podłączony przez bridge, nie NAT.
- W aplikacji eWeLink musi być włączone „Sterowanie LAN”, jeśli model ma taką opcję.
- Diagnostyka: w oknie Wi-Fi → Sonoff widać, które urządzenia panel słyszy przez mDNS i czy klucz pasuje.
- Moc, napięcie i prąd: S60TPF odsyła je w odpowiedzi na zapytania LAN. Część modeli POW wysyła pomiary tylko do chmury.

### Tuya Wi-Fi (np. wentylator 7w1)
- **Import kodem QR** (Wi-Fi → Tuya): kod użytkownika z aplikacji Smart Life (Ja → Ustawienia → Konto i bezpieczeństwo), potem skan QR. Pobierane są Device ID, Local Key i **mapa DP**, czyli który numer DP to prędkość, tryb czy oscylacja.
- Dodanie ręczne: Device ID, Local Key i wersja protokołu (3.1, 3.3, 3.4 lub 3.5). Mapę DP możesz wtedy wpisać w ustawieniach urządzenia jako JSON. Surowy stan DP jest widoczny obok.
- Panel utrzymuje jedno stałe połączenie z każdym urządzeniem, więc zmiany z pilota lub aplikacji widać od razu.

### Falownik Deye (logger Solarman)

Sekcja falownika w zakładce **Monitor Energii** czyta falownik Deye SUN-xK-SG04LP3 przez logger Wi-Fi Solarman (protokół V5, port 8899).
Logger nie ma hasła, wystarczy jego numer seryjny. Wpisujesz go w sekcji „Połączenie z loggerem”.

- Odczyt co 30 s (ustawialne): PV, bateria, sieć z podziałem na fazy, zużycie domu, temperatury i liczniki energii.
- Historia przez rok: średnie co 5 min i liczniki dzienne według zegara falownika.
  Wykresy pokazują 24 h, 7 dni, 30 dni i rok.
- Logger dostaje adres z DHCP. Po dwóch nieudanych odczytach panel szuka go w sieci, najwyżej co 5 min:
  - przeszukuje podsieć /24 ostatniego adresu i podsieci serwera,
  - rozpoznaje logger po numerze seryjnym,
  - sam aktualizuje zapisany adres.
- Gdy falownik nie odpowiada dłużej niż 15 min, dostajesz powiadomienie.
- **Sterowanie jest domyślnie wyłączone.** Po włączeniu panel może zmieniać:
  - tryb pracy,
  - limit oddawania i sprzedaż z PV,
  - prądy baterii,
  - ładowanie z sieci,
  - harmonogram (6 przedziałów: moc, minimalny SOC, ładowanie z sieci).

  Każdą zmianę panel sprawdza z zakresem, zapisuje funkcją Modbus 0x10, odczytuje z powrotem i notuje w dzienniku zdarzeń.
  Parametrów baterii (napięcia, typ, progi wyłączenia) panel nie zmienia.

### Przekaźniki SONOFF BASIC-ZB1GSP

Każdy sparowany przekaźnik BASIC-ZB1GSP ma w zakładce **Monitor Energii** własną zwijaną sekcję (sterowanie przez Zigbee2MQTT):

- moc, napięcie, prąd i liczniki energii (dziś, wczoraj, miesiąc, łącznie) na żywo,
- wykres mocy i napięcia (24 h, 7 dni, 30 dni, rok) oraz zużycie dzienne liczone z licznika `total_energy`,
- załączanie i wyłączanie — wyłączenie (na Pulpicie i w Monitorze Energii) wymaga potwierdzenia w okienku „Czy na pewno chcesz wyłączyć przekaźnik?”,
- ustawienia: stan po zaniku zasilania, dioda sieci, ochrona nadprądowa, nadnapięciowa i mocy z progami, tryb impulsowy.
  Panel pokazuje tylko te ustawienia, które Zigbee2MQTT zgłasza dla danego urządzenia, sprawdza zakresy i zapisuje zmiany po potwierdzeniu.

### SONOFF MINI-ZBD (suchy styk: brama, kocioł, elektrozawór)

MINI-ZBD ma styk bezpotencjałowy NO/COM/NC, więc nadaje się do sterowania wejściami innych urządzeń:
sterownika bramy, kotła (styk termostatu pokojowego), siłowników i elektrozaworów DC.
Zigbee2MQTT obsługuje go tą samą definicją co ZBMINIR2. Na kafelku panel pokazuje stan styku
(„NO–COM zwarty / rozwarty”; styk NC–COM działa odwrotnie), a w sekcji **Ustawienia przekaźnika**:

- **Wejście S1/S2**: łącznik zwykły, przycisk dzwonkowy (impuls) lub styk podążający za łącznikiem,
- **Odłącz łącznik od przekaźnika**: S1/S2 tylko wysyła zdarzenie (`action`), styk przełącza panel lub automatyka,
- **Tryb impulsowy (inching)**: przekaźnik sam wraca do stanu spoczynku po zadanym czasie (0,5–3599,5 s),
- stan po zaniku zasilania, opóźnione załączenie, tryb turbo radia, dioda sieci.

Brama garażowa: włącz tryb impulsowy z opcją „wyłącz po czasie od załączenia” i czasem np. 1 s.
Przycisk na kafelku zmieni się wtedy na **IMPULS 1 s** i przed wysłaniem zapyta o potwierdzenie.
Impuls odmierza sam przekaźnik, więc styk rozłączy się nawet przy zerwanym połączeniu z panelem.

### SONOFF SNZB-02DR2 (AirGuard TH)

Czujnik z ekranem 3,6″ działa jak pozostałe czujniki temperatury (historia, wykresy, alarm progów).
Dodatkowo kafelek pokazuje ocenę komfortu tak jak ikony na ekranie czujnika (za zimno / komfort / za ciepło,
za sucho / komfort / za wilgotno), liczoną z progów zapisanych w czujniku. W sekcji **Ustawienia czujnika**
zmienisz progi komfortu, jednostkę na ekranie (°C/°F) i korektę temperatury oraz wilgotności.
Czujnik jest bateryjny i śpi: przed zapisem krótko naciśnij przycisk z tyłu, inaczej zmiana dotrze do niego przy następnym zgłoszeniu.

## Automatyzacje: szablony

Oprócz własnych reguł (wyzwalacz → warunki → akcje) zakładka **Automatyzacje** ma dwa szablony z osobnymi okienkami.

### Piec (kocioł gazowy)

Regulator dla kotła sterowanego stykiem bezpotencjałowym, np. SONOFF MINI-ZBD podłączonym w miejsce
termostatu pokojowego (wejście ON/OFF kotła). Działa w backendzie co 30 s i po każdym nowym odczycie czujnika.

- **Czujniki:** dowolna liczba czujników temperatury; temperatura to średnia albo najzimniejsze pomieszczenie.
  Zamiast czujników (albo razem z nimi) zapotrzebowanie mogą zgłaszać **głowice TRVZB** (`running_state = heat`),
  a panel może ustawiać ich temperaturę zgodnie z harmonogramem pieca.
- **Histereza:** piec rusza przy temperaturze zadanej minus histereza i staje po jej osiągnięciu.
- **Harmonogram tygodniowy:** punkty „od godziny — temperatura” dla każdego dnia, temperatury Komfort / Eko / Noc,
  kopiowanie dnia na dni robocze, weekend albo cały tydzień.
- **Tryby:** harmonogram, ręczny, wyłączony, **boost** (+1 °C na 60 min, konfigurowalne) i **urlop** do wybranej daty.
- **Wcześniejszy start:** panel uczy się tempa nagrzewania (°C/h) po każdym cyklu grzania i włącza piec tak,
  żeby zdążyć na godzinę z harmonogramu (najwyżej 2 h wcześniej).
- **Otwarte okno:** kontaktron otwarty dłużej niż 2 min wstrzymuje grzanie.
- **Tryb letni:** przy temperaturze zewnętrznej od 16 °C piec nie grzeje (czujnik zewnętrzny albo prognoza dla lokalizacji z automatyzacji).
- **Bezpieczeństwo:**
  - ochrona przed zamarzaniem (poniżej 7 °C grzeje zawsze, także w trybie wyłączonym i latem),
  - minimalny czas pracy i postoju (5 min), żeby kocioł nie taktował,
  - brak odczytu czujników przez 45 min: piec wyłączony albo tryb awaryjny (procent każdej godziny),
  - **sygnał „żyję”:** panel załącza piec z `on_time` (15 min) i odnawia to co 5 min; gdy serwer panelu przestanie
    działać, przekaźnik sam się wyłączy. Wymaga obsługi `on_time` w firmware przekaźnika: jeśli przekaźnik
    nie załączy się takim poleceniem w ciągu 2 min, panel przechodzi na zwykłe załączanie i wysyła powiadomienie,
  - powiadomienia: brak odczytów, praca bez przerwy dłużej niż 4 h, temperatura nie rośnie mimo 90 min grzania
    (możliwa awaria kotła), spadek poniżej progu zamarzania.
- **Statystyki:** wykres temperatur z zaznaczoną pracą pieca (24 h / 7 dni), czas pracy i liczba startów dzień po dniu,
  szacunkowe zużycie gazu (moc kotła × czas pracy, przyjęte 10,5 kWh/m³) i koszt.

Przekaźnikiem pieca steruje regulator: ręczne przełączenie go na Pulpicie zostanie nadpisane przy najbliższej ewaluacji.
Wyłączenie albo usunięcie regulatora wyłącza piec.

### Włącznik → sterownik dopuszkowy

Łączy włącznik ze sterownikiem dopuszkowym (np. SONOFF ZBMINIL2):

- **przycisk bezprzewodowy** (np. SNZB-01P): każdej akcji (pojedyncze, podwójne, długie kliknięcie) przypisujesz
  „przełącz”, „włącz” albo „wyłącz”, dla jednego lub kilku sterowników,
- **włącznik z własnym stanem** (np. włącznik ścienny Zigbee): sterownik w tym samym stanie co włącznik
  albo **lustro** — przełączenie któregokolwiek z urządzeń przełącza pozostałe.

Połączenie działa przez panel. Opcjonalnie można je zapisać **bezpośrednio w sieci Zigbee** (bind klastra `genOnOff`):
włącznik steruje wtedy sterownikiem sam, nawet przy wyłączonym serwerze. Przycisk na baterii trzeba wybudzić
kliknięciem tuż przed połączeniem.

### Kamery CCTV (RTSP)

Zakładka **CCTV** pokazuje do 9 kamer na żywo w siatce 3×3; kliknięcie kafelka powiększa obraz (Esc zamyka, strzałki przełączają kamery).

- **Nic nie jest nagrywane.** ffmpeg czyta strumień RTSP i oddaje klatki JPEG tylko przez stdout, a serwer przekazuje je do przeglądarki
  jednym WebSocketem (`/ws/cctv`). Strumień działa tylko, gdy ktoś go ogląda (zatrzymuje się kilka sekund po zamknięciu podglądu).
  Zapisywana jest wyłącznie lista kamer (nazwa i adres) w bazie panelu.
- Kafelek używa strumienia pomocniczego (niska rozdzielczość, do 15 kl/s), powiększenie — głównego (do 1920 px, do 30 kl/s). Wolniejsza kamera idzie ze swoją prędkością, klatki nie są dublowane.
  Podanie strumienia pomocniczego mocno odciąża serwer.
- Hasła kamer nie wracają do przeglądarki (adres jest pokazywany z ukrytym hasłem).
- **Kamera przy czujniku ruchu.** Na kafelku czujnika ruchu (Pulpit na żywo) wybierz kamerę w polu „Kamera przy ruchu”.
  Gdy czujnik wykryje ruch, w prawym dolnym rogu Pulpitu otwiera się małe okienko z podglądem tej kamery (strumień pomocniczy).
  - Kliknięcie okienka powiększa obraz na cały ekran (strumień główny); Esc wraca do okienka, krzyżyk zamyka podgląd.
  - Okienko jest widoczne, dopóki czujnik pokazuje ruch (także ruch trwający już przy otwarciu Pulpitu), i zamyka się samo 30 s po jego ustaniu.
    Powiększone zostaje, dopóki go nie zamkniesz. Zamknięte krzyżykiem wraca dopiero przy następnym wykryciu ruchu.
  - Kilka czujników może wskazywać tę samą kamerę; naraz otwarte są najwyżej 4 okienka.
  - **Klatka z chwili wykrycia ruchu:** gdy czujnik zgłosi ruch, serwer od razu pobiera jedną klatkę z przypisanej kamery
    (z działającego podglądu natychmiast, inaczej osobnym połączeniem — zwykle 1–3 s, bo kamera musi wysłać klatkę kluczową).
    W okienku widać ją jako miniaturkę z godziną; kliknięcie powiększa ją na cały ekran, a przycisk „Przejdź do kamery na żywo” wraca do podglądu.
    Serwer trzyma tylko ostatnią klatkę dla każdej kamery i tylko w pamięci — nic nie trafia na dysk, a po restarcie klatki znikają.
  - Okienka działają tylko na otwartym Pulpicie. Strumień na żywo startuje dopiero z okienkiem i nic nie jest nagrywane.
- Wymaga programu `ffmpeg` (instaluje go `install.sh`; inna ścieżka: zmienna `FFMPEG_PATH`).
- Gdy kamera nie pokazuje obrazu, pełny komunikat ffmpeg (bez hasła) jest w dzienniku serwera: `journalctl -u simplehome | grep CCTV`.

### Aktualizacja z panelu

Zakładka **Ustawienia serwera → Aktualizacja** pokazuje zainstalowaną wersję (commit i datę) i sprawdza na GitHubie, czy są nowe zmiany.
Wyświetla też ich listę.

- **„Zaktualizuj teraz”** pobiera zmiany, buduje panel i go restartuje. Postęp i dziennik widać na bieżąco, a po restarcie strona proponuje przeładowanie.
- Panel działa bez uprawnień roota, więc sam niczego nie instaluje. Zostawia plik `update.request` w `DATA_DIR`.
  Usługa `simplehome-update.path` (tworzy ją `install.sh`) uruchamia wtedy jako root `scripts/update.sh`:
  `git pull --ff-only` jako właściciel repozytorium, a potem `./install.sh`.
  Dziennik trafia do `DATA_DIR/update.log`.
- Panel może tylko zlecić aktualizację z repozytorium, z którego go zainstalowano. Nie wykona innych poleceń.
- Instalację sprzed tej funkcji zaktualizuj raz ręcznie (`git pull && sudo ./install.sh`), dopiero potem przycisk zacznie działać.
- Lokalne zmiany w repozytorium blokują `git pull --ff-only`. Błąd jest wtedy w dzienniku, a panel zostaje w starej wersji.

### Pogoda IMGW-PIB

Zakładka korzysta wyłącznie z publicznych danych IMGW-PIB (danepubliczne.imgw.pl). Każdy panel można zwinąć, a stan jest zapamiętywany w przeglądarce.

- **Pomiary i ostrzeżenia** — stacje synoptyczne, meteo i hydro oraz ostrzeżenia meteorologiczne (obszar z kodów TERYT powiatów) i hydrologiczne.
- **Prognoza COSMO 2,8 km** — serwer co godzinę sprawdza nowe przebiegi modelu. Każda godzina prognozy to plik GRIB ~161 MB, a IMGW nie pozwala pobierać fragmentów, więc serwer czyta strumień tylko do pól przy powierzchni (~118 MB) i bierze co 3. godzinę: ok. 1,5–2,5 GB na przebieg, do 4 przebiegów na dobę. Wartości są wyjmowane dla wszystkich ~800 stacji meteo naraz i zapisywane w `cosmo_forecast.json`.
- **Radar opadów** — kompozyt POLRAD (CMAX) co 5 min, animacja z ostatniej godziny, natężenie opadu nad miejscowością i najbliższe echo (odwzorowanie azymutalne, 1 km/px).
- **Normy klimatyczne** — archiwum miesięczne stacji synoptycznych (~1 MB, pobierane raz na 30 dni): średnie 1991–2020 i rekordy.
- **Mapa stacji** — stan rzek i temperatura na stacjach (OpenStreetMap + Leaflet).

## Rozwój

```bash
npm ci
```

```bash
npm test
```

```bash
npm run typecheck
```

```bash
npm run build && DATA_DIR=./data node dist/app/server/server.mjs
```

Tryb deweloperski: `NG_DEV_BACKEND=1 npm run dev`. Działa bez WebSocketu, zdarzenia na żywo idą przez SSE.

## Bezpieczeństwo
- Logowanie: strona `/login` i konta w bazie panelu (hasła jako skrót scrypt, sesja w ciasteczku HttpOnly). Działa też w aplikacji zainstalowanej na telefonie. „Zapamiętaj mnie” trzyma sesję 90 dni od ostatniego użycia, bez tego 12 godzin.
- Konta: **Ustawienia serwera → Konta i logowanie**. Administrator dodaje konta, ustawia hasła i role. Rola „Użytkownik” steruje domem, ale nie zarządza kontami, kopią zapasową ani aktualizacją. Każdy widzi swoje zalogowane urządzenia i może je zdalnie wylogować. Zmiana hasła wylogowuje pozostałe urządzenia.
- Po 5 błędnych hasłach z jednego adresu logowanie jest blokowane na minutę, przy kolejnych seriach coraz dłużej (do 15 min).
- Bez żadnego konta panel jest otwarty dla całej sieci, łącznie z kopią zapasową z kluczami. Instalator ustawia `PANEL_PASSWORD`, z którego przy pierwszym starcie powstaje konto administratora.
- Skrypty i integracje mogą dalej wysyłać nagłówek HTTP Basic z loginem i hasłem konta.
- Panel działa po HTTPS (`TLS_CERT`/`TLS_KEY`), bo po zwykłym HTTP login i hasło idą przez sieć otwartym tekstem. Certyfikat od instalatora jest samopodpisany: przeglądarka poprosi o akceptację, a `cert.pem` możesz dodać do zaufanych.
- Klucze urządzeń nie trafiają do przeglądarki. Plik kopii zapasowej je zawiera, więc trzymaj go bezpiecznie.
- W Zigbee2MQTT włącz `availability: enabled: true` i `advanced.last_seen: ISO_8601` — panel wtedy pokazuje rzeczywistą dostępność urządzeń zamiast zgadywać ją z czasu ostatniej wiadomości.
- Mosquitto instalowany przez `--with-mosquitto` wymaga logowania. Starsze instalacje z `allow_anonymous true` warto przestawić na hasła.
