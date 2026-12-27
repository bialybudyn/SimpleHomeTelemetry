import { ChangeDetectionStrategy, Component, OnDestroy, computed, inject, output, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Icon } from '../../utils/icon';
import type { Device, TvBrand } from '../../models/telemetry.models';

export interface DiscoveredTv {
  ip: string;
  brand: TvBrand;
  api: string;
  name: string;
  model?: string;
  mac?: string;
  needs_pairing: boolean;
  device_id?: string | null;
}

interface PairSession {
  id: string;
  pin_format?: 'digits4' | 'hex6';
  status: 'waiting_accept' | 'waiting_pin' | 'paired' | 'error';
  message: string;
  tv: DiscoveredTv;
  device?: Device;
}

type Step = 'find' | 'pairing' | 'done';

/**
 * Kreator parowania telewizora — ta sama procedura dla LG webOS (2014+) i Philips (Android TV i starsze):
 * wyszukanie → start parowania → akceptacja na ekranie (LG) albo PIN (Philips) → gotowe.
 */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-tv-pairing-modal',
  imports: [Icon],
  template: `
    <div class="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-slate-950/85 backdrop-blur-md" (click)="close()">
      <div
        class="w-full sm:max-w-xl bg-slate-900 border border-slate-800 rounded-t-3xl sm:rounded-3xl shadow-2xl flex flex-col max-h-[94vh]"
        (click)="$event.stopPropagation()"
        role="dialog"
        aria-label="Dodaj telewizor"
      >
        <div class="flex items-center justify-between gap-3 px-5 py-4 border-b border-slate-800">
          <div class="flex items-center gap-2.5">
            <div class="w-9 h-9 rounded-xl bg-violet-600/20 border border-violet-500/30 flex items-center justify-center text-violet-300">
              <mat-icon class="text-lg !w-5 !h-5">tv</mat-icon>
            </div>
            <div>
              <h2 class="text-sm font-bold text-white">Dodaj telewizor</h2>
              <p class="text-[11px] text-slate-400">LG webOS · Philips · każdy Android TV / Google TV</p>
            </div>
          </div>
          <button (click)="close()" class="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer" title="Zamknij">
            <mat-icon class="text-lg !w-5 !h-5">close</mat-icon>
          </button>
        </div>

        <div class="overflow-y-auto px-5 py-4 space-y-4 text-xs">
          <!-- Kroki -->
          <ol class="flex items-center gap-2 text-[11px] font-semibold">
            @for (s of steps; track s.key; let i = $index) {
              <li class="flex items-center gap-1.5" [class.text-violet-300]="step() === s.key" [class.text-slate-500]="step() !== s.key">
                <span class="w-5 h-5 rounded-full border flex items-center justify-center text-[10px]"
                  [class.border-violet-500]="step() === s.key" [class.border-slate-700]="step() !== s.key">{{ i + 1 }}</span>
                {{ s.label }}
              </li>
              @if (i < steps.length - 1) { <li class="flex-1 h-px bg-slate-800"></li> }
            }
          </ol>

          @switch (step()) {
            @case ('find') {
              <div class="space-y-3">
                <div class="flex items-center justify-between gap-2">
                  <p class="text-slate-300">Włącz telewizor i upewnij się, że jest w tej samej sieci co serwer.</p>
                  <button
                    (click)="discover()"
                    [disabled]="searching()"
                    class="shrink-0 flex items-center gap-1.5 px-3 py-2 rounded-lg bg-violet-600 hover:bg-violet-500 disabled:opacity-60 text-white font-bold cursor-pointer"
                  >
                    <mat-icon class="text-sm !w-4 !h-4" [class.animate-spin]="searching()">{{ searching() ? 'refresh' : 'search' }}</mat-icon>
                    {{ searching() ? 'Szukam…' : 'Wyszukaj' }}
                  </button>
                </div>

                @if (found().length) {
                  <ul class="space-y-2">
                    @for (tv of found(); track tv.ip) {
                      <li class="p-3 rounded-xl bg-slate-950/70 border border-slate-800 flex items-center justify-between gap-3">
                        <div class="min-w-0">
                          <div class="font-bold text-white truncate">{{ brandLabel(tv) }} {{ tv.model || tv.name }}</div>
                          <div class="text-[11px] text-slate-400 font-mono">{{ tv.ip }}{{ tv.mac ? ' · ' + tv.mac : '' }} · {{ apiLabel(tv) }}</div>
                        </div>
                        <button
                          (click)="startPairing(tv.ip)"
                          class="shrink-0 px-3 py-1.5 rounded-lg font-bold cursor-pointer"
                          [class.bg-emerald-600]="!tv.device_id"
                          [class.text-white]="!tv.device_id"
                          [class.bg-slate-800]="tv.device_id"
                          [class.text-slate-300]="tv.device_id"
                        >
                          {{ tv.device_id ? 'Sparuj ponownie' : 'Paruj' }}
                        </button>
                      </li>
                    }
                  </ul>
                } @else if (searched() && !searching()) {
                  <p class="p-3 rounded-xl bg-amber-950/30 border border-amber-800/40 text-amber-200">
                    Nie znaleziono telewizora. Wyłączony pilotem telewizor zwykle znika z sieci — włącz go i spróbuj ponownie albo wpisz adres IP poniżej.
                  </p>
                }

                <div class="pt-1 space-y-1.5">
                  <label for="tv-ip" class="text-[11px] font-semibold text-slate-400">Albo podaj adres IP telewizora (z listy klientów w routerze)</label>
                  <div class="flex gap-2">
                    <input
                      id="tv-ip"
                      [value]="manualIp()"
                      (input)="manualIp.set($any($event.target).value)"
                      (keydown.enter)="startPairing(manualIp())"
                      inputmode="decimal"
                      placeholder="Adres IP telewizora"
                      class="flex-1 min-w-0 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white font-mono focus:border-violet-500 outline-none"
                    />
                    <button
                      (click)="startPairing(manualIp())"
                      [disabled]="!manualIp().trim() || busy()"
                      class="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-white font-bold cursor-pointer"
                    >Paruj</button>
                  </div>
                </div>
              </div>
            }

            @case ('pairing') {
              @if (session(); as s) {
                <div class="space-y-3">
                  <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800">
                    <div class="font-bold text-white">{{ brandLabel(s.tv) }} {{ s.tv.model || s.tv.name }}</div>
                    <div class="text-[11px] text-slate-400 font-mono">{{ s.tv.ip }} · {{ apiLabel(s.tv) }}</div>
                  </div>

                  @if (s.status === 'waiting_accept') {
                    <div class="p-4 rounded-xl bg-violet-950/40 border border-violet-700/50 flex items-start gap-3">
                      <mat-icon class="text-violet-300 animate-pulse">settings_remote</mat-icon>
                      <div>
                        <div class="font-bold text-violet-100">Spójrz na telewizor</div>
                        <p class="text-violet-200/80 mt-0.5">{{ s.message }} Czekam do 90 sekund.</p>
                      </div>
                    </div>
                  }
                  @if (s.status === 'waiting_pin') {
                    <div class="p-4 rounded-xl bg-violet-950/40 border border-violet-700/50 space-y-3">
                      <p class="text-violet-100">{{ s.message }}</p>
                      <div class="flex gap-2">
                        <input
                          [value]="pin()"
                          (input)="onPinInput($event)"
                          (keydown.enter)="sendPin()"
                          [attr.inputmode]="hexMode() ? 'text' : 'numeric'"
                          [attr.maxlength]="pinLength()"
                          autocapitalize="characters"
                          autocomplete="one-time-code"
                          [placeholder]="hexMode() ? 'KOD' : 'PIN'"
                          aria-label="Kod z ekranu telewizora"
                          class="w-36 uppercase px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white font-mono text-lg tracking-[0.4em] text-center focus:border-violet-500 outline-none"
                        />
                        <button (click)="sendPin()" [disabled]="pin().length !== pinLength() || busy()" class="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-bold cursor-pointer">
                          Potwierdź
                        </button>
                      </div>
                    </div>
                  }
                  @if (s.status === 'error') {
                    <div class="p-3 rounded-xl bg-rose-950/40 border border-rose-700/50 text-rose-200 flex items-start gap-2">
                      <mat-icon class="text-rose-400 text-base !w-5 !h-5">error</mat-icon>
                      <span>{{ s.message }}</span>
                    </div>
                    <div class="flex gap-2">
                      <button (click)="startPairing(s.tv.ip)" class="px-3 py-2 rounded-lg bg-violet-600 hover:bg-violet-500 text-white font-bold cursor-pointer">Spróbuj ponownie</button>
                      <button (click)="step.set('find')" class="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-white font-bold cursor-pointer">Wróć</button>
                    </div>
                  }
                </div>
              }
            }

            @case ('done') {
              <div class="p-4 rounded-xl bg-emerald-950/40 border border-emerald-700/50 flex items-start gap-3">
                <mat-icon class="text-emerald-400">check_circle</mat-icon>
                <div>
                  <div class="font-bold text-emerald-100">Telewizor dodany</div>
                  <p class="text-emerald-200/80 mt-0.5">{{ session()?.message }} Kafelek pojawi się w sekcji Telewizory.</p>
                </div>
              </div>
              <button (click)="close()" class="w-full px-3 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold cursor-pointer">Gotowe</button>
            }
          }

          @if (error()) {
            <p class="p-3 rounded-xl bg-rose-950/40 border border-rose-700/50 text-rose-200">{{ error() }}</p>
          }

          <!-- Procedura parowania dla starszych i nowszych modeli -->
          <details class="rounded-xl bg-slate-950/50 border border-slate-800">
            <summary class="px-3 py-2.5 cursor-pointer font-semibold text-slate-300">Jak sparować telewizor — starsze i nowsze modele</summary>
            <div class="px-3 pb-3 space-y-3 text-slate-400 leading-relaxed">
              <div>
                <div class="font-bold text-slate-200">LG webOS (2014 i nowsze)</div>
                <ol class="list-decimal pl-4 space-y-0.5 mt-1">
                  <li>Telewizor włączony i w tej samej sieci (Wi-Fi albo kabel).</li>
                  <li>Wyszukaj albo podaj IP i kliknij <b>Paruj</b>.</li>
                  <li>Na ekranie pojawi się prośba o połączenie — zaakceptuj ją pilotem. Panel zapamięta klucz.</li>
                  <li>
                    Modele 2018+: włącz <i>Ustawienia → Ogólne → Urządzenia → Zewnętrzne urządzenia/LG Connect Apps</i>.
                    Do włączania z panelu: <i>Ogólne → Włączanie przez Wi-Fi / Mobile TV On</i>.
                  </li>
                  <li>webOS 2022+ (np. C2, G3) korzystają z połączenia szyfrowanego (port 3001) — panel przełącza się sam.</li>
                </ol>
              </div>
              <div>
                <div class="font-bold text-slate-200">Philips Android TV / Google TV (2016 i nowsze)</div>
                <ol class="list-decimal pl-4 space-y-0.5 mt-1">
                  <li>Kliknij <b>Paruj</b> — na ekranie pojawi się 4-cyfrowy PIN, wpisz go w panelu.</li>
                  <li>Do włączania z panelu: <i>Ustawienia → Sieć → Włączanie z Wi-Fi (WoWLAN)</i>, a w niektórych modelach także <i>Chromecast zawsze dostępny</i>.</li>
                  <li>Ambilight i lista aplikacji pojawią się na kafelku po pierwszym odczycie.</li>
                </ol>
              </div>
              <div>
                <div class="font-bold text-slate-200">Każdy Android TV / Google TV (Philips, Sony, TCL, Xiaomi, Hisense z Androidem…)</div>
                <ol class="list-decimal pl-4 space-y-0.5 mt-1">
                  <li>Gdy producent nie udostępnia własnego API, panel używa protokołu pilota Google TV (porty 6466/6467) — tego samego co aplikacja Google TV na telefonie.</li>
                  <li>Kliknij <b>Paruj</b> — na ekranie pojawi się 6-znakowy kod (cyfry i litery A–F), wpisz go w panelu.</li>
                  <li>Dostępne: zasilanie, głośność, aktywna aplikacja, wejścia HDMI, uruchamianie aplikacji, pilot. Do włączania z panelu telewizor musi zostać w sieci w czuwaniu (zwykle domyślnie, gdy działa Chromecast).</li>
                </ol>
              </div>
              <div>
                <div class="font-bold text-slate-200">Philips 2011–2015 (bez Androida)</div>
                <p class="mt-1">API JointSPACE na porcie 1925 działa bez parowania — panel doda telewizor od razu. Część modeli 2011–2013 wymaga włączenia JointSPACE kodem <span class="font-mono">5646877223</span> wpisanym pilotem na ekranie głównym.</p>
              </div>
              <div>
                <div class="font-bold text-slate-200">Starsze LG (NetCast 2011–2013) i telewizory bez sieci</div>
                <p class="mt-1">Nie są obsługiwane bezpośrednio. Stan włączenia i zużycie prądu da się mierzyć gniazdkiem Wi-Fi z pomiarem energii (Tuya/Sonoff).</p>
              </div>
            </div>
          </details>
        </div>
      </div>
    </div>
  `,
})
export class TvPairingModal implements OnDestroy {
  private readonly http = inject(HttpClient);

