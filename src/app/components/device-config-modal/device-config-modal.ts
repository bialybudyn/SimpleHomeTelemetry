import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, computed, inject, input, output, signal } from '@angular/core';
import { JsonPipe } from '@angular/common';
import { Icon } from '../../utils/icon';
import { Device, TuyaCloudStatus } from '../../models/telemetry.models';
import { SonoffDiagnostics, Telemetry } from '../../services/telemetry';

type Brand = 'sonoff' | 'tuya';

/**
 * Konfiguracja urządzeń Wi-Fi.
 * - Sonoff (eWeLink LAN): urządzenia ogłaszają się same przez mDNS; do sterowania potrzebny jest devicekey
 *   (import z konta eWeLink lub ręcznie).
 * - Tuya: import kodem QR z aplikacji Smart Life (Device ID, Local Key i mapa DP) lub ręcznie.
 */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-device-config-modal',
  imports: [Icon, JsonPipe],
  template: `
    <div class="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-950/85 backdrop-blur-md" role="dialog" aria-modal="true">
      <div class="w-full max-w-3xl bg-slate-900 border border-slate-800 rounded-3xl shadow-2xl overflow-hidden flex flex-col max-h-[94vh]">
        <!-- Nagłówek -->
        <div class="flex items-center justify-between gap-3 px-5 py-4 border-b border-slate-800">
          <div class="flex items-center gap-2">
            <mat-icon class="text-cyan-400">wifi</mat-icon>
            <h2 class="text-base font-bold text-white">Urządzenia Wi-Fi</h2>
          </div>
          <button (click)="closeModal.emit()" class="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer" aria-label="Zamknij">
            <mat-icon>close</mat-icon>
          </button>
        </div>

        <!-- Przełącznik marki -->
        <div class="flex gap-2 px-5 pt-4">
          @for (b of brands; track b.id) {
            <button
              (click)="setBrand(b.id)"
              class="px-4 py-2 rounded-xl text-xs font-bold border transition-all cursor-pointer"
              [class]="brand() === b.id ? 'bg-cyan-600 text-white border-cyan-500' : 'bg-slate-950 text-slate-400 border-slate-800 hover:text-white'"
            >
              {{ b.label }}
            </button>
          }
        </div>

        <div class="overflow-y-auto px-5 py-4 space-y-5 text-xs text-slate-300">
          @if (feedback(); as f) {
            <div class="p-3 rounded-xl border" [class]="f.ok ? 'bg-emerald-950/40 border-emerald-800 text-emerald-300' : 'bg-rose-950/40 border-rose-800 text-rose-300'">
              {{ f.message }}
            </div>
          }

          <!-- Lista urządzeń danej marki -->
          <section class="space-y-2">
            <h3 class="text-[11px] font-bold uppercase tracking-wider text-slate-400">Urządzenia</h3>
            @if (brandDevices().length === 0) {
              <p class="text-slate-500">
                @if (brand() === 'sonoff') {
                  Brak urządzeń Sonoff. Gniazdka w tej samej sieci pojawią się same po ogłoszeniu mDNS (zwykle w ciągu 2 minut).
                } @else {
                  Brak urządzeń Tuya. Zaimportuj je kodem QR albo dodaj ręcznie poniżej.
                }
              </p>
            }
            @for (d of brandDevices(); track d.ieee_address) {
              <button
                (click)="select(d)"
                class="w-full flex items-center justify-between gap-3 p-3 rounded-xl border text-left cursor-pointer transition-all"
                [class]="selected()?.ieee_address === d.ieee_address ? 'border-cyan-600 bg-cyan-950/30' : 'border-slate-800 bg-slate-950/60 hover:border-slate-700'"
              >
                <div class="min-w-0">
                  <div class="font-semibold text-white truncate">{{ d.friendly_name }}</div>
                  <div class="text-[11px] text-slate-500 font-mono truncate">
                    {{ d.sonoff_device_id || d.tuya_dev_id }} · {{ d.ip_address || 'IP nieznany' }}@if (d.mac) { · {{ d.mac }}}
                  </div>
                  @if (d.last_error) {
                    <div class="text-[11px] text-amber-400 truncate">{{ d.last_error }}</div>
                  }
                </div>
                <div class="flex items-center gap-2 shrink-0">
                  <span class="px-2 py-0.5 rounded-full text-[10px] font-bold border"
                    [class]="hasKey(d) ? 'bg-emerald-950/50 text-emerald-300 border-emerald-800' : 'bg-amber-950/50 text-amber-300 border-amber-800'">
                    {{ hasKey(d) ? 'klucz OK' : 'brak klucza' }}
                  </span>
                  <span class="w-2 h-2 rounded-full" [class]="d.connection_status === 'online' ? 'bg-emerald-400' : 'bg-slate-600'"></span>
                </div>
              </button>
            }
          </section>

          <!-- Edycja wybranego urządzenia -->
          @if (selected(); as d) {
            <section class="space-y-3 p-4 rounded-2xl bg-slate-950/60 border border-slate-800">
              <h3 class="text-[11px] font-bold uppercase tracking-wider text-slate-400">Ustawienia: {{ d.friendly_name }}</h3>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label class="space-y-1">
                  <span class="text-slate-400">Nazwa</span>
                  <input class="field" [value]="editName()" (input)="editName.set(val($event))" />
                </label>
                <label class="space-y-1">
                  <span class="text-slate-400">Adres IP (puste = automatycznie)</span>
                  <input class="field font-mono" [value]="editIp()" (input)="editIp.set(val($event))" placeholder="Adres IP urządzenia" />
                </label>
                @if (brand() === 'sonoff') {
                  <label class="space-y-1 sm:col-span-2">
                    <span class="text-slate-400">devicekey {{ d.has_sonoff_key ? '(zapisany — wpisz, aby zmienić)' : '' }}</span>
                    <input class="field font-mono" type="password" [value]="editKey()" (input)="editKey.set(val($event))" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" />
                  </label>
                } @else {
                  <label class="space-y-1">
                    <span class="text-slate-400">Local Key {{ d.has_local_key ? '(zapisany — wpisz, aby zmienić)' : '' }}</span>
                    <input class="field font-mono" type="password" [value]="editKey()" (input)="editKey.set(val($event))" />
                  </label>
                  <label class="space-y-1">
                    <span class="text-slate-400">Wersja protokołu</span>
                    <select class="field" [value]="editVersion()" (change)="editVersion.set(val($event))">
                      @for (v of tuyaVersions; track v) {
                        <option [value]="v" [selected]="v === editVersion()">{{ v }}</option>
                      }
                    </select>
                  </label>
                  <label class="space-y-1 sm:col-span-2">
                    <span class="text-slate-400">Mapa DP (JSON: numer DP → kod funkcji Tuya)</span>
                    <textarea class="field font-mono h-28" [value]="editDpMap()" (input)="editDpMap.set(val($event))"
                      placeholder='{"1": {"code": "switch"}, "3": {"code": "fan_speed", "type": "Integer"}}'></textarea>
                  </label>
                  @if (d.raw_state && hasKeys(d.raw_state)) {
                    <div class="sm:col-span-2 space-y-1">
                      <span class="text-slate-400">Ostatni stan z urządzenia</span>
                      <pre class="p-2 rounded-lg bg-slate-900 border border-slate-800 text-[11px] text-slate-300 overflow-x-auto">{{ d.raw_state | json }}</pre>
                    </div>
                  }
                }
              </div>
              <div class="flex flex-wrap gap-2">
                <button (click)="saveSelected()" [disabled]="busy()" class="btn-primary">Zapisz</button>
                <button (click)="refreshSelected()" [disabled]="busy()" class="btn-secondary">Odczytaj stan</button>
                <button (click)="rediscoverSelected()" [disabled]="busy()" class="btn-secondary" title="Wymuś natychmiastowe odnalezienie urządzenia w sieci (Tuya po Device ID, Sonoff przez mDNS)">Szukaj teraz</button>
              </div>
            </section>
          }

          @if (brand() === 'sonoff') {
            <!-- Diagnostyka mDNS -->
            <section class="space-y-2 p-4 rounded-2xl bg-slate-950/60 border border-slate-800">
              <div class="flex items-center justify-between">
                <h3 class="text-[11px] font-bold uppercase tracking-wider text-slate-400">Diagnostyka sieci (mDNS)</h3>
                <button (click)="loadDiagnostics()" class="btn-secondary">Odśwież</button>
              </div>
              @if (diag(); as dg) {
                @if (!dg.mdns_running || dg.mdns_error) {
                  <p class="text-rose-300">Nasłuch mDNS nie działa: {{ dg.mdns_error || 'nie uruchomiony' }}</p>
                }
                @if (dg.seen.length === 0) {
                  <p class="text-amber-300">
                    Panel nie widzi żadnego urządzenia eWeLink w sieci. Sprawdź: panel i gniazdka w tej samej sieci (bez drugiego routera / izolacji klientów Wi-Fi),
                    w aplikacji eWeLink włączone „Sterowanie LAN”, kontener LXC podłączony mostkiem (bridge). Ogłoszenia przychodzą co kilkadziesiąt sekund.
                  </p>
                }
                @for (s of dg.seen; track s.deviceid) {
                  <div class="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                    <span class="text-white">{{ s.deviceid }}</span>
                    <span class="text-slate-400">{{ s.ip }}</span>
                    <span class="text-slate-500">{{ s.type }}</span>
                    <span [class]="s.has_key ? 'text-emerald-300' : 'text-amber-300'">{{ s.has_key ? 'klucz' : 'brak klucza' }}</span>
                    @if (s.decrypt_ok === false) {
                      <span class="text-rose-300">zły klucz</span>
                    } @else if (s.decrypt_ok) {
                      <span class="text-emerald-300">stan odczytany</span>
                    }
                  </div>
                }
              } @else {
                <p class="text-slate-500">Ładowanie…</p>
              }
            </section>

            <!-- Import kluczy z eWeLink (OAuth 2.0) -->
            <section class="space-y-3 p-4 rounded-2xl bg-slate-950/60 border border-slate-800">
              <h3 class="text-[11px] font-bold uppercase tracking-wider text-slate-400">Import kluczy z konta eWeLink (OAuth)</h3>
              <ol class="list-decimal ml-4 space-y-1 text-slate-400">
                <li>Załóż darmowe konto na <span class="font-mono text-slate-300">dev.ewelink.cc</span> i utwórz aplikację (rola Standard).</li>
                <li>W ustawieniach aplikacji wpisz <b>Redirect URL</b> dokładnie taki jak poniżej.</li>
                <li>Wpisz AppID i AppSecret, kliknij „Zapisz”, potem „Zaloguj przez eWeLink”.</li>
              </ol>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <input class="field font-mono" placeholder="AppID" [value]="ewAppId()" (input)="ewAppId.set(val($event))" />
                <input class="field font-mono" type="password" placeholder="AppSecret" [value]="ewAppSecret()" (input)="ewAppSecret.set(val($event))" />
                <input class="field font-mono sm:col-span-2" placeholder="Redirect URL" [value]="ewRedirect()" (input)="ewRedirect.set(val($event))" />
              </div>
              @if (ewRedirectMismatch(); as expected) {
                <div class="p-3 rounded-xl bg-amber-950/60 border border-amber-700 text-amber-200 space-y-2">
                  <p>
                    Adres przekierowania wskazuje inny serwer niż ten, pod którym otwierasz panel
                    (<span class="font-mono">{{ origin() }}</span>). Po zalogowaniu przeglądarka nie trafi wtedy z powrotem do panelu.
                  </p>
                  <button (click)="ewRedirect.set(expected)" class="btn-secondary">Użyj {{ expected }}</button>
                </div>
              }
              <p class="text-slate-500">
                Komunikat eWeLink „Redirect url is not authenticated” oznacza, że ten adres nie jest znak w znak taki sam jak
                „Redirect URL” Twojej aplikacji w <span class="font-mono text-slate-300">dev.ewelink.cc</span> (liczy się też
                <span class="font-mono">http</span> / <span class="font-mono">https</span>). Wpisz tu dokładnie ten sam adres, zapisz i spróbuj ponownie —
                adres z <span class="font-mono">http://</span> też zadziała.
              </p>
              <div class="flex flex-wrap gap-2">
                <button (click)="saveEwelink()" [disabled]="busy()" class="btn-secondary">Zapisz</button>
                <button (click)="startOauth()" [disabled]="busy()" class="btn-primary">Zaloguj przez eWeLink</button>
              </div>
              <p class="text-slate-500">
                Jeśli po zalogowaniu przeglądarka nie wróci do panelu, skopiuj cały adres z paska (zawiera <span class="font-mono">code=</span> i <span class="font-mono">region=</span>) i wklej tutaj:
              </p>
              <div class="flex flex-wrap gap-2">
                <input class="field font-mono flex-1 min-w-0" placeholder="adres z przekierowania lub sam kod" [value]="ewCode()" (input)="ewCode.set(val($event))" />
                <button (click)="submitCode()" [disabled]="busy() || !ewCode()" class="btn-secondary">Importuj</button>
              </div>
            </section>

            <!-- Ręczne dodanie -->
            <section class="space-y-3 p-4 rounded-2xl bg-slate-950/60 border border-slate-800">
              <h3 class="text-[11px] font-bold uppercase tracking-wider text-slate-400">Dodaj ręcznie</h3>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <input class="field" placeholder="Nazwa" [value]="newName()" (input)="newName.set(val($event))" />
                <input class="field font-mono" placeholder="deviceid (np. 1000abcdef)" [value]="newId()" (input)="newId.set(val($event))" />
                <input class="field font-mono" type="password" placeholder="devicekey (puste dla trybu DIY)" [value]="newKey()" (input)="newKey.set(val($event))" />
                <input class="field font-mono" placeholder="IP (opcjonalnie)" [value]="newIp()" (input)="newIp.set(val($event))" />
              </div>
              <button (click)="addManual()" [disabled]="busy()" class="btn-secondary">Dodaj urządzenie Sonoff</button>
            </section>
          } @else {
            <!-- Tuya QR -->
            <section class="space-y-3 p-4 rounded-2xl bg-slate-950/60 border border-slate-800">
              <h3 class="text-[11px] font-bold uppercase tracking-wider text-slate-400">Import z aplikacji Smart Life / Tuya Smart (kod QR)</h3>
              <p class="text-slate-400">
                W aplikacji: Ja → Ustawienia → Konto i bezpieczeństwo → Kod użytkownika. Wpisz go poniżej, a potem zeskanuj kod QR aplikacją.
                Pobrane zostaną Device ID, Local Key i mapa funkcji (DP) każdego urządzenia.
              </p>
              @if (!qrDataUrl()) {
                <div class="flex flex-wrap gap-2">
                  <input class="field font-mono max-w-xs" placeholder="Kod użytkownika" [value]="userCode()" (input)="userCode.set(val($event))" />
                  <button (click)="generateQr()" [disabled]="busy()" class="btn-primary">{{ qrBusy() ? 'Łączenie z Tuya…' : 'Generuj kod QR' }}</button>
                </div>
              } @else {
                <div class="flex flex-col items-center gap-2">
                  <img [src]="qrDataUrl()" alt="Kod QR Tuya" class="w-56 h-56 rounded-xl bg-white p-2" />
                  <span class="text-slate-400 text-center">Zeskanuj w aplikacji Smart Life / Tuya Smart (ikona skanera w prawym górnym rogu) i potwierdź logowanie. Kod ważny ok. 3 minut.</span>
                  <button (click)="cancelQr()" class="btn-secondary">Anuluj</button>
                </div>
              }
              <!-- Wynik tuż pod przyciskiem — komunikat na górze okna bywał niewidoczny po przewinięciu -->
              @if (qrMsg(); as m) {
                <div class="p-3 rounded-xl border text-xs leading-relaxed break-words" [class]="m.ok ? 'bg-emerald-950/40 border-emerald-800 text-emerald-300' : 'bg-rose-950/40 border-rose-800 text-rose-300'" role="status">
                  {{ m.message }}
                </div>
              }
            </section>

<!-- Automatyczne odświeżanie kluczy z chmury (bez ponownego skanu QR) -->
            <section class="space-y-3 p-4 rounded-2xl bg-slate-950/60 border border-slate-800">
              <h3 class="text-[11px] font-bold uppercase tracking-wider text-slate-400">Chmura Tuya — automatyczne klucze</h3>
              @if (cloudStatus(); as c) {
                @if (c.connected) {
                  <p class="text-slate-400">
                    Połączono z chmurą Tuya{{ c.username ? ' jako ' + c.username : '' }}. Panel sam odświeża Local Key (co kilka godzin i gdy urządzenie przestaje odpowiadać), więc po przeparowaniu urządzenie wraca bez skanowania kodu QR.
                  </p>
                  @if (c.lastResult) {
                    <p class="text-slate-500 text-xs">{{ c.lastResult }}{{ c.lastSyncAt ? ' · ' + cloudWhen(c.lastSyncAt) : '' }}</p>
                  }
                } @else if (c.needsLogin) {
                  <p class="text-amber-300">Sesja chmury Tuya wygasła — zaloguj się ponownie kodem QR powyżej, aby wznowić automatyczne odświeżanie kluczy.</p>
                } @else {
                  <p class="text-slate-400">Jeszcze nie połączono z chmurą. Zaimportuj urządzenia kodem QR powyżej — logowanie zostanie zapamiętane, a klucze będą odświeżane automatycznie.</p>
                }
                <button (click)="refreshCloudKeys()" [disabled]="busy() || !c.connected" class="btn-secondary">{{ cloudBusy() ? 'Odświeżanie…' : 'Odśwież klucze z chmury teraz' }}</button>
              }
              @if (cloudMsg(); as m) {
                <div class="p-3 rounded-xl border text-xs leading-relaxed break-words" [class]="m.ok ? 'bg-emerald-950/40 border-emerald-800 text-emerald-300' : 'bg-rose-950/40 border-rose-800 text-rose-300'" role="status">
                  {{ m.message }}
                </div>
              }
            </section>

            <!-- Ręczne dodanie Tuya -->
            <section class="space-y-3 p-4 rounded-2xl bg-slate-950/60 border border-slate-800">
              <h3 class="text-[11px] font-bold uppercase tracking-wider text-slate-400">Dodaj ręcznie</h3>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <input class="field" placeholder="Nazwa" [value]="newName()" (input)="newName.set(val($event))" />
                <input class="field font-mono" placeholder="Device ID" [value]="newId()" (input)="newId.set(val($event))" />
                <input class="field font-mono" type="password" placeholder="Local Key" [value]="newKey()" (input)="newKey.set(val($event))" />
                <input class="field font-mono" placeholder="IP (opcjonalnie)" [value]="newIp()" (input)="newIp.set(val($event))" />
                <select class="field" [value]="newCategory()" (change)="newCategory.set(val($event))">
                  <option value="plug">Gniazdko</option>
                  <option value="switch">Przełącznik</option>
                  <option value="fan">Wentylator</option>
                  <option value="vacuum">Odkurzacz</option>
                  <option value="smoke">Czujka dymu</option>
                  <option value="sensor">Czujnik</option>
                </select>
                <select class="field" [value]="newVersion()" (change)="newVersion.set(val($event))">
                  @for (v of tuyaVersions; track v) {
                    <option [value]="v" [selected]="v === newVersion()">Protokół {{ v }}</option>
                  }
                </select>
              </div>
              <button (click)="addManual()" [disabled]="busy()" class="btn-secondary">Dodaj urządzenie Tuya</button>
            </section>
          }
        </div>
      </div>
    </div>
  `,
  styles: `
    .field { width: 100%; padding: 0.5rem 0.75rem; border-radius: 0.75rem; background: rgb(2 6 23); border: 1px solid rgb(30 41 59); color: white; outline: none; }
    .field:focus { border-color: rgb(8 145 178); }
    .btn-primary { padding: 0.5rem 1rem; border-radius: 0.75rem; background: rgb(8 145 178); color: white; font-weight: 700; cursor: pointer; }
    .btn-secondary { padding: 0.5rem 1rem; border-radius: 0.75rem; background: rgb(30 41 59); color: rgb(226 232 240); font-weight: 600; cursor: pointer; }
    button:disabled { opacity: 0.5; cursor: default; }
  `,
})
export class DeviceConfigModal implements OnInit {
  readonly telemetry = inject(Telemetry);
  private destroyRef = inject(DestroyRef);

