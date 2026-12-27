import {
  Injectable,
  inject,
  signal,
  computed,
  PLATFORM_ID,
} from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Telemetry } from './telemetry';
import { Auth } from './auth';
import { isExtremeWarning } from '../models/weather-alerts.models';
import { Device } from '../models/telemetry.models';

export interface ImgwSynopStation {
  id_stacji: string;
  stacja: string;
  data_pomiaru: string;
  godzina_pomiaru: string;
  temperatura: string | number | null;
  predkosc_wiatru: string | number | null;
  kierunek_wiatru: string | number | null;
  wilgotnosc_wzgledna: string | number | null;
  suma_opadu: string | number | null;
  cisnienie: string | number | null;
}

export interface ImgwHourlyPoint {
  timestamp: string;
  time_label: string;
  temperatura: number | null;
  wilgotnosc: number | null;
  cisnienie: number | null;
  wiatr: number | null;
  opad: number | null;
}

export interface ImgwHydroStation {
  id_stacji: string;
  stacja: string;
  rzeka: string;
  wojewodztwo?: string;
  stan_wody: number | string | null;
  stan_ostrzegawczy: number | string | null;
  stan_alarmowy: number | string | null;
  stan_wody_data_pomiaru: string | null;
  temperatura_wody: number | string | null;
  przeplyw: number | string | null;
  zjawisko_lodowe?: string | null;
  zjawisko_zarastania?: string | null;
}

export interface ImgwMeteoStation {
  kod_stacji: string;
  nazwa_stacji: string;
  wysokosc_npm?: string | null;
  temperatura_powietrza?: string | number | null;
  temperatura_gruntu?: string | number | null;
  wilgotnosc_wzgledna?: string | number | null;
  opad_10min?: string | number | null;
  wiatr_srednia_predkosc?: string | number | null;
  wiatr_poryw_10min?: string | number | null;
  wiatr_kierunek?: string | number | null;
}

export interface ImgwWarning {
  type: 'meteo' | 'hydro';
  id?: string;
  numer?: string;
  zdarzenie: string;
  stopien: string | number;
  prawdopodobienstwo?: string | number;
  data_od: string;
  data_do: string;
  opublikowano?: string;
  biuro?: string;
  przebieg?: string;
  komentarz?: string;
  obszary?: { wojewodztwo?: string; opis?: string; kod_zlewni?: string[] }[];
  /** Kody TERYT powiatów (ostrzeżenia meteorologiczne). */
  teryt?: string[];
}

/**
 * Czy ostrzeżenie dotyczy województwa. Porównanie dokładne („pomorskie” ≠ „zachodniopomorskie”),
 * a ostrzeżenie bez obszarów nie jest traktowane jako „wszędzie”.
 */
export function warningInVoivodeship(w: Pick<ImgwWarning, 'obszary'>, voivodeship: string | undefined): boolean {
  const v = normalizePl(voivodeship ?? '');
  if (!v || !w.obszary || w.obszary.length === 0) return false;
  return w.obszary.some((o) => normalizePl(o.wojewodztwo ?? '') === v);
}

export interface WeatherLocation {
  id: string;
  name: string;
  voivodeship: string;
  type: 'city' | 'synop' | 'meteo' | 'place';
  synopStationId: string;
  synopStationName?: string;
  meteoStationCode?: string;
  meteoStationName?: string;
  lat?: number;
  lon?: number;
  placeLabel?: string;
  temp: number | null;
  humidity: number | null;
  pressure: number | null;
  windSpeed: number | null;
  windGust: number | null;
  rain: number | null;
  groundTemp: number | null;
  measurementTime?: string;
  sourceDesc: string;
}

/** Wynik wyszukiwania dowolnej miejscowości w OpenStreetMap. */
export interface GeocodeResult {
  name: string;
  label: string;
  kind: string;
  voivodeship: string;
  lat: number;
  lon: number;
}

export interface WeatherLocationDetails {
  location: WeatherLocation;
  synop: ImgwSynopStation | null;
  meteo: ImgwMeteoStation | null;
  history: ImgwHourlyPoint[];
  nearbyHydro: ImgwHydroStation[];
  warnings: ImgwWarning[];
}

function normalizePl(str: string): string {
  if (!str) return '';
  return str
    .toLowerCase()
    .replace(/ą/g, 'a')
    .replace(/ć/g, 'c')
    .replace(/ę/g, 'e')
    .replace(/ł/g, 'l')
    .replace(/ń/g, 'n')
    .replace(/ó/g, 'o')
    .replace(/ś/g, 's')
    .replace(/ź/g, 'z')
    .replace(/ż/g, 'z')
    .replace(/[\s\-_.,/]/g, '')
    .trim();
}

