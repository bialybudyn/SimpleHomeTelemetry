import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  HostListener,
  OnDestroy,
  PLATFORM_ID,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { Icon } from '../../utils/icon';
import { firstValueFrom } from 'rxjs';
import { Chart, registerables } from 'chart.js';
import type * as Leaflet from 'leaflet';
import { Weather } from '../../services/weather';
import { CollapsibleSection } from '../collapsible-section/collapsible-section';

interface GeoPoint {
  lat: number;
  lon: number;
  source: string;
}

interface ForecastStep {
  time: string;
  temp: number | null;
  dewPoint: number | null;
  humidity: number | null;
  wind: number | null;
  windDir: number | null;
  gust: number | null;
  pressure: number | null;
  cloud: number | null;
  precip: number | null;
  snow: number | null;
}

interface ForecastResponse {
  location: string;
  coords: GeoPoint | null;
  forecast: { run: string; model: string; steps: ForecastStep[]; approxKm: number | null } | null;
  status: { run: string | null; generatedAt: string | null; busy: boolean; progress: string | null; error: string | null };
}

interface RadarResponse {
  frames: { stamp: string; time: string }[];
  coords: GeoPoint | null;
  rain: {
    time: string;
    covered: boolean;
    dbz: number | null;
    rate: number | null;
    maxDbz10km: number | null;
    nearestKm: number | null;
    nearestBearing: number | null;
    nearestKm30minAgo: number | null;
    trend: 'approaching' | 'receding' | 'steady' | null;
  } | null;
}

interface MonthNormal {
  month: number;
  temp: number | null;
  tempMax: number | null;
  tempMin: number | null;
  precip: number | null;
  sunshine: number | null;
  snowDays: number | null;
  recordMax: { value: number; year: number } | null;
  recordMin: { value: number; year: number } | null;
  recordPrecip: { value: number; year: number } | null;
  years: number;
}

interface ClimateResponse {
  location: string;
  station: {
    code: string;
    name: string;
    firstYear: number;
    lastYear: number;
    months: MonthNormal[];
    recent: { year: number; month: number; temp: number | null; precip: number | null }[];
  } | null;
  distanceKm?: number | null;
  status: { generatedAt: string | null; stations: number; busy: boolean; error: string | null };
}

interface MapResponse {
  home: { name: string; coords: GeoPoint | null } | null;
  hydro: { id: string; name: string; river: string; lat: number; lon: number; level: number | null; warning: number | null; alarm: number | null; flow: number | null; time: string | null }[];
  meteo: { code: string; name: string; lat: number; lon: number; temp: number | null; wind: number | null; rain10: number | null }[];
}

// --- Interaktywne warstwy mapy (Open-Meteo + GIOŚ/OpenAQ) ---
interface GridMeta {
  nx: number;
  ny: number;
  lonMin: number;
  latMin: number;
  lonStep: number;
  latStep: number;
}
interface TempGridResponse {
  points: { lat: number; lon: number; temp: number }[];
  updated: string;
  grid: GridMeta;
}
interface AqGridResponse {
  points: { lat: number; lon: number; aqi: number | null }[];
  updated: string;
  grid: GridMeta;
}
interface WindGridResponse {
  data: unknown;
  updated: string;
}
interface GiosStation {
  id: number;
  name: string;
  city: string;
  lat: number;
  lon: number;
  index: string | null;
  pm25: number | null;
  pm10: number | null;
  time: string | null;
}
interface GiosResponse {
  stations: GiosStation[];
  updated: string;
}
interface PointWeather {
  lat: number;
  lon: number;
  temp: number | null;
  humidity: number | null;
  windSpeed: number | null;
  windDir: number | null;
  aqi: number | null;
  pm25: number | null;
  pm10: number | null;
}
type OverlayKind = 'temp' | 'wind' | 'isobars' | 'air' | 'gios' | 'storm' | 'clouds' | 'hydro' | 'meteo';

/** Temperatura, wiatr i ciśnienie dla całego świata (model GFS, siatka 2°; zapasowo Europa z Open-Meteo). */
interface EuropeGridResponse {
  grid: GridMeta;
  temp: (number | null)[];
  pressure: (number | null)[];
  wind: unknown;
  updated: string;
}
/** Do tego przybliżenia mapa pokazuje temperaturę i wiatr z siatki świata, bliżej — dokładniejszą siatkę Polski. */
const EUROPE_MAX_ZOOM = 6;
const BASE_KEY = 'weather.mapBase';
const LOCK_KEY = 'weather.mapLocked';
type BaseMap = 'dark' | 'light';

/** Publiczny WMS EUMETSAT (satelity MTG/MSG): wyładowania, komórki burzowe i chmury nad całą Europą. */
const EUMETSAT_WMS = 'https://view.eumetsat.int/geoserver/wms';
const LAYERS_KEY = 'weather.mapLayers';

// Minimalny kontrakt d3-contour (importowany dynamicznie w przeglądarce).
interface ContourGenerator {
  size(s: [number, number]): ContourGenerator;
  thresholds(t: number[]): ContourGenerator;
  smooth(b: boolean): ContourGenerator;
  (values: number[]): Array<{ value: number; coordinates: number[][][][] }>;
}
type D3Contours = () => ContourGenerator;

// Kolory indeksu jakości powietrza GIOŚ wg nazwy poziomu.
const GIOS_INDEX_COLORS: Record<string, string> = {
  'bardzo dobry': '#108b00',
  dobry: '#58b800',
  umiarkowany: '#f7e400',
  dostateczny: '#ff7e00',
  zły: '#e53210',
  'bardzo zły': '#990000',
};
function giosIndexColor(index: string | null): string {
  if (!index) return '#94a3b8';
  return GIOS_INDEX_COLORS[index.toLowerCase()] ?? '#64748b';
}

// Ciągłe palety do gładkich pasm konturowych.
const TEMP_STOPS: [number, string][] = [
  [-15, '#3b82f6'],
  [-4, '#06b6d4'],
  [7, '#22c55e'],
  [18, '#eab308'],
  [29, '#f97316'],
  [40, '#ef4444'],
];
const AQI_STOPS: [number, string][] = [
  [0, '#50f0e6'],
  [20, '#50ccaa'],
  [40, '#f0e641'],
  [60, '#ff5050'],
  [80, '#960032'],
  [100, '#7d2181'],
];
function lerpColor(a: string, b: string, f: number): string {
  const ca = [parseInt(a.slice(1, 3), 16), parseInt(a.slice(3, 5), 16), parseInt(a.slice(5, 7), 16)];
  const cb = [parseInt(b.slice(1, 3), 16), parseInt(b.slice(3, 5), 16), parseInt(b.slice(5, 7), 16)];
  const r = Math.round(ca[0] + (cb[0] - ca[0]) * f);
  const g = Math.round(ca[1] + (cb[1] - ca[1]) * f);
  const bl = Math.round(ca[2] + (cb[2] - ca[2]) * f);
  return `rgb(${r},${g},${bl})`;
}
function interpStops(v: number, stops: [number, string][]): string {
  if (v <= stops[0][0]) return stops[0][1];
  if (v >= stops[stops.length - 1][0]) return stops[stops.length - 1][1];
  for (let i = 0; i < stops.length - 1; i++) {
    const [v0, c0] = stops[i];
    const [v1, c1] = stops[i + 1];
    if (v >= v0 && v <= v1) return lerpColor(c0, c1, (v - v0) / (v1 - v0));
  }
  return stops[stops.length - 1][1];
}
function tempToIntensity(t: number): number {
  return Math.max(0.05, Math.min(1, (t - -15) / (40 - -15)));
}
function aqiLevelLabel(aqi: number): string {
  if (aqi <= 20) return 'bardzo dobra';
  if (aqi <= 40) return 'dobra';
  if (aqi <= 60) return 'umiarkowana';
  if (aqi <= 80) return 'dostateczna';
  if (aqi <= 100) return 'zła';
  return 'bardzo zła';
}

const MONTHS = ['styczeń', 'luty', 'marzec', 'kwiecień', 'maj', 'czerwiec', 'lipiec', 'sierpień', 'wrzesień', 'październik', 'listopad', 'grudzień'];
const MONTHS_LOC = ['styczniu', 'lutym', 'marcu', 'kwietniu', 'maju', 'czerwcu', 'lipcu', 'sierpniu', 'wrześniu', 'październiku', 'listopadzie', 'grudniu'];
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const COMPASS_FROM = ['północy', 'północnego wschodu', 'wschodu', 'południowego wschodu', 'południa', 'południowego zachodu', 'zachodu', 'północnego zachodu'];
const RADAR_REFRESH_MS = 5 * 60_000;
/** Mapa IMGW ma 1178×900 px, z czego lewe 900×900 to siatka radaru (1 km/px, odwzorowanie azymutalne). */
const RADAR_IMG_W = 1178;
const RADAR_IMG_H = 900;

function radarPixel(lat: number, lon: number): { x: number; y: number } {
  const rad = Math.PI / 180;
  const la0 = 52.3469 * rad;
  const lo0 = 19.0926 * rad;
  const la = lat * rad;
  const lo = lon * rad;
  const cosc = Math.sin(la0) * Math.sin(la) + Math.cos(la0) * Math.cos(la) * Math.cos(lo - lo0);
  const c = Math.acos(Math.max(-1, Math.min(1, cosc)));
  const k = c === 0 ? 1 : c / Math.sin(c);
  const R = 6370997;
  const x = R * k * Math.cos(la) * Math.sin(lo - lo0);
  const y = R * k * (Math.cos(la0) * Math.sin(la) - Math.sin(la0) * Math.cos(la) * Math.cos(lo - lo0));
  return { x: 450 + x / 1000, y: 450 - y / 1000 };
}