  readonly targetDevice = input<Device | null>(null);
  readonly initialBrand = input<Brand>('sonoff');
  readonly closeModal = output<void>();

  readonly brands: { id: Brand; label: string }[] = [
    { id: 'sonoff', label: 'Sonoff (eWeLink LAN)' },
    { id: 'tuya', label: 'Tuya / Smart Life' },
  ];
  readonly tuyaVersions = ['3.1', '3.3', '3.4', '3.5'];

  readonly brand = signal<Brand>('sonoff');
  readonly busy = signal(false);
  readonly feedback = signal<{ ok: boolean; message: string } | null>(null);
  private selectedId = signal<string | null>(null);

  // edycja wybranego urządzenia
  readonly editName = signal('');
  readonly editIp = signal('');
  readonly editKey = signal('');
  readonly editVersion = signal('3.3');
  readonly editDpMap = signal('');

  // eWeLink
  readonly ewAppId = signal('');
  readonly ewAppSecret = signal('');
  readonly ewRedirect = signal('');
  readonly origin = signal(typeof window !== 'undefined' ? window.location.origin : '');
  /**
   * Właściwy adres przekierowania, gdy zapisany wskazuje inny host lub port niż panel.
   * Sama różnica http/https nie jest błędem — panel przekierowuje zwykłe HTTP na HTTPS.
   */
  readonly ewRedirectMismatch = computed(() => {
    const cur = this.ewRedirect().trim();
    const origin = this.origin();
    if (!cur || !origin) return null;
    try {
      if (new URL(cur).host === new URL(origin).host) return null;
    } catch {
      // niepoprawny adres — podpowiadamy właściwy
    }
    return `${origin}/api/sonoff/ewelink/oauth/callback`;
  });
  readonly ewCode = signal('');
  readonly diag = signal<SonoffDiagnostics | null>(null);