@Injectable({
  providedIn: 'root',
})
export class Weather {
  private readonly http = inject(HttpClient);
  private readonly platformId = inject(PLATFORM_ID);
  private readonly telemetry = inject(Telemetry);
  private readonly auth = inject(Auth);

  // Lista województw
  readonly voivodeships = [
    'Wszystkie województwa',
    'Dolnośląskie',
    'Kujawsko-Pomorskie',
    'Lubelskie',
    'Lubuskie',
    'Łódzkie',
    'Małopolskie',
    'Mazowieckie',
    'Opolskie',
    'Podkarpackie',
    'Podlaskie',
    'Pomorskie',
    'Śląskie',
    'Świętokrzyskie',
    'Warmińsko-Mazurskie',
    'Wielkopolskie',
    'Zachodniopomorskie',
  ];

  // Wszystkie miejscowości i stacje IMGW (katalog > 850 pozycji)
  readonly locations = signal<WeatherLocation[]>([]);
  readonly isLoadingLocations = signal<boolean>(false);
  readonly locationsError = signal<string | null>(null);

  // Filtrowanie i wyszukiwanie miejscowości
  readonly searchQuery = signal<string>('');
  readonly selectedVoivodeship = signal<string>('all');
  readonly selectedTypeFilter = signal<'all' | 'city' | 'synop' | 'meteo'>('all');

  // Aktywnie wybrana lokalizacja
  readonly selectedLocationId = signal<string>(this.loadStored('imgw_selected_location', 'city_warszawa'));
  readonly selectedLocationDetails = signal<WeatherLocationDetails | null>(null);
  readonly isLoadingDetails = signal<boolean>(false);

  // Ulubione lokalizacje (miejscowości i stacje)
  readonly favoriteLocationIds = signal<string[]>([
    'city_warszawa',
    'city_krakow',
    'city_wroclaw',
    'city_poznan',
    'city_gdansk',
    'city_radom',
    'city_katowice',
    'city_lodz',
  ]);

  // Backward-compatibility: stacje synoptyczne i ich ID
  readonly synopStations = signal<ImgwSynopStation[]>([]);
  readonly selectedStationId = signal<string>('12375');
  readonly isLoadingStations = signal<boolean>(false);
  readonly stationsError = signal<string | null>(null);

  // Historia godzinowa
  readonly stationHistory = signal<ImgwHourlyPoint[]>([]);
  readonly isLoadingHistory = signal<boolean>(false);

  // Realna historia temperatury wybranego czujnika domowego (tylko zarejestrowane pomiary, 24 h)
  readonly sensorHistory = signal<{ ts: number; temperature: number }[]>([]);

  // Ulubione stacje synoptyczne
  readonly favoriteStationIds = signal<string[]>(['12375', '12566', '12500', '12160', '12295']);

  // Hydro & Meteo & Ostrzeżenia
  readonly hydroStations = signal<ImgwHydroStation[]>([]);
  readonly hydroSearch = signal<string>('');
  readonly isLoadingHydro = signal<boolean>(false);

  readonly meteoStations = signal<ImgwMeteoStation[]>([]);
  readonly meteoSearch = signal<string>('');
  readonly isLoadingMeteo = signal<boolean>(false);

  readonly meteoWarnings = signal<ImgwWarning[]>([]);
  readonly hydroWarnings = signal<ImgwWarning[]>([]);
  readonly isLoadingWarnings = signal<boolean>(false);

  // Klucze zamkniętych powiadomień ostrzeżeń IMGW przez użytkownika
  readonly dismissedWarningKeys = signal<string[]>([]);
  readonly isWarningAlertDismissed = signal<boolean>(false);

  // Wszystkie aktywne ostrzeżenia IMGW
  readonly allWarnings = computed<ImgwWarning[]>(() => {
    return [...this.meteoWarnings(), ...this.hydroWarnings()];
  });

  // Ostrzeżenia meteorologiczne i hydrologiczne ściśle dla wybranego regionu/województwa
  readonly regionWarnings = computed<ImgwWarning[]>(() => {
    const loc = this.selectedLocation();
    const all = this.allWarnings();
    if (!loc || all.length === 0) return [];

    return all.filter((w) => warningInVoivodeship(w, loc.voivodeship));
  });

