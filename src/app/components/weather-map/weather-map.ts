import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  PLATFORM_ID,
  effect,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { MatIconModule } from '@angular/material/icon';
import type * as LeafletNS from 'leaflet';
import {
  AirQualityGridPoint,
  GiosStation,
  PointWeather,
  TemperatureGridMeta,
  TemperatureGridPoint,
  Weather,
} from '../../services/weather';

// Współrzędne głównych polskich miast dla pinezek na mapie.
// Publiczne API IMGW nie zwraca lat/lon, więc trzymamy statyczną tablicę.
// Klucz: znormalizowana nazwa miejscowości (bez polskich znaków).
const CITY_COORDS: Record<string, [number, number]> = {
  warszawa: [52.2297, 21.0122],
  krakow: [50.0647, 19.945],
  lodz: [51.7592, 19.456],
  wroclaw: [51.1079, 17.0385],
  poznan: [52.4064, 16.9252],
  gdansk: [54.352, 18.6466],
  gdynia: [54.5189, 18.5305],
  szczecin: [53.4285, 14.5528],
  bydgoszcz: [53.1235, 18.0084],
  lublin: [51.2465, 22.5684],
  bialystok: [53.1325, 23.1688],
  katowice: [50.2649, 19.0238],
  czestochowa: [50.8118, 19.1203],
  radom: [51.4027, 21.1471],
  torun: [53.0138, 18.5984],
  kielce: [50.8661, 20.6286],
  rzeszow: [50.0413, 21.999],
  olsztyn: [53.7784, 20.4801],
  opole: [50.6751, 17.9213],
  zielonagora: [51.9356, 15.5062],
  gorzowwielkopolski: [52.7368, 15.2288],
  plock: [52.5468, 19.7064],
  siedlce: [52.1676, 22.2902],
  piaseczno: [52.0817, 21.0244],
  zakopane: [49.299, 19.9496],
  suwalki: [54.1115, 22.9309],
  przemysl: [49.7838, 22.7677],
  elblag: [54.1522, 19.4088],
  koszalin: [54.1943, 16.1722],
  slupsk: [54.4641, 17.0287],
  legnica: [51.2104, 16.1619],
  walbrzych: [50.7714, 16.2845],
  tarnow: [50.0121, 20.9858],
  nowysacz: [49.6175, 20.7153],
  kalisz: [51.7611, 18.091],
  konin: [52.2231, 18.2512],
  grudziadz: [53.4837, 18.7536],
  wloclawek: [52.6483, 19.0677],
  krosno: [49.6888, 21.7703],
  jeleniagora: [50.9044, 15.7194],
  chelm: [51.1322, 23.4777],
  zamosc: [50.7231, 23.2518],
  leszno: [51.8406, 16.5748],
  ostroleka: [53.0857, 21.5742],
  mielec: [50.2871, 21.4237],
  lomza: [53.1783, 22.0593],
};

