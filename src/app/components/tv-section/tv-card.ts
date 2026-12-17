import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { Icon } from '../../utils/icon';
import type { Device } from '../../models/telemetry.models';

export interface TvCommandEvent {
  device: Device;
  command: Record<string, unknown>;
}

/** Kafelek telewizora: stan, głośność, źródło/aplikacja, kanał, pilot, odtwarzanie, Ambilight/komunikat. */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-tv-card',
  imports: [Icon],
  template: `
    <article class="h-full p-4 rounded-2xl bg-slate-900/80 border flex flex-col gap-3 transition-colors"
      [class.border-violet-700/60]="isOn()" [class.border-slate-800]="!isOn()">
      <!-- Nagłówek -->
      <header class="flex items-start justify-between gap-2">
        <button class="flex items-start gap-2.5 min-w-0 text-left cursor-pointer" (click)="cardClicked.emit(device())" title="Historia i analityka">
          <div class="w-10 h-10 shrink-0 rounded-xl flex items-center justify-center border"
            [class.bg-violet-600/20]="isOn()" [class.border-violet-500/40]="isOn()" [class.text-violet-300]="isOn()"
            [class.bg-slate-800/60]="!isOn()" [class.border-slate-700]="!isOn()" [class.text-slate-500]="!isOn()">
            <mat-icon class="text-xl !w-6 !h-6">{{ isOn() ? 'tv' : 'tv_off' }}</mat-icon>
          </div>
          <div class="min-w-0">
            @if (device().room) {
              <span class="inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 mb-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30 font-semibold max-w-full">
                <mat-icon class="text-[10px] !w-3 !h-3 shrink-0">meeting_room</mat-icon>
                <span class="truncate">{{ device().room }}</span>
              </span>
            }
            <div class="text-sm font-bold text-white truncate">{{ device().friendly_name }}</div>
            <div class="text-[11px] text-slate-400 truncate">{{ device().model || (device().tv_brand === 'lg' ? 'LG webOS' : device().tv_brand === 'philips' ? 'Philips' : 'Android TV') }}</div>
          </div>
        </button>
        <div class="flex items-center gap-1 shrink-0">
          <button (click)="renameRequested.emit(device())" class="p-1.5 rounded-lg text-slate-500 hover:text-white hover:bg-slate-800 cursor-pointer" title="Zmień nazwę">
            <mat-icon class="text-sm !w-4 !h-4">edit</mat-icon>
          </button>
          <button
            (click)="send({ state: isOn() ? 'OFF' : 'ON' })"
            [disabled]="!isOn() && !has('power_on')"
            class="px-2.5 h-8 rounded-lg font-bold text-xs flex items-center gap-1 transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-40"
            [class.bg-emerald-600]="isOn()" [class.text-white]="isOn()"
            [class.bg-slate-800]="!isOn()" [class.text-slate-300]="!isOn()"
            [title]="isOn() ? 'Wyłącz telewizor' : has('power_on') ? 'Włącz (Wake-on-LAN)' : 'Włączanie przez sieć niedostępne (brak MAC)'"
          >
            <mat-icon class="text-sm !w-4 !h-4">power_settings_new</mat-icon>
            {{ isOn() ? 'ON' : 'OFF' }}
          </button>
        </div>
      </header>

      <!-- Co jest na ekranie -->
      <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800 text-xs">
        @if (isOn()) {
          <div class="flex items-center gap-2 min-w-0">
            <mat-icon class="text-violet-300 text-base !w-5 !h-5 shrink-0">{{ device().tv_channel || device().tv_channel_name ? 'live_tv' : device().tv_input ? 'input' : 'apps' }}</mat-icon>
            <div class="min-w-0">
              <div class="font-bold text-white truncate">{{ device().tv_app_title || '—' }}</div>
              @if (device().tv_channel || device().tv_channel_name) {
                <div class="text-[11px] text-slate-300 truncate">
                  {{ device().tv_channel ? device().tv_channel + ' · ' : '' }}{{ device().tv_channel_name }}{{ device().tv_program ? ' — ' + device().tv_program : '' }}
                </div>
              }
            </div>
          </div>
        } @else {
          <div class="text-slate-400">{{ device().tv_power === 'standby' ? 'Tryb czuwania' : 'Wyłączony lub poza siecią' }}</div>
        }
        @if (device().last_error) {
          <div class="mt-1.5 text-[11px] text-amber-300">{{ device().last_error }}</div>
        }
      </div>

      @if (isOn()) {
        <!-- Głośność -->
        @if (has('volume')) {
          <div class="flex items-center gap-2 text-xs">
            <button (click)="send({ tv_muted: !device().tv_muted })" class="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 cursor-pointer" [title]="device().tv_muted ? 'Włącz dźwięk' : 'Wycisz'">
              <mat-icon class="text-base !w-5 !h-5" [class.text-rose-400]="device().tv_muted" [class.text-slate-200]="!device().tv_muted">{{ device().tv_muted ? 'volume_off' : 'volume_up' }}</mat-icon>
            </button>
            <button (click)="send({ tv_volume_step: -1 })" class="w-8 h-8 rounded-lg bg-slate-800 hover:bg-slate-700 text-white font-bold cursor-pointer" title="Ciszej">−</button>
            <input
              type="range"
              min="0"
              [max]="device().tv_volume_max || 100"
              [value]="device().tv_volume ?? 0"
              (change)="send({ tv_volume: +$any($event.target).value })"
              class="flex-1 min-w-0 accent-violet-500"
              aria-label="Głośność"
            />
            <button (click)="send({ tv_volume_step: 1 })" class="w-8 h-8 rounded-lg bg-violet-600 hover:bg-violet-500 text-white font-bold cursor-pointer" title="Głośniej">+</button>
            <span class="w-8 text-right font-mono font-bold text-white tabular-nums">{{ device().tv_volume ?? '—' }}</span>
          </div>
        }

        <!-- Źródło i aplikacje -->
        <div class="grid grid-cols-2 gap-2 text-xs">
          @if (has('input') && inputs().length) {
            <select (change)="onSelect('tv_input', $event)" class="min-w-0 px-2 py-2 rounded-lg bg-slate-950 border border-slate-700 text-slate-200 cursor-pointer" aria-label="Źródło sygnału">
              <option value="">Źródło…</option>
              <option value="TV" [selected]="device().tv_input === 'TV'">Telewizja</option>
              @for (i of inputs(); track i.id) {
                <option [value]="i.id" [selected]="device().tv_input === i.id">{{ i.title }}{{ i.connected ? ' •' : '' }}</option>
              }
            </select>
          } @else if (device().tv_brand === 'philips' || device().tv_brand === 'androidtv') {
            <button (click)="send({ tv_input: 'TV' })" class="px-2 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold cursor-pointer">Telewizja</button>
          }
          @if (has('apps') && apps().length) {
            <select (change)="onSelect('tv_app', $event)" class="min-w-0 px-2 py-2 rounded-lg bg-slate-950 border border-slate-700 text-slate-200 cursor-pointer" aria-label="Uruchom aplikację">
              <option value="">Aplikacja…</option>
              @for (a of apps(); track a.id) {
                <option [value]="a.id" [selected]="device().tv_app === a.id">{{ a.title }}</option>
              }
            </select>
          }
        </div>

        <!-- Kanały, odtwarzanie -->
        <div class="flex items-center justify-between gap-1.5 text-xs">
          @if (has('channel')) {
            <div class="flex items-center gap-1">
              <button (click)="send({ tv_channel_step: -1 })" class="px-2 h-8 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold cursor-pointer" title="Poprzedni kanał">CH−</button>
              <button (click)="send({ tv_channel_step: 1 })" class="px-2 h-8 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold cursor-pointer" title="Następny kanał">CH+</button>
            </div>
          }
          @if (has('media')) {
            <div class="flex items-center gap-1">
              @for (m of media; track m.cmd) {
                <button (click)="send({ tv_media: m.cmd })" class="w-8 h-8 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center justify-center cursor-pointer" [title]="m.title">
                  <mat-icon class="text-base !w-5 !h-5">{{ m.icon }}</mat-icon>
                </button>
              }
            </div>
          }
        </div>

        <!-- Pilot -->
        @if (has('remote')) {
          <button (click)="remoteOpen.set(!remoteOpen())" class="flex items-center gap-1.5 text-[11px] font-semibold text-slate-400 hover:text-white cursor-pointer">
            <mat-icon class="text-sm !w-4 !h-4">settings_remote</mat-icon>
            {{ remoteOpen() ? 'Ukryj pilota' : 'Pokaż pilota' }}
          </button>
          @if (remoteOpen()) {
            <div class="grid grid-cols-3 gap-1.5 max-w-[220px] mx-auto">
              <button (click)="key('back')" class="h-10 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center justify-center cursor-pointer" title="Wstecz"><mat-icon>arrow_back</mat-icon></button>
              <button (click)="key('up')" class="h-10 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center justify-center cursor-pointer" title="Góra"><mat-icon>keyboard_arrow_up</mat-icon></button>
              <button (click)="key('home')" class="h-10 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center justify-center cursor-pointer" title="Ekran główny"><mat-icon>home</mat-icon></button>
              <button (click)="key('left')" class="h-10 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center justify-center cursor-pointer" title="Lewo"><mat-icon>keyboard_arrow_left</mat-icon></button>
              <button (click)="key('ok')" class="h-10 rounded-lg bg-violet-600 hover:bg-violet-500 text-white font-bold cursor-pointer" title="OK">OK</button>
              <button (click)="key('right')" class="h-10 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center justify-center cursor-pointer" title="Prawo"><mat-icon>keyboard_arrow_right</mat-icon></button>
              <button (click)="key('menu')" class="h-10 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center justify-center cursor-pointer" title="Menu / ustawienia"><mat-icon>menu</mat-icon></button>
              <button (click)="key('down')" class="h-10 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center justify-center cursor-pointer" title="Dół"><mat-icon>keyboard_arrow_down</mat-icon></button>
              <button (click)="key('info')" class="h-10 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center justify-center cursor-pointer" title="Informacje"><mat-icon>info</mat-icon></button>
            </div>
          }
        }

        <!-- Funkcje marki -->
        @if (has('ambilight')) {
          <button (click)="send({ tv_ambilight: !device().tv_ambilight })"
            class="flex items-center justify-between gap-2 p-2 rounded-lg border text-xs cursor-pointer"
            [class.bg-amber-950/40]="device().tv_ambilight" [class.border-amber-700/60]="device().tv_ambilight" [class.text-amber-200]="device().tv_ambilight"
            [class.bg-slate-950]="!device().tv_ambilight" [class.border-slate-800]="!device().tv_ambilight" [class.text-slate-400]="!device().tv_ambilight">
            <span class="flex items-center gap-1.5"><mat-icon class="text-sm !w-4 !h-4">highlight</mat-icon>Ambilight</span>
            <span class="font-bold">{{ device().tv_ambilight ? 'WŁ.' : 'WYŁ.' }}</span>
          </button>
        }
        @if (has('toast')) {
          <form class="flex gap-1.5 text-xs" (submit)="$event.preventDefault(); sendToast(toastInput.value); toastInput.value = ''">
            <input #toastInput maxlength="200" placeholder="Wiadomość na ekran TV…" aria-label="Wiadomość na ekran telewizora"
              class="flex-1 min-w-0 px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white focus:border-violet-500 outline-none" />
            <button type="submit" class="px-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer" title="Wyświetl na ekranie">
              <mat-icon class="text-sm !w-4 !h-4">chat</mat-icon>
            </button>
          </form>
        }
      }

      <footer class="mt-auto pt-1 flex items-center justify-between text-[10px] font-mono text-slate-500">
        <span>{{ device().ip_address }}</span>
        @if (device().tv_sound_output && isOn()) {
          <span>{{ soundLabel() }}</span>
        }
      </footer>
    </article>
  `,
})
export class TvCard {
  readonly device = input.required<Device>();
  readonly commandRequested = output<TvCommandEvent>();
  readonly cardClicked = output<Device>();
  readonly renameRequested = output<Device>();