  // Ostrzeżenia meteorologiczne dla wybranego regionu
  readonly regionMeteoWarnings = computed<ImgwWarning[]>(() => {
    return this.regionWarnings().filter((w) => w.type === 'meteo');
  });

  // Unikalny identyfikator aktualnego zestawu ostrzeżeń dla regionu (do detekcji nowych ostrzeżeń)
  readonly regionWarningsKey = computed<string>(() => {
    const warnings = this.regionWarnings();
    if (warnings.length === 0) return '';
    return warnings
      .map((w) => `${w.type}_${w.numer || ''}_${w.zdarzenie}_${w.stopien}_${w.data_od}`)
      .sort()
      .join('|');
  });

  // Czy powiadomienie (alert banner) w widoku głównym powinno być aktywne i widoczne
  readonly activeRegionWarningAlert = computed<{
    visible: boolean;
    location: WeatherLocation;
    warnings: ImgwWarning[];
    meteoCount: number;
    hydroCount: number;
    highestLevel: number;
    primaryWarning: ImgwWarning;
    summary: string;
  } | null>(() => {
    const loc = this.selectedLocation();
    // Baner tylko przy naprawdę groźnej pogodzie; pełna lista zostaje w zakładce Pogoda
    const warnings = this.regionWarnings().filter((w) =>
      isExtremeWarning({ event: w.zdarzenie, level: parseInt(String(w.stopien || '1'), 10) || 1, text: w.przebieg, comment: w.komentarz, hydro: w.type === 'hydro' }),
    );
    const key = this.regionWarningsKey();

    if (!loc || warnings.length === 0) return null;
    if (this.isWarningAlertDismissed() || this.dismissedWarningKeys().includes(key)) {
      return null;
    }

    const meteoCount = warnings.filter((w) => w.type === 'meteo').length;
    const hydroCount = warnings.filter((w) => w.type === 'hydro').length;

    let highestLevel = 1;
    for (const w of warnings) {
      const lvl = parseInt(String(w.stopien || '1'), 10);
      if (!isNaN(lvl) && lvl > highestLevel) {
        highestLevel = lvl;
      }
    }

    // Wybierz priorytetowe ostrzeżenie (preferowane meteorologiczne o najwyższym stopniu)
    const sorted = [...warnings].sort((a, b) => {
      const lvlA = parseInt(String(a.stopien || '1'), 10) || 1;
      const lvlB = parseInt(String(b.stopien || '1'), 10) || 1;
      return lvlB - lvlA;
    });

    const primary = sorted[0];
    const summary = primary.przebieg || primary.komentarz || `${primary.zdarzenie} (Stopień ${primary.stopien})`;

    return {
      visible: true,
      location: loc,
      warnings,
      meteoCount,
      hydroCount,
      highestLevel,
      primaryWarning: primary,
      summary,
    };
  });

  dismissWarningAlert(): void {
    const key = this.regionWarningsKey();
    if (key) {
      this.dismissedWarningKeys.update((prev) => [...prev, key]);
    }
    this.isWarningAlertDismissed.set(true);
  }

  restoreWarningAlert(): void {
    this.isWarningAlertDismissed.set(false);
  }

  // Czytelne formatowanie okresu ważności ostrzeżenia (eliminuje techniczne daty IMGW 9999-12-31 dla suszy hydrologicznej)
  /** Gdzie obowiązuje ostrzeżenie, np. „mazowieckie: 9 powiatów” albo opis zlewni dla hydrologicznych. */
  areasText(w: ImgwWarning): string {
    return (w.obszary ?? []).map((o) => o.opis || o.wojewodztwo || '').filter(Boolean).join(' · ');
  }

  formatValidity(dataOd?: string, dataDo?: string): string {
    const from = (dataOd || '').trim();
    const to = (dataDo || '').trim();

    const isIndefinite =
      !to ||
      to.startsWith('9999') ||
      to.includes('9999') ||
      to.toLowerCase().includes('odwołania');

    if (isIndefinite) {
      return from ? `od ${from} — do odwołania` : 'do odwołania';
    }

    if (from && to) {
      return `${from} — ${to}`;
    }

    return to ? `do ${to}` : `od ${from}`;
  }

  // GLOBALNY czujnik domowy do porównania — wybiera admin, wszyscy czytają z serwera (loadComparison)
  readonly comparisonSensorIeee = signal<string | null>(null);
  /** Czy bieżące konto może zmieniać globalny czujnik porównawczy (tylko admin). */
  readonly canEditComparison = computed(() => this.auth.isAdmin());

