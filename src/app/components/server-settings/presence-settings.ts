import { ChangeDetectionStrategy, Component, PLATFORM_ID, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Icon } from '../../utils/icon';
import { HelpIcon } from '../help-icon/help-icon';
import { DEFAULT_PRESENCE_CONFIG, MAX_PRESENCE_TIMEOUT_MIN, type PresenceConfig, type PresenceSnapshot } from '../../models/presence.models';

/**
 * Ustawienia obecności (geofencing sieciowy): podsieć domowa (LAN), timeout ciszy,
 * podgląd „kto jest w domu”. Wykrywanie działa dopiero po podaniu podsieci.
 */
@Component({
  selector: 'app-presence-settings',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, HelpIcon],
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
            <input class="field !w-auto" [value]="newCidr()" (input)="newCidr.set(val($event))" (keydown.enter)="addCidr()" placeholder="np. 10.0.0.0/24" />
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
    </div>
  `,
})
export class PresenceSettings {
  private readonly http = inject(HttpClient);
  readonly cfg = signal<PresenceConfig>({ ...DEFAULT_PRESENCE_CONFIG });
  readonly snap = signal<PresenceSnapshot | null>(null);
  readonly newCidr = signal('');
  readonly saving = signal(false);
  readonly msg = signal<string | null>(null);
  readonly err = signal<string | null>(null);
  readonly maxTimeout = MAX_PRESENCE_TIMEOUT_MIN;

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
      this.cfg.set({ homeCidrs: cfg.homeCidrs ?? [], awayTimeoutMin: cfg.awayTimeoutMin ?? 0 });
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
  setAwayTimeout(v: string): void {
    this.cfg.update((c) => ({ ...c, awayTimeoutMin: Math.max(0, Math.min(this.maxTimeout, Math.round(Number(v) || 0))) }));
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