  readonly closed = output<void>();
  readonly paired = output<Device>();

  readonly steps: Array<{ key: Step; label: string }> = [
    { key: 'find', label: 'Znajdź' },
    { key: 'pairing', label: 'Paruj' },
    { key: 'done', label: 'Gotowe' },
  ];

  readonly step = signal<Step>('find');
  readonly searching = signal(false);
  readonly searched = signal(false);
  readonly busy = signal(false);
  readonly found = signal<DiscoveredTv[]>([]);
  readonly manualIp = signal('');
  readonly pin = signal('');
  readonly session = signal<PairSession | null>(null);
  readonly error = signal('');
  readonly hexMode = computed(() => this.session()?.pin_format === 'hex6');
  readonly pinLength = computed(() => (this.hexMode() ? 6 : 4));
  private poll: ReturnType<typeof setInterval> | null = null;

  constructor() {
    void this.discover();
  }

  ngOnDestroy(): void {
    this.stopPoll();
  }

  onPinInput(event: Event): void {
    const el = event.target as HTMLInputElement;
    const clean = el.value.toUpperCase().replace(this.hexMode() ? /[^0-9A-F]/g : /\D/g, '').slice(0, this.pinLength());
    el.value = clean;
    this.pin.set(clean);
  }

  brandLabel(tv: DiscoveredTv): string {
    return tv.brand === 'lg' ? 'LG' : tv.brand === 'philips' ? 'Philips' : '';
  }

