import { ChangeDetectionStrategy, Component, PLATFORM_ID, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Icon } from '../../utils/icon';
import { HelpIcon } from '../help-icon/help-icon';
import { PresenceMap } from '../presence-card/presence-map';
import {
  DEFAULT_PRESENCE_CONFIG,
  DEFAULT_HOME_RADIUS_M,
  MIN_HOME_RADIUS_M,
  MAX_HOME_RADIUS_M,
  MAX_PRESENCE_TIMEOUT_MIN,
  type PresenceConfig,
  type PresenceSnapshot,
} from '../../models/presence.models';

/**
 * Ustawienia obecności: podsieć domowa (wariant sieciowy), geofence GPS (środek + promień),
 * timeout ciszy, mapa rodziny i podgląd „kto jest w domu”.
 */
@Component({
  selector: 'app-presence-settings',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, HelpIcon, PresenceMap],
  template: `
    <div class="space-y-5">
      <div class="p-5 rounded-2xl bg-slate-900/60 border border-slate-800 space-y-4">
        <div class="flex items-center gap-2">
          <mat-icon class="text-base !w-5 !h-5 text-emerald-400">home_pin</mat-icon>
          <h3 class="text-lg font-bold text-white">Obecność domowników</h3>
          <app-help-icon topic="presence" />
        </div>
        <p class="text-xs text-slate-400">Dom rozpoznawany po sieci: telefon w zasięgu domowego Wi‑Fi = w domu, spoza niej = poza domem.</p>

        <div class="space-y-2">
          <label class="lbl">Podsieci domowe (LAN)</label>
          @for (c of cfg().homeCidrs; track c) {
            <div class="flex items-center gap-2">
              <code class="px-2 py-1 rounded bg-slate-950 text-emerald-300 text-xs">{{ c }}</code>
              <button (click)="removeCidr(c)" class="text-rose-400 hover:text-rose-300 cursor-pointer" aria-label="Usuń"><mat-icon class="text-sm !w-4 !h-4">close</mat-icon></button>
            </div>
          }
          @if (!cfg().homeCidrs.length) { <div class="text-[11px] text-amber-300">Brak — obecność jest wyłączona.</div> }
          <div class="flex flex-wrap items-center gap-2">
            <input class="field !w-auto" [value]="newCidr()" (input)="newCidr.set(val($event))" (keydown.enter)="addCidr()" placeholder="Zakres sieci (CIDR)" />
            <button (click)="addCidr()" class="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-200 text-xs cursor-pointer">Dodaj</button>
            <button (click)="useCurrent()" class="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs cursor-pointer flex items-center gap-1"><mat-icon class="text-sm !w-4 !h-4">wifi</mat-icon>Użyj mojej sieci</button>
          </div>
        </div>

        <div class="space-y-1">
          <label class="lbl">Czas do „poza domem” przy ciszy (min)</label>
          <div class="flex flex-wrap items-center gap-2">
            <input type="number" min="0" [max]="maxTimeout" step="5" class="field !w-24" [value]="cfg().awayTimeoutMin" (input)="setAwayTimeout(val($event))" />
            <span class="text-[11px] text-slate-500">0 = nigdy (bezpiecznie: „poza domem” dopiero po realnym połączeniu spoza domu).</span>
          </div>
        </div>

        <div class="space-y-2 border-t border-slate-800 pt-3">
          <label class="lbl flex items-center gap-2">Geofence domowy (GPS)
            @if (homeSet()) { <span class="text-[11px] text-emerald-400">ustawiony</span> } @else { <span class="text-[11px] text-slate-500">nie ustawiony</span> }
          </label>
          <div class="flex flex-wrap items-center gap-2">
            <input type="number" step="0.00001" class="field !w-36" [value]="cfg().homeLat ?? ''" (input)="setLat(val($event))" placeholder="szer. (lat)" />
            <input type="number" step="0.00001" class="field !w-36" [value]="cfg().homeLon ?? ''" (input)="setLon(val($event))" placeholder="dł. (lon)" />
            <button (click)="useAutomationsLocation()" class="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-200 text-xs cursor-pointer">Z automatyzacji</button>
            <button (click)="useBrowserLocation()" class="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs cursor-pointer flex items-center gap-1"><mat-icon class="text-sm !w-4 !h-4">my_location</mat-icon>Moja pozycja</button>
            @if (homeSet()) { <button (click)="clearHome()" class="text-rose-400 hover:text-rose-300 text-xs cursor-pointer">wyczyść</button> }
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <label class="text-[11px] text-slate-400">Promień</label>
            <input type="range" [min]="minRadius" [max]="maxRadius" step="10" [value]="cfg().homeRadiusM ?? defaultRadius" (input)="setRadius(val($event))" class="w-40" aria-label="Promień geofence" />
            <span class="text-xs text-slate-200 font-mono">{{ cfg().homeRadiusM ?? defaultRadius }} m</span>
          </div>
          <span class="block text-[11px] text-slate-500">Aplikacja wejdzie/wyjdzie z tego obszaru → pewne „w domu/poza". Pozycję na mapę każdy włącza u siebie w aplikacji.</span>
        </div>

        <div class="space-y-2 border-t border-slate-800 pt-3">
          <label class="lbl">Domowe Wi‑Fi (telefon w aplikacji)</label>
          <span class="block text-[11px] text-slate-500">Telefon podłączony do tej sieci = „w domu”. BSSID (adres MAC access pointa) jest pewniejszy niż sama nazwa (SSID), bo nazwę łatwo podrobić.</span>

          <div class="space-y-1">
            <label class="text-[11px] text-slate-400">Nazwy sieci (SSID)</label>
            @for (s of cfg().homeSsids; track s) {
              <div class="flex items-center gap-2">
                <code class="px-2 py-1 rounded bg-slate-950 text-emerald-300 text-xs">{{ s }}</code>
                <button (click)="removeSsid(s)" class="text-rose-400 hover:text-rose-300 cursor-pointer" aria-label="Usuń"><mat-icon class="text-sm !w-4 !h-4">close</mat-icon></button>
              </div>
            }
            <div class="flex flex-wrap items-center gap-2">
              <input class="field !w-auto" [value]="newSsid()" (input)="newSsid.set(val($event))" (keydown.enter)="addSsid()" placeholder="np. DomWiFi" />
              <button (click)="addSsid()" class="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-200 text-xs cursor-pointer">Dodaj</button>
            </div>
          </div>

          <div class="space-y-1">
            <label class="text-[11px] text-slate-400">Adresy AP (BSSID)</label>
            @for (bs of cfg().homeBssids; track bs) {
              <div class="flex items-center gap-2">
                <code class="px-2 py-1 rounded bg-slate-950 text-sky-300 text-xs">{{ bs }}</code>
                <button (click)="removeBssid(bs)" class="text-rose-400 hover:text-rose-300 cursor-pointer" aria-label="Usuń"><mat-icon class="text-sm !w-4 !h-4">close</mat-icon></button>
              </div>
            }
            <div class="flex flex-wrap items-center gap-2">
              <input class="field !w-auto" [value]="newBssid()" (input)="newBssid.set(val($event))" (keydown.enter)="addBssid()" placeholder="np. a4:c1:38:xx:xx:xx" />
              <button (click)="addBssid()" class="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-200 text-xs cursor-pointer">Dodaj</button>
            </div>
          </div>
        </div>

        <div class="flex items-center gap-3">
          <button (click)="save()" [disabled]="saving()" class="px-4 py-2 rounded-lg bg-fuchsia-600 text-white text-sm font-semibold cursor-pointer disabled:opacity-50">Zapisz</button>
          @if (msg()) { <span class="text-emerald-400 text-xs">{{ msg() }}</span> }
          @if (err()) { <span class="text-rose-400 text-xs">{{ err() }}</span> }
        </div>
      </div>

      @if (snap(); as s) {
        <div class="p-5 rounded-2xl bg-slate-900/60 border border-slate-800 space-y-2">
          <div class="flex items-center gap-2">
            <mat-icon class="text-base !w-5 !h-5 text-cyan-400">groups</mat-icon>
            <h4 class="font-bold text-white">Kto jest w domu</h4>
            <span class="text-xs text-slate-400">{{ s.anyoneHome ? s.homeCount + ' w domu' : 'nikogo nie ma' }}</span>
          </div>
          @if (!s.configured) { <div class="text-[11px] text-amber-300">Ustaw podsieć domową powyżej, by włączyć wykrywanie.</div> }
          <div class="flex flex-wrap gap-2">
            @for (p of s.people; track p.accountId) {
              <span class="px-2.5 py-1 rounded-lg text-xs flex items-center gap-1"
                [class.bg-emerald-600]="p.home" [class.text-white]="p.home"
                [class.bg-slate-800]="!p.home" [class.text-slate-300]="!p.home">
                <mat-icon class="text-xs !w-3.5 !h-3.5">{{ p.home ? 'home' : p.seen ? 'logout' : 'help' }}</mat-icon>{{ p.name }}
              </span>
            }
            @if (!s.people.length) { <span class="text-[11px] text-slate-500">Brak kont.</span> }
          </div>
        </div>
      }

      <div class="p-5 rounded-2xl bg-slate-900/60 border border-slate-800 space-y-2">
        <div class="flex items-center gap-2">
          <mat-icon class="text-base !w-5 !h-5 text-cyan-400">map</mat-icon>
          <h4 class="font-bold text-white">Mapa rodziny</h4>
        </div>
        <app-presence-map />
      </div>
    </div>
  `,
})
export class PresenceSettings {
  private readonly http = inject(HttpClient);
  readonly cfg = signal<PresenceConfig>({ ...DEFAULT_PRESENCE_CONFIG });
  readonly snap = signal<PresenceSnapshot | null>(null);
  readonly newCidr = signal('');
  readonly newSsid = signal('');
  readonly newBssid = signal('');
  readonly saving = signal(false);
  readonly msg = signal<string | null>(null);
  readonly err = signal<string | null>(null);
  readonly maxTimeout = MAX_PRESENCE_TIMEOUT_MIN;
  readonly minRadius = MIN_HOME_RADIUS_M;
  readonly maxRadius = MAX_HOME_RADIUS_M;
  readonly defaultRadius = DEFAULT_HOME_RADIUS_M;