  // Obliczona wybrana lokalizacja
  readonly selectedLocation = computed<WeatherLocation | null>(() => {
    const locId = this.selectedLocationId();
    const list = this.locations();
    let found = list.find((l) => l.id === locId);
    if (!found) {
      found = list.find((l) => l.synopStationId === locId);
    }
    if (!found && list.length > 0) {
      return list[0];
    }
    return found || null;
  });

  // Przefiltrowana lista miejscowości i stacji
  readonly filteredLocations = computed<WeatherLocation[]>(() => {
    let list = this.locations();
    const q = normalizePl(this.searchQuery());
    const voiv = this.selectedVoivodeship();
    const type = this.selectedTypeFilter();

    if (voiv && voiv !== 'all' && voiv !== 'Wszystkie województwa') {
      const qVoiv = normalizePl(voiv);
      list = list.filter((l) => normalizePl(l.voivodeship) === qVoiv);
    }

    if (type && type !== 'all') {
      list = list.filter((l) => l.type === type);
    }

    if (q) {
      list = list.filter((l) =>
        normalizePl(l.name).includes(q) ||
        normalizePl(l.voivodeship).includes(q) ||
        (l.meteoStationCode && l.meteoStationCode.includes(q)) ||
        (l.synopStationName && normalizePl(l.synopStationName).includes(q))
      );
    }

    return list;
  });

  // Obiekty ulubionych lokalizacji
  readonly favoriteLocations = computed<WeatherLocation[]>(() => {
    const favSet = new Set(this.favoriteLocationIds());
    return this.locations().filter((l) => favSet.has(l.id));
  });

  // Kompatybilność wsteczna: wybrana stacja synoptyczna
  readonly selectedStation = computed<ImgwSynopStation | null>(() => {
    const details = this.selectedLocationDetails();
    if (details?.synop) return details.synop;

    const synopId = this.selectedLocation()?.synopStationId || this.selectedStationId();
    return this.synopStations().find((s) => s.id_stacji === synopId) || null;
  });

  // Kompatybilność wsteczna: lista obiektów ulubionych stacji synoptycznych
  readonly favoriteStations = computed<ImgwSynopStation[]>(() => {
    const favs = new Set(this.favoriteStationIds());
    return this.synopStations().filter((s) => favs.has(s.id_stacji));
  });

  // Lista czujników z odczytem temperatury
  readonly temperatureSensors = computed<Device[]>(() => {
    return this.telemetry.devices().filter((d) => {
      return (
        d.last_temperature !== null &&
        d.last_temperature !== undefined &&
        !isNaN(Number(d.last_temperature)) &&
        !d.is_deleted
      );
    });
  });

  // Aktualnie wybrany czujnik domowy
  /** Ręczne „czujnik na zewnątrz / w domu” dla czujników (null = rozpoznanie po nazwie i pomieszczeniu). */
  readonly sensorPlacement = signal<Record<string, 'outdoor' | 'indoor'>>({});

  /** Czy wybrany czujnik wisi na zewnątrz („Czujnik Zew”, „Taras”, „Ogród”…) albo tak go oznaczono. */
  readonly sensorOutdoor = computed(() => {
    const s = this.selectedSensor();
    if (!s) return false;
    const set = this.sensorPlacement()[s.ieee_address];
    if (set) return set === 'outdoor';
    return /(^|[^a-ząćęłńóśźż])(zew|zewn|outdoor|outside|dw[oó]r|ogr[oó]d|taras|balkon|elewacj)/i.test(`${s.friendly_name ?? ''} ${s.room ?? ''}`);
  });

  setSensorOutdoor(outdoor: boolean): void {
    const s = this.selectedSensor();
    if (!s || !this.canEditComparison()) return;
    this.sensorPlacement.update((m) => ({ ...m, [s.ieee_address]: outdoor ? 'outdoor' : 'indoor' }));
    this.persistComparison();
  }

  private parsePlacement(raw: string | null): Record<string, 'outdoor' | 'indoor'> {
    try {
      const o = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      return Object.fromEntries(Object.entries(o).filter(([, v]) => v === 'outdoor' || v === 'indoor')) as Record<string, 'outdoor' | 'indoor'>;
    } catch {
      return {};
    }
  }

  readonly selectedSensor = computed<Device | null>(() => {
    const ieee = this.comparisonSensorIeee();
    if (!ieee) return null;
    return this.telemetry.devices().find((d) => d.ieee_address === ieee) || null;
  });

