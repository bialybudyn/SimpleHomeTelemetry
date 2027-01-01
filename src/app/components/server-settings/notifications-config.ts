import { ChangeDetectionStrategy, Component, inject, OnInit, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Icon } from '../../utils/icon';
import { PushClient } from '../../services/push';
import { HelpIcon } from '../help-icon/help-icon';

interface NotificationConfig {
  email_enabled: boolean;
  smtp_host: string;
  smtp_port: number;
  smtp_user: string;
  smtp_pass: string;
  email_from: string;
  email_to: string;
  telegram_enabled: boolean;
  telegram_token: string;
  telegram_chat_id: string;
  telegram_sensor_photos?: boolean;
  telegram_sensor_cooldown_sec?: number;
  ntfy_enabled?: boolean;
  ntfy_url?: string;
  ntfy_topic?: string;
  ntfy_token?: string;
  ntfy_panel_url?: string;
  ntfy_action_token?: string;
  categories?: Record<string, boolean>;
  channels?: Record<string, { telegram?: boolean; app?: boolean; email?: boolean }>;
}

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-notifications-config',
  imports: [Icon, HelpIcon],
  template: `
    <div class="space-y-6">
      <div class="p-6 rounded-2xl bg-slate-900 border border-slate-800 space-y-4">
        <div class="flex items-center gap-3 border-b border-slate-800 pb-4">
          <div class="w-10 h-10 rounded-xl bg-amber-500/10 text-amber-500 flex items-center justify-center">
            <mat-icon>notifications_active</mat-icon>
          </div>
          <div>
            <h3 class="text-lg font-bold text-white flex items-center gap-1.5">Centrum Powiadomień i Alertów<app-help-icon topic="notifications" /></h3>
          </div>
        </div>

        <!-- Powiadomienia push na tym urządzeniu -->
        <div class="p-4 rounded-xl bg-slate-950/60 border border-slate-800 space-y-3">
          <div class="flex items-center gap-2">
            <mat-icon class="text-fuchsia-400">notifications_active</mat-icon>
            <span class="font-bold text-white">Powiadomienia push na tym urządzeniu</span>
          </div>
          @if (!push.supported()) {
            <div class="text-xs text-amber-400">To urządzenie/przeglądarka nie wspiera powiadomień push (albo panel nie działa jako bezpieczny PWA).</div>
          } @else {
            <div class="flex flex-wrap items-center gap-2">
              @if (push.enabled()) {
                <span class="px-2.5 py-1 rounded-lg bg-emerald-950/50 text-emerald-300 text-xs border border-emerald-800/60 flex items-center gap-1"><mat-icon class="text-sm !w-4 !h-4">check_circle</mat-icon>Włączone na tym urządzeniu</span>
                <button (click)="testPush()" [disabled]="push.busy()" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs cursor-pointer">Wyślij test</button>
                <button (click)="disablePush()" [disabled]="push.busy()" class="px-3 py-1.5 rounded-lg bg-rose-950/60 hover:bg-rose-900 text-rose-300 text-xs cursor-pointer">Wyłącz</button>
              } @else {
                <button (click)="enablePush()" [disabled]="push.busy()" class="px-3 py-2 rounded-lg bg-fuchsia-600 hover:bg-fuchsia-500 text-white text-sm font-bold cursor-pointer flex items-center gap-1.5"><mat-icon class="text-sm !w-4 !h-4">notifications_active</mat-icon>{{ push.busy() ? 'Włączanie…' : 'Włącz powiadomienia push' }}</button>
              }
            </div>
            @if (pushMsg()) { <div class="text-xs" [class.text-rose-400]="pushErr()" [class.text-emerald-400]="!pushErr()">{{ pushMsg() }}</div> }
            @if (push.permission() === 'denied') { <div class="text-xs text-amber-400">Powiadomienia są zablokowane w przeglądarce — odblokuj je dla tej strony w ustawieniach witryny.</div> }
          }
        </div>

        @if (statusMessage()) {
          <div
            class="p-4 rounded-xl border text-xs flex items-start gap-3"
            [class]="statusType() === 'success' ? 'bg-emerald-950/40 text-emerald-400 border-emerald-800/60' : 'bg-rose-950/40 text-rose-400 border-rose-800/60'"
          >
            <mat-icon class="shrink-0">{{ statusType() === 'success' ? 'check_circle' : 'error' }}</mat-icon>
            <span class="font-medium">{{ statusMessage() }}</span>
          </div>
        }

        <div class="grid grid-cols-1 md:grid-cols-2 gap-6">
          <!-- Sekcja E-mail (SMTP) -->
          <div class="space-y-4 p-5 rounded-xl bg-slate-950 border border-slate-800/60">
            <div class="flex items-center justify-between border-b border-slate-800 pb-3">
              <div class="flex items-center gap-2">
                <mat-icon class="text-sky-400">mail</mat-icon>
                <span class="font-bold text-white text-sm">Powiadomienia E-mail (SMTP)</span>
              </div>
              <button
                (click)="emailEnabled.set(!emailEnabled())"
                class="px-3 py-1 rounded-lg text-xs font-bold border transition-colors cursor-pointer"
                [class.bg-emerald-600]="emailEnabled()"
                [class.text-white]="emailEnabled()"
                [class.border-emerald-500/30]="emailEnabled()"
                [class.bg-slate-800]="!emailEnabled()"
                [class.text-slate-400]="!emailEnabled()"
                [class.border-slate-700]="!emailEnabled()"
              >
                {{ emailEnabled() ? 'WŁĄCZONE' : 'WYŁĄCZONE' }}
              </button>
            </div>

            <div class="space-y-3 text-xs">
              <div class="space-y-1">
                <span class="text-slate-400 block font-medium">Serwer SMTP (Host):</span>
                <input
                  type="text"
                  [value]="smtpHost()"
                  (input)="smtpHost.set($any($event.target).value)"
                  class="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-white focus:outline-none focus:border-sky-500"
                  placeholder="Adres serwera SMTP"
                />
              </div>

              <div class="grid grid-cols-3 gap-3">
                <div class="col-span-2 space-y-1">
                  <span class="text-slate-400 block font-medium">Port SMTP:</span>
                  <input
                    type="number"
                    [value]="smtpPort()"
                    (input)="smtpPort.set(+$any($event.target).value)"
                    class="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-white focus:outline-none focus:border-sky-500 font-mono"
                    placeholder="587"
                  />
                </div>
                <div class="col-span-1 flex items-end">
                  <span class="text-[10px] text-slate-500 pb-2 italic">SSL (465) / TLS (587)</span>
                </div>
              </div>

              <div class="space-y-1">
                <span class="text-slate-400 block font-medium">Użytkownik (Login / Email):</span>
                <input
                  type="text"
                  [value]="smtpUser()"
                  (input)="smtpUser.set($any($event.target).value)"
                  class="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-white focus:outline-none focus:border-sky-500 font-mono"
                  placeholder="Wprowadź swój email"
                />
              </div>

              <div class="space-y-1">
                <span class="text-slate-400 block font-medium">Hasło SMTP (lub hasło aplikacji):</span>
                <input
                  type="password"
                  [value]="smtpPass()"
                  (input)="smtpPass.set($any($event.target).value)"
                  class="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-white focus:outline-none focus:border-sky-500 font-mono"
                  placeholder="••••••••••••••••"
                />
              </div>

              <div class="space-y-1">
                <span class="text-slate-400 block font-medium">Adres nadawcy (Od kogo):</span>
                <input
                  type="text"
                  [value]="emailFrom()"
                  (input)="emailFrom.set($any($event.target).value)"
                  class="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-white focus:outline-none focus:border-sky-500"
                  placeholder="Adres e-mail nadawcy"
                />
              </div>

              <div class="space-y-1">
                <span class="text-slate-400 block font-medium">Adres docelowy (Odbiorca alarmów):</span>
                <input
                  type="text"
                  [value]="emailTo()"
                  (input)="emailTo.set($any($event.target).value)"
                  class="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-white focus:outline-none focus:border-sky-500"
                  placeholder="Adres e-mail odbiorcy"
                />
              </div>

              <div class="pt-2">
                <button
                  (click)="testEmail()"
                  [disabled]="isTestingEmail()"
                  class="w-full py-2 px-4 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <mat-icon class="text-sm !w-4 !h-4">send</mat-icon>
                  <span>{{ isTestingEmail() ? 'Wysyłanie testu...' : 'Wyślij e-mail testowy' }}</span>
                </button>
              </div>
            </div>
          </div>

          <!-- Sekcja Telegram -->
          <div class="space-y-4 p-5 rounded-xl bg-slate-950 border border-slate-800/60">
            <div class="flex items-center justify-between border-b border-slate-800 pb-3">
              <div class="flex items-center gap-2">
                <mat-icon class="text-sky-500">send_time_extension</mat-icon>
                <span class="font-bold text-white text-sm">Bot komunikatora Telegram</span>
              </div>
              <button
                (click)="telegramEnabled.set(!telegramEnabled())"
                class="px-3 py-1 rounded-lg text-xs font-bold border transition-colors cursor-pointer"
                [class.bg-emerald-600]="telegramEnabled()"
                [class.text-white]="telegramEnabled()"
                [class.border-emerald-500/30]="telegramEnabled()"
                [class.bg-slate-800]="!telegramEnabled()"
                [class.text-slate-400]="!telegramEnabled()"
                [class.border-slate-700]="!telegramEnabled()"
              >
                {{ telegramEnabled() ? 'WŁĄCZONE' : 'WYŁĄCZONE' }}
              </button>
            </div>

            <div class="space-y-3 text-xs">
              <div class="p-3 rounded-lg bg-slate-900/60 border border-slate-800 text-slate-400 space-y-1.5 leading-relaxed">
                <p class="font-bold text-slate-300">Szybka instrukcja dla Telegrama:</p>
                <ol class="list-decimal pl-4 space-y-1">
                  <li>Utwórz bota w aplikacji Telegram pisząc do <span class="text-sky-400 font-mono">&#64;BotFather</span></li>
                  <li>Skopiuj i wklej poniżej otrzymany <span class="text-white font-mono">Bot Token</span></li>
                  <li>Otwórz swojego bota w Telegramie i napisz do niego <span class="text-white font-mono">/start</span></li>
                  <li>Kliknij <span class="text-white">„Znajdź mój Chat ID”</span> (albo wklej ID z <span class="text-sky-400 font-mono">&#64;userinfobot</span>). To nie jest liczba z początku tokenu — ta należy do bota.</li>
                </ol>
              </div>

              <div class="space-y-1">
                <span class="text-slate-400 block font-medium">Token Bota (Telegram Bot Token):</span>
                <input
                  type="password"
                  [value]="telegramToken()"
                  (input)="telegramToken.set($any($event.target).value)"
                  class="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-white focus:outline-none focus:border-sky-500 font-mono"
                  placeholder="np. 123456789:ABCdefGhIJKlmNoPQRsTUVwxyZ"
                />
              </div>

              <div class="space-y-1">
                <span class="text-slate-400 block font-medium">Identyfikator czatu (Chat ID / User ID):</span>
                <input
                  type="text"
                  [value]="telegramChatId()"
                  (input)="telegramChatId.set($any($event.target).value)"
                  class="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-white focus:outline-none focus:border-sky-500 font-mono"
                  placeholder="np. 987654321"
                />
                <button
                  (click)="findTelegramChats()"
                  [disabled]="isFindingChats()"
                  class="mt-1 px-2 py-1 rounded-lg border border-slate-700 text-slate-300 hover:text-white hover:bg-white/5 flex items-center gap-1 cursor-pointer disabled:opacity-50"
                >
                  <mat-icon class="text-sm !w-4 !h-4">search</mat-icon>{{ isFindingChats() ? 'Szukam…' : 'Znajdź mój Chat ID' }}
                </button>
                @if (telegramChats().length > 1) {
                  <div class="flex flex-wrap gap-1 pt-1">
                    @for (c of telegramChats(); track c.id) {
                      <button (click)="telegramChatId.set(c.id)" class="px-2 py-0.5 rounded-lg border cursor-pointer" [class]="telegramChatId() === c.id ? 'border-sky-500 text-white' : 'border-slate-700 text-slate-300'">{{ c.name }} ({{ c.type === 'private' ? 'prywatny' : c.type }})</button>
                    }
                  </div>
                }
              </div>

              <div class="space-y-1 p-3 rounded-lg bg-slate-900/60 border border-slate-800">
                <label class="flex items-center gap-2 text-slate-200 font-medium cursor-pointer">
                  <input type="checkbox" class="accent-sky-500" [checked]="sensorPhotos()" (change)="sensorPhotos.set($any($event.target).checked)" />
                  Zdjęcia z czujników od razu jako push (aplikacja) i na Telegram
                </label>
                <label class="flex items-center gap-2 text-slate-400">Z jednego czujnika najwyżej co
                  <input type="number" min="0" max="3600" class="w-20 px-2 py-1 rounded-lg bg-slate-900 border border-slate-800 text-white" [value]="sensorCooldown()" (change)="sensorCooldown.set(+$any($event.target).value)" /> s
                </label>
              </div>

              <div class="pt-8">
                <button
                  (click)="testTelegram()"
                  [disabled]="isTestingTelegram()"
                  class="w-full py-2 px-4 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <mat-icon class="text-sm !w-4 !h-4">send</mat-icon>
                  <span>{{ isTestingTelegram() ? 'Wysyłanie testu...' : 'Wyślij wiadomość testową' }}</span>
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- Sekcja ntfy (self-hosted push dla aplikacji na telefonie) -->
        <div class="space-y-4 p-5 rounded-xl bg-slate-950 border border-slate-800/60">
          <div class="flex items-center justify-between border-b border-slate-800 pb-3">
            <div class="flex items-center gap-2">
              <mat-icon class="text-emerald-400">podcasts</mat-icon>
              <span class="font-bold text-white text-sm">Powiadomienia ntfy (aplikacja mobilna)</span>
            </div>
            <button
              (click)="ntfyEnabled.set(!ntfyEnabled())"
              class="px-3 py-1 rounded-lg text-xs font-bold border transition-colors cursor-pointer"
              [class.bg-emerald-600]="ntfyEnabled()"
              [class.text-white]="ntfyEnabled()"
              [class.border-emerald-500/30]="ntfyEnabled()"
              [class.bg-slate-800]="!ntfyEnabled()"
              [class.text-slate-400]="!ntfyEnabled()"
              [class.border-slate-700]="!ntfyEnabled()"
            >
              {{ ntfyEnabled() ? 'WŁĄCZONE' : 'WYŁĄCZONE' }}
            </button>
          </div>

          <div class="space-y-3 text-xs">

            <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div class="space-y-1">
                <span class="text-slate-400 block font-medium">Adres serwera ntfy:</span>
                <input
                  type="text"
                  [value]="ntfyUrl()"
                  (input)="ntfyUrl.set($any($event.target).value)"
                  class="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-white focus:outline-none focus:border-emerald-500 font-mono"
                  placeholder="Adres serwera ntfy"
                />
              </div>
              <div class="space-y-1">
                <span class="text-slate-400 block font-medium">Temat (topic):</span>
                <input
                  type="text"
                  [value]="ntfyTopic()"
                  (input)="ntfyTopic.set($any($event.target).value)"
                  class="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-white focus:outline-none focus:border-emerald-500 font-mono"
                  placeholder="np. simplehome-mojdom-7f3a"
                />
              </div>
            </div>

            <div class="space-y-1">
              <span class="text-slate-400 block font-medium">Token dostępu (opcjonalny, dla tematu chronionego):</span>
              <input
                type="password"
                [value]="ntfyToken()"
                (input)="ntfyToken.set($any($event.target).value)"
                class="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-white focus:outline-none focus:border-emerald-500 font-mono"
                placeholder="tk_..."
              />
            </div>

            <div class="p-3 rounded-lg bg-slate-900/60 border border-slate-800 space-y-3">
              <p class="font-bold text-slate-300 flex items-center gap-1.5"><mat-icon class="text-sm !w-4 !h-4 text-emerald-400">ads_click</mat-icon>Przyciski w powiadomieniu</p>
              <div class="space-y-1">
                <span class="text-slate-400 block font-medium">Adres panelu (do przycisków):</span>
                <input
                  type="text"
                  [value]="ntfyPanelUrl()"
                  (input)="ntfyPanelUrl.set($any($event.target).value)"
                  class="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-white focus:outline-none focus:border-emerald-500 font-mono"
                  placeholder="Adres panelu (do linków w powiadomieniach)"
                />
              </div>
              <div class="space-y-1">
                <span class="text-slate-400 block font-medium">Token akcji (Bearer, dla „Wycisz alarm"):</span>
                <input
                  type="password"
                  [value]="ntfyActionToken()"
                  (input)="ntfyActionToken.set($any($event.target).value)"
                  class="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-white focus:outline-none focus:border-emerald-500 font-mono"
                  placeholder="sht_..."
                />
              </div>
            </div>

            <div class="pt-2">
              <button
                (click)="testNtfy()"
                [disabled]="isTestingNtfy()"
                class="w-full py-2 px-4 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <mat-icon class="text-sm !w-4 !h-4">send</mat-icon>
                <span>{{ isTestingNtfy() ? 'Wysyłanie testu...' : 'Wyślij powiadomienie testowe' }}</span>
              </button>
            </div>
          </div>
        </div>

        <div class="pt-4 border-t border-slate-800">
          <div class="flex items-center gap-2 mb-1">
            <mat-icon class="text-amber-500 text-base !w-4 !h-4">tune</mat-icon>
            <h4 class="text-sm font-bold text-white">Co i gdzie wysyłać</h4>
          </div>
          <p class="text-[11px] text-slate-500 mb-3">Dla każdego rodzaju zaznacz kanały. „Apka" = push ntfy i PWA. Odznaczenie wszystkich kanałów wycisza dany rodzaj. Globalne włączniki kanałów powyżej są nadrzędne (wyłączony kanał nic nie wyśle, nawet gdy tu zaznaczony).</p>
          <div class="overflow-x-auto rounded-xl border border-slate-800">
            <div class="grid grid-cols-[minmax(11rem,1fr)_repeat(3,3.4rem)] gap-px bg-slate-800 text-[11px] min-w-[20rem]">
              <div class="bg-slate-900 px-3 py-2 font-semibold text-slate-400">Rodzaj powiadomienia</div>
              @for (ch of CHANS; track ch.key) {
                <div class="bg-slate-900 px-1 py-2 font-semibold text-slate-300 text-center">{{ ch.label }}</div>
              }
              @for (c of CATS; track c.key) {
                <div class="bg-slate-950 px-3 py-2 text-slate-200 flex items-center" [class.opacity-50]="!catOn(c.key)">{{ c.label }}</div>
                @for (ch of CHANS; track ch.key) {
                  <label class="bg-slate-950 flex items-center justify-center py-2 cursor-pointer">
                    <input type="checkbox" class="accent-amber-500 w-4 h-4" [checked]="chanOn(c.key, ch.key)" (change)="toggleChan(c.key, ch.key, $any($event.target).checked)" />
                  </label>
                }
              }
            </div>
          </div>
        </div>

        <div class="pt-4 border-t border-slate-800 flex justify-end gap-3">
          <button
            (click)="saveConfig()"
            [disabled]="isSaving()"
            class="px-6 py-2.5 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white text-xs font-bold shadow-lg transition-all cursor-pointer disabled:opacity-50 flex items-center gap-2"
          >
            <mat-icon class="text-sm !w-4 !h-4">save</mat-icon>
            <span>{{ isSaving() ? 'Zapisywanie...' : 'Zapisz konfigurację' }}</span>
          </button>
        </div>
      </div>
    </div>
  `,
})
export class NotificationsConfig implements OnInit {
  private http = inject(HttpClient);
  readonly push = inject(PushClient);
  readonly pushMsg = signal<string>('');
  readonly pushErr = signal<boolean>(false);

