import { RoomsManager } from './rooms-manager';
import { FloorplanEditor } from './floorplan-editor';
import { Rooms } from '../../services/rooms';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  signal,
  input,
  effect,
} from '@angular/core';
import { Icon } from '../../utils/icon';
import { NotificationsConfig } from './notifications-config';
import { DevicesManager } from './devices-manager';
import { BackupManager } from '../backup-manager/backup-manager';
import { UpdateManager } from './update-manager';
import { AccountsManager } from './accounts-manager';
import { HelpManual } from './help-manual';
import { PresenceSettings } from './presence-settings';
import { AlarmSettings } from '../arm-toggle/alarm-settings';
import { AssistantSettings } from './assistant-settings';
import { CalendarSettings } from './calendar-settings';
import { Auth } from '../../services/auth';
import { Telemetry } from '../../services/telemetry';

export type ServerSubTab =
  | 'devices'
  | 'rooms'
  | 'backup'
  | 'notifications'
  | 'alarm'
  | 'accounts'
  | 'update'
  | 'presence'
  | 'calendar'
  | 'assistant'
  | 'help';

interface SubTabItem {
  id: ServerSubTab;
  title: string;
  subtitle: string;
  icon: string;
  badge?: string;
  badgeClass?: string;
}

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-server-settings',
  imports: [
    Icon,
    NotificationsConfig,
    DevicesManager,
    BackupManager,
    UpdateManager,
    AccountsManager,
    RoomsManager,
    FloorplanEditor,
    HelpManual,
    PresenceSettings,
    CalendarSettings,
    AssistantSettings,
    AlarmSettings,
  ],
  template: `
    <div class="space-y-6">
      <!-- Nagłówek Zbiorczy Ustawień Serwera -->
      <div class="p-6 rounded-2xl bg-gradient-to-r from-slate-900 via-slate-900 to-indigo-950/60 border border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-4 shadow-xl">
        <div class="space-y-1">
          <div class="inline-flex items-center gap-2 px-2.5 py-1 rounded-full text-xs font-semibold bg-indigo-500/10 text-indigo-400 border border-indigo-500/20">
            <mat-icon class="text-sm !w-4 !h-4">settings</mat-icon>
            <span>Centrum Administracji i Ustawień Hosta</span>
          </div>
          <h2 class="text-2xl font-bold text-white tracking-tight">
            Ustawienia Serwera & Konfiguracja Usług Systemowych
          </h2>
        </div>

      </div>

      <!-- KAFELKI POD SOBĄ Z PODZAKŁADKAMI (Zamiast niewygodnego poziomego paska) -->
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <!-- Lewa Kolumna: Pionowe Kafelki Podzakładek -->
        <div class="lg:col-span-4 xl:col-span-3 space-y-2.5">
          <div class="text-[11px] font-bold uppercase tracking-wider text-slate-400 px-1 mb-1 flex items-center justify-between">
            <span>Podzakładki Administracji</span>
            <span class="text-[10px] text-cyan-400 font-mono">Wybierz moduł</span>
          </div>

          <div class="space-y-2">
            @for (tab of subTabs(); track tab.id) {
              <button
                (click)="activeSubTab.set(tab.id)"
                class="w-full text-left p-3.5 rounded-2xl border transition-all cursor-pointer relative group flex items-start gap-3 shadow-md"
                [class.bg-slate-800]="activeSubTab() === tab.id"
                [class.border-cyan-500]="activeSubTab() === tab.id"
                [class.shadow-cyan-950/40]="activeSubTab() === tab.id"
                [class.bg-slate-900/80]="activeSubTab() !== tab.id"
                [class.border-slate-800]="activeSubTab() !== tab.id"
                [class.hover:border-slate-700]="activeSubTab() !== tab.id"
                [class.hover:bg-slate-900]="activeSubTab() !== tab.id"
              >
                <!-- Lewa krawędź aktywnego kafelka -->
                @if (activeSubTab() === tab.id) {
                  <div class="absolute left-0 top-3 bottom-3 w-1 bg-gradient-to-b from-cyan-400 to-blue-500 rounded-r"></div>
                }

                <!-- Ikona kafelka -->
                <div
                  class="p-2.5 rounded-xl border shrink-0 transition-colors"
                  [class.bg-cyan-500/20]="activeSubTab() === tab.id"
                  [class.border-cyan-500/40]="activeSubTab() === tab.id"
                  [class.text-cyan-300]="activeSubTab() === tab.id"
                  [class.bg-slate-950]="activeSubTab() !== tab.id"
                  [class.border-slate-800]="activeSubTab() !== tab.id"
                  [class.text-slate-400]="activeSubTab() !== tab.id"
                >
                  <mat-icon class="text-lg !w-5 !h-5">{{ tab.icon }}</mat-icon>
                </div>

                <!-- Tytuł, opis i badge -->
                <div class="min-w-0 flex-1">
                  <div class="flex items-center justify-between gap-1.5">
                    <span
                      class="text-xs font-bold truncate transition-colors"
                      [class.text-white]="activeSubTab() === tab.id"
                      [class.text-slate-300]="activeSubTab() !== tab.id"
                      [class.group-hover:text-white]="activeSubTab() !== tab.id"
                    >
                      {{ tab.title }}
                    </span>
                    @if (tab.badge) {
                      <span
                        class="text-[10px] font-mono px-2 py-0.5 rounded-full font-bold shrink-0 border"
                        [class]="tab.badgeClass || 'bg-slate-800 text-slate-300 border-slate-700'"
                      >
                        {{ tab.badge }}
                      </span>
                    }
                  </div>
                  <p class="text-[11px] text-slate-400 mt-0.5 leading-snug line-clamp-2">
                    {{ tab.subtitle }}
                  </p>
                </div>

                <mat-icon
                  class="text-sm !w-4 !h-4 shrink-0 transition-transform self-center"
                  [class.text-cyan-400]="activeSubTab() === tab.id"
                  [class.translate-x-0.5]="activeSubTab() === tab.id"
                  [class.text-slate-600]="activeSubTab() !== tab.id"
                  [class.group-hover:text-slate-400]="activeSubTab() !== tab.id"
                >
                  chevron_right
                </mat-icon>
              </button>
            }
          </div>
        </div>

        <!-- Prawa Kolumna: Treść Wybranej Podzakładki -->
        <div class="lg:col-span-8 xl:col-span-9 min-w-0">
          @switch (activeSubTab()) {
            @case ('devices') {
              <app-devices-manager></app-devices-manager>
            }
            @case ('rooms') {
              <app-rooms-manager></app-rooms-manager>
              <app-floorplan-editor></app-floorplan-editor>
            }
            @case ('notifications') {
              <app-notifications-config></app-notifications-config>
            }
            @case ('alarm') {
              <!-- Dopiero po pobraniu ustawień: formularz bierze z nich wartości początkowe -->
              @if (telemetry.alarmConfig()) {
                <app-alarm-settings></app-alarm-settings>
              } @else {
                <div class="p-5 text-sm text-slate-400">Wczytywanie…</div>
              }
            }
            @case ('backup') {
              <app-backup-manager></app-backup-manager>
            }
            @case ('accounts') {
              @defer {
                <app-accounts-manager></app-accounts-manager>
              } @loading (minimum 200ms) {
                <div class="p-5 text-sm text-slate-400">Wczytywanie…</div>
              }
            }
            @case ('update') {
              @defer {
                <app-update-manager></app-update-manager>
              } @loading (minimum 200ms) {
                <div class="p-5 text-sm text-slate-400">Wczytywanie…</div>
              }
            }
            @case ('presence') {
              <app-presence-settings></app-presence-settings>
            }
            @case ('calendar') {
              <app-calendar-settings></app-calendar-settings>
            }
            @case ('assistant') {
              <app-assistant-settings></app-assistant-settings>
            }
            @case ('help') {
              <app-help-manual></app-help-manual>
            }
          }
        </div>
      </div>
    </div>
  `,
})
export class ServerSettings {
  readonly telemetry = inject(Telemetry);
  readonly auth = inject(Auth);
  readonly rooms = inject(Rooms);
  readonly subTab = input<ServerSubTab>();