  // Delta temperatury rzeczywistej (czujnik w domu) vs zewnętrznej (wybrana miejscowość / stacja IMGW)
  readonly deltaInfo = computed<{
    sensorTemp: number | null;
    synopTemp: number | null;
    delta: number | null;
    deltaFormatted: string;
    interpretation: string;
    status: 'warmer' | 'cooler' | 'equal' | 'none';
    sensorHum: number | null;
    synopHum: number | null;
    deltaHum: number | null;
    locationName: string;
  }>(() => {
    const sensor = this.selectedSensor();
    const loc = this.selectedLocation();
    const synop = this.selectedStation();

    const sensorTemp =
      sensor && sensor.last_temperature !== null && sensor.last_temperature !== undefined
        ? Number(sensor.last_temperature)
        : null;

    // Preferuj temperaturę wybranej miejscowości/stacji, a fallback to stacja synoptyczna
    const synopTemp =
      loc && loc.temp !== null && loc.temp !== undefined
        ? Number(loc.temp)
        : (synop && synop.temperatura !== null && synop.temperatura !== undefined
            ? Number(synop.temperatura)
            : null);

    const sensorHum =
      sensor && sensor.last_humidity !== null && sensor.last_humidity !== undefined
        ? Number(sensor.last_humidity)
        : null;

    const synopHum =
      loc && loc.humidity !== null && loc.humidity !== undefined
        ? Number(loc.humidity)
        : (synop && synop.wilgotnosc_wzgledna !== null && synop.wilgotnosc_wzgledna !== undefined
            ? Number(synop.wilgotnosc_wzgledna)
            : null);

    const locName = loc?.name || synop?.stacja || 'Stacja IMGW';

    if (sensorTemp === null || synopTemp === null) {
      return {
        sensorTemp,
        synopTemp,
        delta: null,
        deltaFormatted: '--',
        interpretation: `Wybierz czujnik temperatury, aby obliczyć deltę względem miejscowości ${locName}.`,
        status: 'none',
        sensorHum,
        synopHum,
        deltaHum: null,
        locationName: locName,
      };
    }

    const delta = Math.round((sensorTemp - synopTemp) * 10) / 10;
    const deltaHum =
      sensorHum !== null && synopHum !== null
        ? Math.round((sensorHum - synopHum) * 10) / 10
        : null;

    const deltaFormatted = `${delta > 0 ? '+' : ''}${delta.toFixed(1)}°C`;
    let interpretation = '';
    let status: 'warmer' | 'cooler' | 'equal' = 'equal';

    const sensorName = sensor?.friendly_name || 'Czujnik domowy';

    if (this.sensorOutdoor()) {
      // czujnik za oknem: różnica to mikroklimat posesji albo błąd pomiaru, nie ogrzewanie
      status = Math.abs(delta) < 0.5 ? 'equal' : delta > 0 ? 'warmer' : 'cooler';
      interpretation =
        status === 'equal'
          ? `Czujnik zewnętrzny „${sensorName}” pokazuje praktycznie to samo co ${locName} (różnica ${deltaFormatted}).`
          : `Przy domu („${sensorName}”) jest ${delta > 0 ? 'cieplej' : 'chłodniej'} o ${Math.abs(delta).toFixed(1)}°C niż w ${locName}` +
            (delta > 0
              ? Math.abs(delta) >= 3
                ? ' — duża różnica: sprawdź, czy czujnik nie łapie słońca albo ciepła od ściany.'
                : ' (mikroklimat posesji, osłona od wiatru, ciepło od budynku).'
              : Math.abs(delta) >= 3
                ? ' — duża różnica: sprawdź, czy czujnik nie jest w przeciągu albo cieniu przy gruncie.'
                : ' (cień, wiatr, niżej położony teren).');
    } else if (Math.abs(delta) < 0.5) {
      interpretation = `Temperatura w strefie „${sensorName}” jest niemal identyczna jak na zewnątrz w miejscowości ${locName}. Różnica wynosi zaledwie ${deltaFormatted}.`;
      status = 'equal';
    } else if (delta > 0) {
      interpretation = `W pomieszczeniu „${sensorName}” jest cieplej o ${Math.abs(delta).toFixed(1)}°C niż na zewnątrz w ${locName} (efekt ogrzewania / izolacji budynku).`;
      status = 'warmer';
    } else {
      interpretation = `W strefie „${sensorName}” jest chłodniej o ${Math.abs(delta).toFixed(1)}°C niż na zewnątrz w ${locName} (klimatyzacja / zacienienie / mikroklimat).`;
      status = 'cooler';
    }

    return {
      sensorTemp,
      synopTemp,
      delta,
      deltaFormatted,
      interpretation,
      status,
      sensorHum,
      synopHum,
      deltaHum,
      locationName: locName,
    };
  });

