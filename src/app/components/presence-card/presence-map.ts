import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterNextRender, effect, inject, viewChild } from '@angular/core';
import type * as Leaflet from 'leaflet';
import { Telemetry } from '../../services/telemetry';

function esc(s: string): string {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);
}
function fmtDist(m: number): string {
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`;
}
/** „Ile temu" po polsku dla ostatniej znanej pozycji. */
function ago(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return '';
  const min = Math.round(ms / 60_000);
  if (min < 1) return 'przed chwilą';
  if (min < 60) return `${min} min temu`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h temu`;
  return `${Math.round(h / 24)} dni temu`;
}

/**
 * Mapa rodziny (Leaflet): geofence domowy (okrąg) + pinezki osób, które udostępniają pozycję.
 * Dane na żywo z telemetrii (migawka obecności). Działa tylko w przeglądarce (dynamiczny import).
 */
@Component({
  selector: 'app-presence-map',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="relative">
      <div #mapEl class="w-full h-[46vh] min-h-[16rem] max-h-[32rem] rounded-xl overflow-hidden border border-slate-800 bg-slate-950 z-0"></div>
      @if (!anyPin()) {
        <div class="absolute inset-x-0 bottom-0 p-2 text-center text-[11px] text-slate-400 bg-slate-950/70 pointer-events-none">Nikt nie udostępnia pozycji — na mapie widać tylko dom. Udostępnianie włącza się w aplikacji.</div>
      } @else if (anyStale()) {
        <div class="absolute inset-x-0 bottom-0 p-2 text-center text-[11px] text-slate-400 bg-slate-950/70 pointer-events-none"><span class="text-rose-400">●</span> czerwona pinezka = ostatnie znane miejsce (osoba nie udostępnia już pozycji)</div>
      }
    </div>
  `,
})
export class PresenceMap {
  readonly telemetry = inject(Telemetry);
  private readonly mapEl = viewChild<ElementRef<HTMLDivElement>>('mapEl');
  private leaflet: typeof Leaflet | null = null;
  private map: Leaflet.Map | null = null;
  private peopleLayer: Leaflet.LayerGroup | null = null;
  private homeLayer: Leaflet.LayerGroup | null = null;

  /** Czy ktokolwiek jest na mapie — udostępnia TERAZ albo ma ostatnią znaną pozycję. */
  anyPin(): boolean {
    return (this.telemetry.presence()?.people ?? []).some((p) => (p.sharing && p.lat != null) || p.lastLat != null);
  }
  /** Czy jest choć jedna „stara" pozycja (ktoś przestał udostępniać) — do legendy. */
  anyStale(): boolean {
    return (this.telemetry.presence()?.people ?? []).some((p) => !(p.sharing && p.lat != null) && p.lastLat != null);
  }

  constructor() {
    afterNextRender(() => void this.init());
    effect(() => {
      this.telemetry.presence(); // zależność: przerysuj przy zmianie obecności
      this.render();
    });
    inject(DestroyRef).onDestroy(() => {
      this.map?.remove();
      this.map = null;
    });
  }

  private async init(): Promise<void> {
    const el = this.mapEl()?.nativeElement;
    if (!el || this.map) return;
    const mod = await import('leaflet');
    this.leaflet = ((mod as unknown as { default?: typeof Leaflet }).default ?? mod) as typeof Leaflet;
    const L = this.leaflet;
    const home = this.telemetry.presence()?.home;
    this.map = L.map(el, { zoomControl: true, attributionControl: true }).setView(home ? [home.lat, home.lon] : [52.1, 19.4], home ? 14 : 6);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      className: 'osm-dark',
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(this.map);
    this.map.getContainer().style.background = '#0b1220';
    setTimeout(() => this.map?.invalidateSize(), 60);
    this.render();
  }

  private render(): void {
    if (!this.map || !this.leaflet) return;
    const L = this.leaflet;
    const snap = this.telemetry.presence();

    this.homeLayer?.remove();
    this.homeLayer = L.layerGroup();
    const home = snap?.home;
    if (home) {
      L.circle([home.lat, home.lon], { radius: home.radiusM, color: '#10b981', weight: 1, fillColor: '#10b981', fillOpacity: 0.12 }).addTo(this.homeLayer);
      L.circleMarker([home.lat, home.lon], { radius: 6, color: '#fff', weight: 2, fillColor: '#10b981', fillOpacity: 1 }).bindTooltip('Dom').addTo(this.homeLayer);
    }
    this.homeLayer.addTo(this.map);

    this.peopleLayer?.remove();
    this.peopleLayer = L.layerGroup();
    for (const p of snap?.people ?? []) {
      const live = p.sharing && p.lat != null && p.lon != null;
      // Gdy nie udostępnia teraz — pokaż ostatnią znaną pozycję (czerwona pinezka).
      const lat = live ? p.lat : p.lastLat;
      const lon = live ? p.lon : p.lastLon;
      if (lat == null || lon == null) continue;
      const stale = !live;
      const color = stale ? '#ef4444' : p.home ? '#10b981' : '#f59e0b';
      const opacity = stale ? 0.9 : 1;
      const tip = stale
        ? `${esc(p.name)} — ostatnie znane miejsce${p.lastFix ? ` (${ago(p.lastFix)})` : ''} · nie udostępnia pozycji`
        : `${esc(p.name)} — ${p.home ? 'w domu' : 'poza domem'}${p.distanceM != null ? ` · ${fmtDist(p.distanceM)} od domu` : ''}`;
      L.marker([lat, lon], {
        opacity,
        icon: L.divIcon({
          className: '',
          html: `<span style="display:inline-block;padding:1px 6px;border-radius:9px;background:${color};color:${stale ? '#fff' : '#0b1220'};font:700 11px sans-serif;border:2px solid #0b1220;white-space:nowrap${stale ? ';opacity:.92' : ''}">${esc(p.name)}</span>`,
          iconSize: [44, 18],
          iconAnchor: [22, 9],
        }),
      })
        .bindTooltip(tip)
        .addTo(this.peopleLayer);
    }
    this.peopleLayer.addTo(this.map);
  }
}