  constructor() {
    if (isPlatformBrowser(inject(PLATFORM_ID))) void this.load();
  }

  val(e: Event): string { return (e.target as HTMLInputElement).value; }

  private async load(): Promise<void> {
    try {
      const [cfg, snap] = await Promise.all([
        firstValueFrom(this.http.get<PresenceConfig>('/api/presence/config')),
        firstValueFrom(this.http.get<PresenceSnapshot>('/api/presence')),
      ]);
      this.cfg.set({
        homeCidrs: cfg.homeCidrs ?? [],
        awayTimeoutMin: cfg.awayTimeoutMin ?? 0,
        homeLat: cfg.homeLat ?? null,
        homeLon: cfg.homeLon ?? null,
        homeRadiusM: cfg.homeRadiusM ?? DEFAULT_HOME_RADIUS_M,
        homeSsids: cfg.homeSsids ?? [],
        homeBssids: cfg.homeBssids ?? [],
      });
      this.snap.set(snap);
    } catch {
      /* brak danych — pokazujemy puste */
    }
  }

  addCidr(): void {
    const v = this.newCidr().trim();
    if (!v || this.cfg().homeCidrs.includes(v)) { this.newCidr.set(''); return; }
    this.cfg.update((c) => ({ ...c, homeCidrs: [...c.homeCidrs, v] }));
    this.newCidr.set('');
  }
  removeCidr(v: string): void {
    this.cfg.update((c) => ({ ...c, homeCidrs: c.homeCidrs.filter((x) => x !== v) }));
  }
  addSsid(): void {
    const v = this.newSsid().trim();
    if (!v || this.cfg().homeSsids.includes(v)) { this.newSsid.set(''); return; }
    this.cfg.update((c) => ({ ...c, homeSsids: [...c.homeSsids, v] }));
    this.newSsid.set('');
  }
  removeSsid(v: string): void {
    this.cfg.update((c) => ({ ...c, homeSsids: c.homeSsids.filter((x) => x !== v) }));
  }
  addBssid(): void {
    const v = this.newBssid().trim();
    // Serwer normalizuje (małe litery, „-" → „:"); tu tylko unikamy oczywistych duplikatów.
    const norm = v.toLowerCase().replace(/-/g, ':');
    if (!v || this.cfg().homeBssids.some((x) => x.toLowerCase() === norm)) { this.newBssid.set(''); return; }
    this.cfg.update((c) => ({ ...c, homeBssids: [...c.homeBssids, v] }));
    this.newBssid.set('');
  }
  removeBssid(v: string): void {
    this.cfg.update((c) => ({ ...c, homeBssids: c.homeBssids.filter((x) => x !== v) }));
  }
  setAwayTimeout(v: string): void {
    this.cfg.update((c) => ({ ...c, awayTimeoutMin: Math.max(0, Math.min(this.maxTimeout, Math.round(Number(v) || 0))) }));
  }