  readonly emailEnabled = signal<boolean>(false);
  readonly smtpHost = signal<string>('');
  readonly smtpPort = signal<number>(587);
  readonly smtpUser = signal<string>('');
  readonly smtpPass = signal<string>('');
  readonly emailFrom = signal<string>('');
  readonly emailTo = signal<string>('');

  readonly telegramEnabled = signal<boolean>(false);
  readonly sensorPhotos = signal(false);
  readonly sensorCooldown = signal(60);
  readonly telegramToken = signal<string>('');
  readonly telegramChatId = signal<string>('');

  readonly ntfyEnabled = signal<boolean>(false);
  readonly ntfyUrl = signal<string>('');
  readonly ntfyTopic = signal<string>('');
  readonly ntfyToken = signal<string>('');
  readonly ntfyPanelUrl = signal<string>('');
  readonly ntfyActionToken = signal<string>('');

  readonly categories = signal<Record<string, boolean>>({});
  readonly channels = signal<Record<string, { telegram?: boolean; app?: boolean; email?: boolean }>>({});
  readonly CATS: { key: string; label: string }[] = [
    { key: 'alarm', label: 'Alarmy (włamanie, czujniki ruchu/otwarcia, dym, woda)' },
    { key: 'camera', label: 'Kamery — zdjęcia z ruchu/otwarcia' },
    { key: 'battery', label: 'Niski poziom baterii' },
    { key: 'vacuum', label: 'Odkurzacz poza bazą' },
    { key: 'uptime', label: 'Dostępność usług (monitory)' },
    { key: 'system', label: 'Urządzenia / Zigbee offline' },
    { key: 'inverter', label: 'Falownik' },
    { key: 'heating', label: 'Ogrzewanie / piec' },
    { key: 'weather', label: 'Pogoda (ostrzeżenia, burze)' },
    { key: 'arm', label: 'Uzbrojenie / rozbrojenie' },
    { key: 'automation', label: 'Automatyzacje' },
    { key: 'voice', label: 'Przypomnienia głosowe' },
    { key: 'calendar', label: 'Kalendarz (przypomnienia wydarzeń)' },
  ];
  readonly CHANS: { key: 'telegram' | 'app' | 'email'; label: string }[] = [
    { key: 'telegram', label: 'Telegram' },
    { key: 'app', label: 'Apka' },
    { key: 'email', label: 'E-mail' },
  ];
  catOn(key: string): boolean {
    return this.categories()[key] !== false;
  }
  /** Czy dany kanał dostaje ten rodzaj: tylko gdy kategoria włączona i kanał nie wyłączony. */
  chanOn(cat: string, chan: 'telegram' | 'app' | 'email'): boolean {
    if (this.categories()[cat] === false) return false;
    const c = this.channels()[cat];
    return c ? c[chan] !== false : true;
  }
  toggleChan(cat: string, chan: 'telegram' | 'app' | 'email', on: boolean): void {
    this.channels.update((m) => {
      const cur = m[cat] ?? { telegram: true, app: true, email: true };
      return { ...m, [cat]: { ...cur, [chan]: on } };
    });
    // Włączenie dowolnego kanału odblokowuje kategorię; wyłączenie wszystkich — wycisza ją.
    if (on) {
      this.categories.update((c) => ({ ...c, [cat]: true }));
    } else {
      const c = this.channels()[cat]!;
      if (!c.telegram && !c.app && !c.email) this.categories.update((cc) => ({ ...cc, [cat]: false }));
    }
  }
  /** Kategoria jest „włączona", gdy choć jeden jej kanał jest włączony (spójność z backendem). */
  private syncedCategories(): Record<string, boolean> {
    const cats = { ...this.categories() };
    for (const c of this.CATS) {
      cats[c.key] = this.chanOn(c.key, 'telegram') || this.chanOn(c.key, 'app') || this.chanOn(c.key, 'email');
    }
    return cats;
  }