function normalizeName(str: string): string {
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

type OverlayKind = 'temp' | 'wind' | 'air' | 'gios';

// Kolory indeksu jakości powietrza GIOŚ wg nazwy poziomu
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

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-weather-map',
  imports: [MatIconModule],
  template: `
    <!-- Przełącznik warstw -->
    <div class="flex flex-wrap items-center gap-2 mb-2.5">
      <span class="text-[11px] font-bold uppercase tracking-wider text-slate-400 mr-1">Warstwy:</span>

      <button
        type="button"
        (click)="toggleLayer('temp')"
        class="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-semibold transition-all cursor-pointer"
        [class.bg-amber-950/60]="showTemp()"
        [class.border-amber-600]="showTemp()"
        [class.text-amber-300]="showTemp()"
        [class.bg-slate-950]="!showTemp()"
        [class.border-slate-800]="!showTemp()"
        [class.text-slate-400]="!showTemp()"
      >
        <mat-icon class="text-sm !w-4 !h-4">{{ showTemp() ? 'check_box' : 'check_box_outline_blank' }}</mat-icon>
        <span>Temperatura</span>
      </button>

      <button
        type="button"
        (click)="toggleLayer('wind')"
        class="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-semibold transition-all cursor-pointer"
        [class.bg-teal-950/60]="showWind()"
        [class.border-teal-600]="showWind()"
        [class.text-teal-300]="showWind()"
        [class.bg-slate-950]="!showWind()"
        [class.border-slate-800]="!showWind()"
        [class.text-slate-400]="!showWind()"
      >
        <mat-icon class="text-sm !w-4 !h-4">{{ showWind() ? 'check_box' : 'check_box_outline_blank' }}</mat-icon>
        <span>Wiatr</span>
        @if (weather.isLoadingWindGrid()) {
          <mat-icon class="text-sm !w-4 !h-4 animate-spin">refresh</mat-icon>
        }
      </button>

      <button
        type="button"
        (click)="toggleLayer('air')"
        class="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-semibold transition-all cursor-pointer"
        [class.bg-fuchsia-950/60]="showAir()"
        [class.border-fuchsia-600]="showAir()"
        [class.text-fuchsia-300]="showAir()"
        [class.bg-slate-950]="!showAir()"
        [class.border-slate-800]="!showAir()"
        [class.text-slate-400]="!showAir()"
      >
        <mat-icon class="text-sm !w-4 !h-4">{{ showAir() ? 'check_box' : 'check_box_outline_blank' }}</mat-icon>
        <span>Jakość powietrza</span>
        @if (weather.isLoadingAirQualityGrid()) {
          <mat-icon class="text-sm !w-4 !h-4 animate-spin">refresh</mat-icon>
        }
      </button>

      <button
        type="button"
        (click)="toggleLayer('gios')"
        class="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-semibold transition-all cursor-pointer"
        [class.bg-indigo-950/60]="showGios()"
        [class.border-indigo-600]="showGios()"
        [class.text-indigo-300]="showGios()"
        [class.bg-slate-950]="!showGios()"
        [class.border-slate-800]="!showGios()"
        [class.text-slate-400]="!showGios()"
      >
        <mat-icon class="text-sm !w-4 !h-4">{{ showGios() ? 'check_box' : 'check_box_outline_blank' }}</mat-icon>
        <span>Stacje GIOŚ</span>
        @if (weather.isLoadingGios()) {
          <mat-icon class="text-sm !w-4 !h-4 animate-spin">refresh</mat-icon>
        }
      </button>
    </div>

    <div class="rounded-xl overflow-hidden border border-slate-800 relative">
      <div #mapContainer class="w-full h-[28rem] bg-slate-950"></div>

      @if (weather.isLoadingTemperatureGrid() && weather.temperatureGrid().length === 0) {
        <div class="absolute inset-0 flex items-center justify-center bg-slate-950/70 text-xs text-slate-300 z-[500] pointer-events-none">
          Ładowanie danych mapy (Open-Meteo)…
        </div>
      }
    </div>

    <!-- Legendy aktywnych warstw + atrybucja źródeł -->
    <div class="flex flex-col gap-1.5 mt-2.5 text-[11px] text-slate-400">
      @if (showTemp()) {
        <div class="flex items-center gap-2">
          <span class="font-semibold text-slate-300 w-28">Temperatura:</span>
          <span>−15°C</span>
          <span
            class="inline-block h-2.5 w-40 rounded-full border border-slate-700"
            style="background: linear-gradient(to right, #3b82f6 0%, #06b6d4 20%, #22c55e 40%, #eab308 60%, #f97316 80%, #ef4444 100%);"
          ></span>
          <span>+40°C</span>
        </div>
      }
      @if (showAir()) {
        <div class="flex items-center gap-2">
          <span class="font-semibold text-slate-300 w-28">Jakość powietrza:</span>
          <span>Dobra</span>
          <span
            class="inline-block h-2.5 w-40 rounded-full border border-slate-700"
            style="background: linear-gradient(to right, #50f0e6 0%, #50ccaa 20%, #f0e641 40%, #ff5050 60%, #960032 80%, #7d2181 100%);"
          ></span>
          <span>Zła (EAQI)</span>
        </div>
      }
      @if (showWind()) {
        <div class="flex items-center gap-2">
          <span class="font-semibold text-slate-300 w-28">Wiatr:</span>
          <span>Animowane strugi pokazują kierunek i prędkość wiatru (10 m)</span>
        </div>
      }
      @if (showGios()) {
        <div class="flex items-center gap-2 flex-wrap">
          <span class="font-semibold text-slate-300 w-28">Stacje GIOŚ:</span>
          @for (lvl of giosLegend; track lvl.label) {
            <span class="inline-flex items-center gap-1">
              <span class="inline-block w-2.5 h-2.5 rounded-full border border-slate-600" [style.background]="lvl.color"></span>
              <span>{{ lvl.label }}</span>
            </span>
          }
        </div>
      }
      <div class="font-mono text-slate-500 pt-0.5">
        Mapa: © OpenStreetMap · Pogoda: Open-Meteo (CC BY 4.0)@if (showGios()) { <span> · Stacje: GIOŚ via OpenAQ</span> }
        @if (weather.temperatureGridUpdated(); as upd) {
          <span>· akt. {{ formatUpdated(upd) }}</span>
        }
      </div>
    </div>
  `,
})
export class WeatherMap implements OnDestroy {
  readonly weather = inject(Weather);
  private readonly platformId = inject(PLATFORM_ID);