/** Prognoza, radar, normy klimatyczne i mapa stacji dla miejscowości wybranej w zakładce pogody. */
import type { StormMapData } from '../../models/storm.models';
import { Hint } from '../../utils/hint';
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-weather-extras',
  imports: [Hint, Icon, CollapsibleSection],
  template: `
    <!-- display: contents — sekcje są elementami flex-kolumny zakładki, więc mapa może stanąć na górze (order) -->
    <div class="contents">
      <!-- 8. PROGNOZA COSMO -->
      <app-collapsible-section sectionId="weather.forecast" title="Prognoza IMGW (model COSMO 2,8 km)" icon="insights" iconClass="text-violet-400"
        [subtitle]="forecastSubtitle()" (toggled)="$event && redrawForecast()">
        @if (forecast(); as f) {
          @if (f.forecast && f.forecast.steps.length) {
            <div class="space-y-4">
              <div class="relative h-56 w-full rounded-xl bg-slate-950/60 p-3 border border-slate-800/80">
                <canvas #forecastChart class="w-full h-full"></canvas>
              </div>
              <div class="flex gap-2 overflow-x-auto pb-2">
                @for (s of f.forecast.steps; track s.time) {
                  <div class="shrink-0 w-24 p-2.5 rounded-xl bg-slate-950/70 border border-slate-800 text-center space-y-1">
                    <div class="text-[10px] font-mono text-slate-400">{{ dayLabel(s.time) }}</div>
                    <div class="text-xs font-bold text-white">{{ hourLabel(s.time) }}</div>
                    <mat-icon class="!w-6 !h-6 text-2xl" [class]="stepIcon(s).cls">{{ stepIcon(s).icon }}</mat-icon>
                    <div class="text-base font-black text-white">{{ s.temp ?? '--' }}°</div>
                    <div class="text-[10px] text-slate-400 flex items-center justify-center gap-0.5" [title]="'Wiatr z ' + compassFrom(s.windDir)">
                      @if (s.windDir !== null) {
                        <mat-icon class="!w-3 !h-3 text-xs text-slate-300" [style.transform]="'rotate(' + (s.windDir + 180) + 'deg)'">navigation</mat-icon>
                      }
                      {{ kmh(s.wind) }}
                      @if (s.gust !== null && s.gust > (s.wind ?? 0) + 3) {
                        <span class="text-amber-300">/{{ kmh(s.gust) }}</span>
                      }
                      <span>km/h</span>
                    </div>
                    <div class="text-[10px] font-mono" [class.text-sky-300]="(s.precip ?? 0) >= 0.1" [class.text-slate-600]="(s.precip ?? 0) < 0.1">
                      {{ (s.precip ?? 0) >= 0.1 ? s.precip + ' mm' : 'bez opadu' }}
                    </div>
                  </div>
                }
              </div>
              <p appHint class="text-[11px] text-slate-500">
                Przebieg modelu {{ runLabel(f.forecast.run) }} UTC · punkt: {{ f.coords?.source }}
                @if (f.forecast.approxKm !== null) {
                  <span class="text-amber-300">(na razie z punktu oddalonego o {{ f.forecast.approxKm }} km — dokładna prognoza dla tego miejsca pobiera się w tle)</span>
                }
                · kroki co 3 h, opad to suma z 3 h, wiatr średni / porywy.
                IMGW publikuje przebiegi z opóźnieniem, więc prognoza sięga ok. 1–1,5 doby do przodu.
              </p>
            </div>
          } @else if (f.status.busy) {
            <div class="text-sm text-slate-400 flex items-center gap-2"><mat-icon class="animate-spin">autorenew</mat-icon>{{ f.status.progress || 'Pobieranie prognozy z IMGW…' }}</div>
          } @else if (!f.coords) {
            <div class="text-sm text-slate-400">Nie znam współrzędnych tej miejscowości — wybierz miejscowość ze stacją meteo IMGW.</div>
          } @else {
            <div class="text-sm text-slate-400">
              {{ f.status.error || 'Prognoza jeszcze się nie pobrała — serwer sprawdza nowe przebiegi modelu co godzinę.' }}
            </div>
          }
        } @else {
          <div class="text-sm text-slate-500">Wybierz miejscowość.</div>
        }
      </app-collapsible-section>

      <!-- 9. RADAR OPADÓW -->
      <app-collapsible-section sectionId="weather.radar" title="Radar opadów IMGW (POLRAD)" icon="radar" iconClass="text-emerald-400"
        [subtitle]="radarSubtitle()" (toggled)="radarOpen.set($event)">
        <button section-actions type="button" (click)="toggleRadarPlay()" [disabled]="frames().length < 2"
          class="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-white border border-slate-700 cursor-pointer disabled:opacity-40">
          <mat-icon class="text-sm !w-4 !h-4">{{ radarPlaying() ? 'pause' : 'play_arrow' }}</mat-icon>
          <span class="hidden sm:inline">{{ radarPlaying() ? 'Pauza' : 'Animacja 1 h' }}</span>
        </button>
        @if (radar(); as r) {
          @if (radarStaleSince(); as since) {
            <div class="mb-3 px-3 py-2 rounded-xl bg-amber-950/60 border border-amber-700 text-amber-200 text-xs flex items-center gap-2">
              <mat-icon class="text-sm !w-4 !h-4">schedule</mat-icon>
              IMGW nie publikuje nowych obrazów radarowych od {{ since }} — pokazuję ostatnie dostępne.
            </div>
          }
          <div class="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <div class="lg:col-span-2 space-y-2">
              @if (frameUrl(); as url) {
                <div class="relative w-full rounded-xl overflow-hidden border border-slate-800 bg-slate-950" [style.aspect-ratio]="'1178 / 900'">
                  <img [src]="url" alt="Mapa radarowa IMGW" class="absolute inset-0 w-full h-full" />
                  @if (homeMarker(); as m) {
                    <div class="absolute w-3.5 h-3.5 -ml-[7px] -mt-[7px] rounded-full bg-fuchsia-500 border-2 border-white shadow-lg animate-pulse"
                      [style.left.%]="m.left" [style.top.%]="m.top" [title]="r.coords?.source ?? ''"></div>
                  }
                </div>
                <div class="flex items-center gap-3">
                  <input type="range" min="0" [max]="frames().length - 1" [value]="frameIndex()" (input)="setFrame(+$any($event.target).value)"
                    class="flex-1 accent-emerald-500" aria-label="Klatka radaru" />
                  <span class="text-xs font-mono text-slate-300 w-28 text-right">{{ frameTime() }}</span>
                </div>
              } @else {
                <div class="text-sm text-slate-400">Brak klatek radaru.</div>
              }
            </div>
            <div class="space-y-3 text-sm">
              @if (r.rain; as rain) {
                @if (!rain.covered) {
                  <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800 text-slate-400">Miejscowość jest poza zasięgiem radarów IMGW.</div>
                } @else {
                  <div class="p-3 rounded-xl border"
                    [class.bg-sky-950/60]="rain.rate !== null" [class.border-sky-700]="rain.rate !== null"
                    [class.bg-slate-950/70]="rain.rate === null" [class.border-slate-800]="rain.rate === null">
                    <div class="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">{{ radarStaleSince() ? 'O ' + radarStaleSince() : 'Teraz' }} nad {{ weather.selectedLocation()?.name }}</div>
                    <div class="text-lg font-black text-white mt-0.5">
                      {{ rain.rate !== null ? rainLabel(rain.rate) : 'Brak opadu' }}
                    </div>
                    @if (rain.rate !== null) {
                      <div class="text-xs text-sky-300 font-mono">ok. {{ rain.rate }} mm/h · {{ rain.dbz }} dBZ</div>
                    }
                  </div>
                  <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800 space-y-1">
                    <div class="text-[11px] uppercase tracking-wider text-slate-400 font-semibold">Najbliższy opad</div>
                    @if (rain.nearestKm !== null) {
                      <div class="text-white font-bold">{{ rain.nearestKm === 0 ? 'nad miejscowością' : rain.nearestKm + ' km na ' + compass(rain.nearestBearing) }}</div>
                      @if (rain.trend) {
                        <div class="text-xs"
                          [class.text-amber-300]="rain.trend === 'approaching'" [class.text-emerald-300]="rain.trend === 'receding'" [class.text-slate-400]="rain.trend === 'steady'">
                          {{ trendLabel(rain.trend) }} (30 min temu: {{ rain.nearestKm30minAgo }} km)
                        </div>
                      }
                    } @else {
                      <div class="text-emerald-300 font-bold">brak opadu w promieniu 150 km</div>
                    }
                  </div>
                  <p appHint class="text-[11px] text-slate-500">
                    Natężenie oszacowane z odbiciowości radarowej (wzór Marshalla–Palmera) — przy śniegu i mżawce bywa niedokładne.
                    Kompozyt aktualizowany co 5 min.
                  </p>
                }
              } @else {
                <div class="text-slate-400 text-sm">Nie znam współrzędnych tej miejscowości.</div>
              }
            </div>
          </div>
        } @else {
          <div class="text-sm text-slate-500">Ładowanie radaru…</div>
        }
      </app-collapsible-section>

      <!-- 10. NORMY KLIMATYCZNE -->
      <app-collapsible-section sectionId="weather.climate" title="Normy klimatyczne i rekordy" icon="history" iconClass="text-orange-400"
        [subtitle]="climateSubtitle()">
        @if (climate(); as c) {
          @if (c.station; as st) {
            <div class="space-y-4">
              @if (anomaly(); as a) {
                <div class="p-3 rounded-xl border text-sm"
                  [class.bg-rose-950/50]="a.kind === 'warm'" [class.border-rose-700]="a.kind === 'warm'"
                  [class.bg-sky-950/50]="a.kind === 'cold'" [class.border-sky-700]="a.kind === 'cold'"
                  [class.bg-slate-950/70]="a.kind === 'normal'" [class.border-slate-800]="a.kind === 'normal'">
                  <span class="text-white font-bold">{{ a.text }}</span>
                  <span class="text-slate-400 text-xs block mt-0.5">{{ a.detail }}</span>
                </div>
              }
              <div class="overflow-x-auto">
                <table class="w-full text-xs">
                  <thead>
                    <tr class="text-slate-400 text-[10px] uppercase tracking-wider">
                      <th class="text-left py-1.5 pr-2">Miesiąc</th>
                      <th class="text-right px-2">Śr. temp.</th>
                      <th class="text-right px-2">Śr. max / min</th>
                      <th class="text-right px-2">Opad</th>
                      <th class="text-right px-2 hidden sm:table-cell">Słońce</th>
                      <th class="text-right px-2 hidden sm:table-cell">Dni ze śniegiem</th>
                      <th class="text-right px-2">Rekord max</th>
                      <th class="text-right pl-2">Rekord min</th>
                    </tr>
                  </thead>
                  <tbody>
                    @for (m of st.months; track m.month) {
                      <tr class="border-t border-slate-800" [class.bg-orange-950/30]="m.month === currentMonth">
                        <td class="py-1.5 pr-2 font-semibold" [class.text-orange-300]="m.month === currentMonth" [class.text-slate-200]="m.month !== currentMonth">{{ monthName(m.month) }}</td>
                        <td class="text-right px-2 font-mono text-white">{{ fmt(m.temp) }}°</td>
                        <td class="text-right px-2 font-mono text-slate-300">{{ fmt(m.tempMax) }}° / {{ fmt(m.tempMin) }}°</td>
                        <td class="text-right px-2 font-mono text-sky-300">{{ fmt(m.precip, 0) }} mm</td>
                        <td class="text-right px-2 font-mono text-amber-300 hidden sm:table-cell">{{ fmt(m.sunshine, 0) }} h</td>
                        <td class="text-right px-2 font-mono text-slate-300 hidden sm:table-cell">{{ fmt(m.snowDays, 0) }}</td>
                        <td class="text-right px-2 font-mono text-rose-300">{{ m.recordMax ? fmt(m.recordMax.value) + '° (' + m.recordMax.year + ')' : '--' }}</td>
                        <td class="text-right pl-2 font-mono text-sky-300">{{ m.recordMin ? fmt(m.recordMin.value) + '° (' + m.recordMin.year + ')' : '--' }}</td>
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
              <p appHint class="text-[11px] text-slate-500">
                Stacja {{ st.name }}{{ c.distanceKm ? ' (' + c.distanceKm + ' km od miejsca)' : '' }} · norma = średnia z lat 1991–2020 (standard WMO) · rekordy z lat {{ st.firstYear }}–{{ st.lastYear }} · archiwum IMGW-PIB.
              </p>
            </div>
          } @else if (c.status.busy || !c.status.generatedAt) {
            <div class="text-sm text-slate-400 flex items-center gap-2"><mat-icon class="animate-spin">autorenew</mat-icon>Pobieranie archiwum IMGW (pierwszy raz trwa chwilę)…</div>
          } @else {
            <div class="text-sm text-slate-400">{{ c.status.error || 'Brak stacji synoptycznej z wieloletnią serią pomiarów dla tej miejscowości.' }}</div>
          }
        } @else {
          <div class="text-sm text-slate-500">Wybierz miejscowość.</div>
        }
      </app-collapsible-section>

      <!-- 11. MAPA POGODOWA — centrum sytuacyjne, wyświetlana na górze zakładki (order) -->
      <app-collapsible-section sectionId="weather.map" title="Centrum pogodowe — mapa sytuacyjna" icon="satellite_alt" iconClass="text-teal-400" style="order:-1"
        subtitle="Burze i wyładowania w Europie, fronty, izobary, temperatura, wiatr, jakość powietrza i stacje" (toggled)="onMapToggled($event)">
        <div class="space-y-2" [class]="fullscreen() ? 'fixed inset-0 z-[2000] bg-slate-950 p-3 flex flex-col gap-2 space-y-0' : ''">
          <!-- Pasek narzędzi: grupy warstw + podkład, widok, pełny ekran -->
          <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
            <!-- Na małych ekranach warstwy w jednym przewijanym w bok rzędzie -->
            <div class="w-full md:w-auto md:flex-1 flex flex-nowrap md:flex-wrap items-center gap-x-4 gap-y-2 overflow-x-auto md:overflow-visible pb-1 md:pb-0 [scrollbar-width:thin]">
            @for (grp of layerGroups; track grp.name) {
              <div class="flex flex-nowrap md:flex-wrap items-center gap-1.5 shrink-0">
                <span class="hidden sm:inline text-[10px] font-bold uppercase tracking-wider text-slate-500">{{ grp.name }}</span>
                @for (layer of grp.layers; track layer.kind) {
                  <button type="button" (click)="toggleLayer(layer.kind)" [attr.aria-pressed]="isLayerOn(layer.kind)"
                    class="flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11px] font-semibold transition-all cursor-pointer"
                    [class]="isLayerOn(layer.kind) ? layer.onClass : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'">
                    <mat-icon class="text-sm !w-4 !h-4">{{ layer.icon }}</mat-icon><span class="whitespace-nowrap">{{ layer.label }}</span>
                  </button>
                }
              </div>
            }
            </div>
            <div class="ml-auto flex items-center gap-1.5">
              <div class="flex rounded-lg border border-slate-700 overflow-hidden text-[11px] font-semibold">
                <button type="button" (click)="setBaseMap('dark')" class="px-2.5 py-1 cursor-pointer" [class]="baseMap() === 'dark' ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-white'">Ciemna</button>
                <button type="button" (click)="setBaseMap('light')" class="px-2.5 py-1 cursor-pointer" [class]="baseMap() === 'light' ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-white'">Jasna</button>
              </div>
              <button type="button" (click)="setMapLocked(!mapLocked())" [title]="mapLocked() ? 'Odblokuj przesuwanie mapy' : 'Zablokuj mapę — palcem przewijasz stronę'"
                class="p-1.5 rounded-lg border cursor-pointer flex" [class]="mapLocked() ? 'border-amber-500/60 text-amber-300 bg-amber-950/40' : 'border-slate-700 text-slate-300 hover:text-white hover:bg-slate-800'">
                <mat-icon class="text-base !w-4 !h-4">{{ mapLocked() ? 'lock' : 'lock_open' }}</mat-icon>
              </button>
              <button type="button" (click)="showWorld()" title="Cały świat — temperatura, ciśnienie i wiatr" class="p-1.5 rounded-lg border border-slate-700 text-slate-300 hover:text-white hover:bg-slate-800 cursor-pointer flex"><mat-icon class="text-base !w-4 !h-4">language</mat-icon></button>
              <button type="button" (click)="showEurope()" title="Cała Europa — co nadciąga nad Polskę" class="p-1.5 rounded-lg border border-slate-700 text-slate-300 hover:text-white hover:bg-slate-800 cursor-pointer flex"><mat-icon class="text-base !w-4 !h-4">public</mat-icon></button>
              <button type="button" (click)="showHome()" title="Okolica domu" class="p-1.5 rounded-lg border border-slate-700 text-slate-300 hover:text-white hover:bg-slate-800 cursor-pointer flex"><mat-icon class="text-base !w-4 !h-4">home</mat-icon></button>
              <button type="button" (click)="toggleFullscreen()" [title]="fullscreen() ? 'Zamknij pełny ekran (Esc)' : 'Pełny ekran'" class="p-1.5 rounded-lg border border-slate-700 text-slate-300 hover:text-white hover:bg-slate-800 cursor-pointer flex"><mat-icon class="text-base !w-4 !h-4">{{ fullscreen() ? 'fullscreen_exit' : 'fullscreen' }}</mat-icon></button>
            </div>
          </div>
          <div class="relative isolate z-0" [class.flex-1]="fullscreen()">
            <div #mapEl class="w-full rounded-xl overflow-hidden border border-slate-800 bg-slate-950 z-0" [class]="fullscreen() ? 'h-full' : 'h-[60vh] min-h-[15rem] max-h-[40rem]'"></div>
            @if (mapLocked() && !fullscreen()) {
              <button type="button" (click)="setMapLocked(false)"
                class="absolute bottom-3 left-1/2 -translate-x-1/2 z-[500] px-3 py-1.5 rounded-full bg-slate-950/85 border border-slate-600 text-[11px] text-slate-100 font-semibold flex items-center gap-1.5 cursor-pointer whitespace-nowrap">
                <mat-icon class="text-sm !w-4 !h-4 text-amber-300">lock</mat-icon>Mapa zablokowana — przewijasz stronę. Dotknij, aby przesuwać mapę
              </button>
            }
            <div class="absolute top-2 right-2 z-[500] pointer-events-none px-2.5 py-1 rounded-lg bg-slate-950/80 border border-slate-700 text-[11px] text-slate-200 font-semibold flex items-center gap-1.5">
              <mat-icon class="text-sm !w-4 !h-4 text-teal-400">{{ europeView() ? 'public' : 'location_on' }}</mat-icon>
              {{ europeView() ? 'Widok: Europa / świat' : 'Widok: Polska' }}@if (layersUpdated(); as upd) {<span class="text-slate-400 font-normal">· dane {{ upd }}</span>}
            </div>
          </div>
          <div appHint class="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-400">
            <span class="flex items-center gap-1"><mat-icon class="text-xs !w-3.5 !h-3.5 text-teal-400">touch_app</mat-icon>kliknij mapę: dane punktu</span>
            @if (showIsobars()) {
              <span class="flex items-center gap-1"><span class="w-4 border-t-2 border-indigo-200"></span>izobary co 4 hPa,
                <b class="text-blue-400">W</b> wyż, <b class="text-red-400">N</b> niż — gęste izobary = silny wiatr, ostre zagięcia = fronty</span>
            }
            @if ((showTemp() || showWind()) && europeView()) {
              <span>temperatura, wiatr i ciśnienie: model GFS dla całego świata, siatka 2° (przybliż, aby zobaczyć dokładną siatkę Polski)</span>
            }
            @if (showHydro()) {
              <span class="flex items-center gap-1"><span class="w-2.5 h-2.5 rounded-full bg-sky-500"></span>rzeka: stan normalny</span>
              <span class="flex items-center gap-1"><span class="w-2.5 h-2.5 rounded-full bg-amber-500"></span>ostrzegawczy</span>
              <span class="flex items-center gap-1"><span class="w-2.5 h-2.5 rounded-full bg-rose-600"></span>alarmowy</span>
            }
            @if (showMeteo()) {
              <span class="flex items-center gap-1"><span class="px-1 rounded bg-slate-800 text-white font-mono">5°</span>stacja meteo</span>
            }
            <span class="flex items-center gap-1"><span class="w-2.5 h-2.5 rounded-full bg-fuchsia-500 border border-white"></span>wybrana miejscowość</span>
          </div>
          @if (stormInfo(); as si) {
            <div appHint class="text-[11px] text-slate-400 flex flex-wrap items-center gap-2">
              <mat-icon class="text-xs !w-3.5 !h-3.5 text-yellow-300">bolt</mat-icon>{{ si }}
              <span class="text-slate-500">— nad Polską: wyładowania PERUN i żółte kontury komórek burzowych; nad Europą: bieżące wyładowania z satelity MTG (EUMETSAT) — kolorowe plamy to błyski z ostatnich 30 s, czerwone jądra to najwięcej błysków, obraz co 5 min; czerwone kontury: rozwijające się komórki burzowe; przerywany okrąg: promień alarmu burzowego</span>
            </div>
          }
          @if (showClouds()) {
            <div appHint class="text-[11px] text-slate-400 flex flex-wrap items-center gap-2">
              <mat-icon class="text-xs !w-3.5 !h-3.5 text-slate-200">cloud</mat-icon>Chmury z satelity MTG (podczerwień, co 10 min) — długie pasma chmur to fronty atmosferyczne, białe kłęby to chmury burzowe.
            </div>
          }
        </div>
      </app-collapsible-section>
    </div>
  `,
})
export class WeatherExtras implements OnDestroy {
  readonly weather = inject(Weather);
  private readonly http = inject(HttpClient);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));

  readonly forecast = signal<ForecastResponse | null>(null);
  readonly radar = signal<RadarResponse | null>(null);
  readonly climate = signal<ClimateResponse | null>(null);
  private readonly mapData = signal<MapResponse | null>(null);

  readonly frameIndex = signal(0);
  readonly radarPlaying = signal(false);
  readonly radarOpen = signal(true);
  readonly currentMonth = new Date().getMonth() + 1;

  private readonly forecastCanvas = viewChild<ElementRef<HTMLCanvasElement>>('forecastChart');
  private readonly mapEl = viewChild<ElementRef<HTMLDivElement>>('mapEl');
  private forecastChart: Chart | null = null;
  private map: Leaflet.Map | null = null;
  private mapLayers: Leaflet.LayerGroup[] = [];
  private leaflet: typeof Leaflet | null = null;
  private radarTimer: ReturnType<typeof setInterval> | null = null;
  private playTimer: ReturnType<typeof setInterval> | null = null;
  private forecastPoll: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;

  // --- Interaktywne warstwy pogodowe (Open-Meteo + GIOŚ) ---
  readonly showTemp = signal(true);
  readonly showWind = signal(false);
  readonly showAir = signal(false);
  readonly showGios = signal(false);
  readonly showStorm = signal(true);
  readonly showClouds = signal(false);
  readonly showHydro = signal(true);
  readonly showMeteo = signal(false);
  readonly showIsobars = signal(true);
  readonly baseMap = signal<BaseMap>('dark');
  readonly fullscreen = signal(false);
  /**
   * Zablokowana mapa nie łapie przeciągania ani kółka myszy — palcem przewija się strona.
   * Domyślnie na ekranach dotykowych i małych (telefon, panel HMI); przyciski +/− działają zawsze.
   */
  readonly mapLocked = signal(false);
  private readonly mapZoom = signal(9);
  /** Widok kontynentu/świata: warstwy z siatki globalnej zamiast Polski. */
  readonly europeView = computed(() => this.mapZoom() <= EUROPE_MAX_ZOOM);
  private readonly europe = signal<EuropeGridResponse | null>(null);
  /** Siatka globalna w kształcie siatki temperatur Polski (do tych samych konturów). */
  private readonly europeTemp = computed<TempGridResponse | null>(() => {
    const eu = this.europe();
    if (!eu) return null;
    const { grid } = eu;
    const points = eu.temp.map((t, i) => ({
      lat: grid.latMin + Math.floor(i / grid.nx) * grid.latStep,
      lon: grid.lonMin + (i % grid.nx) * grid.lonStep,
      temp: t as number,
    }));
    return { points, updated: eu.updated, grid };
  });
  private europeLoading = false;
  private baseLayer: Leaflet.TileLayer | null = null;
  private meteoLayer: Leaflet.LayerGroup | null = null;
  private isobarLayer: Leaflet.LayerGroup | null = null;
  /** Zmienia się co 5 min — wymusza świeże kafelki EUMETSAT (serwer podaje zawsze najnowszy obraz). */
  private readonly satStamp = signal(Date.now());
  private cloudLayer: Leaflet.Layer | null = null;
  private hydroLayer: Leaflet.LayerGroup | null = null;
  private readonly stormMap = signal<StormMapData | null>(null);
  private stormLayer: Leaflet.LayerGroup | null = null;
  private stormTimer: ReturnType<typeof setInterval> | null = null;
  private readonly tempGrid = signal<TempGridResponse | null>(null);
  private readonly aqGrid = signal<AqGridResponse | null>(null);
  private readonly windData = signal<WindGridResponse | null>(null);
  private readonly gios = signal<GiosResponse | null>(null);
  private readonly mapReady = signal(false);

  private d3contours: D3Contours | null = null;
  private tempLayer: Leaflet.Layer | null = null;
  private windLayer: Leaflet.Layer | null = null;
  private aqLayer: Leaflet.Layer | null = null;
  private giosLayer: Leaflet.Layer | null = null;

  readonly layerButtons: { kind: OverlayKind; label: string; icon: string; onClass: string }[] = [
    { kind: 'temp', label: 'Temperatura', icon: 'thermostat', onClass: 'bg-amber-950/60 border-amber-600 text-amber-300' },
    { kind: 'wind', label: 'Wiatr', icon: 'air', onClass: 'bg-sky-950/60 border-sky-600 text-sky-300' },
    { kind: 'isobars', label: 'Izobary', icon: 'blur_circular', onClass: 'bg-indigo-950/60 border-indigo-400 text-indigo-200' },
    { kind: 'air', label: 'Jakość powietrza', icon: 'masks', onClass: 'bg-fuchsia-950/60 border-fuchsia-600 text-fuchsia-300' },
    { kind: 'gios', label: 'Stacje GIOŚ', icon: 'sensors', onClass: 'bg-emerald-950/60 border-emerald-600 text-emerald-300' },
    { kind: 'storm', label: 'Burze i wyładowania', icon: 'bolt', onClass: 'bg-yellow-950/60 border-yellow-500 text-yellow-300' },
    { kind: 'clouds', label: 'Chmury i fronty', icon: 'cloud', onClass: 'bg-slate-700/60 border-slate-300 text-slate-100' },
    { kind: 'hydro', label: 'Stacje wodowskazowe', icon: 'water', onClass: 'bg-sky-950/60 border-sky-500 text-sky-300' },
    { kind: 'meteo', label: 'Stacje meteo', icon: 'device_thermostat', onClass: 'bg-slate-700/60 border-slate-300 text-slate-100' },
  ];

  /** Przyciski warstw pogrupowane w pasku narzędzi mapy. */
  readonly layerGroups = [
    { name: 'Zagrożenia', kinds: ['storm', 'clouds'] },
    { name: 'Atmosfera', kinds: ['isobars', 'temp', 'wind', 'air'] },
    { name: 'Stacje', kinds: ['meteo', 'hydro', 'gios'] },
  ].map((g) => ({ name: g.name, layers: g.kinds.map((k) => this.layerButtons.find((b) => b.kind === k)!) }));

  /** Opis warstwy burz pod mapą. */
  readonly stormInfo = computed(() => {
    const d = this.stormMap();
    if (!d || !this.showStorm()) return null;
    const hm = (t: string) => new Date(t).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
    const cells = (d.rdt?.geojson as { features?: unknown[] } | undefined)?.features?.length ?? 0;
    const parts = [d.tiles.length ? `wyładowania PERUN ${hm(d.tiles.at(-1)!.time)}–${hm(d.tiles[0].time)}` : 'brak danych o wyładowaniach'];
    parts.push(d.rdt ? `komórki burzowe (satelita, ${hm(d.rdt.time)}): ${cells}` : 'brak danych o komórkach burzowych');
    return parts.join(' · ');
  });

  readonly layersUpdated = computed(() => {
    const times = [this.tempGrid()?.updated, this.aqGrid()?.updated, this.windData()?.updated, this.gios()?.updated].filter(Boolean) as string[];
    if (!times.length) return null;
    const latest = times.map((t) => new Date(t).getTime()).sort((a, b) => b - a)[0];
    return new Date(latest).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
  });

  readonly frames = computed(() => this.radar()?.frames ?? []);
  readonly frameUrl = computed(() => {
    const f = this.frames()[this.frameIndex()];
    return f ? `/api/weather/radar/image/${f.stamp}` : null;
  });
  readonly frameTime = computed(() => {
    const f = this.frames()[this.frameIndex()];
    return f ? new Date(f.time).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' }) : '';
  });
  readonly homeMarker = computed(() => {
    const c = this.radar()?.coords;
    if (!c) return null;
    const p = radarPixel(c.lat, c.lon);
    if (p.x < 0 || p.y < 0 || p.x > 900 || p.y > 900) return null;
    return { left: (p.x / RADAR_IMG_W) * 100, top: (p.y / RADAR_IMG_H) * 100 };
  });

  readonly forecastSubtitle = computed(() => {
    const f = this.forecast();
    if (!f) return 'Temperatura, opad, wiatr i zachmurzenie co 3 h';
    if (f.status.busy && f.status.progress) return f.status.progress;
    const first = f.forecast?.steps[0];
    return first ? `${f.location}: teraz ${first.temp ?? '--'}°, ${this.precipSummary(f.forecast!.steps)}` : f.location;
  });

  /** Godzina ostatniej klatki, gdy jest starsza niż 30 min (IMGW przestał publikować). */
  readonly radarStaleSince = computed(() => {
    const last = this.frames().at(-1);
    if (!last) return null;
    const t = new Date(last.time);
    if (Date.now() - t.getTime() < 30 * 60_000) return null;
    const sameDay = t.toDateString() === new Date().toDateString();
    return t.toLocaleString('pl-PL', sameDay ? { hour: '2-digit', minute: '2-digit' } : { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  });

  readonly radarSubtitle = computed(() => {
    const rain = this.radar()?.rain;
    if (!rain) return 'Opad w okolicy domu, animacja z ostatniej godziny';
    if (this.radarStaleSince()) return `Brak nowych danych z IMGW od ${this.radarStaleSince()}`;
    if (!rain.covered) return 'Poza zasięgiem radarów';
    if (rain.rate !== null) return `Teraz pada: ok. ${rain.rate} mm/h`;
    if (rain.nearestKm !== null) return `Najbliższy opad ${rain.nearestKm} km na ${this.compass(rain.nearestBearing)}${rain.trend === 'approaching' ? ' — zbliża się' : ''}`;
    return 'Brak opadu w promieniu 150 km';
  });

  readonly climateSubtitle = computed(() => {
    const a = this.anomaly();
    return a ? a.text : 'Średnie 1991–2020 i rekordy ze stacji synoptycznej';
  });

  /** Bieżąca temperatura na tle normy miesiąca. */
  readonly anomaly = computed<{ kind: 'warm' | 'cold' | 'normal'; text: string; detail: string } | null>(() => {
    const st = this.climate()?.station;
    const loc = this.weather.selectedLocation();
    if (!st || !loc || loc.temp === null || loc.temp === undefined) return null;
    const m = st.months[this.currentMonth - 1];
    if (m.tempMax === null || m.tempMin === null || m.temp === null) return null;
    const t = loc.temp;
    const kind = t > m.tempMax ? 'warm' : t < m.tempMin ? 'cold' : 'normal';
    const where = MONTHS_LOC[this.currentMonth - 1];
    const text =
      kind === 'warm'
        ? `Teraz ${t}°C — cieplej niż zwykle w ${where}`
        : kind === 'cold'
          ? `Teraz ${t}°C — zimniej niż zwykle w ${where}`
          : `Teraz ${t}°C — typowo jak na ${MONTHS[this.currentMonth - 1]}`;
    return {
      kind,
      text,
      detail: `Normalnie w ${where} średnio od ${m.tempMin}° (noc) do ${m.tempMax}° (dzień), średnia ${m.temp}°. Rekord: ${m.recordMax?.value ?? '--'}° w ${m.recordMax?.year ?? '--'}, ${m.recordMin?.value ?? '--'}° w ${m.recordMin?.year ?? '--'}.`,
    };
  });

  constructor() {
    if (!this.browser) return;
    Chart.register(...registerables);
    this.restoreLayers();

    effect(() => {
      const id = this.weather.selectedLocationId();
      untracked(() => {
        if (!id) return;
        void this.loadForecast(id);
        void this.loadRadar(id);
        void this.loadClimate(id);
        void this.loadMap(id);
      });
    });

    effect(() => {
      const f = this.forecast();
      untracked(() => {
        if (f?.forecast) queueMicrotask(() => this.redrawForecast());
      });
    });

    effect(() => {
      const data = this.mapData();
      untracked(() => {
        if (data) void this.renderMap(data);
      });
    });

    // Re-render warstw przy zmianie danych lub przełącznika (po gotowości mapy).
    effect(() => {
      const ready = this.mapReady();
      const grid = this.europeView() ? this.europeTemp() ?? this.tempGrid() : this.tempGrid();
      const on = this.showTemp();
      untracked(() => { if (ready) this.syncTemp(grid, on); });
    });
    effect(() => {
      const ready = this.mapReady();
      const eu = this.europe();
      const data = this.europeView() && eu ? { data: eu.wind, updated: eu.updated } : this.windData();
      const on = this.showWind();
      untracked(() => { if (ready) this.syncWind(data, on); });
    });
    effect(() => {
      const ready = this.mapReady();
      const eu = this.europe();
      const on = this.showIsobars();
      untracked(() => { if (ready) this.syncIsobars(eu, on); });
    });
    effect(() => {
      const ready = this.mapReady();
      const grid = this.aqGrid();
      const on = this.showAir();
      untracked(() => { if (ready) this.syncAir(grid, on); });
    });
    effect(() => {
      const ready = this.mapReady();
      const data = this.gios();
      const on = this.showGios();
      untracked(() => { if (ready) this.syncGios(data, on); });
    });
    effect(() => {
      const ready = this.mapReady();
      const data = this.stormMap();
      const on = this.showStorm();
      this.satStamp();
      untracked(() => { if (ready) this.syncStorm(data, on); });
    });
    effect(() => {
      const ready = this.mapReady();
      const on = this.showClouds();
      const ts = this.satStamp();
      untracked(() => { if (ready) this.syncClouds(on, ts); });
    });
    this.stormTimer = setInterval(() => {
      if (!this.map || document.hidden) return;
      if (this.showStorm()) void this.loadStorm();
      if (this.showStorm() || this.showClouds()) this.satStamp.set(Date.now());
    }, 5 * 60_000);

    this.radarTimer = setInterval(() => {
      const id = this.weather.selectedLocationId();
      if (id && this.radarOpen() && !document.hidden) void this.loadRadar(id);
    }, RADAR_REFRESH_MS);
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    if (this.radarTimer) clearInterval(this.radarTimer);
    if (this.stormTimer) clearInterval(this.stormTimer);
    if (this.playTimer) clearInterval(this.playTimer);
    if (this.forecastPoll) clearTimeout(this.forecastPoll);
    this.forecastChart?.destroy();
    this.map?.remove();
  }

  // --- pobieranie ---

  private async loadForecast(id: string): Promise<void> {
    try {
      const res = await firstValueFrom(this.http.get<ForecastResponse>(`/api/weather/forecast/${encodeURIComponent(id)}`));
      if (this.weather.selectedLocationId() !== id) return;
      this.forecast.set(res);
      // Serwer pobiera właśnie prognozę: sprawdzamy ponownie za chwilę
      if (this.forecastPoll) clearTimeout(this.forecastPoll);
      if (res.status.busy && !this.destroyed) this.forecastPoll = setTimeout(() => void this.loadForecast(id), 15_000);
    } catch {
      this.forecast.set(null);
    }
  }

  private async loadRadar(id: string): Promise<void> {
    try {
      const res = await firstValueFrom(this.http.get<RadarResponse>(`/api/weather/radar?location=${encodeURIComponent(id)}`));
      if (this.weather.selectedLocationId() !== id) return;
      const wasLast = this.frameIndex() >= this.frames().length - 1;
      this.radar.set(res);
      if (wasLast || this.frameIndex() >= res.frames.length) this.frameIndex.set(Math.max(0, res.frames.length - 1));
      this.preloadFrames(res.frames.map((f) => f.stamp));
    } catch {
      this.radar.set(null);
    }
  }

  private async loadClimate(id: string): Promise<void> {
    try {
      const res = await firstValueFrom(this.http.get<ClimateResponse>(`/api/weather/climate/${encodeURIComponent(id)}`));
      if (this.weather.selectedLocationId() !== id) return;
      this.climate.set(res);
    } catch {
      this.climate.set(null);
    }
  }

  private async loadMap(id: string): Promise<void> {
    try {
      const res = await firstValueFrom(this.http.get<MapResponse>(`/api/weather/map?location=${encodeURIComponent(id)}`));
      if (this.weather.selectedLocationId() !== id) return;
      this.mapData.set(res);
    } catch {
      // mapa zostaje z poprzednimi danymi
    }
  }

  private preloadFrames(stamps: string[]): void {
    for (const s of stamps) {
      const img = new Image();
      img.src = `/api/weather/radar/image/${s}`;
    }
  }

  // --- radar ---

  setFrame(i: number): void {
    this.frameIndex.set(i);
    this.stopPlay();
  }

  toggleRadarPlay(): void {
    if (this.radarPlaying()) {
      this.stopPlay();
      return;
    }
    this.radarPlaying.set(true);
    this.frameIndex.set(0);
    this.playTimer = setInterval(() => {
      const n = this.frames().length;
      if (n === 0) return;
      this.frameIndex.set((this.frameIndex() + 1) % n);
    }, 600);
  }

  private stopPlay(): void {
    if (this.playTimer) clearInterval(this.playTimer);
    this.playTimer = null;
    this.radarPlaying.set(false);
  }

  // --- prognoza ---

  redrawForecast(): void {
    const canvas = this.forecastCanvas()?.nativeElement;
    const steps = this.forecast()?.forecast?.steps;
    if (!canvas || !steps?.length) return;
    this.forecastChart?.destroy();
    const labels = steps.map((s) => `${this.dayLabel(s.time)} ${this.hourLabel(s.time)}`);
    this.forecastChart = new Chart(canvas, {
      data: {
        labels,
        datasets: [
          {
            type: 'line',
            label: 'Temperatura [°C]',
            data: steps.map((s) => s.temp),
            borderColor: '#f59e0b',
            backgroundColor: 'rgba(245,158,11,0.15)',
            tension: 0.35,
            pointRadius: 2,
            yAxisID: 'y',
          },
          {
            type: 'line',
            label: 'Punkt rosy [°C]',
            data: steps.map((s) => s.dewPoint),
            borderColor: '#64748b',
            borderDash: [4, 4],
            pointRadius: 0,
            tension: 0.35,
            yAxisID: 'y',
          },
          {
            type: 'bar',
            label: 'Opad [mm/3 h]',
            data: steps.map((s) => s.precip ?? 0),
            backgroundColor: steps.map((s) => ((s.snow ?? 0) > (s.precip ?? 0) / 2 ? 'rgba(226,232,240,0.8)' : 'rgba(56,189,248,0.7)')),
            yAxisID: 'y2',
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: 'index', intersect: false },
        plugins: { legend: { labels: { color: '#cbd5e1', boxWidth: 12, font: { size: 11 } } } },
        scales: {
          x: { ticks: { color: '#94a3b8', maxRotation: 0, autoSkip: true, font: { size: 10 } }, grid: { color: 'rgba(51,65,85,0.4)' } },
          y: { position: 'left', ticks: { color: '#f59e0b' }, grid: { color: 'rgba(51,65,85,0.4)' } },
          y2: { position: 'right', beginAtZero: true, suggestedMax: 3, ticks: { color: '#38bdf8' }, grid: { display: false } },
        },
      },
    });
  }

  // --- mapa ---

  onMapToggled(open: boolean): void {
    if (open) setTimeout(() => this.map?.invalidateSize(), 50);
  }

  private async renderMap(data: MapResponse): Promise<void> {
    const el = this.mapEl()?.nativeElement;
    if (!el) return;
    if (!this.leaflet) {
      const mod = await import('leaflet');
      this.leaflet = ((mod as unknown as { default?: typeof Leaflet }).default ?? mod) as typeof Leaflet;
      // Wtyczki dokładają L.heatLayer / L.velocityLayer do tej samej instancji Leaflet.
      await import('leaflet.heat');
      await import('leaflet-velocity');
      // d3-contour jest częścią pakietu d3 (już w zależnościach).
      this.d3contours = (await import('d3')).contours as unknown as D3Contours;
    }
    const L = this.leaflet;
    const home = data.home?.coords;
    if (!this.map) {
      this.map = L.map(el, { zoomControl: true, attributionControl: true }).setView(home ? [home.lat, home.lon] : [52.1, 19.4], home ? 9 : 6);
      this.applyBaseMap();
      this.applyMapLock();
      this.map.on('zoomend', () => {
        this.mapZoom.set(this.map!.getZoom());
        this.ensureEurope();
      });
      this.mapZoom.set(this.map.getZoom());
      // Izobary nad konturami temperatury, pod danymi burzowymi.
      this.map.createPane('isobarPane');
      const ip = this.map.getPane('isobarPane');
      if (ip) { ip.style.zIndex = '420'; ip.style.pointerEvents = 'none'; }

      // Pane dla wypełnionych konturów temperatury (pod markerami), jednolita przezroczystość.
      this.map.createPane('tempPane');
      const tp = this.map.getPane('tempPane');
      if (tp) { tp.style.zIndex = '350'; tp.style.opacity = '0.6'; tp.style.pointerEvents = 'none'; }
      // Analogiczny pane dla konturów jakości powietrza.
      this.map.createPane('aqiPane');
      const ap = this.map.getPane('aqiPane');
      if (ap) { ap.style.zIndex = '360'; ap.style.opacity = '0.55'; ap.style.pointerEvents = 'none'; }
      // Pane dla pinezek stacji GIOŚ nad warstwami heat/wiatru.
      this.map.createPane('giosPane');
      const gp = this.map.getPane('giosPane');
      if (gp) gp.style.zIndex = '650';
      // Chmury satelitarne: czarne tło obrazu „znika” dzięki mix-blend-mode screen.
      this.map.createPane('cloudPane');
      const cp = this.map.getPane('cloudPane');
      if (cp) { cp.style.zIndex = '340'; cp.style.mixBlendMode = 'screen'; cp.style.pointerEvents = 'none'; }

      // Klik na mapie → popup z danymi punktu (temp, wilgotność, wiatr, zanieczyszczenie).
      this.map.on('click', (e: Leaflet.LeafletMouseEvent) => this.onMapClick(e.latlng.lat, e.latlng.lng));

      this.mapReady.set(true);
      // Wczytaj dane warstw aktualnie włączonych.
      if (this.showTemp()) this.loadTempGrid();
      if (this.showWind()) this.loadWindGrid();
      if (this.showAir()) this.loadAirGrid();
      if (this.showGios()) this.loadGios();
      if (this.showStorm()) void this.loadStorm();
      this.ensureEurope();
    } else if (home) {
      this.map.setView([home.lat, home.lon], Math.max(this.map.getZoom(), 8));
    }
    for (const l of this.mapLayers) l.remove();
    this.mapLayers = [];

    const hydro = L.layerGroup();
    for (const h of data.hydro) {
      const color = h.level === null ? '#64748b' : h.alarm !== null && h.level >= h.alarm ? '#e11d48' : h.warning !== null && h.level >= h.warning ? '#f59e0b' : '#0ea5e9';
      L.circleMarker([h.lat, h.lon], { radius: 6, color: '#0f172a', weight: 1, fillColor: color, fillOpacity: 0.9 })
        .bindTooltip(
          `<b>${esc(h.name)}</b> (${esc(h.river)})<br>stan: ${h.level ?? '--'} cm` +
            (h.warning !== null ? ` · ostrz. ${h.warning}` : '') +
            (h.alarm !== null ? ` · alarm ${h.alarm}` : '') +
            (h.flow !== null ? `<br>przepływ: ${h.flow} m³/s` : ''),
        )
        .addTo(hydro);
    }
    const meteo = L.layerGroup();
    for (const m of data.meteo) {
      if (m.temp === null) continue;
      L.marker([m.lat, m.lon], {
        icon: L.divIcon({
          className: '',
          html: `<span style="display:inline-block;padding:0 4px;border-radius:4px;background:rgba(15,23,42,.85);color:#fff;font:600 10px monospace;border:1px solid #334155;white-space:nowrap">${m.temp}°</span>`,
          iconSize: [30, 14],
          iconAnchor: [15, 7],
        }),
      })
        .bindTooltip(`<b>${esc(m.name)}</b><br>${m.temp}°C` + (m.wind !== null ? ` · wiatr ${m.wind} m/s` : '') + (m.rain10 ? ` · opad ${m.rain10} mm/10 min` : ''))
        .addTo(meteo);
    }
    const homeLayer = L.layerGroup();
    if (home) {
      L.circleMarker([home.lat, home.lon], { radius: 8, color: '#fff', weight: 2, fillColor: '#d946ef', fillOpacity: 1 })
        .bindTooltip(`<b>${esc(data.home!.name)}</b><br>${esc(home.source)}`)
        .addTo(homeLayer);
    }
    this.hydroLayer = hydro;
    if (this.showHydro()) hydro.addTo(this.map);
    this.mapLayers.push(hydro);
    this.meteoLayer = meteo;
    if (this.showMeteo()) meteo.addTo(this.map);
    this.mapLayers.push(meteo);
    for (const g of [homeLayer]) {
      g.addTo(this.map);
      this.mapLayers.push(g);
    }
    setTimeout(() => this.map?.invalidateSize(), 50);
  }

  // --- warstwy interaktywne (Open-Meteo / GIOŚ) ---

  isLayerOn(kind: OverlayKind): boolean {
    if (kind === 'storm') return this.showStorm();
    if (kind === 'clouds') return this.showClouds();
    if (kind === 'hydro') return this.showHydro();
    if (kind === 'meteo') return this.showMeteo();
    if (kind === 'isobars') return this.showIsobars();
    return kind === 'temp' ? this.showTemp() : kind === 'wind' ? this.showWind() : kind === 'air' ? this.showAir() : this.showGios();
  }

  toggleLayer(kind: OverlayKind): void {
    this.toggleLayerState(kind);
    this.saveLayers();
  }

  /** Widok na Europę: widać burze i fronty, zanim dotrą nad Polskę. */
  showEurope(): void {
    this.map?.setView([50, 15], 4);
  }

  showWorld(): void {
    this.map?.setView([30, 15], 2);
  }

  /** Siatka globalna — tylko gdy jest potrzebna (izobary albo temperatura/wiatr przy oddalonej mapie). */
  private ensureEurope(): void {
    if (!this.map || this.europeLoading) return;
    const need = this.showIsobars() || ((this.showTemp() || this.showWind()) && this.europeView());
    const fresh = this.europe() && Date.now() - new Date(this.europe()!.updated).getTime() < 60 * 60_000;
    if (!need || fresh) return;
    this.europeLoading = true;
    this.http.get<EuropeGridResponse>('/api/weather/europe-grid').subscribe({
      next: (d) => { this.europeLoading = false; this.europe.set(d); },
      error: () => { this.europeLoading = false; },
    });
  }

  showHome(): void {
    const h = this.mapData()?.home?.coords;
    if (h) this.map?.setView([h.lat, h.lon], 9);
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    if (this.fullscreen()) this.toggleFullscreen();
  }

  setMapLocked(locked: boolean): void {
    this.mapLocked.set(locked);
    try { localStorage.setItem(LOCK_KEY, locked ? '1' : '0'); } catch { /* bez zapamiętywania */ }
    this.applyMapLock();
  }

  private applyMapLock(): void {
    const m = this.map;
    if (!m) return;
    // Bez dragging i touchZoom Leaflet zdejmuje touch-action: none — przeglądarka znów przewija stronę.
    // Na pełnym ekranie nie ma czego przewijać — mapa zawsze reaguje na palec.
    const locked = this.mapLocked() && !this.fullscreen();
    for (const h of [m.dragging, m.touchZoom, m.scrollWheelZoom, m.boxZoom]) {
      if (!h) continue;
      if (locked) h.disable();
      else h.enable();
    }
  }

  setBaseMap(b: BaseMap): void {
    this.baseMap.set(b);
    try { localStorage.setItem(BASE_KEY, b); } catch { /* bez zapamiętywania */ }
    this.applyBaseMap();
  }

  private applyBaseMap(): void {
    const L = this.leaflet;
    if (!L || !this.map) return;
    this.baseLayer?.remove();
    const dark = this.baseMap() === 'dark';
    // Ciemny podkład = kafelki OpenStreetMap odwrócone filtrem CSS (CARTO wymaga już klucza API).
    this.baseLayer = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 18,
      className: dark ? 'osm-dark' : '',
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> · dane: IMGW-PIB · Open-Meteo · GIOŚ · GFS: NOAA (ERDDAP PacIOOS)',
    }).addTo(this.map);
    this.baseLayer.bringToBack();
    this.map.getContainer().style.background = dark ? '#0b1220' : '#aad3df';
  }

  toggleFullscreen(): void {
    this.fullscreen.set(!this.fullscreen());
    this.applyMapLock();
    setTimeout(() => this.map?.invalidateSize(), 60);
  }

  private saveLayers(): void {
    try {
      localStorage.setItem(LAYERS_KEY, JSON.stringify(Object.fromEntries(this.layerButtons.map((b) => [b.kind, this.isLayerOn(b.kind)]))));
    } catch { /* bez zapamiętywania */ }
  }

  private restoreLayers(): void {
    try {
      const lock = localStorage.getItem(LOCK_KEY);
      this.mapLocked.set(lock !== null ? lock === '1' : matchMedia('(pointer: coarse)').matches || window.innerWidth < 768);
      const b = localStorage.getItem(BASE_KEY);
      if (b === 'dark' || b === 'light') this.baseMap.set(b);
      const saved = JSON.parse(localStorage.getItem(LAYERS_KEY) ?? 'null') as Partial<Record<OverlayKind, boolean>> | null;
      if (!saved) return;
      for (const b of this.layerButtons) {
        if (typeof saved[b.kind] === 'boolean' && saved[b.kind] !== this.isLayerOn(b.kind)) this.toggleLayerState(b.kind);
      }
    } catch { /* domyślne warstwy */ }
  }

  private toggleLayerState(kind: OverlayKind): void {
    if (kind === 'storm') {
      const next = !this.showStorm();
      this.showStorm.set(next);
      if (next && this.map) void this.loadStorm();
      return;
    }
    if (kind === 'clouds') {
      this.showClouds.set(!this.showClouds());
      return;
    }
    if (kind === 'hydro' || kind === 'meteo') {
      const sig = kind === 'hydro' ? this.showHydro : this.showMeteo;
      const layer = kind === 'hydro' ? this.hydroLayer : this.meteoLayer;
      const next = !sig();
      sig.set(next);
      if (this.map && layer) {
        if (next) layer.addTo(this.map);
        else layer.remove();
      }
      return;
    }
    if (kind === 'isobars') {
      this.showIsobars.set(!this.showIsobars());
      this.ensureEurope();
      return;
    }
    if (kind === 'temp') {
      const next = !this.showTemp();
      this.showTemp.set(next);
      if (next && !this.tempGrid()) this.loadTempGrid();
      this.ensureEurope();
    } else if (kind === 'wind') {
      const next = !this.showWind();
      this.showWind.set(next);
      if (next && !this.windData()) this.loadWindGrid();
      this.ensureEurope();
    } else if (kind === 'air') {
      const next = !this.showAir();
      this.showAir.set(next);
      if (next && !this.aqGrid()) this.loadAirGrid();
    } else {
      const next = !this.showGios();
      this.showGios.set(next);
      if (next && !this.gios()) this.loadGios();
    }
  }

  private async loadTempGrid(): Promise<void> {
    try {
      this.tempGrid.set(await firstValueFrom(this.http.get<TempGridResponse>('/api/weather/temperature-grid')));
    } catch { /* zostaje bez warstwy */ }
  }
  private async loadWindGrid(): Promise<void> {
    try {
      this.windData.set(await firstValueFrom(this.http.get<WindGridResponse>('/api/weather/wind-grid')));
    } catch { /* ignore */ }
  }
  private async loadAirGrid(): Promise<void> {
    try {
      this.aqGrid.set(await firstValueFrom(this.http.get<AqGridResponse>('/api/weather/air-quality-grid')));
    } catch { /* ignore */ }
  }
  private async loadStorm(): Promise<void> {
    try {
      this.stormMap.set(await firstValueFrom(this.http.get<StormMapData>('/api/storm/map')));
    } catch { /* bez warstwy */ }
  }

  /** Wyładowania (ostatnie 30 min, starsze bledsze), komórki burzowe RDT i promień alarmu wokół domu. */
  private syncStorm(data: StormMapData | null, show: boolean): void {
    const L = this.leaflet;
    const map = this.map;
    if (!L || !map) return;
    this.stormLayer?.remove();
    this.stormLayer = null;
    if (!show || !data) return;
    const g = L.layerGroup();
    // Cała Europa (satelity EUMETSAT): obszary wyładowań z ostatnich 5 min (MTG Lightning Imager)
    // i kontury szybko rosnących burz (RDT). Pod danymi PERUN, które nad Polską są dokładniejsze.
    const ts = this.satStamp();
    for (const layers of ['mtg_fd:li_afa', 'msg_fes:rdt']) {
      L.tileLayer.wms(EUMETSAT_WMS, {
        layers, format: 'image/png', transparent: true, version: '1.3.0', pane: 'overlayPane', opacity: 0.9,
        attribution: 'burze w Europie: EUMETSAT', _ts: ts,
      } as Leaflet.WMSOptions).addTo(g);
    }
    data.tiles
      .slice()
      .reverse()
      .forEach((t, i, all) => {
        L.tileLayer(t.url, { maxNativeZoom: 9, maxZoom: 18, opacity: 0.35 + (0.65 * (i + 1)) / all.length, pane: 'shadowPane', attribution: 'wyładowania: PERUN, IMGW-PIB' }).addTo(g);
      });
    if (data.rdt) {
      L.geoJSON(data.rdt.geojson as never, {
        style: () => ({ color: '#facc15', weight: 2, fillColor: '#facc15', fillOpacity: 0.12, dashArray: '4 3' }),
        onEachFeature: (f, layer) => {
          const props = Object.entries((f as { properties?: Record<string, unknown> }).properties ?? {})
            .filter(([, v]) => v !== null && typeof v !== 'object')
            .slice(0, 6)
            .map(([k, v]) => `${esc(k)}: ${esc(String(v))}`)
            .join('<br>');
          layer.bindTooltip(`<b>Komórka burzowa (RDT)</b>${props ? '<br>' + props : ''}`);
        },
      }).addTo(g);
    }
    if (data.home && data.radiusKm) {
      L.circle([data.home.lat, data.home.lon], { radius: data.radiusKm * 1000, color: '#facc15', weight: 1.5, fill: false, dashArray: '6 4', interactive: false }).addTo(g);
    }
    g.addTo(map);
    this.stormLayer = g;
  }

  /** Chmury z satelity MTG (IR 10,5 µm): pane z mix-blend „screen” — czyste niebo znika, chmury bieleją. */
  private syncClouds(show: boolean, ts: number): void {
    const L = this.leaflet;
    const map = this.map;
    if (!L || !map) return;
    if (this.cloudLayer) { map.removeLayer(this.cloudLayer); this.cloudLayer = null; }
    if (!show) return;
    this.cloudLayer = L.tileLayer.wms(EUMETSAT_WMS, {
      layers: 'mtg_fd:ir105_hrfi', styles: 'mtg_fd:mtg_fd_ir105_hrfi_grayscale', format: 'image/jpeg', version: '1.3.0',
      pane: 'cloudPane', opacity: 0.85, attribution: 'chmury: EUMETSAT', _ts: ts,
    } as Leaflet.WMSOptions).addTo(map);
  }

  private async loadGios(): Promise<void> {
    try {
      this.gios.set(await firstValueFrom(this.http.get<GiosResponse>('/api/weather/gios-stations')));
    } catch { /* ignore */ }
  }

  private syncTemp(grid: TempGridResponse | null, show: boolean): void {
    const L = this.leaflet;
    const map = this.map;
    if (!L || !map) return;
    if (this.tempLayer) { map.removeLayer(this.tempLayer); this.tempLayer = null; }
    if (!show || !grid || grid.points.length === 0) return;
    const meta = grid.grid;
    if (meta && this.d3contours && grid.points.length >= meta.nx * meta.ny) {
      const layer = this.buildContourLayer(grid.points.map((p) => p.temp), meta, (v) => interpStops(v, TEMP_STOPS), 2, 'tempPane');
      if (layer) { layer.addTo(map); this.tempLayer = layer; return; }
    }
    const pts = grid.points.map((p) => [p.lat, p.lon, tempToIntensity(p.temp)] as [number, number, number]);
    const heat = (L as unknown as { heatLayer: (p: [number, number, number][], o: Record<string, unknown>) => Leaflet.Layer }).heatLayer(pts, {
      radius: 38, blur: 28, max: 1.0, minOpacity: 0.35,
      gradient: { 0.0: '#3b82f6', 0.2: '#06b6d4', 0.4: '#22c55e', 0.6: '#eab308', 0.8: '#f97316', 1.0: '#ef4444' },
    });
    heat.addTo(map);
    this.tempLayer = heat;
  }

  private syncAir(grid: AqGridResponse | null, show: boolean): void {
    const L = this.leaflet;
    const map = this.map;
    if (!L || !map) return;
    if (this.aqLayer) { map.removeLayer(this.aqLayer); this.aqLayer = null; }
    if (!show || !grid || grid.points.length === 0) return;
    const meta = grid.grid;
    if (meta && this.d3contours && grid.points.length >= meta.nx * meta.ny) {
      const layer = this.buildContourLayer(grid.points.map((p) => p.aqi), meta, (v) => interpStops(v, AQI_STOPS), 10, 'aqiPane');
      if (layer) { layer.addTo(map); this.aqLayer = layer; return; }
    }
    const pts = grid.points
      .filter((p) => p.aqi !== null)
      .map((p) => [p.lat, p.lon, Math.max(0.05, Math.min(1, (p.aqi as number) / 100))] as [number, number, number]);
    const heat = (L as unknown as { heatLayer: (p: [number, number, number][], o: Record<string, unknown>) => Leaflet.Layer }).heatLayer(pts, {
      radius: 40, blur: 30, max: 1.0, minOpacity: 0.35,
      gradient: { 0.0: '#50f0e6', 0.2: '#50ccaa', 0.4: '#f0e641', 0.6: '#ff5050', 0.8: '#960032', 1.0: '#7d2181' },
    });
    heat.addTo(map);
    this.aqLayer = heat;
  }

  private syncWind(data: WindGridResponse | null, show: boolean): void {
    const L = this.leaflet;
    const map = this.map;
    if (!L || !map) return;
    if (this.windLayer) { map.removeLayer(this.windLayer); this.windLayer = null; }
    if (!show || !data?.data) return;
    try {
      const vel = (L as unknown as { velocityLayer: (o: Record<string, unknown>) => Leaflet.Layer }).velocityLayer({
        data: data.data,
        displayValues: true,
        displayOptions: {
          velocityType: 'Wiatr', position: 'bottomleft', emptyString: 'Brak danych o wietrze',
          angleConvention: 'bearingCW', displayPosition: 'bottomleft', displayEmptyString: 'Brak danych o wietrze', speedUnit: 'm/s',
        },
        maxVelocity: 20,
        velocityScale: 0.012,
        colorScale: ['#c7f9ff', '#8fe3f2', '#5bc8e0', '#2aa6c9', '#1d7fa6', '#145a7d'],
      });
      vel.addTo(map);
      this.windLayer = vel;
    } catch (err) {
      console.warn('[WeatherMap] Nie udało się dodać warstwy wiatru:', err);
    }
  }

  private syncGios(data: GiosResponse | null, show: boolean): void {
    const L = this.leaflet;
    const map = this.map;
    if (!L || !map) return;
    if (this.giosLayer) { map.removeLayer(this.giosLayer); this.giosLayer = null; }
    if (!show || !data || data.stations.length === 0) return;
    const group = L.layerGroup();
    for (const st of data.stations) {
      const marker = L.circleMarker([st.lat, st.lon], {
        pane: 'giosPane', radius: 5, color: '#0f172a', weight: 1, fillColor: giosIndexColor(st.index), fillOpacity: 0.9,
      });
      const pm: string[] = [];
      if (st.pm25 !== null) pm.push(`PM2.5: <strong>${st.pm25} µg/m³</strong>`);
      if (st.pm10 !== null) pm.push(`PM10: <strong>${st.pm10} µg/m³</strong>`);
      const t = st.time ? `<br><span style="color:#94a3b8;font-size:11px">Pomiar: ${this.formatMeasurementTime(st.time)}</span>` : '';
      marker.bindPopup(
        `<strong>${esc(st.name)}</strong><br><span style="color:#64748b">${esc(st.city || '')}</span><br>` +
          `Indeks: <strong>${esc(st.index || 'brak danych')}</strong>` + (pm.length ? `<br>${pm.join(' · ')}` : '') + t,
      );
      marker.bindTooltip(`${esc(st.name)}: ${esc(st.index || 'brak danych')}`, { direction: 'top' });
      marker.addTo(group);
    }
    group.addTo(map);
    this.giosLayer = group;
  }

  // Wypełnione pasma (izopasma) z regularnej siatki — cieplejsze/gorsze kryją niższe,
  // jednolita przezroczystość pochodzi z odpowiedniego pane. Null uzupełniane średnią.
  private buildContourLayer(flat: (number | null)[], meta: GridMeta, colorFn: (v: number) => string, step: number, pane: string): Leaflet.LayerGroup | null {
    const L = this.leaflet;
    if (!L || !this.d3contours) return null;
    const { nx, ny, lonMin, latMin, lonStep, latStep } = meta;
    if (flat.length < nx * ny) return null;
    let sum = 0, cnt = 0;
    for (const v of flat) if (v !== null && isFinite(v)) { sum += v; cnt++; }
    if (cnt === 0) return null;
    const mean = sum / cnt;
    const values = new Array<number>(nx * ny);
    let min = Infinity, max = -Infinity;
    for (let y = 0; y < ny; y++) {
      const iLat = ny - 1 - y;
      for (let x = 0; x < nx; x++) {
        const raw = flat[iLat * nx + x];
        const v = raw !== null && raw !== undefined && isFinite(raw) ? raw : mean;
        values[y * nx + x] = v;
        if (v < min) min = v;
        if (v > max) max = v;
      }
    }
    if (!isFinite(min) || !isFinite(max)) return null;
    const lo = Math.floor(min / step) * step;
    const hi = Math.ceil(max / step) * step;
    const thresholds: number[] = [];
    for (let tt = lo; tt <= hi; tt += step) thresholds.push(tt);
    if (thresholds.length === 0) thresholds.push(lo);
    const latMax = latMin + (ny - 1) * latStep;
    // d3-contour stawia wartość komórki (i, j) w punkcie (i + 0,5; j + 0,5); brzeg przycinamy do skrajnych węzłów.
    const clampX = (x: number) => Math.min(Math.max(x - 0.5, 0), nx - 1);
    const clampY = (y: number) => Math.min(Math.max(y - 0.5, 0), ny - 1);
    const toLatLng = (x: number, y: number): [number, number] => [latMax - clampY(y) * latStep, lonMin + clampX(x) * lonStep];
    const polygons = this.d3contours().size([nx, ny]).thresholds(thresholds).smooth(true)(values);
    const group = L.layerGroup();
    for (const contour of polygons) {
      const color = colorFn(contour.value);
      for (const poly of contour.coordinates) {
        const rings = poly.map((ring) => ring.map(([x, y]) => toLatLng(x, y)));
        L.polygon(rings as Leaflet.LatLngExpression[][], { pane, stroke: false, fill: true, fillColor: color, fillOpacity: 1, interactive: false }).addTo(group);
      }
    }
    return group;
  }

  /**
   * Izobary co 4 hPa z siatki ciśnienia nad Europą (d3-contour) z podpisami oraz ośrodki
   * wyżu (W) i niżu (N). Brzeg siatki nie jest linią — kontury są przy nim rozcinane.
   */
  private syncIsobars(eu: EuropeGridResponse | null, show: boolean): void {
    const L = this.leaflet;
    const map = this.map;
    this.isobarLayer?.remove();
    this.isobarLayer = null;
    if (!L || !map || !show || !eu || !this.d3contours) return;
    const { nx, ny, lonMin, latMin, lonStep, latStep } = eu.grid;
    const raw = eu.pressure;
    const known = raw.filter((v): v is number => typeof v === 'number');
    if (known.length < nx * ny * 0.8) return;
    const mean = known.reduce((a, b) => a + b, 0) / known.length;
    // Wiersze od północy (y = 0) jak w obrazie.
    const values = new Array<number>(nx * ny);
    for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) values[y * nx + x] = raw[(ny - 1 - y) * nx + x] ?? mean;
    const min = Math.min(...values);
    const max = Math.max(...values);
    const thresholds: number[] = [];
    for (let p = Math.ceil(min / 4) * 4; p <= max; p += 4) thresholds.push(p);
    const latMax = latMin + (ny - 1) * latStep;
    const toLatLng = (x: number, y: number): [number, number] => [latMax - (y - 0.5) * latStep, lonMin + (x - 0.5) * lonStep];
    const onEdge = (x: number, y: number) => x <= 0.5 || y <= 0.5 || x >= nx - 0.5 || y >= ny - 0.5;
    const g = L.layerGroup();
    const label = (at: [number, number], text: string, color: string, size = 10) =>
      L.marker(at, {
        pane: 'isobarPane', interactive: false, keyboard: false,
        icon: L.divIcon({
          className: '',
          html: `<span style="display:inline-block;transform:translate(-50%,-50%);font:700 ${size}px system-ui;color:${color};text-shadow:0 0 3px #0b1220,0 0 3px #0b1220">${text}</span>`,
          iconSize: [0, 0],
        }),
      }).addTo(g);
    for (const c of this.d3contours().size([nx, ny]).thresholds(thresholds).smooth(true)(values)) {
      const bold = c.value % 20 === 0;
      for (const poly of c.coordinates) {
        for (const ring of poly) {
          // Rozcięcie pierścienia na odcinki wewnątrz siatki.
          const parts: [number, number][][] = [];
          let cur: [number, number][] = [];
          for (const [x, y] of ring) {
            if (onEdge(x, y)) { if (cur.length > 1) parts.push(cur); cur = []; continue; }
            cur.push(toLatLng(x, y));
          }
          if (cur.length > 1) parts.push(cur);
          for (const part of parts) {
            L.polyline(part, { pane: 'isobarPane', color: '#c7d2fe', weight: bold ? 2 : 1.2, opacity: 0.85, interactive: false, smoothFactor: 1.5 }).addTo(g);
            if (part.length >= 5) label(part[Math.floor(part.length / 2)], String(c.value), '#e0e7ff');
          }
        }
      }
    }
    // Ośrodki baryczne: lokalne ekstrema (sąsiedztwo 5×5) wyraźnie odstające od otoczenia.
    for (let y = 2; y < ny - 2; y++) {
      for (let x = 2; x < nx - 2; x++) {
        const v = values[y * nx + x];
        let isMax = true, isMin = true, sum = 0, n = 0;
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
          if (!dx && !dy) continue;
          const w = values[(y + dy) * nx + x + dx];
          if (w >= v) isMax = false;
          if (w <= v) isMin = false;
          sum += w; n++;
        }
        if (!(isMax || isMin) || Math.abs(v - sum / n) < 1.5) continue;
        const at = toLatLng(x + 0.5, y + 0.5);
        label(at, `${isMax ? 'W' : 'N'}<span style="display:block;font-size:10px;text-align:center">${Math.round(v)}</span>`, isMax ? '#60a5fa' : '#f87171', 20);
      }
    }
    g.addTo(map);
    this.isobarLayer = g;
  }

  private onMapClick(lat: number, lon: number): void {
    const L = this.leaflet;
    const map = this.map;
    if (!L || !map) return;
    const popup = L.popup({ maxWidth: 280 })
      .setLatLng([lat, lon])
      .setContent('<div style="min-width:170px;font-size:12px">Ładowanie danych dla punktu…</div>')
      .openOn(map);
    this.http.get<PointWeather>(`/api/weather/point?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}`).subscribe({
      next: (d) => { if (popup.isOpen()) popup.setContent(this.pointPopupHtml(d)); },
      error: () => { if (popup.isOpen()) popup.setContent('<div style="font-size:12px">Nie udało się pobrać danych dla tego punktu.</div>'); },
    });
  }

  private pointPopupHtml(d: PointWeather): string {
    const row = (label: string, value: string | number | null, unit = ''): string => {
      const val = value === null || value === undefined ? '—' : `${value}${unit}`;
      return `<div style="display:flex;justify-content:space-between;gap:16px"><span style="color:#64748b">${label}</span><strong style="color:#0f172a">${val}</strong></div>`;
    };
    const aqiVal = d.aqi !== null && d.aqi !== undefined ? `${d.aqi} (${aqiLevelLabel(d.aqi)})` : null;
    return (
      `<div style="min-width:190px;font-size:12px;line-height:1.6">` +
      `<div style="font-weight:700;margin-bottom:5px;color:#0f172a">📍 ${d.lat.toFixed(3)}, ${d.lon.toFixed(3)}</div>` +
      row('Temperatura', d.temp, ' °C') +
      row('Wilgotność', d.humidity, ' %') +
      row('Wiatr', d.windSpeed, ' m/s') +
      row('Jakość powietrza', aqiVal) +
      row('PM2.5', d.pm25, ' µg/m³') +
      row('PM10', d.pm10, ' µg/m³') +
      `</div>`
    );
  }

  formatMeasurementTime(iso: string): string {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleString('pl-PL', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  // --- formatowanie ---

  dayLabel(iso: string): string {
    return new Date(iso).toLocaleDateString('pl-PL', { weekday: 'short' });
  }

  hourLabel(iso: string): string {
    return new Date(iso).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
  }

  runLabel(run: string): string {
    return `${run.slice(6, 8)}.${run.slice(4, 6)} ${run.slice(8, 10)}:${run.slice(10, 12)}`;
  }

  stepIcon(s: ForecastStep): { icon: string; cls: string } {
    const hour = new Date(s.time).getHours();
    const night = hour < 6 || hour >= 20;
    if ((s.snow ?? 0) >= 0.1 && (s.snow ?? 0) >= (s.precip ?? 0) / 2) return { icon: 'ac_unit', cls: 'text-slate-100' };
    if ((s.precip ?? 0) >= 0.1) return { icon: 'umbrella', cls: 'text-sky-400' };
    if ((s.cloud ?? 0) >= 75) return { icon: 'cloud', cls: 'text-slate-400' };
    if ((s.cloud ?? 0) >= 30) return { icon: 'filter_drama', cls: 'text-slate-300' };
    return night ? { icon: 'nights_stay', cls: 'text-indigo-300' } : { icon: 'wb_sunny', cls: 'text-amber-400' };
  }

  compass(deg: number | null): string {
    if (deg === null) return '--';
    return COMPASS[Math.round(deg / 45) % 8];
  }

  compassFrom(deg: number | null): string {
    if (deg === null) return '--';
    return COMPASS_FROM[Math.round(deg / 45) % 8];
  }

  trendLabel(t: 'approaching' | 'receding' | 'steady'): string {
    return t === 'approaching' ? 'Opad się zbliża' : t === 'receding' ? 'Opad się oddala' : 'Opad stoi w miejscu';
  }

  rainLabel(rate: number): string {
    if (rate < 0.5) return 'Słaby opad';
    if (rate < 2.5) return 'Umiarkowany opad';
    if (rate < 10) return 'Silny opad';
    return 'Bardzo silny opad';
  }

  kmh(ms: number | null): string {
    return ms === null ? '--' : String(Math.round(ms * 3.6));
  }

  monthName(m: number): string {
    return MONTHS[m - 1];
  }

  fmt(v: number | null, digits = 1): string {
    return v === null || v === undefined ? '--' : v.toFixed(digits).replace('.', ',');
  }

  private precipSummary(steps: ForecastStep[]): string {
    const next24 = steps.filter((s) => new Date(s.time).getTime() <= Date.now() + 24 * 3600_000);
    const sum = next24.reduce((a, s) => a + (s.precip ?? 0), 0);
    return sum >= 0.2 ? `opad w 24 h: ${sum.toFixed(1).replace('.', ',')} mm` : 'bez opadu w 24 h';
  }
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}