  readonly isSaving = signal<boolean>(false);
  readonly isTestingEmail = signal<boolean>(false);
  readonly isTestingTelegram = signal<boolean>(false);
  readonly isTestingNtfy = signal<boolean>(false);

  readonly statusMessage = signal<string | null>(null);
  readonly statusType = signal<'success' | 'error'>('success');

  ngOnInit(): void {
    this.http.get<{ config: NotificationConfig }>('/api/notifications/config').subscribe({
      next: (res) => {
        if (res?.config) {
          const c = res.config;
          this.emailEnabled.set(c.email_enabled);
          this.smtpHost.set(c.smtp_host || '');
          this.smtpPort.set(c.smtp_port || 587);
          this.smtpUser.set(c.smtp_user || '');
          this.smtpPass.set(c.smtp_pass || '');
          this.emailFrom.set(c.email_from || '');
          this.emailTo.set(c.email_to || '');
          this.telegramEnabled.set(c.telegram_enabled);
          this.telegramToken.set(c.telegram_token || '');
          this.telegramChatId.set(c.telegram_chat_id || '');
          this.sensorPhotos.set(c.telegram_sensor_photos === true);
          this.sensorCooldown.set(c.telegram_sensor_cooldown_sec ?? 60);
          this.ntfyEnabled.set(c.ntfy_enabled === true);
          this.ntfyUrl.set(c.ntfy_url || '');
          this.ntfyTopic.set(c.ntfy_topic || '');
          this.ntfyToken.set(c.ntfy_token || '');
          this.ntfyPanelUrl.set(c.ntfy_panel_url || '');
          this.ntfyActionToken.set(c.ntfy_action_token || '');
          this.categories.set(c.categories ?? {});
          this.channels.set(c.channels ?? {});
        }
      },
      error: () => {
        this.statusMessage.set('Błąd podczas ładowania konfiguracji powiadomień.');
        this.statusType.set('error');
      },
    });
  }