  readonly activeSubTab = signal<ServerSubTab>('devices');

  constructor() {
    void this.rooms.load();
    effect(() => {
      const target = this.subTab();
      if (target) {
        this.activeSubTab.set(target);
      }
    });
  }

  readonly subTabs = computed<SubTabItem[]>(() => {
    const allCount = this.telemetry.allDevices().length;
    const deletedCount = this.telemetry.allDevices().filter((d) => d.is_deleted).length;

    return [
      {
        id: 'devices',
        title: 'Urządzenia (Rejestr Floty)',
        subtitle: 'Rejestr floty urządzeń',
        icon: 'devices_other',
        badge: deletedCount > 0 ? `${allCount} (${deletedCount} usun.)` : `${allCount}`,
        badgeClass: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40',
      },
      {
        id: 'rooms',
        title: 'Pomieszczenia',
        subtitle: 'Dla urządzeń, scen i głosu',
        icon: 'meeting_room',
        badge: this.rooms.list().length ? `${this.rooms.list().length}` : undefined,
        badgeClass: 'bg-sky-500/20 text-sky-300 border-sky-500/40',
      },
      {
        id: 'backup',
        title: 'Kopia Zapasowa (Backup & Restore)',
        subtitle: 'Zapis i odtwarzanie ustawień',
        icon: 'settings_backup_restore',
        badge: 'Eksport/Import',
        badgeClass: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40',
      },
      {
        id: 'notifications',
        title: 'Powiadomienia (SMTP & Telegram)',
        subtitle: 'E-mail i Telegram przy alarmach',
        icon: 'notifications',
      },
      {
        id: 'alarm',
        title: 'Alarm',
        subtitle: 'Czujniki, PIN, syrena i kamery',
        icon: 'shield',
        badge: this.telemetry.armState()?.armed ? 'uzbrojony' : undefined,
        badgeClass: 'bg-rose-500/20 text-rose-300 border-rose-500/40',
      },
      {
        id: 'accounts',
        title: 'Konta i logowanie',
        subtitle: this.auth.enabled() ? 'Hasło, konta i logowanie' : 'Logowanie wyłączone — utwórz konto',
        icon: 'manage_accounts',
        badge: this.auth.enabled() ? (this.auth.user()?.username ?? undefined) : 'otwarty',
        badgeClass: this.auth.enabled() ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40' : 'bg-amber-500/20 text-amber-300 border-amber-500/40',
      },
      {
        id: 'update',
        title: 'Aktualizacja',
        subtitle: 'Wersja i aktualizacja panelu',
        icon: 'system_update',
      },
      {
        id: 'presence',
        title: 'Obecność (geofencing)',
        subtitle: 'Kto jest w domu — sceny',
        icon: 'home_pin',
      },
      {
        id: 'calendar',
        title: 'Kalendarz domowy',
        subtitle: 'Linki iCal (Google) i przypomnienia',
        icon: 'calendar_month',
      },
      ...(this.auth.isAdmin()
        ? [{ id: 'assistant' as const, title: 'Asystent AI', subtitle: 'Klucz, model i limit', icon: 'smart_toy' }]
        : []),
      {
        id: 'help',
        title: 'Instrukcja obsługi',
        subtitle: 'Jak działają funkcje domu',
        icon: 'menu_book',
      },
    ];
  });
}