  // Panel nadrzędny steruje widocznością (collapse). Mapa inicjalizuje się dopiero,
  // gdy panel jest rozwinięty (Leaflet potrzebuje widocznego, wymiarowanego kontenera).
  readonly visible = input<boolean>(false);

  private readonly mapContainer = viewChild<ElementRef<HTMLDivElement>>('mapContainer');

  // Widoczność warstw (temperatura domyślnie włączona)
  readonly showTemp = signal<boolean>(true);
  readonly showWind = signal<boolean>(false);
  readonly showAir = signal<boolean>(false);
  readonly showGios = signal<boolean>(false);

  readonly giosLegend: { label: string; color: string }[] = [
    { label: 'Bardzo dobry', color: '#108b00' },
    { label: 'Dobry', color: '#58b800' },
    { label: 'Umiarkowany', color: '#f7e400' },
    { label: 'Dostateczny', color: '#ff7e00' },
    { label: 'Zły', color: '#e53210' },
    { label: 'Bardzo zły', color: '#990000' },
  ];

  private L: typeof LeafletNS | null = null;
  private d3contours: typeof import('d3-contour').contours | null = null;
  private map: LeafletNS.Map | null = null;
  private markerLayer: LeafletNS.LayerGroup | null = null;
  private tempLayer: LeafletNS.Layer | null = null;
  private windLayer: LeafletNS.Layer | null = null;
  private aqLayer: LeafletNS.Layer | null = null;
  private giosLayer: LeafletNS.LayerGroup | null = null;
  private initStarted = false;

  constructor() {
    // Inicjalizacja mapy po pierwszym rozwinięciu panelu (tylko w przeglądarce).
    effect(() => {
      const isVisible = this.visible();
      const container = this.mapContainer()?.nativeElement;
      if (!isPlatformBrowser(this.platformId) || !isVisible || !container) return;

      if (!this.initStarted) {
        this.initStarted = true;
        void this.initMap(container);
      } else if (this.map) {
        setTimeout(() => this.map?.invalidateSize(), 150);
      }
    });

    // Warstwa temperatury
    effect(() => {
      const grid = this.weather.temperatureGrid();
      const show = this.showTemp();
      if (!this.map || !this.L) return;
      this.syncTemp(grid, show);
    });

    // Warstwa wiatru
    effect(() => {
      const data = this.weather.windGrid();
      const show = this.showWind();
      if (!this.map || !this.L) return;
      this.syncWind(data, show);
    });

    // Warstwa jakości powietrza
    effect(() => {
      const grid = this.weather.airQualityGrid();
      const show = this.showAir();
      if (!this.map || !this.L) return;
      this.syncAir(grid, show);
    });

    // Warstwa stacji GIOŚ
    effect(() => {
      const stations = this.weather.giosStations();
      const show = this.showGios();
      if (!this.map || !this.L) return;
      this.syncGios(stations, show);
    });

    // Pinezki miast + recentrowanie na wybraną lokalizację
    effect(() => {
      const locations = this.weather.locations();
      const selected = this.weather.selectedLocation();
      if (!this.map || !this.L) return;
      this.renderMarkers(locations, selected);
      this.recenter(selected);
    });
  }

  ngOnDestroy(): void {
    if (this.map) {
      this.map.remove();
      this.map = null;
    }
    this.markerLayer = null;
    this.tempLayer = null;
    this.windLayer = null;
    this.aqLayer = null;
    this.giosLayer = null;
  }