  // dodawanie ręczne
  readonly newName = signal('');
  readonly newId = signal('');
  readonly newKey = signal('');
  readonly newIp = signal('');
  readonly newCategory = signal('plug');
  readonly newVersion = signal('3.3');

  // Tuya QR
  readonly userCode = signal('');
  readonly qrDataUrl = signal('');
  readonly qrMsg = signal<{ ok: boolean; message: string } | null>(null);
  readonly qrBusy = signal(false);
  private qrTimer: ReturnType<typeof setInterval> | null = null;

  // Chmura Tuya — automatyczne odświeżanie Local Key (bez ponownego skanu QR)
  readonly cloudStatus = signal<TuyaCloudStatus | null>(null);
  readonly cloudBusy = signal(false);
  readonly cloudMsg = signal<{ ok: boolean; message: string } | null>(null);

  readonly brandDevices = computed(() => {
    const driver = this.brand();
    return this.telemetry.allDevices().filter((d) => d.driver === driver && !d.is_deleted);
  });

  readonly selected = computed(() => {
    const id = this.selectedId();
    return id ? (this.telemetry.allDevices().find((d) => d.ieee_address === id) ?? null) : null;
  });

  ngOnInit(): void {
    const target = this.targetDevice();
    this.brand.set(target?.driver === 'tuya' ? 'tuya' : target?.driver === 'sonoff' ? 'sonoff' : this.initialBrand());
    if (target && (target.driver === 'sonoff' || target.driver === 'tuya')) this.select(target);
    this.telemetry.getEwelinkSettings().then((s) => {
      this.ewAppId.set(s.app_id ?? '');
      this.ewAppSecret.set(s.app_secret ?? '');
      this.ewRedirect.set(s.redirect_url || `${window.location.origin}/api/sonoff/ewelink/oauth/callback`);
    });
    if (this.brand() === 'sonoff') void this.loadDiagnostics();
    void this.loadCloudStatus();
    this.destroyRef.onDestroy(() => this.cancelQr());
  }