  constructor() {
    if (isPlatformBrowser(this.platformId)) {
      this.loadSavedFavorites();
      this.loadComparison();
      this.loadLocations();
      this.loadSynopStations();
      this.loadWarnings();
      this.loadHydroStations();
      this.loadMeteoStations();

      // Auto-wybór pierwszego czujnika TYLKO gdy admin nie ustawił globalnie (i tylko admin to zapisze)
      setTimeout(() => {
        const sensors = this.temperatureSensors();
        if (sensors.length > 0 && !this.comparisonSensorIeee() && this.canEditComparison()) {
          this.comparisonSensorIeee.set(sensors[0].ieee_address);
          this.persistComparison();
        }
        this.loadSensorHistory();
      }, 1500);

      // Odświeżanie danych co 5 minut (w tym realna historia czujnika)
      setInterval(() => {
        this.loadLocations(false);
        this.loadLocationDetails(this.selectedLocationId());
        this.loadWarnings();
        this.loadSensorHistory();
      }, 5 * 60 * 1000);
    }
  }

  // Pobiera pełny katalog miejscowości i stacji
  loadLocations(silent = false): void {
    if (!silent) this.isLoadingLocations.set(true);
    this.http.get<WeatherLocation[]>('/api/weather/locations').subscribe({
      next: (list) => {
        if (Array.isArray(list) && list.length > 0) {
          this.locations.set(list);
          this.locationsError.set(null);

          // Jeśli wybrana lokalizacja nie istnieje na liście, ustaw pierwszą ulubioną lub pierwszą z listy
          const curId = this.selectedLocationId();
          if (!list.some((l) => l.id === curId)) {
            const firstFav = this.favoriteLocationIds().find((fid) => list.some((l) => l.id === fid));
            this.selectedLocationId.set(firstFav || list[0].id);
          }

          // Załaduj szczegóły i historię dla wybranej lokalizacji
          this.loadLocationDetails(this.selectedLocationId());
        }
        if (!silent) this.isLoadingLocations.set(false);
      },
      error: () => {
        this.locationsError.set('Nie udało się pobrać listy miejscowości IMGW');
        if (!silent) this.isLoadingLocations.set(false);
      },
    });
  }

  // Wybór miejscowości / stacji
  selectLocation(locationId: string): void {
    if (!locationId) return;
    this.selectedLocationId.set(locationId);
    this.saveStored('imgw_selected_location', locationId);
    this.isWarningAlertDismissed.set(false);

    const loc = this.locations().find((l) => l.id === locationId);
    if (loc?.synopStationId) {
      this.selectedStationId.set(loc.synopStationId);
    }

    this.loadLocationDetails(locationId);
  }

  // Pobiera szczegóły i historię dla wybranej lokalizacji
  loadLocationDetails(locationId: string): void {
    if (!locationId) return;
    this.isLoadingDetails.set(true);

    this.http.get<WeatherLocationDetails>(`/api/weather/location/${encodeURIComponent(locationId)}`).subscribe({
      next: (details) => {
        if (details) {
          this.selectedLocationDetails.set(details);
          if (Array.isArray(details.history)) {
            this.stationHistory.set(details.history);
          }
          if (details.synop) {
            this.selectedStationId.set(details.synop.id_stacji);
          }
        }
        this.isLoadingDetails.set(false);
      },
      error: () => {
        // Fallback: pobierz historię ze stacji synoptycznej
        const loc = this.locations().find((l) => l.id === locationId);
        const synId = loc?.synopStationId || locationId;
        this.loadStationHistory(synId);
        this.isLoadingDetails.set(false);
      },
    });
  }

  // Dodawanie/usuwanie miejscowości z ulubionych
  toggleFavoriteLocation(locationId: string): void {
    const cur = [...this.favoriteLocationIds()];
    const idx = cur.indexOf(locationId);
    if (idx !== -1) {
      cur.splice(idx, 1);
    } else {
      cur.push(locationId);
    }
    this.favoriteLocationIds.set(cur);
    this.saveFavorites(cur);
  }

  isFavoriteLocation(locationId: string): boolean {
    return this.favoriteLocationIds().includes(locationId);
  }

  setVoivodeship(voiv: string): void {
    this.selectedVoivodeship.set(voiv);
  }

  setTypeFilter(type: 'all' | 'city' | 'synop' | 'meteo'): void {
    this.selectedTypeFilter.set(type);
  }

  setSearchQuery(q: string): void {
    this.searchQuery.set(q);
  }