  toggleLayer(kind: OverlayKind): void {
    if (kind === 'temp') {
      this.showTemp.update((v) => !v);
    } else if (kind === 'wind') {
      const next = !this.showWind();
      this.showWind.set(next);
      if (next && !this.weather.windGrid()) this.weather.loadWindGrid();
    } else if (kind === 'air') {
      const next = !this.showAir();
      this.showAir.set(next);
      if (next && this.weather.airQualityGrid().length === 0) this.weather.loadAirQualityGrid();
    } else {
      const next = !this.showGios();
      this.showGios.set(next);
      if (next && this.weather.giosStations().length === 0) this.weather.loadGiosStations();
    }
  }

  private async initMap(container: HTMLDivElement): Promise<void> {
    try {
      const leafletMod = await import('leaflet');
      const L = ((leafletMod as unknown as { default?: typeof LeafletNS }).default ??
        leafletMod) as typeof LeafletNS;
      // Wtyczki dokładają L.heatLayer / L.velocityLayer do tej samej instancji Leaflet.
      await import('leaflet.heat');
      await import('leaflet-velocity');
      this.d3contours = (await import('d3-contour')).contours;
      this.L = L;

      const map = L.map(container, {
        center: [52.07, 19.48], // geometryczny środek Polski
        zoom: 6,
        zoomControl: true,
        attributionControl: true,
      });

      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 18,
        attribution: '© OpenStreetMap',
      }).addTo(map);

      // Pane dla wypełnionych konturów temperatury (pod innymi warstwami),
      // z jednolitą przezroczystością całej warstwy (pasma w pełni kryją się nawzajem).
      map.createPane('tempPane');
      const tempPane = map.getPane('tempPane');
      if (tempPane) {
        tempPane.style.zIndex = '350';
        tempPane.style.opacity = '0.6';
        tempPane.style.pointerEvents = 'none';
      }

      // Analogiczny pane dla konturów jakości powietrza.
      map.createPane('aqiPane');
      const aqiPane = map.getPane('aqiPane');
      if (aqiPane) {
        aqiPane.style.zIndex = '360';
        aqiPane.style.opacity = '0.55';
        aqiPane.style.pointerEvents = 'none';
      }

      // Dedykowany pane dla pinezek, żeby były nad warstwami heat/wiatru.
      map.createPane('markersPane');
      const pane = map.getPane('markersPane');
      if (pane) pane.style.zIndex = '650';

      this.map = map;
      this.markerLayer = L.layerGroup().addTo(map);

      // Klik na mapie → popup z danymi punktu (temp, wilgotność, wiatr, zanieczyszczenie).
      map.on('click', (e: LeafletNS.LeafletMouseEvent) => {
        this.onMapClick(e.latlng.lat, e.latlng.lng);
      });

      setTimeout(() => map.invalidateSize(), 150);

      // Pierwsze renderowanie z aktualnym stanem.
      this.syncTemp(this.weather.temperatureGrid(), this.showTemp());
      this.syncWind(this.weather.windGrid(), this.showWind());
      this.syncAir(this.weather.airQualityGrid(), this.showAir());
      this.syncGios(this.weather.giosStations(), this.showGios());
      this.renderMarkers(this.weather.locations(), this.weather.selectedLocation());
      this.recenter(this.weather.selectedLocation());