  setBrand(b: Brand): void {
    this.brand.set(b);
    if (b === 'sonoff' && !this.diag()) void this.loadDiagnostics();
  }

  val(e: Event): string {
    return (e.target as HTMLInputElement).value;
  }

  hasKey(d: Device): boolean {
    return d.driver === 'tuya' ? Boolean(d.has_local_key) : Boolean(d.has_sonoff_key);
  }

  hasKeys(o: Record<string, unknown>): boolean {
    return Object.keys(o).length > 0;
  }

  select(d: Device): void {
    this.selectedId.set(d.ieee_address);
    this.editName.set(d.friendly_name);
    this.editIp.set(d.ip_address ?? '');
    this.editKey.set('');
    this.editVersion.set(d.tuya_protocol_version || '3.3');
    this.editDpMap.set(d.tuya_dp_map ? JSON.stringify(d.tuya_dp_map, null, 2) : '');
  }

  private done(ok: boolean, message: string): void {
    this.feedback.set({ ok, message });
    this.busy.set(false);
  }

  /** Poprawny adres IPv4 (cztery oktety 0–255, bez zer wiodących). Puste pole = adres automatyczny. */
  private validIp(s: string): boolean {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s.trim());
    if (!m) return false;
    return m.slice(1).every((o) => (o.length <= 1 || o[0] !== '0') && Number(o) >= 0 && Number(o) <= 255);
  }

  async rediscoverSelected(): Promise<void> {
    const d = this.selected();
    if (!d) return;
    this.busy.set(true);
    const res = await this.telemetry.rediscoverDevice(d.ieee_address);
    this.done(res.success, res.message);
  }

  async saveSelected(): Promise<void> {
    const d = this.selected();
    if (!d) return;
    const ip = this.editIp().trim();
    if (ip && !this.validIp(ip)) {
      this.done(false, 'Nieprawidłowy adres IP — podaj poprawny adres IPv4 (np. 10.0.0.50) albo zostaw puste, aby panel szukał urządzenia sam.');
      return;
    }
    this.busy.set(true);
    const isTuya = d.driver === 'tuya';
    const res = await this.telemetry.configureDevice(d.ieee_address, {
      friendly_name: this.editName().trim(),
      ip_address: this.editIp().trim(),
      ...(isTuya
        ? { local_key: this.editKey().trim(), tuya_protocol_version: this.editVersion(), tuya_dp_map: this.editDpMap().trim() || null }
        : { sonoff_device_key: this.editKey().trim() }),
    });
    this.editKey.set('');
    this.done(res.success, res.message);
  }

  async refreshSelected(): Promise<void> {
    const d = this.selected();
    if (!d) return;
    this.busy.set(true);
    const res = await this.telemetry.testDeviceConnection(d.ieee_address);
    this.done(res.success, res.message);
  }

  async loadDiagnostics(): Promise<void> {
    this.diag.set(null);
    // Pierwsze odświeżenie wysyła zapytanie mDNS — odpowiedzi przychodzą po chwili
    await this.telemetry.getSonoffDiagnostics();
    await new Promise((r) => setTimeout(r, 2500));
    this.diag.set(await this.telemetry.getSonoffDiagnostics());
  }

  async saveEwelink(): Promise<boolean> {
    this.busy.set(true);
    const ok = await this.telemetry.saveEwelinkSettings({
      app_id: this.ewAppId().trim(),
      app_secret: this.ewAppSecret().trim(),
      redirect_url: this.ewRedirect().trim(),
    });
    this.done(ok, ok ? 'Zapisano ustawienia eWeLink.' : 'Nie udało się zapisać ustawień.');
    return ok;
  }

  async startOauth(): Promise<void> {
    if (!(await this.saveEwelink())) return;
    const res = await this.telemetry.startEwelinkOauth();
    if (res.success && res.url) window.location.href = res.url;
    else this.done(false, res.message || 'Nie udało się rozpocząć logowania.');
  }

  async submitCode(): Promise<void> {
    this.busy.set(true);
    const res = await this.telemetry.submitEwelinkCode(this.ewCode().trim(), '');
    if (res.success) this.ewCode.set('');
    this.done(res.success, res.message);
  }

  async addManual(): Promise<void> {
    const ip = this.newIp().trim();
    if (ip && !this.validIp(ip)) {
      this.done(false, 'Nieprawidłowy adres IP — podaj poprawny adres IPv4 (np. 10.0.0.50) albo zostaw puste.');
      return;
    }
    this.busy.set(true);
    const isTuya = this.brand() === 'tuya';
    const res = await this.telemetry.addWifiDevice({
      driver: this.brand(),
      name: this.newName().trim(),
      device_id: this.newId().trim(),
      ip_address: this.newIp().trim(),
      ...(isTuya
        ? { local_key: this.newKey().trim(), category: this.newCategory(), version: this.newVersion() }
        : { device_key: this.newKey().trim() }),
    });
    if (res.success) {
      this.newName.set('');
      this.newId.set('');
      this.newKey.set('');
      this.newIp.set('');
    }
    this.done(res.success, res.message);
  }

  generateQr(): void {
    // Wartość prosto z pola: menedżer haseł potrafi je wypełnić bez zdarzenia „input”
    const field = document.querySelector<HTMLInputElement>('input[placeholder="Kod użytkownika"]');
    const code = (field?.value || this.userCode()).trim();
    if (!code) {
      this.qrMsg.set({ ok: false, message: 'Wpisz kod użytkownika z aplikacji Smart Life (Ja → ⚙ → Konto i bezpieczeństwo → Kod użytkownika).' });
      return;
    }
    this.userCode.set(code);
    this.busy.set(true);
    this.qrBusy.set(true);
    this.qrMsg.set(null);
    this.telemetry.generateTuyaQr(code).subscribe({
      next: (res) => {
        this.busy.set(false);
        this.qrBusy.set(false);
        if (!res.success || !res.token || !res.qr_data_url) {
          this.qrMsg.set({ ok: false, message: res.error || 'Nie udało się wygenerować kodu QR.' });
          return;
        }
        this.qrDataUrl.set(res.qr_data_url);
        this.pollQr(res.token, code);
      },
      error: (err) => {
        this.busy.set(false);
        this.qrBusy.set(false);
        this.qrMsg.set({ ok: false, message: err?.error?.error || err?.error?.detail || err?.error?.message || `Serwer panelu nie odpowiedział (HTTP ${err?.status ?? '?'}).` });
      },
    });
  }

  private pollQr(token: string, code: string): void {
    this.stopPolling();
    this.qrMsg.set({ ok: true, message: 'Kod gotowy — zeskanuj go w aplikacji i potwierdź logowanie.' });
    this.qrTimer = setInterval(() => {
      this.telemetry.checkTuyaQrStatus(token, code).subscribe({
        next: (status) => {
          if (status.status === 'waiting') return;
          this.cancelQr();
          this.qrMsg.set({ ok: status.status === 'authorized', message: status.message });
          this.telemetry.fetchDevices();
          void this.loadCloudStatus();
        },
        error: (err) => {
          this.cancelQr();
          this.qrMsg.set({ ok: false, message: err?.error?.detail || `Nie udało się sprawdzić kodu QR (HTTP ${err?.status ?? '?'}).` });
        },
      });
    }, 3000);
  }

  private stopPolling(): void {
    if (this.qrTimer) clearInterval(this.qrTimer);
    this.qrTimer = null;
  }

  cancelQr(): void {
    this.stopPolling();
    this.qrDataUrl.set('');
  }

  private async loadCloudStatus(): Promise<void> {
    this.cloudStatus.set(await this.telemetry.getTuyaCloudStatus());
  }

  refreshCloudKeys(): void {
    this.cloudBusy.set(true);
    this.busy.set(true);
    this.cloudMsg.set(null);
    this.telemetry.refreshTuyaKeys().then((r) => {
      this.cloudBusy.set(false);
      this.busy.set(false);
      this.cloudMsg.set({ ok: r.ok, message: r.message });
      void this.loadCloudStatus();
    });
  }

  /** Czytelny czas ostatniego odświeżenia kluczy. */
  cloudWhen(ts: number): string {
    try {
      return new Date(ts).toLocaleString('pl-PL', { dateStyle: 'short', timeStyle: 'short' });
    } catch {
      return '';
    }
  }
}
