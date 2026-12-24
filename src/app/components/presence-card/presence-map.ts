import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterNextRender, effect, inject, viewChild } from '@angular/core';
import type * as Leaflet from 'leaflet';
import { Telemetry } from '../../services/telemetry';

function esc(s: string): string {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);
}
function fmtDist(m: number): string {
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`;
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
      @if (!anySharing()) {
        <div class="absolute inset-x-0 bottom-0 p-2 text-center text-[11px] text-slate-400 bg-slate-950/70 pointer-events-none">Nikt nie udostępnia pozycji — na mapie widać tylko dom. Udostępnianie włącza się w aplikacji.</div>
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

  anySharing(): boolean {
    return (this.telemetry.presence()?.people ?? []).some((p) => p.sharing && p.lat != null);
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
      if (!p.sharing || p.lat == null || p.lon == null) continue;
      const color = p.home ? '#10b981' : '#f59e0b';
      L.marker([p.lat, p.lon], {
        icon: L.divIcon({
          className: '',
          html: `<span style="display:inline-block;padding:1px 6px;border-radius:9px;background:${color};color:#0b1220;font:700 11px sans-serif;border:2px solid #0b1220;white-space:nowrap">${esc(p.name)}</span>`,
          iconSize: [44, 18],
          iconAnchor: [22, 9],
        }),
      })
        .bindTooltip(`${esc(p.name)} — ${p.home ? 'w domu' : 'poza domem'}${p.distanceM != null ? ` · ${fmtDist(p.distanceM)} od domu` : ''}`)
        .addTo(this.peopleLayer);
    }
    this.peopleLayer.addTo(this.map);
  }
}