  readonly remoteOpen = signal(false);

  readonly media = [
    { cmd: 'rewind', icon: 'fast_rewind', title: 'Przewiń do tyłu' },
    { cmd: 'play', icon: 'play_arrow', title: 'Odtwarzaj' },
    { cmd: 'pause', icon: 'pause', title: 'Pauza' },
    { cmd: 'fastforward', icon: 'fast_forward', title: 'Przewiń do przodu' },
  ];

  readonly isOn = computed(() => this.device().state === 'ON' && this.device().connection_status !== 'offline');
  readonly inputs = computed(() => this.device().tv_inputs ?? []);
  readonly apps = computed(() => this.device().tv_apps ?? []);
  readonly soundLabel = computed(() => {
    const o = this.device().tv_sound_output ?? '';
    if (/external|speaker/.test(o) && !/tv_speaker$/.test(o)) return 'Dźwięk: zewnętrzny';
    if (/tv_speaker/.test(o)) return 'Dźwięk: głośniki TV';
    if (/bt|bluetooth/.test(o)) return 'Dźwięk: Bluetooth';
    if (/headphone/.test(o)) return 'Dźwięk: słuchawki';
    return `Dźwięk: ${o}`;
  });

  has(cap: string): boolean {
    return (this.device().tv_caps ?? []).includes(cap);
  }

  send(command: Record<string, unknown>): void {
    this.commandRequested.emit({ device: this.device(), command });
  }

  key(k: string): void {
    this.send({ tv_key: k });
  }

  onSelect(field: 'tv_input' | 'tv_app', event: Event): void {
    const el = event.target as HTMLSelectElement;
    if (el.value) this.send({ [field]: el.value });
  }

  sendToast(text: string): void {
    if (text.trim()) this.send({ tv_toast: text.trim() });
  }
}