  apiLabel(tv: DiscoveredTv): string {
    if (tv.brand === 'lg') return tv.api === 'wss' ? 'webOS (szyfrowane)' : 'webOS';
    if (tv.brand === 'androidtv') return 'Android TV (pilot Google TV)';
    return tv.api === '6' ? 'Android TV (JointSPACE 6)' : `JointSPACE ${tv.api}`;
  }

  async discover(): Promise<void> {
    this.searching.set(true);
    this.error.set('');
    try {
      const res = await firstValueFrom(this.http.get<{ tvs: DiscoveredTv[] }>('/api/tv/discover'));
      this.found.set(res.tvs ?? []);
    } catch {
      this.error.set('Wyszukiwanie nie powiodło się.');
    } finally {
      this.searching.set(false);
      this.searched.set(true);
    }
  }

  async startPairing(ip: string): Promise<void> {
    ip = ip.trim();
    if (!ip || this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    this.pin.set('');
    this.stopPoll();
    try {
      const res = await firstValueFrom(this.http.post<{ success: boolean; message?: string; session?: PairSession }>('/api/tv/pair/start', { ip }));
      if (!res.session) {
        this.error.set(res.message || 'Nie udało się rozpocząć parowania.');
        return;
      }
      this.applySession(res.session);
      if (res.session.status === 'waiting_accept') this.startPoll(res.session.id);
    } catch (err: unknown) {
      this.error.set((err as { error?: { message?: string } })?.error?.message || 'Nie udało się rozpocząć parowania.');
    } finally {
      this.busy.set(false);
    }
  }

  async sendPin(): Promise<void> {
    const s = this.session();
    if (!s || this.pin().length !== this.pinLength()) return;
    this.busy.set(true);
    try {
      const res = await firstValueFrom(this.http.post<{ session?: PairSession; message?: string }>(`/api/tv/pair/${s.id}/pin`, { pin: this.pin() }));
      if (res.session) this.applySession(res.session);
      else this.error.set(res.message || 'Parowanie nie powiodło się.');
    } catch (err: unknown) {
      this.error.set((err as { error?: { message?: string } })?.error?.message || 'Parowanie nie powiodło się.');
    } finally {
      this.busy.set(false);
    }
  }

  private applySession(s: PairSession): void {
    this.session.set(s);
    if (s.status === 'paired') {
      this.stopPoll();
      this.step.set('done');
      if (s.device) this.paired.emit(s.device);
    } else {
      this.step.set('pairing');
      if (s.status === 'error') this.stopPoll();
    }
  }

  private startPoll(id: string): void {
    this.poll = setInterval(async () => {
      try {
        const res = await firstValueFrom(this.http.get<{ session?: PairSession }>(`/api/tv/pair/${id}`));
        if (res.session) this.applySession(res.session);
      } catch {
        this.stopPoll();
        this.error.set('Sesja parowania wygasła — zacznij od nowa.');
      }
    }, 1500);
  }

  private stopPoll(): void {
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
  }

  close(): void {
    const s = this.session();
    if (s && s.status !== 'paired') void firstValueFrom(this.http.delete(`/api/tv/pair/${s.id}`)).catch(() => undefined);
    this.stopPoll();
    this.closed.emit();
  }
}