  saveConfig(): void {
    this.isSaving.set(true);
    this.statusMessage.set(null);
    const payload = {
      email_enabled: this.emailEnabled(),
      smtp_host: this.smtpHost(),
      smtp_port: this.smtpPort(),
      smtp_user: this.smtpUser(),
      smtp_pass: this.smtpPass(),
      email_from: this.emailFrom(),
      email_to: this.emailTo(),
      telegram_enabled: this.telegramEnabled(),
      telegram_token: this.telegramToken(),
      telegram_chat_id: this.telegramChatId(),
      telegram_sensor_photos: this.sensorPhotos(),
      telegram_sensor_cooldown_sec: this.sensorCooldown(),
      ntfy_enabled: this.ntfyEnabled(),
      ntfy_url: this.ntfyUrl(),
      ntfy_topic: this.ntfyTopic(),
      ntfy_token: this.ntfyToken(),
      ntfy_panel_url: this.ntfyPanelUrl(),
      ntfy_action_token: this.ntfyActionToken(),
      categories: this.syncedCategories(),
      channels: this.channels(),
    };

    this.http.post('/api/notifications/config', payload).subscribe({
      next: () => {
        this.statusMessage.set('Konfiguracja powiadomień została pomyślnie zapisana.');
        this.statusType.set('success');
        this.isSaving.set(false);
      },
      error: () => {
        this.statusMessage.set('Wystąpił błąd podczas zapisywania konfiguracji.');
        this.statusType.set('error');
        this.isSaving.set(false);
      },
    });
  }