      if (this.weather.temperatureGrid().length === 0) {
        this.weather.loadTemperatureGrid();
      }
    } catch (err) {
      console.warn('[WeatherMap] Nie udało się zainicjalizować mapy Leaflet:', err);
    }
  }

  private tempToIntensity(t: number): number {
    const min = -15;
    const max = 40;
    return Math.max(0.05, Math.min(1, (t - min) / (max - min)));
  }

  private tempColor(t: number): string {
    const i = this.tempToIntensity(t);
    if (i < 0.2) return '#3b82f6';
    if (i < 0.4) return '#06b6d4';
    if (i < 0.6) return '#22c55e';
    if (i < 0.8) return '#eab308';
    if (i < 0.9) return '#f97316';
    return '#ef4444';
  }

  // Ciągła interpolacja koloru temperatury (dla gładkich pasm konturowych).
  private readonly tempStops: [number, string][] = [
    [-15, '#3b82f6'],
    [-4, '#06b6d4'],
    [7, '#22c55e'],
    [18, '#eab308'],
    [29, '#f97316'],
    [40, '#ef4444'],
  ];

  private lerpColor(a: string, b: string, f: number): string {
    const ca = [parseInt(a.slice(1, 3), 16), parseInt(a.slice(3, 5), 16), parseInt(a.slice(5, 7), 16)];
    const cb = [parseInt(b.slice(1, 3), 16), parseInt(b.slice(3, 5), 16), parseInt(b.slice(5, 7), 16)];
    const r = Math.round(ca[0] + (cb[0] - ca[0]) * f);
    const g = Math.round(ca[1] + (cb[1] - ca[1]) * f);
    const bl = Math.round(ca[2] + (cb[2] - ca[2]) * f);
    return `rgb(${r},${g},${bl})`;
  }

  // Kolory European Air Quality Index (0 = bardzo dobra, 100+ = bardzo zła)
  private readonly aqiStops: [number, string][] = [
    [0, '#50f0e6'],
    [20, '#50ccaa'],
    [40, '#f0e641'],
    [60, '#ff5050'],
    [80, '#960032'],
    [100, '#7d2181'],
  ];

  private interpStops(v: number, stops: [number, string][]): string {
    if (v <= stops[0][0]) return stops[0][1];
    if (v >= stops[stops.length - 1][0]) return stops[stops.length - 1][1];
    for (let i = 0; i < stops.length - 1; i++) {
      const [v0, c0] = stops[i];
      const [v1, c1] = stops[i + 1];
      if (v >= v0 && v <= v1) return this.lerpColor(c0, c1, (v - v0) / (v1 - v0));
    }
    return stops[stops.length - 1][1];
  }

  private tempColorInterp(t: number): string {
    return this.interpStops(t, this.tempStops);
  }

  private aqiColorInterp(a: number): string {
    return this.interpStops(a, this.aqiStops);
  }

  private syncTemp(grid: TemperatureGridPoint[], show: boolean): void {
    const L = this.L;
    const map = this.map;
    if (!L || !map) return;

    if (this.tempLayer) {
      map.removeLayer(this.tempLayer);
      this.tempLayer = null;
    }
    if (!show || !grid || grid.length === 0) return;

    const meta = this.weather.temperatureGridMeta();
    // Preferowane: wypełnione pasma konturowe (ciągłe pole, sąsiednie obszary
    // o tej samej temperaturze zlane w poligony). Fallback: heatmapa punktowa.
    if (meta && this.d3contours && grid.length >= meta.nx * meta.ny) {
      const layer = this.buildContourLayer(
        grid.map((p) => p.temp),
        meta,
        (v) => this.tempColorInterp(v),
        2,
        'tempPane',
      );
      if (layer) {
        layer.addTo(map);
        this.tempLayer = layer;
        return;
      }
    }

    const points = grid.map(
      (p) => [p.lat, p.lon, this.tempToIntensity(p.temp)] as [number, number, number],
    );
    const heat = (L as unknown as {
      heatLayer: (pts: [number, number, number][], opts: Record<string, unknown>) => LeafletNS.Layer;
    }).heatLayer(points, {
      radius: 38,
      blur: 28,
      max: 1.0,
      minOpacity: 0.35,
      gradient: {
        0.0: '#3b82f6',
        0.2: '#06b6d4',
        0.4: '#22c55e',
        0.6: '#eab308',
        0.8: '#f97316',
        1.0: '#ef4444',
      },
    });
    heat.addTo(map);
    this.tempLayer = heat;
  }

  // Buduje warstwę wypełnionych pasm temperatury (izopasma co 2°C) z regularnej
  // siatki, używając d3-contour. Pasma rysowane rosnąco — cieplejsze kryją chłodniejsze,
  // a jednolita przezroczystość pochodzi z pane 'tempPane'.
  private buildContourLayer(
    flat: (number | null)[],
    meta: TemperatureGridMeta,
    colorFn: (v: number) => string,
    step: number,
    pane: string,
  ): LeafletNS.LayerGroup | null {
    const L = this.L;
    if (!L || !this.d3contours) return null;
    const { nx, ny, lonMin, latMin, lonStep, latStep } = meta;
    if (flat.length < nx * ny) return null;

    // Średnia do uzupełnienia luk (null) w siatce.
    let sum = 0;
    let cnt = 0;
    for (const v of flat) {
      if (v !== null && isFinite(v)) {
        sum += v;
        cnt++;
      }
    }
    if (cnt === 0) return null;
    const mean = sum / cnt;

    // Macierz wartości dla d3 (wiersz y=0 to północ, maleje na południe).
    const values = new Array<number>(nx * ny);
    let min = Infinity;
    let max = -Infinity;
    for (let y = 0; y < ny; y++) {
      const iLat = ny - 1 - y; // północ na górze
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
    for (let t = lo; t <= hi; t += step) thresholds.push(t);
    if (thresholds.length === 0) thresholds.push(lo);

    const latMax = latMin + (ny - 1) * latStep;
    const toLatLng = (x: number, y: number): [number, number] => [latMax - y * latStep, lonMin + x * lonStep];

    const polygons = this.d3contours().size([nx, ny]).thresholds(thresholds).smooth(true)(values);

    const group = L.layerGroup();
    for (const contour of polygons) {
      const color = colorFn(contour.value);
      for (const poly of contour.coordinates) {
        const rings = poly.map((ring) => ring.map(([x, y]) => toLatLng(x, y)));
        L.polygon(rings, {
          pane,
          stroke: false,
          fill: true,
          fillColor: color,
          fillOpacity: 1,
          interactive: false,
        }).addTo(group);
      }
    }
    return group;
  }

  private syncAir(grid: AirQualityGridPoint[], show: boolean): void {
    const L = this.L;
    const map = this.map;
    if (!L || !map) return;

    if (this.aqLayer) {
      map.removeLayer(this.aqLayer);
      this.aqLayer = null;
    }
    if (!show || !grid || grid.length === 0) return;

    const meta = this.weather.airQualityGridMeta();
    // Preferowane: wypełnione pasma konturowe (jak temperatura). Fallback: heatmapa.
    if (meta && this.d3contours && grid.length >= meta.nx * meta.ny) {
      const layer = this.buildContourLayer(
        grid.map((p) => p.aqi),
        meta,
        (v) => this.aqiColorInterp(v),
        10,
        'aqiPane',
      );
      if (layer) {
        layer.addTo(map);
        this.aqLayer = layer;
        return;
      }
    }

    const points = grid
      .filter((p) => p.aqi !== null)
      .map((p) => [p.lat, p.lon, Math.max(0.05, Math.min(1, (p.aqi as number) / 100))] as [number, number, number]);
    const heat = (L as unknown as {
      heatLayer: (pts: [number, number, number][], opts: Record<string, unknown>) => LeafletNS.Layer;
    }).heatLayer(points, {
      radius: 40,
      blur: 30,
      max: 1.0,
      minOpacity: 0.35,
      // Kolory European Air Quality Index
      gradient: {
        0.0: '#50f0e6',
        0.2: '#50ccaa',
        0.4: '#f0e641',
        0.6: '#ff5050',
        0.8: '#960032',
        1.0: '#7d2181',
      },
    });
    heat.addTo(map);
    this.aqLayer = heat;
  }

  private syncWind(data: unknown, show: boolean): void {
    const L = this.L;
    const map = this.map;
    if (!L || !map) return;

    if (this.windLayer) {
      map.removeLayer(this.windLayer);
      this.windLayer = null;
    }
    if (!show || !data) return;

    try {
      const vel = (L as unknown as {
        velocityLayer: (opts: Record<string, unknown>) => LeafletNS.Layer;
      }).velocityLayer({
        data,
        displayValues: true,
        displayOptions: {
          velocityType: 'Wiatr',
          position: 'bottomleft',
          emptyString: 'Brak danych o wietrze',
          angleConvention: 'bearingCW',
          displayPosition: 'bottomleft',
          displayEmptyString: 'Brak danych o wietrze',
          speedUnit: 'm/s',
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

  private syncGios(stations: GiosStation[], show: boolean): void {
    const L = this.L;
    const map = this.map;
    if (!L || !map) return;

    if (this.giosLayer) {
      map.removeLayer(this.giosLayer);
      this.giosLayer = null;
    }
    if (!show || !stations || stations.length === 0) return;

    const group = L.layerGroup();
    for (const st of stations) {
      const color = giosIndexColor(st.index);
      const marker = L.circleMarker([st.lat, st.lon], {
        pane: 'markersPane',
        radius: 5,
        color: '#0f172a',
        weight: 1,
        fillColor: color,
        fillOpacity: 0.9,
      });
      const pmParts: string[] = [];
      if (st.pm25 !== null && st.pm25 !== undefined) pmParts.push(`PM2.5: <strong>${st.pm25} µg/m³</strong>`);
      if (st.pm10 !== null && st.pm10 !== undefined) pmParts.push(`PM10: <strong>${st.pm10} µg/m³</strong>`);
      const timeStr = st.time ? `<br><span style="color:#94a3b8;font-size:11px">Pomiar: ${this.formatMeasurementTime(st.time)}</span>` : '';
      marker.bindPopup(
        `<strong>${st.name}</strong><br>` +
          `<span style="color:#64748b">${st.city || ''}</span><br>` +
          `Indeks: <strong>${st.index || 'brak danych'}</strong>` +
          (pmParts.length ? `<br>${pmParts.join(' · ')}` : '') +
          timeStr,
      );
      marker.bindTooltip(`${st.name}: ${st.index || 'brak danych'}`, { direction: 'top' });
      marker.addTo(group);
    }
    group.addTo(map);
    this.giosLayer = group;
  }

  private renderMarkers(
    locations: { id: string; name: string; voivodeship: string; temp: number | null }[],
    selected: { id: string; name: string } | null,
  ): void {
    const L = this.L;
    if (!L || !this.markerLayer) return;

    this.markerLayer.clearLayers();

    for (const loc of locations) {
      const coords = CITY_COORDS[normalizeName(loc.name)];
      if (!coords) continue;

      const isSelected = selected?.id === loc.id;
      const color = loc.temp !== null ? this.tempColor(Number(loc.temp)) : '#94a3b8';

      const marker = L.circleMarker(coords, {
        pane: 'markersPane',
        radius: isSelected ? 9 : 6,
        color: isSelected ? '#ffffff' : '#0f172a',
        weight: isSelected ? 3 : 1.5,
        fillColor: color,
        fillOpacity: 0.95,
      });

      const tempTxt = loc.temp !== null && loc.temp !== undefined ? `${loc.temp}°C` : 'brak odczytu';
      marker.bindPopup(
        `<strong>${loc.name}</strong><br>` +
          `<span style="color:#64748b">${loc.voivodeship || ''}</span><br>` +
          `Temperatura: <strong>${tempTxt}</strong>`,
      );
      marker.bindTooltip(`${loc.name}: ${tempTxt}`, { direction: 'top' });
      marker.addTo(this.markerLayer);
    }
  }

  private recenter(selected: { id: string; name: string } | null): void {
    const map = this.map;
    if (!map || !selected) return;
    const coords = CITY_COORDS[normalizeName(selected.name)];
    if (coords) {
      const targetZoom = Math.max(map.getZoom(), 8);
      map.setView(coords, targetZoom, { animate: true });
    }
  }

  formatUpdated(iso: string): string {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
  }

  formatMeasurementTime(iso: string): string {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleString('pl-PL', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  private aqiLevelLabel(aqi: number): string {
    if (aqi <= 20) return 'bardzo dobra';
    if (aqi <= 40) return 'dobra';
    if (aqi <= 60) return 'umiarkowana';
    if (aqi <= 80) return 'dostateczna';
    if (aqi <= 100) return 'zła';
    return 'bardzo zła';
  }

  private onMapClick(lat: number, lon: number): void {
    const L = this.L;
    const map = this.map;
    if (!L || !map) return;

    const popup = L.popup({ maxWidth: 280 })
      .setLatLng([lat, lon])
      .setContent('<div style="min-width:170px;font-size:12px">Ładowanie danych dla punktu…</div>')
      .openOn(map);

    this.weather.getPointData(lat, lon).subscribe({
      next: (d) => {
        if (this.map && popup.isOpen()) popup.setContent(this.pointPopupHtml(d));
      },
      error: () => {
        if (this.map && popup.isOpen()) {
          popup.setContent('<div style="font-size:12px">Nie udało się pobrać danych dla tego punktu.</div>');
        }
      },
    });
  }

  private pointPopupHtml(d: PointWeather): string {
    const row = (label: string, value: string | number | null, unit = ''): string => {
      const val = value === null || value === undefined ? '—' : `${value}${unit}`;
      return `<div style="display:flex;justify-content:space-between;gap:16px"><span style="color:#64748b">${label}</span><strong style="color:#0f172a">${val}</strong></div>`;
    };
    const aqiVal =
      d.aqi !== null && d.aqi !== undefined ? `${d.aqi} (${this.aqiLevelLabel(d.aqi)})` : null;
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
}