  /** Szukanie wsi / adresu w OpenStreetMap (na wyraźne polecenie, nie przy każdym znaku). */
  async searchPlaces(q: string): Promise<GeocodeResult[]> {
    const res = await firstValueFrom(this.http.get<{ results: GeocodeResult[]; error?: string }>(`/api/weather/geocode?q=${encodeURIComponent(q)}`));
    return res.results ?? [];
  }

  /** Zapisuje miejsce na serwerze, dodaje do ulubionych i od razu je wybiera. */
  async addPlace(r: GeocodeResult): Promise<void> {
    const res = await firstValueFrom(
      this.http.post<{ place: { id: string } }>('/api/weather/places', { name: r.name, label: r.label, voivodeship: r.voivodeship, lat: r.lat, lon: r.lon }),
    );
    const list = await firstValueFrom(this.http.get<WeatherLocation[]>('/api/weather/locations'));
    if (Array.isArray(list) && list.length) this.locations.set(list);
    if (!this.isFavoriteLocation(res.place.id)) this.toggleFavoriteLocation(res.place.id);
    this.selectLocation(res.place.id);
  }

  async removePlace(id: string): Promise<void> {
    await firstValueFrom(this.http.delete(`/api/weather/places/${encodeURIComponent(id)}`));
    if (this.isFavoriteLocation(id)) this.toggleFavoriteLocation(id);
    const list = await firstValueFrom(this.http.get<WeatherLocation[]>('/api/weather/locations'));
    if (Array.isArray(list) && list.length) this.locations.set(list);
    const next = this.favoriteLocationIds().find((f) => list.some((l) => l.id === f)) ?? list[0]?.id;
    if (next) this.selectLocation(next);
  }

  // Kompatybilność ze starymi metodami
  loadSynopStations(force = false): void {
    this.isLoadingStations.set(true);
    const url = `/api/weather/synop${force ? '?force=true' : ''}`;
    this.http.get<ImgwSynopStation[]>(url).subscribe({
      next: (stations) => {
        if (Array.isArray(stations) && stations.length > 0) {
          stations.sort((a, b) => a.stacja.localeCompare(b.stacja, 'pl'));
          this.synopStations.set(stations);
          this.stationsError.set(null);
        }
        this.isLoadingStations.set(false);
      },
      error: () => {
        this.stationsError.set('Nie udało się pobrać stacji IMGW');
        this.isLoadingStations.set(false);
      },
    });
  }

  selectStation(stationId: string): void {
    const matchLoc = this.locations().find((l) => l.synopStationId === stationId || l.id === stationId);
    if (matchLoc) {
      this.selectLocation(matchLoc.id);
    } else {
      this.selectedStationId.set(stationId);
      this.loadStationHistory(stationId);
    }
  }

  loadStationHistory(stationId: string): void {
    if (!stationId) return;
    this.isLoadingHistory.set(true);
    this.http.get<{ station: ImgwSynopStation; history: ImgwHourlyPoint[] }>(`/api/weather/history/${stationId}`).subscribe({
      next: (res) => {
        if (res && Array.isArray(res.history)) {
          this.stationHistory.set(res.history);
        }
        this.isLoadingHistory.set(false);
      },
      error: () => {
        this.isLoadingHistory.set(false);
      },
    });
  }

  loadHydroStations(search = ''): void {
    this.isLoadingHydro.set(true);
    const url = `/api/weather/hydro?limit=40${search ? '&search=' + encodeURIComponent(search) : ''}`;
    this.http.get<ImgwHydroStation[]>(url).subscribe({
      next: (data) => {
        if (Array.isArray(data)) {
          this.hydroStations.set(data);
        }
        this.isLoadingHydro.set(false);
      },
      error: () => {
        this.isLoadingHydro.set(false);
      },
    });
  }

  loadMeteoStations(search = ''): void {
    this.isLoadingMeteo.set(true);
    const url = `/api/weather/meteo?limit=40${search ? '&search=' + encodeURIComponent(search) : ''}`;
    this.http.get<ImgwMeteoStation[]>(url).subscribe({
      next: (data) => {
        if (Array.isArray(data)) {
          this.meteoStations.set(data);
        }
        this.isLoadingMeteo.set(false);
      },
      error: () => {
        this.isLoadingMeteo.set(false);
      },
    });
  }