  testEmail(): void {
    this.isTestingEmail.set(true);
    this.statusMessage.set(null);
    const payload = {
      smtp_host: this.smtpHost(),
      smtp_port: this.smtpPort(),
      smtp_user: this.smtpUser(),
      smtp_pass: this.smtpPass(),
      email_from: this.emailFrom(),
      email_to: this.emailTo(),
    };

    this.http.post<{ success: boolean; message: string }>('/api/notifications/test-email', payload).subscribe({
      next: (res) => {
        this.statusMessage.set(res.message || 'Wiadomość testowa SMTP została wysłana!');
        this.statusType.set(res.success ? 'success' : 'error');
        this.isTestingEmail.set(false);
      },
      error: (err) => {
        this.statusMessage.set(err.error?.message || 'Błąd wysyłki SMTP.');
        this.statusType.set('error');
        this.isTestingEmail.set(false);
      },
    });
  }

  readonly isFindingChats = signal(false);
  readonly telegramChats = signal<{ id: string; type: string; name: string }[]>([]);

  findTelegramChats(): void {
    this.isFindingChats.set(true);
    this.statusMessage.set(null);
    this.http
      .post<{ success: boolean; chats: { id: string; type: string; name: string }[]; message?: string }>('/api/notifications/telegram-chats', { telegram_token: this.telegramToken() })
      .subscribe({
        next: (res) => {
          this.isFindingChats.set(false);
          this.telegramChats.set(res.chats);
          if (!res.success) {
            this.statusMessage.set(res.message || 'Nie udało się odczytać czatów bota.');
            this.statusType.set('error');
          } else if (res.chats.length === 0) {
            this.statusMessage.set('Bot nie ma jeszcze wiadomości. Napisz do niego /start w Telegramie i kliknij ponownie (Telegram trzyma je ok. 24 h).');
            this.statusType.set('error');
          } else if (res.chats.length === 1) {
            this.telegramChatId.set(res.chats[0].id);
            this.statusMessage.set(`Znaleziono czat: ${res.chats[0].name}. Zapisz ustawienia i wyślij wiadomość testową.`);
            this.statusType.set('success');
          } else {
            this.statusMessage.set('Bot ma kilka czatów — wybierz właściwy pod polem Chat ID.');
            this.statusType.set('success');
          }
        },
        error: (err) => {
          this.isFindingChats.set(false);
          this.statusMessage.set(err.error?.message || 'Nie udało się odczytać czatów bota.');
          this.statusType.set('error');
        },
      });
  }

