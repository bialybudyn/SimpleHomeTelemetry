import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  output,
  signal,
  PLATFORM_ID,
} from '@angular/core';
import { Icon } from '../../utils/icon';
import { DeviceSelect } from '../device-select/device-select';
import { HttpClient } from '@angular/common/http';
import { isPlatformBrowser } from '@angular/common';
import { firstValueFrom } from 'rxjs';
import { Telemetry } from '../../services/telemetry';
import type { Device } from '../../models/telemetry.models';
import { Weather, WeatherLocation, warningInVoivodeship } from '../../services/weather';

export interface WeatherWidgetCloudInfo {
  icon: string;
  label: string;
  description: string;
  colorClass: string;
}

export type PrecipKind = 'rain' | 'sleet' | 'snow';

/** Rodzaj opadu z temperatury powietrza (przybliżenie: ≤0 °C śnieg, do 2 °C deszcz ze śniegiem). */
export function precipKind(temp: number | null | undefined): PrecipKind {
  if (temp === null || temp === undefined || Number.isNaN(temp)) return 'rain';
  if (temp <= 0) return 'snow';
  if (temp <= 2) return 'sleet';
  return 'rain';
}

export interface WeatherRainForecast {
  hasRain: boolean;
  kind?: PrecipKind;
  rainAmount: number; // mm
  chancePercent: number; // 0 - 100
  intensityLabel: string;
  intensityColor: string;
  summary: string;
  nextHoursText: string;
}

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-weather-widget',
  imports: [DeviceSelect, Icon],
  template: `
    <div
      class="p-4 rounded-2xl bg-gradient-to-br from-slate-900/95 via-slate-900/90 to-slate-950/95 border border-slate-800 hover:border-cyan-500/40 shadow-xl transition-all relative overflow-hidden group"
    >
      <!-- Subtelny efekt tła gradientowego -->
      <div
        class="absolute -right-8 -top-8 w-36 h-36 bg-cyan-500/10 rounded-full blur-2xl pointer-events-none group-hover:bg-cyan-500/15 transition-all"
      ></div>

      @if (weather.selectedLocation(); as loc) {
        <!-- Pasek górny: Nazwa miejscowości + Województwo + Przycisk przejścia do IMGW -->
        <div class="flex items-center justify-between gap-3 mb-3 relative z-10">
          <div class="flex items-center gap-2 min-w-0 flex-1">
            <span
              class="w-7 h-7 rounded-lg bg-cyan-950 border border-cyan-800/80 flex items-center justify-center text-cyan-400 shrink-0"
            >
              <mat-icon class="text-sm !w-4 !h-4">location_on</mat-icon>
            </span>
            <div class="min-w-0">
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="text-sm font-bold text-white tracking-tight truncate min-w-[2.5rem]">
                  {{ loc.name }}
                </span>
                <span
                  class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-cyan-300 border border-slate-700/80 truncate min-w-0 hidden sm:inline"
                >
                  {{ loc.voivodeship }}
                </span>
                @if (weather.isFavoriteLocation(loc.id)) {
                  <mat-icon
                    class="!text-[14px] !w-3.5 !h-3.5 !text-amber-400 shrink-0"
                    title="Ulubiona lokalizacja IMGW"
                  >star</mat-icon>
                }
              </div>
              <span class="text-[10px] text-slate-400 block truncate">
                Stacja IMGW: {{ loc.synopStationName || loc.sourceDesc || 'Pomiary oficjalne' }}
              </span>
            </div>
          </div>

          <div class="flex items-center gap-1.5 shrink-0">
            <!-- Szybki wybór innej ulubionej lokalizacji jeśli jest ich więcej -->
            @if (weather.favoriteLocations().length > 1) {
              <div class="relative">
                <select
                  [value]="weather.selectedLocationId()"
                  (change)="onLocationChange($any($event.target).value)"
                  class="bg-slate-950 hover:bg-slate-800 text-slate-300 hover:text-white border border-slate-700/80 rounded-lg text-[11px] font-semibold pl-2 pr-6 py-1 cursor-pointer appearance-none transition-colors max-w-[130px] truncate"
                  title="Przełącz ulubioną miejscowość z zakładki Pogoda"
                >
                  @for (fav of weather.favoriteLocations(); track fav.id) {
                    <option [value]="fav.id">⭐ {{ fav.name }}</option>
                  }
                </select>
                <mat-icon
                  class="absolute right-1 top-1 !text-slate-400 pointer-events-none text-xs !w-3.5 !h-3.5"
                >unfold_more</mat-icon>
              </div>
            }

            <!-- Przycisk przejścia do pełnego panelu Pogoda IMGW -->
            <button
              type="button"
              (click)="navigateToWeatherTab.emit()"
              class="flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold rounded-lg bg-slate-800 hover:bg-cyan-600/30 text-cyan-300 hover:text-cyan-200 border border-slate-700 hover:border-cyan-500/50 transition-all cursor-pointer shadow-sm"
              title="Otwórz pełny panel Pogody IMGW (wykresy, hydro, ostrzeżenia)"
            >
              <mat-icon class="text-xs !w-3.5 !h-3.5">open_in_new</mat-icon>
              <span class="hidden sm:inline">Panel IMGW</span>
            </button>

            <!-- Zwiń/rozwiń siatkę wskaźników -->
            <button
              type="button"
              (click)="toggleCollapsed()"
              [attr.aria-expanded]="!collapsed()"
              class="w-7 h-7 flex items-center justify-center rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white border border-slate-700 transition-all cursor-pointer shrink-0"
              [title]="collapsed() ? 'Rozwiń pogodę IMGW' : 'Zwiń pogodę IMGW'"
            >
              <mat-icon class="text-base !w-4 !h-4 transition-transform" [class.rotate-180]="!collapsed()">expand_more</mat-icon>
            </button>
          </div>
        </div>

        @if (!collapsed()) {
        <!-- Główna siatka wskaźników pogody: Zachmurzenie, Temperatura, Ciśnienie, Przewidywane Opady -->
        <div class="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-2.5 relative z-10">
          
          <!-- 1. ZACHMURZENIE Z INTELIGENTNĄ IKONĄ -->
          <div class="p-2.5 rounded-xl bg-slate-950/70 border border-slate-800/80 flex items-center gap-2.5">
            <div
              class="w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border"
              [class]="cloudInfo().colorClass"
            >
              <mat-icon class="text-xl !w-5 !h-5">{{ cloudInfo().icon }}</mat-icon>
            </div>
            <div class="min-w-0">
              <span class="text-[10px] font-mono uppercase tracking-wider text-slate-400 font-semibold block truncate">
                Zachmurzenie
              </span>
              <span class="text-xs font-bold text-white block leading-tight">
                {{ cloudInfo().label }}
              </span>
              <span class="text-[10px] text-slate-400 block truncate">
                {{ cloudInfo().description }}
              </span>
            </div>
          </div>

          <!-- 2. TEMPERATURA ZEWNĘTRZNA -->
          <div class="p-2.5 rounded-xl bg-slate-950/70 border border-slate-800/80 flex items-center gap-2.5">
            <div
              class="w-10 h-10 rounded-xl bg-amber-950/40 border border-amber-800/60 flex items-center justify-center text-amber-400 shrink-0"
            >
              <mat-icon class="text-xl !w-5 !h-5">thermostat</mat-icon>
            </div>
            <div class="min-w-0">
              <span class="text-[10px] font-mono uppercase tracking-wider text-slate-400 font-semibold block truncate">
                Temperatura
              </span>
              <div class="flex items-baseline gap-1">
                <span class="text-base font-black text-white tracking-tight">
                  {{ loc.temp !== null ? loc.temp : '--' }}
                </span>
                <span class="text-[11px] font-bold text-amber-400">°C</span>
              </div>
              <span class="text-[10px] text-slate-400 block truncate">
                @if (loc.groundTemp !== null && loc.groundTemp !== undefined) {
                  Grunt: {{ loc.groundTemp }}°C
                } @else if (loc.humidity !== null) {
                  Wilg: {{ loc.humidity }}%
                } @else {
                  IMGW-PIB
                }
              </span>
            </div>
          </div>

          <!-- 3. CIŚNIENIE ATMOSFERYCZNE -->
          <div class="p-2.5 rounded-xl bg-slate-950/70 border border-slate-800/80 flex items-center gap-2.5">
            <div
              class="w-10 h-10 rounded-xl bg-indigo-950/40 border border-indigo-800/60 flex items-center justify-center text-indigo-400 shrink-0"
            >
              <mat-icon class="text-xl !w-5 !h-5">speed</mat-icon>
            </div>
            <div class="min-w-0">
              <span class="text-[10px] font-mono uppercase tracking-wider text-slate-400 font-semibold block truncate">
                Ciśnienie
              </span>
              <div class="flex items-baseline gap-1">
                <span class="text-base font-black text-white tracking-tight">
                  {{ loc.pressure !== null ? loc.pressure : '--' }}
                </span>
                <span class="text-[11px] font-bold text-indigo-400">hPa</span>
              </div>
              <span class="text-[10px] text-slate-400 block truncate">
                {{ getPressureTrend(loc.pressure) }}
              </span>
            </div>
          </div>

          <!-- 4. PRZEWIDYWANE OPADY / PROGNOZA OPADÓW -->
          <div
            class="p-2.5 rounded-xl bg-slate-950/70 border border-slate-800/80 flex items-center gap-2.5"
            [class.border-cyan-500/50]="rainForecast().hasRain"
          >
            <div
              class="w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border"
              [class]="rainForecast().intensityColor"
            >
              <mat-icon class="text-xl !w-5 !h-5">
                {{ rainForecast().hasRain ? (rainForecast().kind === 'snow' ? 'ac_unit' : rainForecast().kind === 'sleet' ? 'cloudy_snowing' : 'umbrella') : 'water_drop' }}
              </mat-icon>
            </div>
            <div class="min-w-0">
              <span class="text-[10px] font-mono uppercase tracking-wider text-slate-400 font-semibold block truncate">
                Przewidywane opady
              </span>
              <div class="flex flex-wrap items-baseline gap-x-1.5 leading-tight">
                <span class="text-xs font-black text-white tracking-tight">
                  {{ rainForecast().intensityLabel }}
                </span>
                @if (rainForecast().rainAmount > 0) {
                  <span class="text-[11px] font-bold text-cyan-400 whitespace-nowrap">
                    {{ rainForecast().rainAmount }} mm
                  </span>
                }
              </div>
              <span class="text-[10px] text-slate-400 block truncate" [title]="rainForecast().summary">
                {{ rainForecast().nextHoursText }}
              </span>
            </div>
          </div>

          <!-- 5. ŚREDNIA TEMPERATURA W DOMU (wybrane czujniki) -->
          <button type="button" (click)="toggleSensorPicker()" class="p-2.5 rounded-xl bg-slate-950/70 border border-slate-800/80 hover:border-emerald-600/60 flex items-center gap-2.5 text-left cursor-pointer transition-colors" title="Średnia z wybranych czujników w domu — kliknij, aby wybrać czujniki">
            <div class="w-10 h-10 rounded-xl bg-emerald-950/40 border border-emerald-800/60 flex items-center justify-center text-emerald-400 shrink-0">
              <mat-icon class="text-xl !w-5 !h-5">home</mat-icon>
            </div>
            <div class="min-w-0">
              <span class="text-[10px] font-mono uppercase tracking-wider text-slate-400 font-semibold block truncate">W domu</span>
              <div class="flex items-baseline gap-1">
                <span class="text-base font-black text-white tracking-tight">{{ indoor().avg ?? '--' }}</span>
                <span class="text-[11px] font-bold text-emerald-400">°C</span>
              </div>
              <span class="text-[10px] text-slate-400 block truncate">
                @if (indoor().count) {
                  średnia z {{ indoor().count }} · {{ indoor().min }}–{{ indoor().max }}°
                } @else {
                  wybierz czujniki
                }
              </span>
            </div>
          </button>

          <!-- 6. CZUJNIK NA ZEWNĄTRZ (własny pomiar) -->
          <button type="button" (click)="toggleSensorPicker()" class="p-2.5 rounded-xl bg-slate-950/70 border border-slate-800/80 hover:border-sky-600/60 flex items-center gap-2.5 text-left cursor-pointer transition-colors" [title]="outdoor() ? 'Czujnik: ' + outdoor()!.name + ' — kliknij, aby zmienić' : 'Wybierz czujnik na zewnątrz'">
            <div class="w-10 h-10 rounded-xl bg-sky-950/40 border border-sky-800/60 flex items-center justify-center text-sky-400 shrink-0">
              <mat-icon class="text-xl !w-5 !h-5">deck</mat-icon>
            </div>
            <div class="min-w-0">
              <span class="text-[10px] font-mono uppercase tracking-wider text-slate-400 font-semibold block truncate">Na zewnątrz (czujnik)</span>
              <div class="flex items-baseline gap-1">
                <span class="text-base font-black text-white tracking-tight">{{ outdoor()?.temp ?? '--' }}</span>
                <span class="text-[11px] font-bold text-sky-400">°C</span>
              </div>
              <span class="text-[10px] text-slate-400 block truncate">
                @if (outdoor(); as o) {
                  {{ o.humidity !== null ? 'Wilg: ' + o.humidity + '% · ' : '' }}{{ o.stale ? 'brak odczytu' : o.name }}
                } @else {
                  wybierz czujnik
                }
              </span>
            </div>
          </button>

        </div>

        @if (pickerOpen()) {
          <!-- Wybór czujników do kafelków „W domu” i „Na zewnątrz” -->
          <div class="mt-2.5 p-3 rounded-xl bg-slate-950/90 border border-slate-700 relative z-10 space-y-3 text-xs">
            <div>
              <div class="text-[11px] font-bold text-emerald-300 mb-1.5">Czujniki w domu (średnia)</div>
              <div class="flex flex-wrap gap-1.5">
                @for (c of candidates(); track c.id) {
                  <button type="button" (click)="toggleIndoor(c.id)" class="px-2 py-1 rounded-lg cursor-pointer border"
                    [class.bg-emerald-700]="draftIndoor().includes(c.id)" [class.border-emerald-500]="draftIndoor().includes(c.id)" [class.text-white]="draftIndoor().includes(c.id)"
                    [class.bg-slate-800]="!draftIndoor().includes(c.id)" [class.border-slate-700]="!draftIndoor().includes(c.id)" [class.text-slate-300]="!draftIndoor().includes(c.id)">
                    {{ c.label }} <span class="opacity-70">{{ c.temp }}°</span>
                  </button>
                } @empty {
                  <span class="text-slate-500">Brak czujników z temperaturą.</span>
                }
              </div>
            </div>
            <label class="flex flex-wrap items-center gap-2">
              <span class="text-[11px] font-bold text-sky-300">Czujnik na zewnątrz:</span>
              <app-device-select class="compact" label="Czujnik na zewnątrz" emptyLabel="— brak —" [devices]="outdoorDevices()" [detail]="tempDetail" [value]="draftOutdoor() ?? ''" (valueChange)="draftOutdoor.set($event || null)" />
            </label>
            <div class="flex justify-end gap-2">
              <button type="button" (click)="pickerOpen.set(false)" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer">Anuluj</button>
              <button type="button" (click)="saveSensors()" class="px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-bold cursor-pointer">Zapisz</button>
            </div>
          </div>
        }
        }

        <!-- Pasek powiadomień/alertów dla wybranej lokalizacji, jeśli IMGW wydało ostrzeżenie -->
        @if (locationWarnings().length > 0) {
          <div
            class="mt-2.5 p-2 rounded-xl bg-amber-950/40 border border-amber-600/60 text-amber-200 text-xs flex items-center justify-between gap-2 animate-in fade-in"
          >
            <div class="flex items-center gap-2 min-w-0 flex-1">
              <mat-icon class="text-amber-400 text-sm !w-4 !h-4 animate-pulse shrink-0">warning</mat-icon>
              <span class="text-[11px] font-medium truncate">
                <strong>Ostrzeżenie IMGW:</strong> {{ locationWarnings()[0].zdarzenie }} (Stopień {{ locationWarnings()[0].stopien }})
              </span>
            </div>
            <button
              type="button"
              (click)="navigateToWeatherTab.emit()"
              class="text-[10px] font-bold text-amber-300 hover:text-white underline cursor-pointer shrink-0"
            >
              Szczegóły
            </button>
          </div>
        }
      } @else {
        <!-- Stan ładowania danych pogodowych -->
        <div class="flex items-center justify-between py-2 text-xs text-slate-400">
          <div class="flex items-center gap-2">
            <mat-icon class="animate-spin text-cyan-400 text-base !w-4 !h-4">refresh</mat-icon>
            <span>Pobieranie aktualnych odczytów ze stacji IMGW-PIB...</span>
          </div>
          <button
            type="button"
            (click)="navigateToWeatherTab.emit()"
            class="text-cyan-400 hover:underline text-xs font-semibold cursor-pointer"
          >
            Wybierz miejscowość
          </button>
        </div>
      }
    </div>
  `,
})
export class WeatherWidget {
  readonly weather = inject(Weather);
  private readonly telemetry = inject(Telemetry);
  private readonly http = inject(HttpClient);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));

  /** Zwinięcie widżetu pogody IMGW (sama siatka wskaźników; nagłówek i ostrzeżenia zostają). Zapamiętane w przeglądarce. */
  readonly collapsed = signal(this.browser && localStorage.getItem('imgw_widget_collapsed') === '1');
  toggleCollapsed(): void {
    const next = !this.collapsed();
    this.collapsed.set(next);
    if (this.browser) localStorage.setItem('imgw_widget_collapsed', next ? '1' : '0');
  }

  /** Wybór czujników (zapisany na serwerze, wspólny dla wszystkich przeglądarek). */
  readonly sensorSel = signal<{ indoor: string[]; outdoor: string | null }>({ indoor: [], outdoor: null });
  readonly pickerOpen = signal(false);
  readonly draftIndoor = signal<string[]>([]);
  readonly draftOutdoor = signal<string | null>(null);

  private static tempOf(d: Device): number | null {
    const v = d.last_temperature ?? d.local_temperature ?? null;
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  }
  /** Odczyt starszy niż 3 h nie wchodzi do średniej (czujnik bez baterii, poza zasięgiem). */
  private static fresh(d: Device): boolean {
    return !d.last_seen || Date.now() - new Date(d.last_seen).getTime() < 3 * 3600_000;
  }
  private static r1(v: number): string {
    return (Math.round(v * 10) / 10).toLocaleString('pl-PL', { maximumFractionDigits: 1 });
  }

  readonly outdoorDevices = computed(() => this.telemetry.devices().filter((d) => !d.is_deleted && WeatherWidget.tempOf(d) !== null));
  readonly tempDetail = (d: Device): string => `${WeatherWidget.r1(WeatherWidget.tempOf(d) ?? 0)}°`;
  readonly candidates = computed(() =>
    this.telemetry
      .devices()
      .filter((d) => !d.is_deleted && WeatherWidget.tempOf(d) !== null)
      .map((d) => ({ id: d.ieee_address, label: d.room && !d.friendly_name.includes(d.room) ? `${d.friendly_name} · ${d.room}` : d.friendly_name, temp: WeatherWidget.r1(WeatherWidget.tempOf(d)!) }))
      .sort((a, b) => a.label.localeCompare(b.label, 'pl')),
  );

  readonly indoor = computed(() => {
    const ids = new Set(this.sensorSel().indoor);
    const temps = this.telemetry
      .devices()
      .filter((d) => ids.has(d.ieee_address) && WeatherWidget.fresh(d))
      .map((d) => WeatherWidget.tempOf(d))
      .filter((v): v is number => v !== null);
    if (!temps.length) return { avg: null, count: 0, min: '', max: '' };
    const avg = temps.reduce((a, b) => a + b, 0) / temps.length;
    return { avg: WeatherWidget.r1(avg), count: temps.length, min: WeatherWidget.r1(Math.min(...temps)), max: WeatherWidget.r1(Math.max(...temps)) };
  });

  readonly outdoor = computed(() => {
    const id = this.sensorSel().outdoor;
    const d = id ? this.telemetry.devices().find((x) => x.ieee_address === id) : undefined;
    if (!d) return null;
    const t = WeatherWidget.tempOf(d);
    const stale = !WeatherWidget.fresh(d);
    return { name: d.friendly_name, temp: t !== null && !stale ? WeatherWidget.r1(t) : null, humidity: !stale && typeof d.last_humidity === 'number' ? Math.round(d.last_humidity) : null, stale };
  });

  constructor() {
    if (isPlatformBrowser(inject(PLATFORM_ID))) {
      firstValueFrom(this.http.get<{ indoor: string[]; outdoor: string | null }>('/api/home-temperature'))
        .then((r) => this.sensorSel.set({ indoor: r.indoor ?? [], outdoor: r.outdoor ?? null }))
        .catch(() => undefined);
    }
  }

  toggleSensorPicker(): void {
    if (!this.pickerOpen()) {
      this.draftIndoor.set([...this.sensorSel().indoor]);
      this.draftOutdoor.set(this.sensorSel().outdoor);
    }
    this.pickerOpen.update((v) => !v);
  }

  toggleIndoor(id: string): void {
    this.draftIndoor.update((l) => (l.includes(id) ? l.filter((x) => x !== id) : [...l, id]));
  }

  async saveSensors(): Promise<void> {
    const body = { indoor: this.draftIndoor(), outdoor: this.draftOutdoor() };
    try {
      const r = await firstValueFrom(this.http.put<{ indoor: string[]; outdoor: string | null }>('/api/home-temperature', body));
      this.sensorSel.set({ indoor: r.indoor, outdoor: r.outdoor });
      this.pickerOpen.set(false);
    } catch {
      /* zostaje otwarte — można spróbować ponownie */
    }
  }

  // Zdarzenie przejścia do zakładki Pogoda IMGW
  readonly navigateToWeatherTab = output<void>();

  // Zmiana wybranej lokalizacji z dropdownu w widgecie
  onLocationChange(locationId: string): void {
    if (locationId) {
      this.weather.selectLocation(locationId);
    }
  }

  // Aktywne ostrzeżenia IMGW dla wybranego województwa
  readonly locationWarnings = computed(() => {
    const loc = this.weather.selectedLocation();
    if (!loc) return [];
    return this.weather.meteoWarnings().filter((w) => warningInVoivodeship(w, loc.voivodeship));
  });

  // Obliczenie ikony oraz opisu aktualnego zachmurzenia na bazie wilgotności, opadów i ciśnienia
  readonly cloudInfo = computed<WeatherWidgetCloudInfo>(() => {
    const loc = this.weather.selectedLocation();
    if (!loc) {
      return {
        icon: 'cloud',
        label: 'Umiarkowane',
        description: 'Brak odczytu',
        colorClass: 'bg-slate-800 border-slate-700 text-slate-400',
      };
    }

    const rain = Number(loc.rain || 0);
    const hum = loc.humidity !== null && loc.humidity !== undefined ? Number(loc.humidity) : 65;
    const press = loc.pressure !== null && loc.pressure !== undefined ? Number(loc.pressure) : 1013;

    // 1. Jeśli stacja notuje opad (suma za kilka godzin — nie oznacza burzy)
    if (rain > 0) {
      const kind = precipKind(loc.temp !== null && loc.temp !== undefined ? Number(loc.temp) : null);
      return {
        icon: kind === 'snow' ? 'ac_unit' : kind === 'sleet' ? 'cloudy_snowing' : 'umbrella',
        label: kind === 'snow' ? 'Całkowite (Śnieg)' : kind === 'sleet' ? 'Całkowite (Śnieg z deszczem)' : 'Całkowite (Deszcz)',
        description: `Opady ${rain} mm`,
        colorClass: kind === 'rain' ? 'bg-blue-950/60 border-blue-700/60 text-blue-300' : 'bg-sky-950/60 border-sky-700/60 text-sky-200',
      };
    }

    // 2. Jeśli jest wysoka wilgotność lub niskie ciśnienie
    if (hum >= 85) {
      return {
        icon: 'cloud',
        label: 'Całkowite (8/8)',
        description: 'Gruba pokrywa chmur',
        colorClass: 'bg-slate-800 border-slate-600 text-slate-200',
      };
    }

    if (hum >= 70) {
      return {
        icon: 'cloud_queue',
        label: 'Duże (6/8)',
        description: 'Chmury warstwowe',
        colorClass: 'bg-cyan-950/50 border-cyan-800/60 text-cyan-300',
      };
    }

    if (hum >= 50 || press < 1010) {
      return {
        icon: 'filter_drama',
        label: 'Umiarkowane (4/8)',
        description: 'Przejaśnienia',
        colorClass: 'bg-amber-950/40 border-amber-700/60 text-amber-300',
      };
    }

    // 3. Niska wilgotność i wysokie ciśnienie -> bezchmurnie / słonecznie
    return {
      icon: 'wb_sunny',
      label: 'Bezchmurnie (0-1/8)',
      description: 'Czyste niebo',
      colorClass: 'bg-amber-500/10 border-amber-500/40 text-amber-400',
    };
  });

  // Opad z odczytu stacji IMGW + rodzaj opadu z temperatury.
  // Uwaga: suma_opadu w IMGW to wartość narastająca za kilka godzin, powtarzana w kolejnych odczytach —
  // nie wolno jej sumować po historii (4 odczyty po 1,6 mm dawały fałszywe „6,4 mm, ulewa”).
  readonly rainForecast = computed<WeatherRainForecast>(() => {
    const loc = this.weather.selectedLocation();
    const history = this.weather.stationHistory();

    const currentRain = loc && loc.rain !== null && loc.rain !== undefined ? Number(loc.rain) : 0;
    const hum = loc && loc.humidity !== null && loc.humidity !== undefined ? Number(loc.humidity) : 60;
    const press = loc && loc.pressure !== null && loc.pressure !== undefined ? Number(loc.pressure) : 1013;
    const lastPoint = Array.isArray(history) && history.length > 0 ? history[history.length - 1] : null;
    const temp =
      loc && loc.temp !== null && loc.temp !== undefined
        ? Number(loc.temp)
        : lastPoint?.temperatura !== null && lastPoint?.temperatura !== undefined
          ? Number(lastPoint.temperatura)
          : null;

    const effectiveRain = Math.round(Math.max(currentRain, lastPoint?.opad ? Number(lastPoint.opad) : 0) * 10) / 10;
    const kind = precipKind(temp);

    if (effectiveRain > 0) {
      const level = effectiveRain > 10 ? 2 : effectiveRain > 3 ? 1 : 0;
      const strength = ['Słaby', 'Umiarkowany', 'Silny'][level];
      const color =
        kind === 'snow'
          ? ['bg-sky-950/60 border-sky-700/60 text-sky-200', 'bg-sky-900/60 border-sky-500/70 text-sky-100', 'bg-indigo-950/60 border-indigo-500/70 text-indigo-200'][level]
          : ['bg-blue-950/60 border-blue-700/60 text-blue-300', 'bg-cyan-950/60 border-cyan-700/70 text-cyan-300', 'bg-rose-950/60 border-rose-700/70 text-rose-300'][level];
      const noun = kind === 'snow' ? 'opad śniegu' : kind === 'sleet' ? 'deszcz ze śniegiem' : 'deszcz';
      return {
        hasRain: true,
        kind,
        rainAmount: effectiveRain,
        chancePercent: [70, 85, 95][level],
        intensityLabel: `${kind === 'sleet' ? (level === 0 ? 'Słaby' : strength) : strength} ${noun}`,
        intensityColor: color,
        summary: `Suma opadu z ostatnich godzin wg stacji IMGW${temp !== null ? `, temperatura ${temp.toFixed(1)} °C` : ''}`,
        nextHoursText:
          kind === 'snow' ? 'Śnieg (temperatura poniżej zera)' : kind === 'sleet' ? 'Śnieg z deszczem (około zera)' : 'Suma z ostatnich godzin',
      };
    }

    // Prognoza prawdopodobieństwa deszczu przy zerowym bieżącym opadzie
    if (hum >= 85 && press < 1008) {
      return {
        hasRain: false,
        rainAmount: 0,
        chancePercent: 60,
        intensityLabel: precipKind(temp) === 'snow' ? 'Możliwy opad śniegu' : 'Możliwy przelotny opad',
        intensityColor: 'bg-slate-900 border-amber-600/50 text-amber-300',
        summary: 'Spadek ciśnienia i wysoka wilgotność (ryzyko deszczu)',
        nextHoursText: 'Szansa opadu ~60%',
      };
    }

    if (hum >= 75) {
      return {
        hasRain: false,
        rainAmount: 0,
        chancePercent: 30,
        intensityLabel: 'Niskie ryzyko opadu',
        intensityColor: 'bg-slate-900 border-slate-700 text-slate-300',
        summary: 'Zachmurzenie bez opadów na stacji',
        nextHoursText: 'Szansa opadu ~30%',
      };
    }

    return {
      hasRain: false,
      rainAmount: 0,
      chancePercent: 5,
      intensityLabel: 'Brak opadów',
      intensityColor: 'bg-emerald-950/40 border-emerald-800/60 text-emerald-400',
      summary: 'Stabilna, sucha aura według wskazań IMGW',
      nextHoursText: 'Sucho (0.0 mm)',
    };
  });

  // Trend ciśnienia
  getPressureTrend(pressure: number | null): string {
    if (pressure === null || pressure === undefined) return 'Normalne';
    const val = Number(pressure);
    if (val > 1020) return 'Wysokie (Wyż)';
    if (val < 1005) return 'Niskie (Niż)';
    return 'Zredukowane';
  }
}
