import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  PLATFORM_ID,
  effect,
  inject,
  input,
  viewChild,
} from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import type * as LeafletNS from 'leaflet';
import { Weather } from '../../services/weather';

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

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-weather-map',
  template: `
    <div class="rounded-xl overflow-hidden border border-slate-800 relative">
      <div #mapContainer class="w-full h-[28rem] bg-slate-950"></div>

      @if (weather.isLoadingTemperatureGrid() && weather.temperatureGrid().length === 0) {
        <div class="absolute inset-0 flex items-center justify-center bg-slate-950/70 text-xs text-slate-300 z-[500] pointer-events-none">
          Ładowanie siatki temperatur (Open-Meteo)…
        </div>
      }
    </div>

    <!-- Legenda heatmapy temperatury + atrybucja źródeł -->
    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mt-2.5 text-[11px] text-slate-400">
      <div class="flex items-center gap-2">
        <span class="font-semibold text-slate-300">Temperatura:</span>
        <span>−15°C</span>
        <span
          class="inline-block h-2.5 w-40 rounded-full border border-slate-700"
          style="background: linear-gradient(to right, #3b82f6 0%, #06b6d4 20%, #22c55e 40%, #eab308 60%, #f97316 80%, #ef4444 100%);"
        ></span>
        <span>+40°C</span>
      </div>
      <div class="font-mono text-slate-500">
        Mapa: © OpenStreetMap · Heatmapa: Open-Meteo (CC BY 4.0)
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

  private L: typeof LeafletNS | null = null;
  private map: LeafletNS.Map | null = null;
  private heatLayer: LeafletNS.Layer | null = null;
  private markerLayer: LeafletNS.LayerGroup | null = null;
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
        // Kontener mógł zmienić rozmiar, gdy był ukryty — przelicz wymiary.
        setTimeout(() => this.map?.invalidateSize(), 150);
      }
    });

    // Aktualizacja warstw przy zmianie danych (siatka temperatur, wybrana lokalizacja, katalog).
    effect(() => {
      const grid = this.weather.temperatureGrid();
      const selected = this.weather.selectedLocation();
      const locations = this.weather.locations();
      if (this.map && this.L) {
        this.renderHeat(grid);
        this.renderMarkers(locations, selected);
        this.recenter(selected);
      }
    });
  }

  ngOnDestroy(): void {
    if (this.map) {
      this.map.remove();
      this.map = null;
    }
    this.heatLayer = null;
    this.markerLayer = null;
  }

  private async initMap(container: HTMLDivElement): Promise<void> {
    try {
      const leafletMod = await import('leaflet');
      const L = ((leafletMod as unknown as { default?: typeof LeafletNS }).default ??
        leafletMod) as typeof LeafletNS;
      // Wtyczka heatmapy dokłada L.heatLayer do tej samej instancji Leaflet.
      await import('leaflet.heat');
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

      this.map = map;
      this.markerLayer = L.layerGroup().addTo(map);

      setTimeout(() => map.invalidateSize(), 150);

      // Pierwsze renderowanie z aktualnym stanem.
      this.renderHeat(this.weather.temperatureGrid());
      this.renderMarkers(this.weather.locations(), this.weather.selectedLocation());
      this.recenter(this.weather.selectedLocation());

      // Jeśli siatka jeszcze nie pobrana — pobierz.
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

  private renderHeat(grid: { lat: number; lon: number; temp: number }[]): void {
    const L = this.L;
    const map = this.map;
    if (!L || !map) return;

    if (this.heatLayer) {
      map.removeLayer(this.heatLayer);
      this.heatLayer = null;
    }
    if (!grid || grid.length === 0) return;

    const points = grid.map((p) => [p.lat, p.lon, this.tempToIntensity(p.temp)] as [number, number, number]);

    // L.heatLayer pochodzi z wtyczki leaflet.heat (typy w @types/leaflet.heat).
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
    this.heatLayer = heat;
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
}