  testTelegram(): void {
    this.isTestingTelegram.set(true);
    this.statusMessage.set(null);
    const payload = {
      telegram_token: this.telegramToken(),
      telegram_chat_id: this.telegramChatId(),
    };

    this.http.post<{ success: boolean; message: string }>('/api/notifications/test-telegram', payload).subscribe({
      next: (res) => {
        this.statusMessage.set(res.message || 'Wiadomość testowa Telegram została wysłana!');
        this.statusType.set(res.success ? 'success' : 'error');
        this.isTestingTelegram.set(false);
      },
      error: (err) => {
        this.statusMessage.set(err.error?.message || 'Błąd wysyłki Telegram.');
        this.statusType.set('error');
        this.isTestingTelegram.set(false);
      },
    });
  }

  testNtfy(): void {
    this.isTestingNtfy.set(true);
    this.statusMessage.set(null);
    const payload = {
      ntfy_url: this.ntfyUrl(),
      ntfy_topic: this.ntfyTopic(),
      ntfy_token: this.ntfyToken(),
      ntfy_panel_url: this.ntfyPanelUrl(),
    };
    this.http.post<{ success: boolean; message: string }>('/api/notifications/test-ntfy', payload).subscribe({
      next: (res) => {
        this.statusMessage.set(res.message || 'Powiadomienie testowe ntfy zostało wysłane!');
        this.statusType.set(res.success ? 'success' : 'error');
        this.isTestingNtfy.set(false);
      },
      error: (err) => {
        this.statusMessage.set(err.error?.message || 'Błąd wysyłki ntfy.');
        this.statusType.set('error');
        this.isTestingNtfy.set(false);
      },
    });
  }

  async enablePush(): Promise<void> {
    this.pushMsg.set('');
    const err = await this.push.enable();
    if (err) {
      this.pushErr.set(true);
      this.pushMsg.set(err);
    } else {
      this.pushErr.set(false);
      this.pushMsg.set('Powiadomienia push włączone na tym urządzeniu.');
    }
  }

  async disablePush(): Promise<void> {
    await this.push.disable();
    this.pushErr.set(false);
    this.pushMsg.set('Powiadomienia push wyłączone na tym urządzeniu.');
  }

  async testPush(): Promise<void> {
    this.pushMsg.set('');
    try {
      const sent = await this.push.test();
      this.pushErr.set(sent === 0);
      this.pushMsg.set(sent > 0 ? `Wysłano testowe powiadomienie (${sent}).` : 'Brak aktywnych subskrypcji — włącz push najpierw.');
    } catch {
      this.pushErr.set(true);
      this.pushMsg.set('Nie udało się wysłać testu.');
    }
  }
}