  // --- geofence GPS ---
  homeSet(): boolean {
    const c = this.cfg();
    return c.homeLat != null && c.homeLon != null;
  }
  setLat(v: string): void {
    const n = Number(v);
    this.cfg.update((c) => ({ ...c, homeLat: v.trim() === '' || !Number.isFinite(n) ? null : n }));
  }
  setLon(v: string): void {
    const n = Number(v);
    this.cfg.update((c) => ({ ...c, homeLon: v.trim() === '' || !Number.isFinite(n) ? null : n }));
  }
  setRadius(v: string): void {
    this.cfg.update((c) => ({ ...c, homeRadiusM: Math.round(Number(v) || this.defaultRadius) }));
  }
  clearHome(): void {
    this.cfg.update((c) => ({ ...c, homeLat: null, homeLon: null }));
  }
  async useAutomationsLocation(): Promise<void> {
    this.err.set(null);
    try {
      const r = await firstValueFrom(this.http.get<{ location?: { lat: number; lon: number } | null }>('/api/automations'));
      if (r.location) this.cfg.update((c) => ({ ...c, homeLat: r.location!.lat, homeLon: r.location!.lon }));
      else this.err.set('Automatyzacje nie mają ustawionej lokalizacji.');
    } catch {
      this.err.set('Nie udało się pobrać lokalizacji z automatyzacji.');
    }
  }
  useBrowserLocation(): void {
    this.err.set(null);
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      this.err.set('Przeglądarka nie udostępnia lokalizacji.');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => this.cfg.update((c) => ({ ...c, homeLat: Number(pos.coords.latitude.toFixed(6)), homeLon: Number(pos.coords.longitude.toFixed(6)) })),
      () => this.err.set('Nie udało się odczytać pozycji z przeglądarki (brak zgody?).'),
      { enableHighAccuracy: true, timeout: 8000 },
    );
  }

  async useCurrent(): Promise<void> {
    this.err.set(null);
    try {
      const r = await firstValueFrom(this.http.get<{ ip: string; cidr: string | null }>('/api/presence/suggest'));
      if (r.cidr && !this.cfg().homeCidrs.includes(r.cidr)) this.cfg.update((c) => ({ ...c, homeCidrs: [...c.homeCidrs, r.cidr as string] }));
      else if (!r.cidr) this.err.set('Nie udało się rozpoznać adresu (to nie jest IPv4).');
    } catch {
      this.err.set('Nie udało się pobrać bieżącej sieci.');
    }
  }

  async save(): Promise<void> {
    this.saving.set(true);
    this.msg.set(null);
    this.err.set(null);
    try {
      const r = await firstValueFrom(this.http.put<{ success: boolean; config: PresenceConfig }>('/api/presence/config', this.cfg()));
      this.cfg.set(r.config);
      this.msg.set('Zapisano.');
      await this.load();
    } catch (e) {
      this.err.set(e instanceof HttpErrorResponse && e.status === 403 ? 'Tylko administrator może zmieniać te ustawienia.' : 'Nie udało się zapisać.');
    } finally {
      this.saving.set(false);
    }
  }
}