  loadWarnings(): void {
    this.isLoadingWarnings.set(true);
    this.http.get<{ meteo: ImgwWarning[]; hydro: ImgwWarning[]; count: number }>('/api/weather/warnings').subscribe({
      next: (res) => {
        if (res) {
          this.meteoWarnings.set(res.meteo || []);
          this.hydroWarnings.set(res.hydro || []);
        }
        this.isLoadingWarnings.set(false);
      },
      error: () => {
        this.isLoadingWarnings.set(false);
      },
    });
  }

  toggleFavorite(stationId: string): void {
    this.toggleFavoriteLocation(stationId);
  }

  isFavorite(stationId: string): boolean {
    return this.isFavoriteLocation(stationId) || this.favoriteStationIds().includes(stationId);
  }

  setComparisonSensor(ieee: string): void {
    if (!this.canEditComparison()) return;
    this.comparisonSensorIeee.set(ieee);
    this.persistComparison();
    this.loadSensorHistory();
  }

  /** Wczytanie GLOBALNEGO czujnika porównawczego (ustawionego przez admina) — wspólne dla kont. */
  private loadComparison(): void {
    this.http.get<{ sensorIeee: string | null; placement: Record<string, 'outdoor' | 'indoor'> }>('/api/weather/comparison').subscribe({
      next: (c) => {
        if (c && typeof c === 'object') {
          this.sensorPlacement.set(this.parsePlacement(c.placement ? JSON.stringify(c.placement) : null));
          if (c.sensorIeee) this.comparisonSensorIeee.set(c.sensorIeee);
        }
        this.loadSensorHistory();
      },
      error: () => {},
    });
  }

  /** Zapis globalnego czujnika na serwer (tylko admin; serwer i tak odrzuci inne konta). */
  private persistComparison(): void {
    if (!this.canEditComparison()) return;
    this.http.post('/api/weather/comparison', { sensorIeee: this.comparisonSensorIeee(), placement: this.sensorPlacement() }).subscribe({ error: () => {} });
  }

  /** Pobiera realną historię temperatury wybranego czujnika (24 h) — tylko zarejestrowane pomiary. */
  loadSensorHistory(): void {
    const ieee = this.comparisonSensorIeee();
    if (!ieee || !isPlatformBrowser(this.platformId)) {
      this.sensorHistory.set([]);
      return;
    }
    this.http
      .get<{ history: { timestamp: string; temperature: number | null }[] }>(
        `/api/devices/${encodeURIComponent(ieee)}/history?range=24h`,
      )
      .subscribe({
        next: (res) => {
          const pts = Array.isArray(res?.history) ? res.history : [];
          const out = pts
            .filter((p) => p.temperature !== null && p.temperature !== undefined && !isNaN(Number(p.temperature)))
            .map((p) => ({ ts: Date.parse(p.timestamp), temperature: Number(p.temperature) }))
            .filter((p) => !isNaN(p.ts))
            .sort((a, b) => a.ts - b.ts);
          this.sensorHistory.set(out);
        },
        error: () => this.sensorHistory.set([]),
      });
  }

  private loadStored<T extends string | null>(key: string, fallback: T): T {
    if (!isPlatformBrowser(this.platformId)) return fallback;
    try {
      const v = localStorage.getItem(key);
      return v !== null ? (v as T) : fallback;
    } catch {
      return fallback;
    }
  }

  private saveStored(key: string, val: string): void {
    if (!isPlatformBrowser(this.platformId)) return;
    try {
      localStorage.setItem(key, val);
    } catch {
      // ignore
    }
  }

  private loadSavedFavorites(): void {
    if (isPlatformBrowser(this.platformId)) {
      try {
        const stored = localStorage.getItem('imgw_favorites_locations');
        if (stored) {
          const parsed = JSON.parse(stored);
          if (Array.isArray(parsed) && parsed.length > 0) {
            this.favoriteLocationIds.set(parsed);
            return;
          }
        }
      } catch {
        // Fallback
      }
    }

    this.http.get<{ favorites: string[] }>('/api/weather/favorites').subscribe({
      next: (res) => {
        if (res && Array.isArray(res.favorites) && res.favorites.length > 0) {
          this.favoriteLocationIds.set(res.favorites);
        }
      },
    });
  }

  private saveFavorites(favs: string[]): void {
    if (isPlatformBrowser(this.platformId)) {
      try {
        localStorage.setItem('imgw_favorites_locations', JSON.stringify(favs));
      } catch (err) {
        console.debug('Cannot save favorites to localStorage', err);
      }
    }
    this.http.post('/api/weather/favorites', { favorites: favs }).subscribe({
      error: (err) => {
        console.debug('Cannot save favorites to server', err);
      },
    });
  }
}
