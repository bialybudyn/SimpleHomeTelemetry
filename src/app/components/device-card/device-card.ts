import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { SensorFeedPicker } from './sensor-feed-picker';
import { exposedProps, feedKindOf, hasTwoSources } from '../../models/sensor-feed.models';
import { Icon } from '../../utils/icon';
import { Device, DeviceCategory } from '../../models/telemetry.models';
import { VACUUM_ACTIVITY_LABELS, VACUUM_MODE_LABELS, VACUUM_SUCTION_LABELS, vacuumActivity, vacuumFaultText } from '../../models/vacuum.models';
import { formatEuropeanDateTime, formatEuropeanDate, format24hTime } from '../../utils/date-format';
import { Telemetry } from '../../services/telemetry';
import { Auth } from '../../services/auth';
import { CctvCameras } from '../../services/cctv-cameras';
import { ConfirmDialog } from '../../services/confirm-dialog';
import { SnapshotCalibrator } from '../../services/snapshot-calibrator';
import { offsetLabel } from '../../models/snapshot-calibration.models';
import { flattenExposes } from '../../../backend/state-mapper';
import { HelpIcon } from '../help-icon/help-icon';
import { guideKey } from '../../help/device-guide';
import { FirmwareUpdate } from '../firmware-update/firmware-update';
import { firmwareVisible } from '../../utils/firmware';
import { ZigbeeSettings } from '../zigbee-settings/zigbee-settings';
import { ScheduleEditor } from '../cctv-view/schedule-editor';
import type { CameraSchedule } from '../../models/cctv-schedule.models';
import {
  ComfortLevel,
  BUTTON_SETTINGS,
  DISPLAY_TH_SENSOR_SETTINGS,
  DRY_CONTACT_RELAY_SETTINGS,
  TRV_DISPLAY_SETTINGS,
  ZigbeeSettingDef,
  comfortLevel,
  impulseSeconds,
} from '../zigbee-settings/zigbee-settings.defs';

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-device-card',
  imports: [Icon, HelpIcon, FirmwareUpdate, ZigbeeSettings, SensorFeedPicker, ScheduleEditor],
  template: `
    <div
      tabindex="0"
      role="button"
      (click)="cardClicked.emit(device())"
      (keydown.enter)="cardClicked.emit(device())"
      (keydown.space)="cardClicked.emit(device())"
      class="group relative bg-slate-900/90 hover:bg-slate-900 border rounded-2xl p-5 transition-all duration-300 cursor-pointer shadow-md focus:outline-none"
      [class.border-slate-800]="!tempRank()"
      [class.hover:border-slate-700/80]="!tempRank()"
      [class.hover:shadow-xl]="!tempRank()"
      [class.hover:shadow-cyan-950/20]="!tempRank()"
      [class.focus:border-cyan-500]="!tempRank()"
      [class.border-red-500]="tempRank() === 'max'"
      [class.ring-2]="!!tempRank()"
      [class.ring-red-500/70]="tempRank() === 'max'"
      [class.shadow-2xl]="!!tempRank()"
      [class.shadow-red-600/30]="tempRank() === 'max'"
      [class.bg-gradient-to-b]="!!tempRank()"
      [class.from-red-950/50]="tempRank() === 'max'"
      [class.via-slate-900/95]="!!tempRank()"
      [class.to-slate-900]="!!tempRank()"
      [class.border-sky-400]="tempRank() === 'min'"
      [class.ring-sky-400/70]="tempRank() === 'min'"
      [class.shadow-sky-500/30]="tempRank() === 'min'"
      [class.from-sky-950/50]="tempRank() === 'min'"
      [class.telemetry-updated]="device().isRecentlyUpdated"
    >
      <!-- Wskaźnik skrajnych temperatur (Najwyższa / Najniższa - wykluczając termostaty) -->
      @if (tempRank() === 'max') {
        <div class="mb-3 px-3 py-1.5 rounded-xl bg-red-500/20 border border-red-500/60 flex items-center justify-between text-red-200 text-xs font-mono font-bold animate-pulse shadow-md shadow-red-950/50">
          <div class="flex items-center gap-1.5">
            <mat-icon class="text-sm !w-4 !h-4 text-red-400">local_fire_department</mat-icon>
            <span>NAJWYŻSZA TEMPERATURA (MAX)</span>
          </div>
          <span class="text-red-200 font-extrabold text-sm">{{ formattedTemp() }}°C</span>
        </div>
      } @else if (tempRank() === 'min') {
        <div class="mb-3 px-3 py-1.5 rounded-xl bg-sky-500/20 border border-sky-400/60 flex items-center justify-between text-sky-200 text-xs font-mono font-bold animate-pulse shadow-md shadow-sky-950/50">
          <div class="flex items-center gap-1.5">
            <mat-icon class="text-sm !w-4 !h-4 text-sky-400">ac_unit</mat-icon>
            <span>NAJNIŻSZA TEMPERATURA (MIN)</span>
          </div>
          <span class="text-sky-200 font-extrabold text-sm">{{ formattedTemp() }}°C</span>
        </div>
      }

      <!-- Górny wiersz: Badge Kategorii, Nazwa, Zmiana Nazwy oraz Bateria / Zasilanie -->
      <div class="flex items-start justify-between gap-3 mb-3.5">
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-1.5 mb-1 flex-wrap">
            <span
              class="text-[10px] font-mono uppercase px-2 py-0.5 rounded-md font-semibold tracking-wide border"
              [class]="categoryBadgeClass()"
            >
              {{ categoryBadgeLabel() }}
            </span>
            @if (device().room) {
              <span class="inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-500/30 font-semibold max-w-[11rem]" [title]="'Pomieszczenie: ' + device().room">
                <mat-icon class="text-[10px] !w-3 !h-3 shrink-0">meeting_room</mat-icon>
                <span class="truncate">{{ device().room }}</span>
              </span>
            }
            @if (isWifiDevice()) {
              <span class="inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">
                <mat-icon class="text-[10px] !w-3 !h-3">wifi</mat-icon>
                <span>Wi-Fi</span>
              </span>
            }
            @if (isBasicZb1gsp()) {
              <span class="inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30 font-semibold" title="Urządzenie na szynę DIN 35mm (32A / 7680W)">
                <mat-icon class="text-[10px] !w-3 !h-3">electrical_services</mat-icon>
                <span>Szyna DIN • 32A</span>
              </span>
              <span class="inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/30" title="Wzmacniacz sygnału sieci Zigbee Mesh (Router)">
                <mat-icon class="text-[10px] !w-3 !h-3">router</mat-icon>
                <span>Router Mesh</span>
              </span>
            }
            @if (isSonoffDevice()) {
              @if (device().ip_address) {
                <button
                  (click)="openDeviceConfig($event, 'sonoff')"
                  class="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/30 hover:bg-cyan-500/25 transition-colors cursor-pointer"
                  title="Sonoff LAN aktywny. Kliknij aby edytować parametry, IP lub klucze"
                >
                  <mat-icon class="text-[11px] !w-3 !h-3 text-cyan-400">wifi</mat-icon>
                  <span>Sonoff LAN: {{ device().ip_address }}</span>
                </button>
              } @else {
                <button
                  (click)="openDeviceConfig($event, 'sonoff')"
                  class="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/50 hover:bg-amber-500/30 transition-colors cursor-pointer animate-pulse"
                  title="Brak adresu IP. Gniazdko zgłasza go samo przez mDNS; kliknij, aby wpisać adres ręcznie"
                >
                  <mat-icon class="text-[11px] !w-3 !h-3 text-amber-400">warning</mat-icon>
                  <span>Sonoff: Brak IP (Konfiguruj)</span>
                </button>
              }
            } @else if (isTuyaDevice() || category() === 'fan' || category() === 'smoke') {
              @if (device().has_local_key) {
                <button
                  (click)="openDeviceConfig($event, 'tuya')"
                  class="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 hover:bg-emerald-500/25 transition-colors cursor-pointer"
                  title="Sterowanie lokalne Tuya (Local Key skonfigurowany)"
                >
                  <mat-icon class="text-[11px] !w-3 !h-3 text-emerald-400">vpn_key</mat-icon>
                  <span>Tuya LAN: klucz OK</span>
                </button>
              } @else {
                <button
                  (click)="openDeviceConfig($event, 'tuya')"
                  class="inline-flex items-center gap-1 text-[10px] font-mono px-2 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/40 hover:bg-amber-500/30 transition-colors cursor-pointer"
                  title="Kliknij, aby pobrać klucz Tuya Local Key kodem QR albo wpisać go ręcznie"
                >
                  <mat-icon class="text-[11px] !w-3 !h-3 text-amber-400">qr_code_scanner</mat-icon>
                  <span>Pobierz Local Key (Tuya)</span>
                </button>
              }
            }
            @if (device().vendor) {
              <span class="text-[10px] font-mono text-slate-500 truncate max-w-[120px]">
                {{ device().vendor }}
              </span>
            }
          </div>

          <div class="flex items-center gap-1.5">
            <h3 class="text-sm font-bold text-white truncate group-hover:text-cyan-300 transition-colors">
              {{ device().friendly_name || device().ieee_address }}
            </h3>
            @if (canConfigure()) {
            <button
              (click)="onRenameClick($event)"
              class="text-slate-500 hover:text-cyan-400 p-0.5 rounded opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
              title="Zmień nazwę urządzenia"
            >
              <mat-icon class="text-xs !w-3.5 !h-3.5">edit</mat-icon>
            </button>
            <button
              (click)="onDeleteClick($event)"
              class="text-slate-500 hover:text-rose-400 p-0.5 rounded opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
              title="Usuń urządzenie z pulpitu na żywo"
            >
              <mat-icon class="text-xs !w-3.5 !h-3.5">delete_outline</mat-icon>
            </button>
            }
          </div>
          <div class="flex items-center gap-2 text-[11px] font-mono text-slate-500 truncate mt-0.5">
            <span class="truncate">{{ device().model }}</span>
            <app-help-icon [topic]="guideTopic()" />
            @if (deviceIpAddress()) {
              <span class="text-indigo-400 font-semibold shrink-0">IP: {{ deviceIpAddress() }}</span>
            }
          </div>
        </div>

        <!-- Wskaźnik zasilania: Bateria lub Zasilanie sieciowe 230V -->
        @if (device().battery !== undefined && device().battery !== null) {
          <div
            class="flex items-center gap-1 text-xs font-mono shrink-0 px-2 py-1 rounded-md bg-slate-950/80 border border-slate-800"
            [title]="'Poziom baterii: ' + device().battery + '%'"
          >
            <mat-icon class="text-sm !w-4 !h-4" [class]="batteryColorClass()">
              {{ batteryIcon() }}
            </mat-icon>
            <span class="tabular-nums font-semibold" [class]="batteryColorClass()">
              {{ device().battery }}%
            </span>
          </div>
        } @else if (isBatteryPowered()) {
          <div
            class="flex items-center gap-1 text-xs font-mono shrink-0 px-2 py-1 rounded-md bg-slate-950/80 border border-slate-800 text-slate-500"
            title="Urządzenie bateryjne — poziom baterii jeszcze nie odczytany"
          >
            <mat-icon class="text-sm !w-4 !h-4">battery_unknown</mat-icon>
            <span>—</span>
          </div>
        } @else if (isMainsPowered()) {
          <div
            class="flex items-center gap-1 text-[11px] font-mono shrink-0 px-2 py-1 rounded-md bg-slate-950/80 border border-slate-800 text-slate-400"
            title="Zasilanie sieciowe"
          >
            <mat-icon class="text-xs !w-3.5 !h-3.5 text-cyan-400">power</mat-icon>
            <span>230V</span>
          </div>
        }
      </div>

      <!-- Ostrzeżenie o braku połączenia / błędzie offline -->
      @if (isDeviceOffline() || device().last_error) {
        <div class="mb-3.5 p-2.5 rounded-xl bg-rose-950/30 border border-rose-500/30 text-rose-200 text-xs flex items-start justify-between gap-2 shadow-sm">
          <div class="flex items-start gap-1.5 min-w-0">
            <mat-icon class="text-xs !w-4 !h-4 text-rose-400 shrink-0 mt-0.5">cloud_off</mat-icon>
            <div class="min-w-0">
              <span class="font-bold text-rose-300 block">{{ isDeviceOffline() ? 'Brak połączenia z urządzeniem (Offline)' : missingSonoffKey() ? 'Urządzenie w sieci, brak klucza' : 'Problem z urządzeniem' }}</span>
              @if (device().last_error) {
                <span class="text-[11px] text-slate-300 font-mono block truncate" [title]="device().last_error">{{ device().last_error }}</span>
              } @else {
                <span class="text-[11px] text-slate-400 block">Brak transmisji pakietów w sieci</span>
              }
            </div>
          </div>
          @if (isWifiDevice() || device().has_local_key) {
            <div class="flex flex-col gap-1 shrink-0">
              <button
                (click)="onTestConnection($event)"
                class="px-2 py-1 rounded-lg bg-rose-600/30 hover:bg-rose-600/50 text-rose-200 text-[10px] font-bold border border-rose-500/40 transition-colors cursor-pointer"
                title="Sprawdź połączenie z urządzeniem w sieci LAN"
              >
                Sprawdź LAN
              </button>
              @if (canConfigure() && (isSonoffDevice() || isTuyaDevice())) {
                <button
                  (click)="openDeviceConfig($event)"
                  class="px-2 py-1 rounded-lg bg-slate-700/60 hover:bg-slate-600/70 text-slate-200 text-[10px] font-bold border border-slate-600/50 transition-colors cursor-pointer"
                  title="Wpisz ręcznie adres IP urządzenia albo wymuś jego wyszukanie w sieci"
                >
                  Zmień IP
                </button>
              }
            </div>
          }
        </div>
      }

      <!-- SEKCJA GŁÓWNA KAFELKA W ZALEŻNOŚCI OD TYPU URZĄDZENIA -->

      <!-- 1. GŁOWICA TERMOSTATYCZNA (Sonoff TRVZB / TRVZB Gen 2) -->
      @if (category() === 'climate') {
        <div class="space-y-3 mb-4">
          <!-- Główny panel nastawy temperatury z przyciskami +/- -->
          <div class="p-3.5 rounded-xl bg-slate-950/90 border border-slate-800 flex items-center justify-between gap-3">
            <div>
              <div class="text-[11px] font-medium text-slate-400 flex items-center gap-1">
                <mat-icon class="text-rose-400 text-xs !w-3.5 !h-3.5">thermostat</mat-icon>
                <span>Nastawa zadana</span>
              </div>
              <div class="flex items-baseline gap-1 mt-0.5">
                <span class="text-2xl font-bold font-mono text-white tabular-nums tracking-tight">
                  {{ setpointTemp() }}
                </span>
                <span class="text-xs font-mono text-rose-400">°C</span>
              </div>
            </div>

            <!-- Przyciski regulacji nastawy o 0.5°C -->
            <div class="flex items-center gap-1.5 bg-slate-900 p-1 rounded-lg border border-slate-800">
              <button
                (click)="adjustSetpoint(-0.5, $event)"
                class="w-7 h-7 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center justify-center font-bold text-sm transition-colors cursor-pointer"
                title="Zmniejsz temperaturę o 0.5°C"
              >
                -
              </button>
              <button
                (click)="adjustSetpoint(0.5, $event)"
                class="w-7 h-7 rounded-md bg-rose-600 hover:bg-rose-500 text-white flex items-center justify-center font-bold text-sm transition-colors cursor-pointer shadow-sm shadow-rose-950"
                title="Zwiększ temperaturę o 0.5°C"
              >
                +
              </button>
            </div>
          </div>

          <!-- Pomiary dodatkowe: Temperatura bieżąca, stan grzania, tryb -->
          <div class="grid grid-cols-2 gap-2 text-xs font-mono">
            <div class="p-2.5 rounded-lg bg-slate-950/60 border border-slate-800/80 flex items-center justify-between">
              <span class="text-slate-400 text-[11px]">Bieżąca:</span>
              <span class="text-white font-bold">{{ measuredTemp() }}°C</span>
            </div>

            <div class="p-2.5 rounded-lg bg-slate-950/60 border border-slate-800/80 flex items-center justify-between">
              <span class="text-slate-400 text-[11px]">Stan:</span>
              @if (device().running_state === 'heat') {
                <span class="text-orange-400 font-bold flex items-center gap-1">
                  <mat-icon class="text-xs !w-3 !h-3 text-orange-400">local_fire_department</mat-icon>
                  Grzeje
                </span>
              } @else {
                <span class="text-slate-400">Czuwanie</span>
              }
            </div>
          </div>

          <!-- Przełącznik trybu TRV: Heat / Auto / Off oraz blokada rodzicielska -->
          <div class="flex items-center justify-between gap-2 pt-1">
            <div class="flex items-center gap-1 bg-slate-950 p-1 rounded-lg border border-slate-800 text-[10px] font-semibold">
              <button
                (click)="setSystemMode('heat', $event)"
                class="px-2 py-0.5 rounded transition-colors cursor-pointer"
                [class.bg-rose-600]="device().system_mode === 'heat'"
                [class.text-white]="device().system_mode === 'heat'"
                [class.text-slate-400]="device().system_mode !== 'heat'"
              >
                Heat
              </button>
              <button
                (click)="setSystemMode('auto', $event)"
                class="px-2 py-0.5 rounded transition-colors cursor-pointer"
                [class.bg-cyan-600]="device().system_mode === 'auto'"
                [class.text-white]="device().system_mode === 'auto'"
                [class.text-slate-400]="device().system_mode !== 'auto'"
              >
                Auto
              </button>
              <button
                (click)="setSystemMode('off', $event)"
                class="px-2 py-0.5 rounded transition-colors cursor-pointer"
                [class.bg-slate-700]="device().system_mode === 'off'"
                [class.text-white]="device().system_mode === 'off'"
                [class.text-slate-400]="device().system_mode !== 'off'"
              >
                Off
              </button>
            </div>

            <button
              (click)="toggleChildLock($event)"
              class="flex items-center gap-1 px-2 py-1 rounded-lg bg-slate-950 border border-slate-800 text-[11px] text-slate-300 hover:text-white transition-colors cursor-pointer"
              [title]="device().child_lock === 'LOCK' ? 'Blokada rodzicielska włączona (kliknij aby odblokować)' : 'Blokada wyłączona (kliknij aby zablokować)'"
            >
              <mat-icon class="text-xs !w-3.5 !h-3.5" [class.text-amber-400]="device().child_lock === 'LOCK'">
                {{ device().child_lock === 'LOCK' ? 'lock' : 'lock_open' }}
              </mat-icon>
              <span class="text-[10px] font-mono">{{ device().child_lock === 'LOCK' ? 'Zablok.' : 'Odblok.' }}</span>
            </button>
          </div>

          <!-- Przycisk rozwijający zaawansowane opcje -->
          <div class="pt-2 border-t border-slate-800/40">
            <button
              (click)="toggleAdvanced($event)"
              class="w-full flex items-center justify-between px-3 py-2 rounded-xl bg-slate-950/80 hover:bg-slate-950 border border-slate-800 text-[11px] font-bold text-slate-300 hover:text-white transition-all cursor-pointer"
            >
              <div class="flex items-center gap-1.5">
                <mat-icon class="text-xs text-indigo-400 !w-4 !h-4">tune</mat-icon>
                <span>Opcje zaawansowane głowicy</span>
              </div>
              <mat-icon class="text-xs text-slate-500 !w-4 !h-4 transition-transform duration-200" [style.transform]="showAdvanced() ? 'rotate(180deg)' : 'none'">
                expand_more
              </mat-icon>
            </button>
          </div>

          <!-- Opcje zaawansowane rozwijane -->
          @if (showAdvanced()) {
            <div
              role="button"
              tabindex="0"
              (click)="$event.stopPropagation()"
              (keydown.enter)="$event.stopPropagation()"
              (keydown.space)="$event.stopPropagation()"
              class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800 text-[11px] font-mono space-y-3.5 animate-fade-in"
            >
              
              <!-- 1. Kalibracja temperatury -->
              <div class="space-y-1">
                <div class="flex justify-between text-slate-400">
                  <span>Kalibracja czujnika:</span>
                  <span class="text-white font-bold">{{ device().local_temperature_calibration ?? '—' }}°C</span>
                </div>
                <div class="flex items-center gap-2">
                  <input
                    type="range"
                    [min]="calibrationRange().min"
                    [max]="calibrationRange().max"
                    [step]="calibrationRange().step"
                    [value]="device().local_temperature_calibration ?? 0"
                    (change)="setAdvancedAttr('local_temperature_calibration', $any($event.target).value)"
                    class="w-full h-1 bg-slate-800 rounded-lg appearance-none cursor-pointer accent-indigo-500"
                  />
                </div>
              </div>

              <!-- 2. Detekcja otwartego okna (Open window) & Ochrona przed mrozem (Frost protection) -->
              <div class="grid grid-cols-2 gap-2">
                <div class="p-2.5 rounded-lg bg-slate-900 border border-slate-800 flex items-center justify-between">
                  <span class="text-slate-400">Otwarte okno:</span>
                  <button
                    (click)="setAdvancedAttr('open_window', openWindowOn() ? 'OFF' : 'ON')"
                    class="px-2 py-0.5 rounded text-[10px] font-bold border transition-colors cursor-pointer"
                    [class.bg-emerald-500/20]="openWindowOn()"
                    [class.text-emerald-400]="openWindowOn()"
                    [class.border-emerald-500/30]="openWindowOn()"
                    [class.bg-slate-950]="!openWindowOn()"
                    [class.text-slate-500]="!openWindowOn()"
                    [class.border-slate-800]="!openWindowOn()"
                  >
                    {{ device().open_window === undefined || device().open_window === null ? '—' : openWindowOn() ? 'WŁ.' : 'WYŁ.' }}
                  </button>
                </div>

                <div class="p-2.5 rounded-lg bg-slate-900 border border-slate-800 flex items-center justify-between">
                  <span class="text-slate-400">Ochrona mróz:</span>
                  <input
                    type="number"
                    min="4"
                    max="35"
                    step="0.5"
                    [value]="device().frost_protection_temperature ?? ''"
                    (change)="setAdvancedAttr('frost_protection_temperature', $any($event.target).value)"
                    class="w-12 px-1 py-0.5 rounded bg-slate-950 border border-slate-800 text-white text-center focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              @if (feedKind() === 'trv') {
                <app-sensor-feed-picker [device]="device()" kind="trv" />
              }
              <!-- 3. Wybór czujnika temperatury (local/remote) & Zdalna temp -->
              <div class="grid grid-cols-2 gap-2">
                <div class="p-2.5 rounded-lg bg-slate-900 border border-slate-800 space-y-1">
                  <span class="text-slate-400 block">Czujnik źródła:</span>
                  <select
                    [value]="device().temperature_sensor_select ?? ''"
                    (change)="setAdvancedAttr('temperature_sensor_select', $any($event.target).value)"
                    class="w-full bg-slate-950 border border-slate-800 text-white rounded text-[10px] px-1 py-0.5"
                  >
                    <option value="" disabled>brak danych</option>
                    <option value="local_temperature">Wbudowany</option>
                    <option value="remote_temperature">Zewnętrzny</option>
                    <option value="remote_source_offline" disabled>Zewnętrzny niedostępny</option>
                  </select>
                </div>

                <div class="p-2.5 rounded-lg bg-slate-900 border border-slate-800 space-y-1">
                  <span class="text-slate-400 block">Zdalna temp:</span>
                  <input
                    type="number"
                    min="0"
                    max="99.9"
                    step="0.1"
                    [value]="device().external_temperature_input ?? ''"
                    (change)="setAdvancedAttr('external_temperature_input', $any($event.target).value)"
                    class="w-full px-1 py-0.5 rounded bg-slate-950 border border-slate-800 text-white focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>

              <!-- 4. Stopień otwarcia zaworu (Valve opening degree) & Dokładność regulacji (Temperature accuracy) -->
              <div class="grid grid-cols-2 gap-2">
                <div class="p-2.5 rounded-lg bg-slate-900 border border-slate-800 space-y-1">
                  <span class="text-slate-400 block">Zawór otwarcie:</span>
                  <div class="flex items-center gap-1.5 justify-between">
                    <span class="text-emerald-400 font-bold">{{ device().valve_opening_degree ?? '—' }}%</span>
                    <input
                      type="number"
                      min="0"
                      max="100"
                      step="1"
                      [value]="device().valve_opening_degree ?? ''"
                      (change)="setAdvancedAttr('valve_opening_degree', $any($event.target).value)"
                      class="w-10 px-1 py-0.5 rounded bg-slate-950 border border-slate-800 text-white text-center text-[10px]"
                    />
                  </div>
                </div>

                <div class="p-2.5 rounded-lg bg-slate-900 border border-slate-800 space-y-1">
                  <span class="text-slate-400 block">Dokładność regulacji:</span>
                  <select
                    [value]="device().temperature_accuracy ?? ''"
                    (change)="setAdvancedAttr('temperature_accuracy', $any($event.target).value)"
                    class="w-full bg-slate-950 border border-slate-800 text-white rounded text-[10px] px-1 py-0.5"
                  >
                    <option value="" disabled>brak danych</option>
                    <option value="-1">-1.0°C (domyślnie)</option>
                    <option value="-0.8">-0.8°C</option>
                    <option value="-0.6">-0.6°C</option>
                    <option value="-0.4">-0.4°C</option>
                    <option value="-0.2">-0.2°C</option>
                  </select>
                </div>
              </div>

              <!-- 5. Smart temperature control (PID) -->
              <div class="p-2.5 rounded-lg bg-slate-900 border border-slate-800 flex items-center justify-between">
                <span class="text-slate-400">Kontrola PID (Smart Temp):</span>
                <button
                  (click)="setAdvancedAttr('smart_temperature_control', !device().smart_temperature_control)"
                  class="px-2 py-0.5 rounded text-[10px] font-bold border transition-colors cursor-pointer"
                  [class.bg-emerald-500/20]="device().smart_temperature_control"
                  [class.text-emerald-400]="device().smart_temperature_control"
                  [class.border-emerald-500/30]="device().smart_temperature_control"
                  [class.bg-slate-950]="!device().smart_temperature_control"
                  [class.text-slate-500]="!device().smart_temperature_control"
                  [class.border-slate-800]="!device().smart_temperature_control"
                >
                  {{ device().smart_temperature_control === undefined || device().smart_temperature_control === null ? '—' : device().smart_temperature_control ? 'WŁ.' : 'WYŁ.' }}
                </button>
              </div>

              <!-- 6. Tryb tymczasowy i czas trwania -->
              <div class="grid grid-cols-2 gap-2">
                <div class="p-2.5 rounded-lg bg-slate-900 border border-slate-800 space-y-1">
                  <span class="text-slate-400 block">Tryb tymczasowy:</span>
                  <select
                    [value]="device().temporary_mode_select ?? ''"
                    (change)="setAdvancedAttr('temporary_mode_select', $any($event.target).value)"
                    class="w-full bg-slate-950 border border-slate-800 text-white rounded text-[10px] px-1 py-0.5 focus:outline-none focus:border-indigo-500"
                  >
                    <option value="" disabled>brak danych</option>
                    <option value="boost">Boost Mode</option>
                    <option value="timer">Timer Mode</option>
                  </select>
                </div>

                <div class="p-2.5 rounded-lg bg-slate-900 border border-slate-800 space-y-1">
                  <span class="text-slate-400 block">Czas trwania (min):</span>
                  <input
                    type="number"
                    min="0"
                    max="1440"
                    step="5"
                    [value]="device().temporary_mode_duration ?? ''"
                    (change)="setAdvancedAttr('temporary_mode_duration', $any($event.target).value)"
                    class="w-full px-1 py-0.5 rounded bg-slate-950 border border-slate-800 text-white focus:outline-none focus:border-indigo-500 text-center"
                  />
                </div>
              </div>

              <!-- 7. Temperatura trybu Timer i Stopień zamknięcia zaworu -->
              <div class="grid grid-cols-2 gap-2">
                <div class="p-2.5 rounded-lg bg-slate-900 border border-slate-800 space-y-1">
                  <span class="text-slate-400 block">Temp. trybu Timer:</span>
                  <input
                    type="number"
                    min="4"
                    max="35"
                    step="0.5"
                    [value]="device().timer_mode_target_temp ?? ''"
                    (change)="setAdvancedAttr('timer_mode_target_temp', $any($event.target).value)"
                    class="w-full px-1 py-0.5 rounded bg-slate-950 border border-slate-800 text-white focus:outline-none focus:border-indigo-500 text-center"
                  />
                </div>

                <div class="p-2.5 rounded-lg bg-slate-900 border border-slate-800 space-y-1">
                  <span class="text-slate-400 block">Zawór zamkn. stopień:</span>
                  <div class="flex items-center gap-1.5 justify-between">
                    <span class="text-orange-400 font-bold">{{ device().valve_closing_degree ?? '—' }}%</span>
                    <input
                      type="number"
                      min="0"
                      max="100"
                      step="1"
                      [value]="device().valve_closing_degree ?? ''"
                      (change)="setAdvancedAttr('valve_closing_degree', $any($event.target).value)"
                      class="w-10 px-1 py-0.5 rounded bg-slate-950 border border-slate-800 text-white text-center text-[10px]"
                    />
                  </div>
                </div>
              </div>

              <!-- 8. Harmonogram Tygodniowy (Auto) -->
              <div class="pt-2 border-t border-slate-800/40">
                <button
                  (click)="toggleSchedule($event)"
                  class="w-full flex items-center justify-between px-3 py-2 rounded-xl bg-slate-950/80 hover:bg-slate-950 border border-slate-800 text-[11px] font-bold text-slate-300 hover:text-white transition-all cursor-pointer"
                >
                  <div class="flex items-center gap-1.5">
                    <mat-icon class="text-xs text-amber-400 !w-4 !h-4">calendar_month</mat-icon>
                    <span>Harmonogram Tygodniowy (Auto)</span>
                  </div>
                  <mat-icon class="text-xs text-slate-500 !w-4 !h-4 transition-transform duration-200" [style.transform]="showSchedule() ? 'rotate(180deg)' : 'none'">
                    expand_more
                  </mat-icon>
                </button>
              </div>

              @if (showSchedule()) {
                <div
                  role="button"
                  tabindex="0"
                  (click)="$event.stopPropagation()"
                  (keydown.enter)="$event.stopPropagation()"
                  (keydown.space)="$event.stopPropagation()"
                  class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800 text-[11px] font-mono space-y-3 animate-fade-in"
                >
                  <div class="text-[10px] text-slate-400 leading-relaxed mb-1">
                    Format: oddzielone spacją 'HH:mm/temperatura' (np. '00:00/20.0 06:00/22.0'). Pierwsza zmiana od 00:00, zakres: 4-35°C (krok 0.5°C). Upisuj do 6 zmian dziennie.
                  </div>
                  
                  @for (day of daysOfWeek; track day.key) {
                    <div class="space-y-1">
                      <span class="block text-[10px] text-slate-400 uppercase font-semibold">{{ day.label }}:</span>
                      <input
                        type="text"
                        [value]="getWeeklySchedule(day.key)"
                        (change)="setAdvancedAttr('weekly_schedule_' + day.key, $any($event.target).value)"
                        class="w-full px-2.5 py-1 rounded bg-slate-950 border border-slate-800 text-white focus:outline-none focus:border-amber-500 text-[11px]"
                        placeholder="np. 00:00/20.0 06:00/22.0"
                      />
                    </div>
                  }
                </div>
              }

              <!-- 9. Dane techniczne z silnika i napięć -->
              <div class="p-2.5 rounded-lg bg-slate-950/50 border border-slate-800 text-[9px] font-mono grid grid-cols-2 gap-x-3 gap-y-1.5 text-slate-400 pt-3 border-t border-slate-800/40">
                <div>Kroki kalibr. (Idle): <span class="text-slate-200 font-semibold">{{ device().idle_steps ?? '—' }}</span></div>
                <div>Kroki zamkn. (Closing): <span class="text-slate-200 font-semibold">{{ device().closing_steps ?? '—' }}</span></div>
                <div>Napięcie otw. (Limit): <span class="text-slate-200 font-semibold">{{ device().valve_opening_limit_voltage ?? '—' }}mV</span></div>
                <div>Napięcie zamk. (Limit): <span class="text-slate-200 font-semibold">{{ device().valve_closing_limit_voltage ?? '—' }}mV</span></div>
                <div class="col-span-2">Napięcie silnika (Running): <span class="text-slate-200 font-semibold">{{ device().valve_motor_running_voltage ?? '—' }}mV</span></div>
              </div>

            </div>
          }
        </div>
      }

      <!-- 1b. WENTYLATOR KOLUMNOWY 7w1 (Gotze & Jensen GOW 007 Tuya WiFi) -->
      @else if (category() === 'fan') {
        <div class="space-y-3 mb-4">
          <!-- Górny pasek wentylatora: Zasilanie + Bieg nawiewu (1-12) -->
          <div class="p-3.5 rounded-xl bg-slate-950/90 border border-slate-800 flex items-center justify-between gap-3">
            <div>
              <div class="text-[11px] font-medium text-slate-400 flex items-center gap-1.5">
                <mat-icon class="text-cyan-400 text-xs !w-3.5 !h-3.5" [class.animate-spin]="isStateOn()">toys</mat-icon>
                <span>Bieg nawiewu (1-{{ fanSpeedMax() }})</span>
              </div>
              <div class="flex items-baseline gap-1 mt-0.5">
                <span class="text-2xl font-bold font-mono text-white tabular-nums tracking-tight">
                  {{ isStateOn() ? (device().fan_speed ?? '—') : 'OFF' }}
                </span>
                @if (isStateOn()) {
                  <span class="text-xs font-mono text-cyan-400">/ {{ fanSpeedMax() }}</span>
                }
              </div>
            </div>

            <div class="flex items-center gap-1.5 bg-slate-900 p-1 rounded-lg border border-slate-800">
              <button
                (click)="adjustFanSpeed(-1, $event)"
                class="w-7 h-7 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center justify-center font-bold text-sm transition-colors cursor-pointer"
                title="Zmniejsz bieg wentylatora"
              >
                -
              </button>
              <button
                (click)="adjustFanSpeed(1, $event)"
                class="w-7 h-7 rounded-md bg-cyan-600 hover:bg-cyan-500 text-white flex items-center justify-center font-bold text-sm transition-colors cursor-pointer shadow-sm shadow-cyan-950"
                title="Zwiększ bieg wentylatora"
              >
                +
              </button>
              <button
                (click)="togglePowerState($event)"
                class="px-2.5 h-7 rounded-md font-bold text-xs flex items-center gap-1 transition-colors cursor-pointer ml-1"
                [class.bg-emerald-600]="isStateOn()"
                [class.text-white]="isStateOn()"
                [class.bg-slate-800]="!isStateOn()"
                [class.text-slate-400]="!isStateOn()"
                title="Włącz / Wyłącz wentylator"
              >
                <mat-icon class="text-xs !w-3.5 !h-3.5">power_settings_new</mat-icon>
                <span>{{ isStateOn() ? 'ON' : 'OFF' }}</span>
              </button>
            </div>
          </div>

          <!-- Funkcje 7w1: Jonizacja, Nawilżacz, Lampa UV, Oscylacja -->
          <div class="grid gap-1.5 text-[10px] font-mono" [style.grid-template-columns]="'repeat(' + fanFeatureCount() + ', minmax(0, 1fr))'">
            @if (hasFanFeature('fan_oscillation')) {
            <button
              (click)="toggleFanFeature('fan_oscillation', $event)"
              class="p-2 rounded-lg border flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer"
              [class.bg-cyan-950/60]="device().fan_oscillation"
              [class.border-cyan-700/80]="device().fan_oscillation"
              [class.text-cyan-300]="device().fan_oscillation"
              [class.bg-slate-950]="!device().fan_oscillation"
              [class.border-slate-800]="!device().fan_oscillation"
              [class.text-slate-400]="!device().fan_oscillation"
              title="Oscylacja obrotowa"
            >
              <mat-icon class="text-xs !w-3.5 !h-3.5">sync</mat-icon>
              <span>Obrót</span>
            </button>
            }

            @if (hasFanFeature('fan_ionizer')) {
            <button
              (click)="toggleFanFeature('fan_ionizer', $event)"
              class="p-2 rounded-lg border flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer"
              [class.bg-emerald-950/60]="device().fan_ionizer"
              [class.border-emerald-700/80]="device().fan_ionizer"
              [class.text-emerald-300]="device().fan_ionizer"
              [class.bg-slate-950]="!device().fan_ionizer"
              [class.border-slate-800]="!device().fan_ionizer"
              [class.text-slate-400]="!device().fan_ionizer"
              title="Jonizator powietrza 7w1"
            >
              <mat-icon class="text-xs !w-3.5 !h-3.5">air</mat-icon>
              <span>Jonizator</span>
            </button>
            }

            @if (hasFanFeature('fan_humidifier')) {
            <button
              (click)="toggleFanFeature('fan_humidifier', $event)"
              class="p-2 rounded-lg border flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer"
              [class.bg-blue-950/60]="device().fan_humidifier"
              [class.border-blue-700/80]="device().fan_humidifier"
              [class.text-blue-300]="device().fan_humidifier"
              [class.bg-slate-950]="!device().fan_humidifier"
              [class.border-slate-800]="!device().fan_humidifier"
              [class.text-slate-400]="!device().fan_humidifier"
              title="Nawilżacz ultradźwiękowy 7w1"
            >
              <mat-icon class="text-xs !w-3.5 !h-3.5">water_drop</mat-icon>
              <span>Nawilżacz</span>
            </button>
            }

            @if (hasFanFeature('fan_uv')) {
            <button
              (click)="toggleFanFeature('fan_uv', $event)"
              class="p-2 rounded-lg border flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer"
              [class.bg-purple-950/60]="device().fan_uv"
              [class.border-purple-700/80]="device().fan_uv"
              [class.text-purple-300]="device().fan_uv"
              [class.bg-slate-950]="!device().fan_uv"
              [class.border-slate-800]="!device().fan_uv"
              [class.text-slate-400]="!device().fan_uv"
              title="Lampa UV sterylizująca 7w1"
            >
              <mat-icon class="text-xs !w-3.5 !h-3.5">wb_iridescent</mat-icon>
              <span>Lampa UV</span>
            </button>
            }
          </div>

          <!-- Tryby nawiewu (z mapy DP urządzenia) -->
          @if (fanModes().length) {
            <div class="grid gap-1.5 text-[10px] font-mono" [style.grid-template-columns]="'repeat(' + fanModes().length + ', minmax(0, 1fr))'">
              @for (mode of fanModes(); track mode) {
                <button
                  (click)="setFanMode(mode, $event)"
                  class="p-2 rounded-lg border flex flex-col items-center justify-center gap-1 transition-colors cursor-pointer"
                  [class.bg-cyan-950/60]="device().fan_mode === mode"
                  [class.border-cyan-700/80]="device().fan_mode === mode"
                  [class.text-cyan-300]="device().fan_mode === mode"
                  [class.bg-slate-950]="device().fan_mode !== mode"
                  [class.border-slate-800]="device().fan_mode !== mode"
                  [class.text-slate-400]="device().fan_mode !== mode"
                  [title]="'Tryb: ' + fanModeLabel(mode)"
                >
                  <mat-icon class="text-xs !w-3.5 !h-3.5">{{ fanModeIcon(mode) }}</mat-icon>
                  <span>{{ fanModeLabel(mode) }}</span>
                </button>
              }
            </div>
          }

          <!-- Grzanie i zadana temperatura -->
          @if (hasFanFeature('fan_heat')) {
            <div class="p-2.5 rounded-xl bg-slate-950/90 border border-slate-800 flex items-center justify-between gap-2 text-xs font-mono">
              <button
                (click)="toggleFanFeature('fan_heat', $event)"
                class="px-2.5 h-7 rounded-md border font-bold flex items-center gap-1 transition-colors cursor-pointer"
                [class.bg-orange-950/60]="device().fan_heat"
                [class.border-orange-700/80]="device().fan_heat"
                [class.text-orange-300]="device().fan_heat"
                [class.bg-slate-900]="!device().fan_heat"
                [class.border-slate-800]="!device().fan_heat"
                [class.text-slate-400]="!device().fan_heat"
                title="Włącz / wyłącz grzanie"
              >
                <mat-icon class="text-xs !w-3.5 !h-3.5">wb_sunny</mat-icon>
                <span>Grzanie</span>
              </button>
              @if (hasFanFeature('fan_target_temp')) {
                <div class="flex items-center gap-1.5" [class.opacity-50]="!device().fan_heat">
                  <button
                    (click)="adjustFanTargetTemp(-1, $event)"
                    [disabled]="!device().fan_heat"
                    class="w-7 h-7 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center justify-center font-bold text-sm transition-colors cursor-pointer disabled:cursor-not-allowed"
                    title="Obniż zadaną temperaturę"
                  >-</button>
                  <span class="text-sm font-bold text-white tabular-nums w-12 text-center">{{ device().fan_target_temp ?? '—' }}°C</span>
                  <button
                    (click)="adjustFanTargetTemp(1, $event)"
                    [disabled]="!device().fan_heat"
                    class="w-7 h-7 rounded-md bg-orange-600 hover:bg-orange-500 text-white flex items-center justify-center font-bold text-sm transition-colors cursor-pointer disabled:cursor-not-allowed"
                    title="Podnieś zadaną temperaturę"
                  >+</button>
                </div>
              }
            </div>
          }

          <!-- Pomiary telemetryczne wentylatora (Moc, Temperatura otoczenia) -->
          <div class="grid grid-cols-2 gap-2 text-xs font-mono">
            @if (device().fan_caps && device().last_temperature !== null && device().last_temperature !== undefined) {
              <div class="p-2 rounded-lg bg-slate-950/60 border border-slate-800/80 flex items-center justify-between">
                <span class="text-slate-400 text-[11px]">Temperatura:</span>
                <span class="text-amber-300 font-bold">{{ device().last_temperature }}°C</span>
              </div>
            } @else {
              <div class="p-2 rounded-lg bg-slate-950/60 border border-slate-800/80 flex items-center justify-between">
                <span class="text-slate-400 text-[11px]">Moc pobierana:</span>
                <span class="text-emerald-400 font-bold">{{ device().power ?? '—' }} W</span>
              </div>
            }
            @if (hasFanFeature('fan_beep')) {
              <button
                (click)="toggleFanFeature('fan_beep', $event)"
                class="p-2 rounded-lg bg-slate-950/60 border border-slate-800/80 flex items-center justify-between cursor-pointer hover:border-slate-700 transition-colors"
                title="Dźwięk przycisków urządzenia"
              >
                <span class="text-slate-400 text-[11px]">Dźwięk:</span>
                <mat-icon class="text-sm !w-4 !h-4" [class.text-emerald-400]="device().fan_beep" [class.text-slate-500]="!device().fan_beep">
                  {{ device().fan_beep ? 'volume_up' : 'volume_off' }}
                </mat-icon>
              </button>
            } @else {
              <div class="p-2 rounded-lg bg-slate-950/60 border border-slate-800/80 flex items-center justify-between">
                <span class="text-slate-400 text-[11px]">Tryb:</span>
                <span class="text-cyan-300 font-bold capitalize">{{ device().fan_mode ? fanModeLabel(device().fan_mode!) : '—' }}</span>
              </div>
            }
          </div>

          <!-- Status integracji Tuya Local Key i sterowania domowego -->
          <div class="p-2.5 rounded-xl bg-slate-950/90 border border-slate-800 flex items-center justify-between gap-2 text-xs font-mono">
            <div class="flex items-center gap-1.5 min-w-0">
              <mat-icon
                class="text-sm !w-4 !h-4"
                [class.text-emerald-400]="device().has_local_key"
                [class.text-amber-400]="!device().has_local_key"
              >
                {{ device().has_local_key ? 'verified_user' : 'vpn_key_off' }}
              </mat-icon>
              <div class="truncate">
                @if (device().has_local_key) {
                  <span class="text-emerald-300 font-semibold">Tuya Local:</span>
                  <span class="text-slate-300 ml-1">klucz zapisany</span>
                } @else {
                  <span class="text-amber-400 font-semibold">Brak Local Key</span>
                  <span class="text-slate-400 ml-1 hidden sm:inline">(wymagany w sieci)</span>
                }
              </div>
            </div>

            <button
              (click)="openDeviceConfig($event, 'tuya')"
              class="px-2.5 py-1 rounded-lg text-[10px] font-bold flex items-center gap-1 border transition-all cursor-pointer shrink-0 shadow-sm"
              [class.bg-emerald-500/15]="device().has_local_key"
              [class.border-emerald-500/30]="device().has_local_key"
              [class.text-emerald-300]="device().has_local_key"
              [class.hover:bg-emerald-500/25]="device().has_local_key"
              [class.bg-amber-500/20]="!device().has_local_key"
              [class.border-amber-500/50]="!device().has_local_key"
              [class.text-amber-300]="!device().has_local_key"
              [class.hover:bg-amber-500/30]="!device().has_local_key"
              title="Pobierz lub zaktualizuj Local Key przez skanowanie kodu QR"
            >
              <mat-icon class="text-xs !w-3.5 !h-3.5">qr_code_scanner</mat-icon>
              <span>{{ device().has_local_key ? 'Klucz QR' : 'Pobierz QR' }}</span>
            </button>
          </div>
        </div>
      }

      <!-- 2. INTELIGENTNE GNIAZDKO (Sonoff S26R2ZB / S40ZB / Tuya TS011F) -->
      @else if (category() === 'plug') {
        <div class="space-y-3 mb-4">
          <!-- Duży przycisk ON/OFF zasilania gniazdka -->
          <div class="p-3.5 rounded-xl bg-slate-950/90 border border-slate-800 flex items-center justify-between gap-3">
            <div>
              <div class="text-[11px] font-medium text-slate-400">Status gniazdka 16A</div>
              <div class="text-base font-bold font-mono tracking-tight mt-0.5" [class.text-emerald-400]="isStateOn()" [class.text-slate-500]="!isStateOn()">
                {{ isStateUnknown() ? 'STAN NIEZNANY' : isStateOn() ? 'WŁĄCZONE (ON)' : 'WYŁĄCZONE (OFF)' }}
              </div>
            </div>

            <button
              (click)="togglePowerState($event)"
              [disabled]="missingSonoffKey() || toggleCooldown()"
              class="px-4 py-2 rounded-xl font-bold text-xs flex items-center gap-1.5 transition-all shadow-md cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              [class.bg-emerald-600]="isStateOn()"
              [class.hover:bg-emerald-500]="isStateOn()"
              [class.text-white]="isStateOn()"
              [class.shadow-emerald-950/60]="isStateOn()"
              [class.bg-slate-800]="!isStateOn()"
              [class.hover:bg-slate-700]="!isStateOn()"
              [class.text-slate-300]="!isStateOn()"
              title="Przełącz stan zasilania"
            >
              <mat-icon class="text-sm !w-4 !h-4">power_settings_new</mat-icon>
              <span>{{ isStateOn() ? 'WYŁĄCZ' : 'WŁĄCZ' }}</span>
            </button>
          </div>

          <!-- Pomiary telemetryczne energii: Moc (W), Napięcie (V), Zużycie (kWh) -->
          <div class="grid grid-cols-3 gap-2 text-xs font-mono">
            <div class="p-2.5 rounded-lg bg-slate-950/60 border border-slate-800/80">
              <div class="text-slate-400 text-[10px]">Moc</div>
              <div class="text-white font-bold text-sm mt-0.5">{{ device().power !== undefined && device().power !== null ? device().power + ' W' : '—' }}</div>
            </div>
            <div class="p-2.5 rounded-lg bg-slate-950/60 border border-slate-800/80">
              <div class="text-slate-400 text-[10px]">Napięcie</div>
              <div class="text-cyan-300 font-bold text-sm mt-0.5">{{ formattedVoltage() }}</div>
            </div>
            <div class="p-2.5 rounded-lg bg-slate-950/60 border border-slate-800/80">
              <div class="text-slate-400 text-[10px]">Energia</div>
              <div class="text-emerald-300 font-bold text-sm mt-0.5">{{ device().energy !== undefined && device().energy !== null ? device().energy + ' kWh' : '—' }}</div>
            </div>
          </div>
        </div>
      }

      <!-- 3. WYŁĄCZNIK / PRZEKAŹNIK (Sonoff BASIC-ZB1GSP 32A DIN / ZBMINIR2 / Tuya Switch) -->
      @else if (category() === 'switch') {
        @if (isHighPowerSwitch()) {
          <div class="space-y-3 mb-4">
            <!-- Pasek statusu przekaźnika 32A z rozłączaniem dwubiegunowym L+N -->
            <div class="p-3.5 rounded-xl bg-slate-950/90 border border-slate-800 flex items-center justify-between gap-3 shadow-inner">
              <div class="min-w-0">
                <div class="flex items-center gap-1.5 text-[11px] font-medium text-slate-400">
                  <mat-icon class="text-xs !w-3.5 !h-3.5 text-amber-400">power</mat-icon>
                  <span>{{ isBasicZb1gsp() ? 'Przekaźnik DIN 32A (rozłączanie L+N)' : 'Przekaźnik' }}</span>
                </div>
                <div
                  class="text-base font-bold font-mono tracking-tight mt-0.5 flex items-center gap-2 flex-wrap"
                  [class.text-emerald-400]="isStateOn()"
                  [class.text-slate-500]="!isStateOn()"
                >
                  <span>{{ isStateUnknown() ? 'STAN NIEZNANY' : isStateOn() ? 'ZAŁĄCZONY' : 'ROZŁĄCZONY' }}</span>
                  @if (isBasicZb1gsp() && !isStateUnknown()) {
                  <span
                    class="text-[10px] font-normal px-1.5 py-0.5 rounded border"
                    [class.bg-emerald-500/10]="isStateOn()"
                    [class.border-emerald-500/30]="isStateOn()"
                    [class.text-emerald-300]="isStateOn()"
                    [class.bg-slate-900]="!isStateOn()"
                    [class.border-slate-800]="!isStateOn()"
                    [class.text-slate-500]="!isStateOn()"
                  >
                    {{ isStateOn() ? 'L+N ZWARTE' : 'L+N ROZWARTE' }}
                  </span>
                  }
                </div>
              </div>

              <button
                (click)="togglePowerState($event)"
                class="px-4 py-2.5 rounded-xl font-bold text-xs flex items-center gap-1.5 transition-all shadow-md cursor-pointer shrink-0"
                [class.bg-emerald-600]="isStateOn()"
                [class.hover:bg-emerald-500]="isStateOn()"
                [class.text-white]="isStateOn()"
                [class.shadow-emerald-950/60]="isStateOn()"
                [class.bg-slate-800]="!isStateOn()"
                [class.hover:bg-slate-700]="!isStateOn()"
                [class.text-slate-300]="!isStateOn()"
                title="Przełącz stan przekaźnika"
              >
                <mat-icon class="text-sm !w-4 !h-4">{{ isStateOn() ? 'power_settings_new' : 'toggle_on' }}</mat-icon>
                <span>{{ isStateOn() ? 'ROZŁĄCZ' : 'ZAŁĄCZ' }}</span>
              </button>
            </div>

            <!-- Ostrzeżenie o przeciążeniu lub zbliżaniu się do progu -->
            @if (isOverloadWarning()) {
              <div class="p-2.5 rounded-xl bg-rose-500/15 border border-rose-500/40 text-rose-300 text-xs font-mono flex items-center gap-2 animate-pulse">
                <mat-icon class="text-rose-400 text-base shrink-0">warning</mat-icon>
                <span class="leading-tight">
                  Wysokie obciążenie obwodu! Pobór: <strong>{{ device().power }} W / {{ device().current }} A</strong> (Limit: {{ powerLimit() }} W).
                </span>
              </div>
            }

            <!-- 4-kolumnowy panel pomiarów telemetrycznych energii -->
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono">
              <div class="p-2.5 rounded-lg bg-slate-950/60 border border-slate-800/80">
                <div class="text-slate-400 text-[10px] flex items-center justify-between">
                  <span>Moc czynna</span>
                  <mat-icon class="text-[11px] !w-3 !h-3 text-amber-400">bolt</mat-icon>
                </div>
                <div class="text-white font-bold text-sm mt-0.5" [class.text-amber-300]="(device().power || 0) > 3000" [class.text-rose-400]="(device().power || 0) > 6000">
                  {{ device().power !== undefined && device().power !== null ? device().power + ' W' : '—' }}
                </div>
              </div>

              <div class="p-2.5 rounded-lg bg-slate-950/60 border border-slate-800/80">
                <div class="text-slate-400 text-[10px] flex items-center justify-between">
                  <span>Napięcie</span>
                  <mat-icon class="text-[11px] !w-3 !h-3 text-cyan-400">speed</mat-icon>
                </div>
                <div class="text-cyan-300 font-bold text-sm mt-0.5">
                  {{ formattedVoltage() }}
                </div>
              </div>

              <div class="p-2.5 rounded-lg bg-slate-950/60 border border-slate-800/80">
                <div class="text-slate-400 text-[10px] flex items-center justify-between">
                  <span>Prąd{{ currentLimit() ? ' (max ' + currentLimit() + ' A)' : '' }}</span>
                  <mat-icon class="text-[11px] !w-3 !h-3 text-emerald-400">electric_meter</mat-icon>
                </div>
                <div class="text-emerald-300 font-bold text-sm mt-0.5">
                  {{ formattedCurrent() }}
                </div>
                @if (currentLimit()) {
                <div class="w-full bg-slate-800 rounded-full h-1 mt-1 overflow-hidden" title="Wykorzystanie dopuszczalnego prądu">
                  <div
                    class="h-full rounded-full transition-all"
                    [class.bg-emerald-500]="currentLoadPercent() < 60"
                    [class.bg-amber-500]="currentLoadPercent() >= 60 && currentLoadPercent() < 90"
                    [class.bg-rose-500]="currentLoadPercent() >= 90"
                    [style.width.%]="currentLoadPercent()"
                  ></div>
                </div>
                }
              </div>

              <div class="p-2.5 rounded-lg bg-slate-950/60 border border-slate-800/80">
                <div class="text-slate-400 text-[10px] flex items-center justify-between">
                  <span>Licznik energii</span>
                  <mat-icon class="text-[11px] !w-3 !h-3 text-purple-400">energy_savings_leaf</mat-icon>
                </div>
                <div class="text-purple-300 font-bold text-sm mt-0.5">
                  {{ device().energy !== undefined && device().energy !== null ? device().energy + ' kWh' : '—' }}
                </div>
              </div>
            </div>

            <div class="p-2 rounded-lg bg-slate-950/60 border border-slate-800/80 text-[11px] font-mono text-slate-400 flex items-center justify-between">
              <span class="flex items-center gap-1.5">
                <mat-icon class="text-xs !w-3.5 !h-3.5 text-cyan-400">router</mat-icon>
                <span>Model:</span>
              </span>
              <span class="text-amber-400 font-semibold">{{ device().model || '—' }}</span>
            </div>
          </div>
        } @else {
          <div class="space-y-3 mb-4">
            <div class="p-3.5 rounded-xl bg-slate-950/90 border border-slate-800 flex items-center justify-between gap-3">
              <div class="min-w-0">
                <div class="text-[11px] font-medium text-slate-400 flex items-center gap-1.5">
                  @if (isDryContact()) {
                    <mat-icon class="text-xs !w-3.5 !h-3.5 text-cyan-400">{{ impulseTime() !== null ? 'garage' : 'settings_input_component' }}</mat-icon>
                    <span>{{ impulseTime() !== null ? 'Suchy styk · tryb impulsowy' : 'Suchy styk (bezpotencjałowy)' }}</span>
                  } @else {
                    <span>Przekaźnik obwodu</span>
                  }
                </div>
                <div class="text-base font-bold font-mono tracking-tight mt-0.5 flex items-center gap-2 flex-wrap" [class.text-emerald-400]="isStateOn()" [class.text-slate-500]="!isStateOn()">
                  <span>{{ isStateUnknown() ? 'STAN NIEZNANY' : isStateOn() ? 'ZAŁĄCZONY' : 'ROZŁĄCZONY' }}</span>
                  @if (isDryContact() && !isStateUnknown()) {
                    <span
                      class="text-[10px] font-normal px-1.5 py-0.5 rounded border"
                      [class.bg-emerald-500/10]="isStateOn()"
                      [class.border-emerald-500/30]="isStateOn()"
                      [class.text-emerald-300]="isStateOn()"
                      [class.bg-slate-900]="!isStateOn()"
                      [class.border-slate-800]="!isStateOn()"
                      [class.text-slate-500]="!isStateOn()"
                      title="Styk NO–COM: zwarty przy załączonym przekaźniku. Styk NC–COM działa odwrotnie."
                    >
                      {{ isStateOn() ? 'NO–COM ZWARTY' : 'NO–COM ROZWARTY' }}
                    </span>
                  }
                </div>
              </div>

              <button
                (click)="togglePowerState($event)"
                class="px-4 py-2 rounded-xl font-bold text-xs flex items-center gap-1.5 transition-all shadow-md cursor-pointer shrink-0"
                [class.bg-emerald-600]="isStateOn()"
                [class.hover:bg-emerald-500]="isStateOn()"
                [class.text-white]="isStateOn()"
                [class.bg-slate-800]="!isStateOn() && impulseTime() === null"
                [class.hover:bg-slate-700]="!isStateOn() && impulseTime() === null"
                [class.text-slate-300]="!isStateOn() && impulseTime() === null"
                [class.bg-cyan-700]="!isStateOn() && impulseTime() !== null"
                [class.hover:bg-cyan-600]="!isStateOn() && impulseTime() !== null"
                [class.text-cyan-50]="!isStateOn() && impulseTime() !== null"
                [title]="impulseTime() !== null ? 'Załącz styk na ' + impulseTime() + ' s (np. impuls do sterownika bramy)' : 'Przełącz przekaźnik'"
              >
                @if (impulseTime() !== null && !isStateOn()) {
                  <mat-icon class="text-sm !w-4 !h-4">touch_app</mat-icon>
                  <span>IMPULS {{ impulseTime() }} s</span>
                } @else {
                  <mat-icon class="text-sm !w-4 !h-4">toggle_on</mat-icon>
                  <span>{{ isStateOn() ? 'ROZŁĄCZ' : 'ZAŁĄCZ' }}</span>
                }
              </button>
            </div>
            @if (isDryContact() && isDetachedRelay()) {
              <div class="p-2 rounded-lg bg-amber-950/30 border border-amber-900/60 text-[11px] text-amber-300 flex items-center gap-1.5">
                <mat-icon class="text-sm !w-4 !h-4 shrink-0">link_off</mat-icon>
                <span>Łącznik S1/S2 odłączony od przekaźnika — styk przełącza tylko panel lub automatyka.</span>
              </div>
            }
            <div class="p-2.5 rounded-lg bg-slate-950/60 border border-slate-800/80 text-xs font-mono text-slate-400 flex items-center justify-between">
              <span>Model:</span>
              <span class="text-cyan-400 font-semibold">{{ device().model || '—' }}</span>
            </div>
          </div>
        }
      }

      <!-- 3b. PRZYCISK / PILOT (Sonoff SNZB-01P) -->
      @else if (category() === 'button') {
        <div class="p-4 rounded-xl bg-slate-950/90 border border-slate-800 mb-4 flex items-center gap-3">
          <div class="w-10 h-10 rounded-xl flex items-center justify-center bg-pink-950 text-pink-400">
            <mat-icon class="text-xl">radio_button_checked</mat-icon>
          </div>
          <div class="min-w-0">
            <div class="text-[11px] text-slate-400 font-medium">Ostatnie kliknięcie</div>
            <div class="text-base font-bold font-mono" [class.text-pink-300]="device().last_action" [class.text-slate-500]="!device().last_action">
              {{ device().last_action ? actionLabel(device().last_action!) : 'JESZCZE NIE KLIKNIĘTO' }}
            </div>
            @if (device().last_action_at) {
              <div class="text-[10px] text-slate-500">{{ actionTime(device().last_action_at!) }}</div>
            }
          </div>
        </div>
      }

      <!-- 4. CZUJNIK KONTAKTRONOWY DRZWI / OKIEN (Sonoff SNZB-04) -->
      @else if (category() === 'contact') {
        <div class="p-4 rounded-xl bg-slate-950/90 border border-slate-800 mb-4 flex items-center justify-between">
          <div class="flex items-center gap-3">
            <div
              class="w-10 h-10 rounded-xl flex items-center justify-center"
              [class.bg-emerald-950]="device().contact"
              [class.text-emerald-400]="device().contact"
              [class.bg-amber-950]="device().contact === false"
              [class.text-amber-400]="device().contact === false"
              [class.text-slate-500]="device().contact === undefined || device().contact === null"
            >
              <mat-icon class="text-xl">{{ device().contact ? 'door_front' : 'meeting_room' }}</mat-icon>
            </div>
            <div>
              <div class="text-[11px] text-slate-400 font-medium">Stan kontaktronu</div>
              <div class="text-base font-bold font-mono" [class.text-emerald-400]="device().contact" [class.text-amber-400]="device().contact === false" [class.text-slate-500]="device().contact === undefined || device().contact === null">
                {{ device().contact === undefined || device().contact === null ? 'BRAK DANYCH' : device().contact ? 'ZAMKNIĘTE' : 'OTWARTE!' }}
              </div>
            </div>
          </div>
          <!-- Sabotaż (tamper): czujniki z ochroną przed zdjęciem, np. SNZB-04PR2 -->
          @if (device().tamper_alarm !== undefined && device().tamper_alarm !== null) {
            <div class="text-xs font-mono flex items-center gap-1" [class.text-red-400]="device().tamper_alarm" [class.text-emerald-400]="!device().tamper_alarm" [title]="'Ochrona przed zdjęciem czujnika'">
              <mat-icon class="text-sm !w-4 !h-4">{{ device().tamper_alarm ? 'gpp_bad' : 'verified_user' }}</mat-icon>
              <span>{{ device().tamper_alarm ? 'SABOTAŻ' : 'OK' }}</span>
            </div>
          }
        </div>
      }

      <!-- 5. CZUJNIK OBECNOŚCI / RUCHU (Sonoff SNZB-03 / Tuya mmWave) -->
      @else if (category() === 'occupancy') {
        <div class="p-4 rounded-xl bg-slate-950/90 border border-slate-800 mb-4 flex items-center justify-between">
          <div class="flex items-center gap-3">
            <div
              class="w-10 h-10 rounded-xl flex items-center justify-center"
              [class.bg-cyan-950]="device().occupancy"
              [class.text-cyan-400]="device().occupancy"
              [class.bg-slate-950]="!device().occupancy"
              [class.text-slate-500]="!device().occupancy"
            >
              <mat-icon class="text-xl">{{ device().occupancy ? 'directions_walk' : 'person_off' }}</mat-icon>
            </div>
            <div>
              <div class="text-[11px] text-slate-400 font-medium">Detekcja ruchu</div>
              <div class="text-base font-bold font-mono" [class.text-cyan-400]="device().occupancy" [class.text-slate-400]="!device().occupancy">
                {{ device().occupancy === undefined || device().occupancy === null ? 'BRAK DANYCH' : device().occupancy ? 'WYKRYTO RUCH' : 'BRAK RUCHU' }}
              </div>
            </div>
          </div>
          @if (device().illuminance !== undefined && device().illuminance !== null) {
            <div class="text-xs font-mono text-amber-400 flex items-center gap-1">
              <mat-icon class="text-xs !w-3.5 !h-3.5">light_mode</mat-icon>
              <span>{{ device().illuminance }} lux</span>
            </div>
          }
        </div>
      }

      <!-- 6. CZUJNIK ZALANIA WODĄ (Sonoff SNZB-05 / Tuya Water) -->
      @else if (category() === 'water_leak') {
        <div class="p-4 rounded-xl bg-slate-950/90 border border-slate-800 mb-4 flex items-center justify-between">
          <div class="flex items-center gap-3">
            <div
              class="w-10 h-10 rounded-xl flex items-center justify-center"
              [class.bg-rose-950]="device().water_leak"
              [class.text-rose-400]="device().water_leak"
              [class.bg-emerald-950]="device().water_leak === false"
              [class.text-emerald-400]="device().water_leak === false"
              [class.text-slate-500]="device().water_leak === undefined || device().water_leak === null"
            >
              <mat-icon class="text-xl">{{ device().water_leak ? 'water_damage' : 'water_drop' }}</mat-icon>
            </div>
            <div>
              <div class="text-[11px] text-slate-400 font-medium">Czujnik sondy zalania</div>
              <div class="text-base font-bold font-mono" [class.text-rose-400]="device().water_leak" [class.text-emerald-400]="device().water_leak === false" [class.text-slate-500]="device().water_leak === undefined || device().water_leak === null">
                {{ device().water_leak === undefined || device().water_leak === null ? 'BRAK DANYCH' : device().water_leak ? 'ALARM ZALANIA!' : 'SUCHO' }}
              </div>
            </div>
          </div>
        </div>
      }

      <!-- 6a. ELEKTROZAWÓR WODY (SONOFF SWV / SWV-BSP): ON = otwarty -->
      @else if (category() === 'vacuum') {
        <div class="space-y-3 mb-4">
          <div class="p-3.5 rounded-xl bg-slate-950/90 border border-slate-800 flex items-center gap-3">
            <div class="w-10 h-10 rounded-xl flex items-center justify-center shrink-0" [class.bg-teal-950]="vacuumBusy()" [class.text-teal-300]="vacuumBusy()" [class.bg-slate-900]="!vacuumBusy()" [class.text-slate-500]="!vacuumBusy()">
              <mat-icon class="text-xl">cleaning_services</mat-icon>
            </div>
            <div class="min-w-0">
              <div class="text-base font-bold tracking-tight" [class.text-teal-300]="vacuumBusy()" [class.text-slate-200]="!vacuumBusy()">{{ vacuumLabel() }}</div>
              @if (vacuumBusy() && device().vacuum_time) {
                <div class="text-[11px] text-slate-400">Sprząta od {{ device().vacuum_time }} min{{ device().vacuum_area ? ' · ' + device().vacuum_area + ' m²' : '' }}</div>
              }
            </div>
          </div>

          @if (vacuumFault()) {
            <div class="p-2.5 rounded-xl bg-rose-950/30 border border-rose-500/30 text-rose-200 text-xs flex items-center gap-1.5">
              <mat-icon class="text-sm !w-4 !h-4 text-rose-400 shrink-0">warning</mat-icon>
              <span>Sprawdź odkurzacz: {{ vacuumFault() }}</span>
            </div>
          }

          <div class="grid grid-cols-3 gap-1.5 text-[11px] font-semibold">
            <button
              (click)="vacuumCommand({ vacuum_action: vacuumBusy() ? 'pause' : 'start' }, $event)"
              class="p-2 rounded-lg bg-teal-700 hover:bg-teal-600 text-white flex flex-col items-center gap-1 transition-colors cursor-pointer"
            >
              <mat-icon class="text-base !w-4 !h-4">{{ vacuumBusy() ? 'pause' : 'play_arrow' }}</mat-icon>
              <span>{{ vacuumBusy() ? 'Pauza' : 'Sprzątaj' }}</span>
            </button>
            <button
              (click)="vacuumCommand({ vacuum_action: 'dock' }, $event)"
              class="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex flex-col items-center gap-1 transition-colors cursor-pointer"
            >
              <mat-icon class="text-base !w-4 !h-4">home</mat-icon>
              <span>Do bazy</span>
            </button>
            <button
              (click)="vacuumCommand({ vacuum_action: 'locate' }, $event)"
              [disabled]="!device().vacuum_caps?.locate"
              class="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex flex-col items-center gap-1 transition-colors cursor-pointer disabled:opacity-40"
            >
              <mat-icon class="text-base !w-4 !h-4">volume_up</mat-icon>
              <span>Znajdź</span>
            </button>
          </div>

          @if (device().vacuum_caps?.modes?.length) {
            <div>
              <div class="text-[11px] text-slate-400 mb-1">Sprzątaj w trybie</div>
              <div class="flex gap-1.5 text-[11px]">
                @for (mode of device().vacuum_caps!.modes; track mode) {
                  <button
                    (click)="vacuumCommand({ vacuum_mode: mode }, $event)"
                    class="flex-1 px-1 py-1.5 rounded-lg border transition-colors cursor-pointer"
                    [class]="device().vacuum_mode === mode ? 'bg-teal-950/60 border-teal-700/80 text-teal-300' : 'bg-slate-950 border-slate-800 text-slate-400'"
                  >{{ vacuumModeLabel(mode) }}</button>
                }
              </div>
            </div>
          }

          @if (device().vacuum_caps?.suction?.length) {
            <div>
              <div class="text-[11px] text-slate-400 mb-1">Siła ssania</div>
              <div class="flex gap-1.5 text-[11px]">
                @for (s of device().vacuum_caps!.suction; track s) {
                  <button
                    (click)="vacuumCommand({ vacuum_suction: s }, $event)"
                    class="flex-1 min-w-0 px-1 py-1.5 rounded-lg border transition-colors cursor-pointer truncate"
                    [class]="device().vacuum_suction === s ? 'bg-teal-950/60 border-teal-700/80 text-teal-300' : 'bg-slate-950 border-slate-800 text-slate-400'"
                  >{{ vacuumSuctionLabel(s) }}</button>
                }
              </div>
            </div>
          }

          @if (vacuumParts().length) {
            <div class="space-y-1 text-[11px]">
              <div class="text-slate-400">Zużycie części (ile zostało)</div>
              @for (p of vacuumParts(); track p.label) {
                <div class="flex items-center justify-between gap-2">
                  <span class="text-slate-400">{{ p.label }}</span>
                  <span class="flex items-center gap-2">
                    <span class="font-mono font-semibold" [class]="p.value <= 10 ? 'text-rose-400' : 'text-slate-200'">{{ p.value }}%{{ p.value === 0 ? ' — do wymiany' : '' }}</span>
                    @if (device().vacuum_caps?.reset?.includes(p.part)) {
                      <button
                        (click)="resetVacuumPart(p.part, p.label, $event)"
                        [disabled]="toggleCooldown()"
                        class="px-2 py-1 rounded-lg border border-slate-700 bg-slate-950 text-slate-300 hover:text-white font-semibold cursor-pointer disabled:opacity-40"
                      >Resetuj</button>
                    }
                  </span>
                </div>
              }
            </div>
          }
        </div>
      }

      @else if (category() === 'valve') {
        <div class="space-y-3 mb-4">
          <div class="p-3.5 rounded-xl bg-slate-950/90 border border-slate-800 flex items-center justify-between gap-3">
            <div class="flex items-center gap-3 min-w-0">
              <div class="w-10 h-10 rounded-xl flex items-center justify-center shrink-0" [class.bg-sky-950]="isStateOn()" [class.text-sky-400]="isStateOn()" [class.bg-slate-900]="!isStateOn()" [class.text-slate-500]="!isStateOn()">
                <mat-icon class="text-xl">{{ isStateOn() ? 'water' : 'water_drop' }}</mat-icon>
              </div>
              <div class="min-w-0">
                <div class="text-[11px] font-medium text-slate-400">Zawór wody</div>
                <div class="text-base font-bold font-mono tracking-tight" [class.text-sky-400]="isStateOn()" [class.text-slate-400]="!isStateOn()">
                  {{ isStateUnknown() ? 'STAN NIEZNANY' : isStateOn() ? 'OTWARTY' : 'ZAMKNIĘTY' }}
                </div>
                @if (valveProgramRunning()) {
                  <div class="text-[10px] text-amber-300">Program podlewania w toku</div>
                }
              </div>
            </div>
            <button
              (click)="valveCommand(isStateOn() ? { state: 'OFF' } : { state: 'ON' }, $event)"
              [disabled]="toggleCooldown()"
              class="px-4 py-2 rounded-xl font-bold text-xs flex items-center gap-1.5 transition-all shadow-md cursor-pointer disabled:opacity-40 shrink-0"
              [class.bg-sky-600]="!isStateOn()"
              [class.hover:bg-sky-500]="!isStateOn()"
              [class.text-white]="!isStateOn()"
              [class.bg-slate-800]="isStateOn()"
              [class.hover:bg-slate-700]="isStateOn()"
              [class.text-slate-200]="isStateOn()"
            >
              <mat-icon class="text-sm !w-4 !h-4">{{ isStateOn() ? 'block' : 'water' }}</mat-icon>
              <span>{{ isStateOn() ? 'ZAMKNIJ' : 'OTWÓRZ' }}</span>
            </button>
          </div>

          @if (valveAlarm(); as alarm) {
            <div class="p-2.5 rounded-xl bg-rose-500/15 border border-rose-500/40 text-rose-300 text-xs flex items-center gap-2">
              <mat-icon class="text-rose-400 text-base shrink-0">warning</mat-icon>
              <span>{{ alarm }}</span>
            </div>
          }

          <!-- Otwarcie na czas: zawór sam się zamknie -->
          <div class="flex items-center gap-1.5 flex-wrap text-xs">
            <span class="text-slate-400 mr-1">Otwórz na:</span>
            @for (m of valveDurations; track m) {
              <button (click)="valveCommand({ state: 'ON', on_time: m * 60 }, $event)" [disabled]="toggleCooldown()" class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-sky-700 text-slate-200 font-semibold cursor-pointer disabled:opacity-40">{{ m < 60 ? m + ' min' : m / 60 + ' h' }}</button>
            }
          </div>

          <div class="grid grid-cols-3 gap-2 text-xs font-mono">
            <div class="p-2.5 rounded-lg bg-slate-950/60 border border-slate-800/80">
              <div class="text-slate-400 text-[10px]">Przepływ</div>
              <div class="text-sky-300 font-bold text-sm mt-0.5">{{ valveFlowText() }}</div>
            </div>
            <div class="p-2.5 rounded-lg bg-slate-950/60 border border-slate-800/80">
              <div class="text-slate-400 text-[10px]">Dziś</div>
              <div class="text-white font-bold text-sm mt-0.5">{{ device().daily_irrigation_volume != null ? device().daily_irrigation_volume + ' L' : '—' }}</div>
            </div>
            <div class="p-2.5 rounded-lg bg-slate-950/60 border border-slate-800/80">
              <div class="text-slate-400 text-[10px]">Ostatnio</div>
              <div class="text-white font-bold text-sm mt-0.5">{{ valveLastText() }}</div>
            </div>
          </div>

          <details class="rounded-lg bg-slate-950/40 border border-slate-800/80 text-xs" (click)="$event.stopPropagation()">
            <summary class="px-3 py-2 cursor-pointer text-slate-300 font-semibold">Program podlewania i ustawienia</summary>
            <div class="p-3 pt-1 space-y-2.5">
              <label class="flex items-center gap-2 text-slate-300 cursor-pointer">
                <input type="checkbox" [checked]="device().auto_close_when_water_shortage === 'ENABLE'" (change)="valveCommand({ auto_close_when_water_shortage: $any($event.target).checked ? 'ENABLE' : 'DISABLE' }, $event)" />
                Zamknij po 30 min braku wody
              </label>
              <div class="flex items-center gap-1.5 flex-wrap">
                <select class="bg-slate-900 border border-slate-700 rounded px-1.5 py-1 text-slate-200" [value]="valveProgram().mode" (change)="patchValveProgram({ mode: $any($event.target).value })" aria-label="Rodzaj programu">
                  <option value="time">na czas</option>
                  <option value="volume">na litry</option>
                </select>
                <input type="number" min="1" max="100" class="w-14 bg-slate-900 border border-slate-700 rounded px-1.5 py-1 text-slate-200" [value]="valveProgram().count" (input)="patchValveProgram({ count: +$any($event.target).value })" aria-label="Ile razy" />
                <span class="text-slate-400">× po</span>
                <input type="number" min="1" class="w-16 bg-slate-900 border border-slate-700 rounded px-1.5 py-1 text-slate-200" [value]="valveProgram().amount" (input)="patchValveProgram({ amount: +$any($event.target).value })" aria-label="Ilość" />
                <span class="text-slate-400">{{ valveProgram().mode === 'time' ? 'min' : 'L' }}, co</span>
                <input type="number" min="1" class="w-16 bg-slate-900 border border-slate-700 rounded px-1.5 py-1 text-slate-200" [value]="valveProgram().interval" (input)="patchValveProgram({ interval: +$any($event.target).value })" aria-label="Przerwa" />
                <span class="text-slate-400">min</span>
              </div>
              <div class="flex gap-2">
                <button (click)="startValveProgram($event)" class="px-3 py-1.5 rounded-lg bg-sky-700 hover:bg-sky-600 text-white font-semibold cursor-pointer">Uruchom program</button>
                <button (click)="valveCommand({ state: 'OFF' }, $event)" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold cursor-pointer">Zatrzymaj i zamknij</button>
              </div>
              <div class="text-[10px] text-slate-500">Program działa w samym zaworze, także bez serwera. Przerwa liczy się od końca podlewania.</div>
            </div>
          </details>
        </div>
      }

      <!-- 6b. CZUJKA DYMU / SENSOR POŻAROWY (Tuya Wi-Fi Smoke Detector - TinyTuya) -->
      @else if (category() === 'smoke') {
        <div class="space-y-3 mb-4">
          <!-- Główny status dymu: BEZPIECZNIE vs WYKRYTO DYM -->
          <div
            class="p-4 rounded-xl border flex items-center justify-between transition-all"
            [class.bg-red-950/50]="isSmokeAlarm()"
            [class.border-red-500/80]="isSmokeAlarm()"
            [class.animate-pulse]="isSmokeAlarm()"
            [class.shadow-lg]="isSmokeAlarm()"
            [class.shadow-red-950/70]="isSmokeAlarm()"
            [class.bg-slate-950/90]="!isSmokeAlarm()"
            [class.border-slate-800]="!isSmokeAlarm()"
          >
            <div class="flex items-center gap-3">
              <div
                class="w-10 h-10 rounded-xl flex items-center justify-center transition-colors"
                [class.bg-red-500/20]="isSmokeAlarm()"
                [class.text-red-400]="isSmokeAlarm()"
                [class.border]="isSmokeAlarm()"
                [class.border-red-500/50]="isSmokeAlarm()"
                [class.bg-emerald-500/10]="!isSmokeAlarm()"
                [class.text-emerald-400]="!isSmokeAlarm()"
              >
                <mat-icon>{{ isSmokeAlarm() ? 'local_fire_department' : 'sensors' }}</mat-icon>
              </div>
              <div>
                <span class="text-xs font-bold block" [class.text-red-300]="isSmokeAlarm()" [class.text-slate-300]="!isSmokeAlarm()">
                  {{ isSmokeAlarm() ? '⚠️ WYKRYTO DYM (ALARM!)' : smokeKnown() ? 'Czujka dymu: brak dymu' : 'Czujka dymu: brak danych' }}
                </span>
                <span class="text-[11px] font-mono text-slate-400">
                  Status: <strong [class.text-red-400]="isSmokeAlarm()" [class.text-emerald-400]="!isSmokeAlarm()">{{ device().smoke_status || (isSmokeAlarm() ? 'alarm' : smokeKnown() ? 'normal' : '—') }}</strong>
                </span>
              </div>
            </div>

          </div>

          <!-- Pomiary czujki dymu: Poziom baterii i sabotaż (tamper) -->
          <div class="grid grid-cols-2 gap-2 text-xs font-mono">
            <div class="p-2.5 rounded-xl bg-slate-950/80 border border-slate-800/80 flex items-center justify-between">
              <span class="text-slate-400 text-[11px]">Bateria:</span>
              <span class="font-bold flex items-center gap-1" [class.text-emerald-400]="device().battery !== null && device().battery !== undefined && device().battery! > 20" [class.text-red-400]="device().battery !== null && device().battery !== undefined && device().battery! <= 20">
                <mat-icon class="text-xs !w-3.5 !h-3.5">battery_std</mat-icon>
                {{ device().battery !== undefined && device().battery !== null ? device().battery + '%' : '—' }}
              </span>
            </div>
            <div class="p-2.5 rounded-xl bg-slate-950/80 border border-slate-800/80 flex items-center justify-between">
              <span class="text-slate-400 text-[11px]">Sabotaż (Tamper):</span>
              <span class="font-bold" [class.text-red-400]="device().tamper_alarm" [class.text-emerald-400]="device().tamper_alarm === false">
                {{ device().tamper_alarm === undefined || device().tamper_alarm === null ? '—' : device().tamper_alarm ? 'ZDJĘTA' : 'OK' }}
              </span>
            </div>
          </div>
        </div>
      }

      <!-- 7. STANDARDOWY CZUJNIK TEMPERATURY I WILGOTNOŚCI (SNZB-02D / LCD) -->
      @else {
        <div class="grid grid-cols-2 gap-3 mb-4">
          <!-- Kafelek Temperatura -->
          <div
            class="p-3 rounded-xl border transition-all"
            [class.bg-slate-950/80]="!tempRank()"
            [class.border-slate-800/80]="!tempRank()"
            [class.bg-red-950/30]="tempRank() === 'max'"
            [class.border-red-500/60]="tempRank() === 'max'"
            [class.shadow-md]="!!tempRank()"
            [class.shadow-red-950/40]="tempRank() === 'max'"
            [class.bg-sky-950/30]="tempRank() === 'min'"
            [class.border-sky-500/60]="tempRank() === 'min'"
            [class.shadow-sky-950/40]="tempRank() === 'min'"
          >
            <div class="flex items-center gap-1 text-[11px] font-medium mb-1">
              <mat-icon
                class="text-xs !w-3.5 !h-3.5"
                [class.text-cyan-400]="!tempRank()"
                [class.text-red-400]="tempRank() === 'max'"
                [class.text-sky-400]="tempRank() === 'min'"
              >
                {{ tempRank() === 'max' ? 'local_fire_department' : (tempRank() === 'min' ? 'ac_unit' : 'thermostat') }}
              </mat-icon>
              <span
                [class.text-slate-400]="!tempRank()"
                [class.text-red-300]="tempRank() === 'max'"
                [class.text-sky-300]="tempRank() === 'min'"
                [class.font-semibold]="!!tempRank()"
              >
                Temperatura
              </span>
            </div>
            <div class="flex items-baseline gap-1">
              @if (hasTemp()) {
                <span
                  class="text-2xl font-bold font-mono tabular-nums tracking-tight"
                  [class.text-white]="!tempRank()"
                  [class.text-red-400]="tempRank() === 'max'"
                  [class.text-sky-300]="tempRank() === 'min'"
                  [class.text-3xl]="!!tempRank()"
                >
                  {{ formattedTemp() }}
                </span>
                <span
                  class="text-xs font-mono"
                  [class.text-cyan-400]="!tempRank()"
                  [class.text-red-400]="tempRank() === 'max'"
                  [class.text-sky-400]="tempRank() === 'min'"
                >°C</span>
              } @else {
                <span class="text-xs font-medium font-mono text-slate-500 italic">brak danych</span>
              }
            </div>
          </div>

          <!-- Kafelek Wilgotność -->
          <div class="p-3 rounded-xl bg-slate-950/80 border border-slate-800/80">
            <div class="flex items-center gap-1 text-[11px] font-medium text-slate-400 mb-1">
              <mat-icon class="text-blue-400 text-xs !w-3.5 !h-3.5">water_drop</mat-icon>
              <span>Wilgotność</span>
            </div>
            <div class="flex items-baseline gap-1">
              @if (hasHum()) {
                <span class="text-2xl font-bold font-mono text-white tabular-nums tracking-tight">
                  {{ formattedHum() }}
                </span>
                <span class="text-xs font-mono text-blue-400">%</span>
              } @else {
                <span class="text-xs font-medium font-mono text-slate-500 italic">brak danych</span>
              }
            </div>
          </div>

          <!-- Kafelek Ciśnienie (czujniki z barometrem, np. SNZB-02M AirGuard TH Pressure) -->
          @if (hasPressure()) {
            <div class="col-span-2 p-3 rounded-xl bg-slate-950/80 border border-slate-800/80">
              <div class="flex items-center gap-1 text-[11px] font-medium text-slate-400 mb-1">
                <mat-icon class="text-violet-400 text-xs !w-3.5 !h-3.5">compress</mat-icon>
                <span>Ciśnienie</span>
              </div>
              <div class="flex items-baseline gap-1">
                <span class="text-2xl font-bold font-mono text-white tabular-nums tracking-tight">
                  {{ formattedPressure() }}
                </span>
                <span class="text-xs font-mono text-violet-400">hPa</span>
              </div>
            </div>
          }
        </div>
      }

      @if (category() === 'sensor' && (dewPoint() || vpd())) {
        <div class="-mt-2 mb-4 flex gap-4 text-[11px] text-slate-400">
          @if (dewPoint(); as v) { <span>Punkt rosy <b class="font-mono text-slate-200">{{ v }} °C</b></span> }
          @if (vpd(); as v) { <span>Niedosyt pary <b class="font-mono text-slate-200">{{ v }} kPa</b></span> }
        </div>
      }

      <!-- Strefa komfortu jak ikony na wyświetlaczu (SONOFF SNZB-02DR2 AirGuard TH) -->
      @if (category() === 'sensor' && (tempComfort() || humComfort())) {
        <div class="-mt-2 mb-4 grid grid-cols-2 gap-3 text-[10px] font-mono">
          <div class="px-2 py-1 rounded-lg border flex items-center gap-1" [class]="comfortClass(tempComfort())" [title]="comfortRangeTitle('comfort_temperature_min', 'comfort_temperature_max', '°C')">
            @if (tempComfort(); as c) {
              <span>{{ c === 'low' ? '❄️ za zimno' : c === 'high' ? '🔥 za ciepło' : '🙂 komfort' }}</span>
            } @else {
              <span>—</span>
            }
          </div>
          <div class="px-2 py-1 rounded-lg border flex items-center gap-1" [class]="comfortClass(humComfort())" [title]="comfortRangeTitle('comfort_humidity_min', 'comfort_humidity_max', '%')">
            @if (humComfort(); as c) {
              <span>{{ c === 'low' ? '☀️ za sucho' : c === 'high' ? '💧 za wilgotno' : '🙂 komfort' }}</span>
            } @else {
              <span>—</span>
            }
          </div>
        </div>
      }

      @if (feedKind() === 'display') {
        <div class="mt-3">
          <app-sensor-feed-picker [device]="device()" kind="display" />
        </div>
        @if (twoFeeds()) {
          <div class="mt-2">
            <app-sensor-feed-picker [device]="device()" kind="display" [slot]="2" />
          </div>
        }
      }

      <!-- Konto ograniczone do pomieszczeń tylko steruje — ustawień urządzenia nie widzi -->
      @if (canConfigure()) {
      @if (showFirmware()) {
        <app-firmware-update [device]="device()" />
      }
      <!-- Ustawienia zapisywane w urządzeniu przez Zigbee2MQTT (MINI-ZBD/ZBMINIR2, SNZB-02DR2) -->
      @if (zigbeeSettingDefs().length > 0) {
        @defer (on idle) {
          <app-zigbee-settings [device]="device()" [defs]="zigbeeSettingDefs()" [title]="zigbeeSettingsTitle()" [helpTopic]="category() === 'button' ? 'zigbeeBind' : null" />
        }
      }

      <!-- Alarmy dźwiękowe i powiadomienia (dla wybranych kategorii) -->
      @if (category() === 'sensor' || category() === 'climate' || category() === 'occupancy' || category() === 'contact' || category() === 'water_leak') {
        <div class="mt-3.5 pt-3 border-t border-slate-800/40 space-y-2">
          <div class="flex items-center justify-between">
            <span class="text-[11px] font-bold text-slate-400 flex items-center gap-1.5">
              <mat-icon class="text-sm !w-4 !h-4 text-amber-500" [class.animate-pulse]="isAlarmActive()">
                {{ isAlarmActive() ? 'notifications_active' : 'notifications' }}
              </mat-icon>
              <span>Alarm dźwiękowy</span>
            </span>
            
            @if (category() === 'occupancy') {
              <button
                (click)="toggleAlarmState('motion_alarm_enabled', $event)"
                class="px-2.5 py-1 rounded-lg text-[10px] font-bold border transition-colors cursor-pointer"
                [class.bg-rose-500/20]="device().motion_alarm_enabled"
                [class.text-rose-400]="device().motion_alarm_enabled"
                [class.border-rose-500/30]="device().motion_alarm_enabled"
                [class.bg-slate-950]="!device().motion_alarm_enabled"
                [class.text-slate-500]="!device().motion_alarm_enabled"
                [class.border-slate-800]="!device().motion_alarm_enabled"
              >
                {{ device().motion_alarm_enabled ? 'WŁĄCZONY' : 'WYŁĄCZONY' }}
              </button>
            } @else if (category() === 'contact') {
              <button
                (click)="toggleAlarmState('contact_alarm_enabled', $event)"
                class="px-2.5 py-1 rounded-lg text-[10px] font-bold border transition-colors cursor-pointer"
                [class.bg-rose-500/20]="device().contact_alarm_enabled"
                [class.text-rose-400]="device().contact_alarm_enabled"
                [class.border-rose-500/30]="device().contact_alarm_enabled"
                [class.bg-slate-950]="!device().contact_alarm_enabled"
                [class.text-slate-500]="!device().contact_alarm_enabled"
                [class.border-slate-800]="!device().contact_alarm_enabled"
              >
                {{ device().contact_alarm_enabled ? 'WŁĄCZONY' : 'WYŁĄCZONY' }}
              </button>
            } @else if (category() === 'water_leak') {
              <button
                (click)="toggleAlarmState('water_alarm_enabled', $event)"
                class="px-2.5 py-1 rounded-lg text-[10px] font-bold border transition-colors cursor-pointer"
                [class.bg-rose-500/20]="device().water_alarm_enabled"
                [class.text-rose-400]="device().water_alarm_enabled"
                [class.border-rose-500/30]="device().water_alarm_enabled"
                [class.bg-slate-950]="!device().water_alarm_enabled"
                [class.text-slate-500]="!device().water_alarm_enabled"
                [class.border-slate-800]="!device().water_alarm_enabled"
              >
                {{ device().water_alarm_enabled ? 'WŁĄCZONY' : 'WYŁĄCZONY' }}
              </button>
            } @else {
              <!-- sensor lub climate (temperatura) -->
              <button
                (click)="toggleAlarmState('temp_alarm_enabled', $event)"
                class="px-2.5 py-1 rounded-lg text-[10px] font-bold border transition-colors cursor-pointer"
                [class.bg-rose-500/20]="device().temp_alarm_enabled"
                [class.text-rose-400]="device().temp_alarm_enabled"
                [class.border-rose-500/30]="device().temp_alarm_enabled"
                [class.bg-slate-950]="!device().temp_alarm_enabled"
                [class.text-slate-500]="!device().temp_alarm_enabled"
                [class.border-slate-800]="!device().temp_alarm_enabled"
              >
                {{ device().temp_alarm_enabled ? 'WŁĄCZONY' : 'WYŁĄCZONY' }}
              </button>
            }
          </div>

          @if (category() === 'occupancy' || category() === 'contact' || category() === 'water_leak') {
            <div class="text-[10px] text-slate-500 leading-snug">{{ alarmHint() }}</div>
          }

          <!-- Harmonogram alarmu ruchu/otwarcia: kiedy czujnik ma alarmować, niezależnie od uzbrojenia -->
          @if ((category() === 'occupancy' && device().motion_alarm_enabled) || (category() === 'contact' && device().contact_alarm_enabled)) {
            <div class="pt-1.5 space-y-1 border-t border-slate-800/40">
              <div class="text-[10px] text-slate-500 leading-snug">Harmonogram — kiedy ten czujnik ma alarmować (niezależnie od uzbrojenia domu). Poza oknem: bez alarmu.</div>
              <app-schedule-editor [value]="device().alarm_schedule" [state]="device().alarm_state ?? undefined" verb="czuwa" (changed)="setAlarmSchedule($event)" />
            </div>
          }

          <!-- Dodatkowe progi dla alarmu temperatury -->
          @if ((category() === 'sensor' || category() === 'climate') && device().temp_alarm_enabled) {
            <div class="grid grid-cols-2 gap-2 text-[10px] font-mono pt-1.5">
              <div class="space-y-0.5">
                <span class="text-slate-500 block text-[9px]">Próg min (°C):</span>
                <input
                  type="number"
                  min="0"
                  max="40"
                  step="0.5"
                  [value]="device().temp_alarm_min ?? 16.0"
                  (click)="$event.stopPropagation()"
                  (change)="setAdvancedAttr('temp_alarm_min', $any($event.target).value)"
                  class="w-full px-2 py-1 rounded bg-slate-950 border border-slate-800 text-white focus:outline-none focus:border-rose-500 font-mono text-center"
                />
              </div>
              <div class="space-y-0.5">
                <span class="text-slate-500 block text-[9px]">Próg max (°C):</span>
                <input
                  type="number"
                  min="0"
                  max="50"
                  step="0.5"
                  [value]="device().temp_alarm_max ?? 28.0"
                  (click)="$event.stopPropagation()"
                  (change)="setAdvancedAttr('temp_alarm_max', $any($event.target).value)"
                  class="w-full px-2 py-1 rounded bg-slate-950 border border-slate-800 text-white focus:outline-none focus:border-rose-500 font-mono text-center"
                />
              </div>
            </div>
          }

          <!-- Kamera CCTV pokazywana w okienku na Pulpicie po wykryciu ruchu -->
          @if (category() === 'occupancy' || category() === 'contact') {
            <div class="flex items-center justify-between gap-2 pt-1">
              <span class="text-[11px] font-bold text-slate-400 flex items-center gap-1.5 shrink-0">
                <mat-icon class="text-sm !w-4 !h-4" [class.text-rose-400]="!!device().motion_camera_id" [class.text-slate-500]="!device().motion_camera_id">videocam</mat-icon>
                <span>{{ category() === 'contact' ? 'Kamera przy otwarciu' : 'Kamera przy ruchu' }}</span>
                <app-help-icon topic="sensorCamera" />
              </span>
              @if (cameras().length > 0 || device().motion_camera_id) {
                <select
                  (click)="$event.stopPropagation()"
                  (change)="setMotionCamera($any($event.target).value)"
                  class="min-w-0 max-w-[60%] px-2 py-1 rounded-lg bg-slate-950 border border-slate-800 text-[11px] text-white focus:outline-none focus:border-rose-500 cursor-pointer"
                  [title]="category() === 'contact' ? 'Po otwarciu na Pulpicie otworzy się okienko z podglądem tej kamery (i zrzut klatki)' : 'Po wykryciu ruchu na Pulpicie otworzy się okienko z podglądem tej kamery'"
                >
                  <option value="" [selected]="!device().motion_camera_id">— brak —</option>
                  @for (c of cameras(); track c.id) {
                    <option [value]="c.id" [selected]="device().motion_camera_id === c.id">{{ c.name }}{{ c.enabled ? '' : ' (wyłączona)' }}</option>
                  }
                  @if (device().motion_camera_id && !assignedCameraKnown()) {
                    <option [value]="device().motion_camera_id" selected>(usunięta kamera)</option>
                  }
                </select>
              } @else {
                <span class="text-[10px] text-slate-500 italic text-right">dodaj kamerę w zakładce CCTV</span>
              }
            </div>
            <!-- Kiedy kamera reaguje na czujnik (okienko, zdjęcie, obrót) i pozycja kamery obrotowej -->
            @if (device().motion_camera_id) {
              <div class="pt-1 pl-5 space-y-1" (click)="$event.stopPropagation()">
                <div class="flex items-center justify-between gap-2">
                  <span class="text-[11px] text-slate-400">Kiedy</span>
                  <select (change)="setAimMode($any($event.target).value)" aria-label="Kiedy kamera reaguje na czujnik"
                    class="min-w-0 max-w-[60%] px-2 py-1 rounded-lg bg-slate-950 border border-slate-800 text-[11px] text-white focus:outline-none focus:border-rose-500 cursor-pointer">
                    <option value="always" [selected]="(device().motion_camera_aim ?? 'always') === 'always'">zawsze</option>
                    <option value="armed" [selected]="device().motion_camera_aim === 'armed'">tylko gdy dom uzbrojony</option>
                    <option value="hours" [selected]="device().motion_camera_aim === 'hours'">w godzinach…</option>
                  </select>
                </div>
                @if (device().motion_camera_aim === 'hours') {
                  <div class="flex items-center justify-end gap-1.5 text-[11px] text-slate-400">
                    od <input type="time" [value]="device().motion_camera_from ?? '21:00'" (change)="setAim({ motion_camera_from: $any($event.target).value || null })" aria-label="Od godziny"
                      class="px-1.5 py-0.5 rounded-lg bg-slate-950 border border-slate-800 text-white focus:outline-none focus:border-rose-500" />
                    do <input type="time" [value]="device().motion_camera_to ?? '06:00'" (change)="setAim({ motion_camera_to: $any($event.target).value || null })" aria-label="Do godziny"
                      class="px-1.5 py-0.5 rounded-lg bg-slate-950 border border-slate-800 text-white focus:outline-none focus:border-rose-500" />
                  </div>
                }
                @if (assignedPtz()) {
                <div class="flex items-center justify-between gap-2">
                  <span class="text-[11px] text-slate-400">Obróć na pozycję</span>
                  <select (change)="setAim({ motion_camera_preset: $any($event.target).value || null })" aria-label="Pozycja kamery po wyzwoleniu czujnika"
                    class="min-w-0 max-w-[60%] px-2 py-1 rounded-lg bg-slate-950 border border-slate-800 text-[11px] text-white focus:outline-none focus:border-rose-500 cursor-pointer">
                    <option value="" [selected]="!device().motion_camera_preset">— nie obracaj —</option>
                    @for (p of assignedPresets(); track p.id) {
                      <option [value]="p.id" [selected]="device().motion_camera_preset === p.id">{{ p.name }}</option>
                    }
                    @if (device().motion_camera_preset && !presetKnown()) { <option [value]="device().motion_camera_preset" selected>(pozycja usunięta)</option> }
                  </select>
                </div>
                  @if (device().motion_camera_preset) {
                    <div class="flex items-center justify-between gap-2">
                      <span class="text-[11px] text-slate-400">Potem wróć do pozycji domowej</span>
                      <select (change)="setAim({ motion_camera_return_sec: +$any($event.target).value })" aria-label="Powrót kamery"
                        class="min-w-0 max-w-[60%] px-2 py-1 rounded-lg bg-slate-950 border border-slate-800 text-[11px] text-white focus:outline-none focus:border-rose-500 cursor-pointer">
                        @for (s of returnOptions; track s) {
                          <option [value]="s" [selected]="(device().motion_camera_return_sec ?? 0) === s">{{ s === 0 ? 'nie wracaj' : s < 60 ? 'po ' + s + ' s' : 'po ' + s / 60 + ' min' }}</option>
                        }
                      </select>
                    </div>
                  }
                  @if (!assignedPresets().length) { <div class="text-[10px] text-slate-500">Kamera nie ma zapisanych pozycji — zapisz je w CCTV (krzyżak → „Zapisz pozycję”).</div> }
                }
                <div class="flex items-center justify-between gap-2">
                  <span class="text-[11px] text-slate-400">Moment zdjęcia</span>
                  <button type="button" (click)="calibratePhoto()" title="Zobacz klatki sprzed i po wyzwoleniu i wybierz właściwą"
                    class="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] text-white flex items-center gap-1 cursor-pointer">
                    <mat-icon class="text-sm !w-3.5 !h-3.5 text-rose-400">tune</mat-icon>{{ photoMoment() }}
                  </button>
                </div>
              </div>
            }
          }

        </div>
      }

      }

      <!-- Wszystkie atrybuty zgłaszane przez urządzenie (także te bez dedykowanego widoku) -->
      @if (rawEntries().length > 0) {
        <div class="mb-3">
          <button
            (click)="toggleRaw($event)"
            class="flex items-center gap-1 text-[10px] text-slate-500 hover:text-slate-300 cursor-pointer"
          >
            <mat-icon class="text-xs !w-3.5 !h-3.5">{{ showRaw() ? 'expand_less' : 'expand_more' }}</mat-icon>
            <span>Wszystkie atrybuty ({{ rawEntries().length }})</span>
          </button>
          @if (showRaw()) {
            <div class="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[10px] font-mono">
              @for (e of rawEntries(); track e.key) {
                <span class="text-slate-500 truncate" [title]="e.key">{{ e.key }}</span>
                <span class="text-slate-300 truncate text-right" [title]="e.value">{{ e.value }}</span>
              }
            </div>
          }
        </div>
      }

      <!-- Stopka kafelka: Znacznik czasu oraz jakość sygnału (LQI) -->
      <div class="flex items-center justify-between text-[11px] text-slate-400 pt-3 border-t border-slate-800/60">
        <div class="flex items-center gap-1.5" [title]="formattedAbsoluteTime()">
          <mat-icon class="text-xs text-slate-500 !w-3.5 !h-3.5">schedule</mat-icon>
          <span>{{ relativeTime() }}</span>
        </div>

        <div
          class="flex items-center gap-1"
          [title]="device().linkquality !== undefined && device().linkquality !== null ? 'Jakość połączenia radiowego Zigbee: ' + device().linkquality + ' LQI' : 'Brak danych LQI'"
        >
          @if (device().linkquality !== undefined && device().linkquality !== null) {
            <mat-icon class="text-xs !w-3.5 !h-3.5" [class]="lqiColorClass()">
              signal_cellular_alt
            </mat-icon>
            <span class="font-mono text-[10px] text-slate-400">
              {{ device().linkquality }} LQI
            </span>
          } @else {
            <span class="font-mono text-[10px] text-slate-500 italic">brak danych</span>
          }
        </div>
      </div>
    </div>
  `,
})
export class DeviceCard {
  private readonly telemetry = inject(Telemetry);
  private readonly auth = inject(Auth);
  /** Konto ograniczone do pomieszczeń tylko steruje urządzeniem (bez nazwy, alarmów, kamery). */
  readonly canConfigure = computed(() => !this.auth.user()?.access);

  /** Czy urządzenie przyjmuje odczyt innego czujnika (głowica TRVZB, ekran SNZB-02DR2). */
  readonly feedKind = computed(() => feedKindOf(exposedProps(this.device().exposes as never)));
  readonly twoFeeds = computed(() => hasTwoSources(exposedProps(this.device().exposes as never)));
  private readonly cctvCameras = inject(CctvCameras);
  private readonly confirmDialog = inject(ConfirmDialog);
  private readonly calibrator = inject(SnapshotCalibrator);
  /** Kamery CCTV do przypisania czujnikowi ruchu (lista pobierana raz dla wszystkich kafelków). */
  readonly cameras = this.cctvCameras.cameras;
  readonly device = input.required<Device>();
  readonly tempRank = input<'max' | 'min' | null>(null);
  readonly cardClicked = output<Device>();
  readonly renameRequested = output<Device>();
  readonly deleteRequested = output<Device>();
  readonly commandRequested = output<{ device: Device; command: Record<string, unknown> }>();
  readonly tuyaQrRequested = output<Device>();
  readonly configRequested = output<{ device: Device; brand: 'sonoff' | 'tuya' }>();

  /** Opis tego modelu w instrukcji obsługi. */
  readonly guideTopic = computed(() => guideKey(this.device()));

  readonly showAdvanced = signal<boolean>(false);
  readonly showRaw = signal<boolean>(false);

  /** Pełny ostatni stan z urządzenia, posortowany alfabetycznie (wartości złożone jako JSON). */
  readonly rawEntries = computed(() =>
    Object.entries(this.device().raw_state ?? {})
      .filter(([, v]) => v !== null && v !== undefined)
      .map(([key, v]) => ({ key, value: typeof v === 'object' ? JSON.stringify(v) : String(v) }))
      .sort((a, b) => a.key.localeCompare(b.key)),
  );

  toggleRaw(event: MouseEvent): void {
    event.stopPropagation();
    this.showRaw.update((v) => !v);
  }
  readonly showSchedule = signal<boolean>(false);

  /** Sonoff Wi-Fi (eWeLink LAN). Urządzenia Sonoff Zigbee obsługuje Zigbee2MQTT. */
  readonly isSonoffDevice = computed<boolean>(() => this.device().driver === 'sonoff');

  readonly isTuyaDevice = computed<boolean>(() => this.device().driver === 'tuya');

  openDeviceConfig(event: MouseEvent, brand?: 'sonoff' | 'tuya'): void {
    event.stopPropagation();
    const b = brand || (this.isSonoffDevice() ? 'sonoff' : 'tuya');
    this.configRequested.emit({ device: this.device(), brand: b });
  }

  /** Dostępność wylicza serwer (availability Z2M, mDNS Sonoff, połączenie Tuya). */
  readonly isDeviceOffline = computed(() => {
    const d = this.device();
    if (d.connection_status === 'offline') return true;
    // Urządzenie zgłoszone jako dostępne (np. ogłoszenie mDNS Sonoff) nie jest offline, nawet bez odczytu stanu
    if (d.connection_status === 'online' || d.available === true) return false;
    return !d.last_seen;
  });

  /** Sonoff widoczny w sieci, ale bez devicekey: stanu nie da się odczytać ani zmienić. */
  readonly missingSonoffKey = computed(() => this.device().driver === 'sonoff' && !this.device().has_sonoff_key);

  onDeleteClick(event: MouseEvent): void {
    event.stopPropagation();
    this.deleteRequested.emit(this.device());
  }

  onTestConnection(event: MouseEvent): void {
    event.stopPropagation();
    this.telemetry.testDeviceConnection(this.device().ieee_address).then((res) => {
      alert(`Odczyt stanu: ${this.device().friendly_name}\n\n${res.message}`);
    });
  }

  openTuyaQr(event: MouseEvent): void {
    event.stopPropagation();
    this.tuyaQrRequested.emit(this.device());
  }

  readonly isAlarmActive = computed(() => {
    const d = this.device();
    const cat = this.category();
    if (cat === 'sensor' || cat === 'climate') {
      if (!d.temp_alarm_enabled || d.last_temperature === null || d.last_temperature === undefined) return false;
      const minT = d.temp_alarm_min ?? 16.0;
      const maxT = d.temp_alarm_max ?? 28.0;
      return d.last_temperature < minT || d.last_temperature > maxT;
    }
    if (cat === 'occupancy') {
      return !!(d.motion_alarm_enabled && d.occupancy);
    }
    if (cat === 'contact') {
      return !!(d.contact_alarm_enabled && d.contact === false);
    }
    if (cat === 'water_leak') {
      return !!(d.water_alarm_enabled && d.water_leak);
    }
    if (cat === 'smoke') {
      return !!d.smoke_alarm;
    }
    return false;
  });

  /** Opis pod przełącznikiem „Alarm dźwiękowy” — tłumaczy, że to głośny, pełnoekranowy alarm w apce, niezależny od uzbrojenia. */
  readonly alarmHint = computed(() => {
    const trigger =
      this.category() === 'occupancy' ? 'wykryje ruch' : this.category() === 'contact' ? 'zostanie otwarty' : 'wykryje wyciek wody';
    return `Włączony: gdy czujnik ${trigger}, telefon z aplikacją dostaje głośny, pełnoekranowy alarm (i push) — niezależnie od uzbrojenia domu.`;
  });

  readonly isSmokeAlarm = computed(() => {
    const d = this.device();
    return !!(d.smoke_alarm || d.smoke_status === 'alarm');
  });

  readonly assignedCameraKnown = computed(() => {
    const id = this.device().motion_camera_id;
    return !id || this.cameras().some((c) => c.id === id);
  });

  private readonly loadCameras = effect(() => {
    if ((this.category() === 'occupancy' || this.category() === 'contact') && this.canConfigure()) untracked(() => void this.cctvCameras.load());
  });

  readonly returnOptions = [0, 30, 60, 120, 300, 600];
  /** Przypisana kamera jest obrotowa — można wybrać pozycję. */
  readonly assignedPtz = computed(() => {
    const id = this.device().motion_camera_id;
    return !!id && this.cameras().some((c) => c.id === id && c.ptz);
  });
  readonly assignedPresets = computed(() => this.cctvCameras.presets()[this.device().motion_camera_id ?? ''] ?? []);
  readonly presetKnown = computed(() => this.assignedPresets().some((p) => p.id === this.device().motion_camera_preset));
  private readonly loadPresets = effect(() => {
    const id = this.device().motion_camera_id;
    if (this.assignedPtz() && id) untracked(() => this.cctvCameras.loadPresets(id));
  });

  /** „w godzinach”: od razu zapisuje domyślne 21:00–06:00, żeby tryb działał bez dalszych kliknięć. */
  setAimMode(mode: string): void {
    const d = this.device();
    this.setAim(mode === 'hours' ? { motion_camera_aim: mode, motion_camera_from: d.motion_camera_from ?? '21:00', motion_camera_to: d.motion_camera_to ?? '06:00' } : { motion_camera_aim: mode });
  }

  setAim(patch: Record<string, unknown>): void {
    this.commandRequested.emit({ device: this.device(), command: patch });
  }

  readonly photoMoment = computed(() => {
    const ms = this.device().motion_camera_offset_ms;
    return typeof ms === 'number' ? offsetLabel(ms) : 'Kalibruj';
  });

  /** Klatki sprzed i po wyzwoleniu tego czujnika — wybrana wyznacza moment zdjęcia. */
  async calibratePhoto(): Promise<void> {
    const d = this.device();
    if (!d.motion_camera_id) return;
    const current = d.motion_camera_offset_ms ?? null;
    const ms = await this.calibrator.open({
      cameraName: this.cameras().find((c) => c.id === d.motion_camera_id)?.name ?? 'kamera',
      triggerName: d.friendly_name,
      current,
      request: {
        cameraId: d.motion_camera_id,
        watch: { kind: 'sensors', deviceIds: [d.ieee_address] },
        preset: this.assignedPtz() ? (d.motion_camera_preset ?? null) : null,
        returnHome: (d.motion_camera_return_sec ?? 0) > 0,
      },
    });
    if (ms !== undefined && ms !== current) this.setAim({ motion_camera_offset_ms: ms });
  }

  setMotionCamera(cameraId: string): void {
    this.commandRequested.emit({
      device: this.device(),
      command: { motion_camera_id: cameraId || null },
    });
  }

  toggleAlarmState(feature: string, event: MouseEvent): void {
    event.stopPropagation();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const currentVal = Boolean((this.device() as any)[feature]);
    this.commandRequested.emit({
      device: this.device(),
      command: { [feature]: !currentVal },
    });
  }

  /** Harmonogram alarmu czujnika ruchu/otwarcia: null = całą dobę. */
  setAlarmSchedule(schedule: CameraSchedule | null): void {
    this.commandRequested.emit({ device: this.device(), command: { alarm_schedule: schedule } });
  }

  readonly daysOfWeek = [
    { key: 'monday', label: 'Poniedziałek' },
    { key: 'tuesday', label: 'Wtorek' },
    { key: 'wednesday', label: 'Środa' },
    { key: 'thursday', label: 'Czwartek' },
    { key: 'friday', label: 'Piątek' },
    { key: 'saturday', label: 'Sobota' },
    { key: 'sunday', label: 'Niedziela' },
  ];

  toggleAdvanced(event: MouseEvent): void {
    event.stopPropagation();
    this.showAdvanced.set(!this.showAdvanced());
  }

  toggleSchedule(event: MouseEvent): void {
    event.stopPropagation();
    this.showSchedule.set(!this.showSchedule());
  }

  getWeeklySchedule(dayKey: string): string {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const dev = this.device() as any;
    return dev[`weekly_schedule_${dayKey}`] ?? '';
  }

  /** TRVZB podaje open_window jako 'ON'/'OFF'; starsze wpisy mogły mieć boolean. */
  readonly openWindowOn = computed(() => {
    const v = this.device().open_window;
    return v === 'ON' || v === true;
  });

  /** Zakres atrybutu z exposes Zigbee2MQTT (min/max/krok), a gdy go brak — podane wartości. */
  exposeRange(property: string, min: number, max: number, step: number): { min: number; max: number; step: number } {
    const f = flattenExposes(this.device().exposes).find((e) => e.property === property);
    return {
      min: typeof f?.value_min === 'number' ? f.value_min : min,
      max: typeof f?.value_max === 'number' ? f.value_max : max,
      step: typeof f?.value_step === 'number' ? f.value_step : step,
    };
  }

  readonly calibrationRange = computed(() => this.exposeRange('local_temperature_calibration', -12.7, 12.7, 0.2));

  setAdvancedAttr(attr: string, value: unknown): void {
    // Puste pole to "bez zmian" — Number('') dawało 0 i wysyłało zero do urządzenia
    if (typeof value === 'string' && value.trim() === '') return;
    const parsedValue = typeof value === 'string' && !isNaN(Number(value)) ? Number(value) : value;
    this.commandRequested.emit({
      device: this.device(),
      command: { [attr]: parsedValue }
    });
  }

  readonly isWifiDevice = computed<boolean>(() => this.device().protocol === 'wifi');

  readonly deviceIpAddress = computed<string | null>(() => {
    const d = this.device();
    if (d.ip_address) return d.ip_address;
    if (d.ieee_address?.startsWith('wifi_')) {
      return d.ieee_address.replace('wifi_', '').replace(/_/g, '.');
    }
    return null;
  });

  readonly category = computed<DeviceCategory>(() => {
    const d = this.device();
    // Z2M klasyfikuje BASIC-ZB1GSP jako 'plug' (ma pomiar mocy), a to przekaźnik DIN z własnym widokiem.
    if (this.isBasicZb1gsp()) return 'switch';
    if (d.category) return d.category;
    if ((d.model || '').toLowerCase().startsWith('swv') || d.flow !== undefined || d.current_device_status !== undefined) return 'valve';
    const m = (d.model || '').toLowerCase();
    const f = (d.friendly_name || '').toLowerCase();

    if (f.includes('czujnik c') || f.includes('czujnik temp') || f.includes('temperatura') || f.includes('wilgotn') || m.includes('snzb-02d') || m.includes('snzb-02')) return 'sensor';
    if (m.includes('smoke') || m.includes('dym') || m.includes('pozar') || m.includes('pożar') || f.includes('smoke') || f.includes('dym') || d.smoke_alarm !== undefined) return 'smoke';
    if (m.includes('gow') || m.includes('gow 007') || m.includes('fan') || m.includes('wentylator') || f.includes('wentylator') || f.includes('fan') || d.fan_speed !== undefined) return 'fan';
    if (m.includes('trv') || m.includes('thermostat') || m.includes('termostat') || m.includes('sonoff trvzb') || f.includes('termostat') || f.includes('glowica') || f.includes('głowica') || (f.includes('grzejnik') && !f.includes('czujnik')) || d.occupied_heating_setpoint !== undefined) return 'climate';
    if (m.includes('plug') || m.includes('s26') || m.includes('s40') || m.includes('s31') || m.includes('ts011f') || f.includes('gniazdko') || f.includes('plug') || (d.power !== undefined && !m.includes('basic') && !m.includes('zb1gsp'))) return 'plug';
    if (m.includes('basic') || m.includes('zb1gsp') || m.includes('mini') || m.includes('zbmini') || m.includes('switch') || m.includes('relay') || f.includes('basic') || f.includes('zb1gsp') || f.includes('włącznik') || f.includes('wlacznik') || f.includes('przełącznik') || f.includes('przelacznik') || (d.state !== undefined && (d.power === undefined || m.includes('basic') || m.includes('zb1gsp')))) return 'switch';
    if (m.includes('snzb-04') || m.includes('contact') || m.includes('door') || f.includes('drzwi') || f.includes('okno') || f.includes('otwarcie') || f.includes('kontaktron') || d.contact !== undefined) return 'contact';
    if (m.includes('snzb-03') || m.includes('motion') || m.includes('pir') || m.includes('presence') || m.includes('occupancy') || f.includes('ruch') || f.includes('ruchu') || f.includes('obecno') || d.occupancy !== undefined) return 'occupancy';
    if (m.includes('snzb-05') || m.includes('water') || m.includes('leak') || f.includes('zalani') || f.includes('woda') || d.water_leak !== undefined) return 'water_leak';
    return 'sensor';
  });

  /** Nazwy kliknięć przycisku po polsku (wartości „action” z Zigbee2MQTT). */
  actionLabel(a: string): string {
    const map: Record<string, string> = { single: 'pojedyncze', double: 'podwójne', triple: 'potrójne', long: 'długie', hold: 'przytrzymanie', release: 'puszczenie', toggle: 'naciśnięcie', double_click: 'podwójne', long_press: 'długie', switch_on: 'włączenie', switch_off: 'wyłączenie' };
    return map[a] ?? a;
  }

  actionTime(iso: string): string {
    const d = new Date(iso);
    const t = d.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? `dziś ${t}` : `${d.toLocaleDateString('pl-PL')} ${t}`;
  }

  readonly isBasicZb1gsp = computed<boolean>(() => {
    const d = this.device();
    const m = (d.model || '').toLowerCase();
    const f = (d.friendly_name || '').toLowerCase();
    return m.includes('zb1gsp') || m.includes('basic-zb1') || f.includes('zb1gsp') || f.includes('basic-zb1');
  });

  readonly isHighPowerSwitch = computed<boolean>(() => {
    const d = this.device();
    if (this.isBasicZb1gsp()) return true;
    return this.category() === 'switch' && (d.power !== undefined || d.voltage !== undefined || d.current !== undefined || d.energy !== undefined);
  });

  /** SONOFF MINI-ZBD: przekaźnik ze stykiem bezpotencjałowym NO/NC/COM (brama, kocioł, elektrozawór). */
  readonly isDryContact = computed<boolean>(() => {
    const d = this.device();
    const m = (d.model || '').toLowerCase();
    return this.category() === 'switch' && (m.includes('mini-zbd') || (d.friendly_name || '').toLowerCase().includes('mini-zbd'));
  });

  /** Czas impulsu, gdy przekaźnik sam wyłącza się po załączeniu (tryb inching). */
  readonly impulseTime = computed<number | null>(() => (this.category() === 'switch' ? impulseSeconds(this.device().raw_state) : null));

  readonly isDetachedRelay = computed<boolean>(() => this.device().raw_state?.['detach_relay_mode'] === true);

  /** Ustawienia zapisywane w urządzeniu; komponent pokaże tylko te, które urządzenie zgłasza. */
  /** Aktualizacja oprogramowania (Zigbee): dostępna, w toku albo świeżo zakończona — tylko dla administratora. */
  readonly showFirmware = computed(() => this.auth.isAdmin() && this.device().driver === 'zigbee2mqtt' && firmwareVisible(this.device()));

  readonly zigbeeSettingDefs = computed<ZigbeeSettingDef[]>(() => {
    const d = this.device();
    if (d.driver !== 'zigbee2mqtt' || !d.exposes?.length) return [];
    if (this.category() === 'switch' && !this.isBasicZb1gsp()) return DRY_CONTACT_RELAY_SETTINGS;
    if (this.category() === 'sensor') return DISPLAY_TH_SENSOR_SETTINGS;
    if (this.category() === 'button') return BUTTON_SETTINGS;
    if (this.category() === 'climate') return TRV_DISPLAY_SETTINGS;
    return [];
  });

  readonly zigbeeSettingsTitle = computed(() => {
    switch (this.category()) {
      case 'switch': return 'Ustawienia przekaźnika';
      case 'button': return 'Ustawienia przycisku';
      case 'climate': return 'Ustawienia ekranu';
      default: return 'Ustawienia czujnika';
    }
  });

  /** Punkt rosy i niedosyt pary (SNZB-02M) — wylicza je Zigbee2MQTT. */
  readonly dewPoint = computed(() => this.rawNumber('dew_point'));
  readonly vpd = computed(() => this.rawNumber('vpd'));

  private rawNumber(key: string): string | null {
    const v = this.device().raw_state?.[key];
    return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(1).replace('.', ',') : null;
  }

  readonly tempComfort = computed<ComfortLevel>(() => {
    const r = this.device().raw_state ?? {};
    return comfortLevel(this.device().last_temperature, r['comfort_temperature_min'], r['comfort_temperature_max']);
  });

  readonly humComfort = computed<ComfortLevel>(() => {
    const r = this.device().raw_state ?? {};
    return comfortLevel(this.device().last_humidity, r['comfort_humidity_min'], r['comfort_humidity_max']);
  });

  comfortClass(level: ComfortLevel): string {
    if (level === 'low') return 'bg-sky-950/40 border-sky-800/60 text-sky-300';
    if (level === 'high') return 'bg-orange-950/40 border-orange-800/60 text-orange-300';
    if (level === 'ok') return 'bg-emerald-950/30 border-emerald-800/50 text-emerald-300';
    return 'bg-slate-950/60 border-slate-800 text-slate-500';
  }

  comfortRangeTitle(minKey: string, maxKey: string, unit: string): string {
    const r = this.device().raw_state ?? {};
    const min = r[minKey];
    const max = r[maxKey];
    return typeof min === 'number' && typeof max === 'number' ? `Strefa komfortu ustawiona w czujniku: ${min}–${max} ${unit}` : '';
  }

  // Sterowniki podają już V i A (Tuya: skala i mA przeliczane w backendzie) — bez zgadywania jednostek
  readonly formattedVoltage = computed<string>(() => {
    const v = this.device().voltage;
    return v === undefined || v === null ? '—' : v + ' V';
  });

  readonly formattedCurrent = computed<string>(() => {
    const c = this.device().current;
    return c === undefined || c === null ? '—' : c + ' A';
  });

  /** Limit prądu: ustawiony w urządzeniu albo znany z modelu (BASIC-ZB1GSP 32 A); inaczej nieznany. */
  readonly currentLimit = computed<number | null>(() => {
    const d = this.device();
    if (this.isBasicZb1gsp()) return d.ac_current_max_overload_enable === 'ON' && d.ac_current_max_overload ? d.ac_current_max_overload : 32;
    return null;
  });

  readonly powerLimit = computed<number | null>(() => {
    const d = this.device();
    if (this.isBasicZb1gsp()) return d.ac_power_max_overload_enable === 'ON' && d.ac_power_max_overload ? d.ac_power_max_overload : 7680;
    return null;
  });

  readonly currentLoadPercent = computed<number>(() => {
    const c = this.device().current ?? 0;
    const maxA = this.currentLimit();
    return maxA ? Math.min(100, Math.max(0, Math.round((c / maxA) * 100))) : 0;
  });

  readonly isOverloadWarning = computed<boolean>(() => {
    const d = this.device();
    const p = d.power ?? 0;
    const pMax = this.powerLimit();
    const c = d.current ?? 0;
    const cMax = this.currentLimit();
    return (pMax !== null && p > 0 && p >= pMax * 0.9) || (cMax !== null && c > 0 && c >= cMax * 0.9);
  });

  readonly isBatteryPowered = computed<boolean>(() => this.device().power_source === 'Battery');

  /** Zasilanie sieciowe: wg Zigbee2MQTT albo gniazdko / przełącznik / wentylator Wi-Fi. */
  readonly isMainsPowered = computed<boolean>(() => {
    const d = this.device();
    if (d.power_source) return d.power_source !== 'Battery';
    return d.driver !== 'zigbee2mqtt' && ['plug', 'switch', 'fan'].includes(this.category());
  });

  readonly smokeKnown = computed<boolean>(() => {
    const d = this.device();
    return (d.smoke_alarm !== undefined && d.smoke_alarm !== null) || !!d.smoke_status;
  });

  readonly categoryBadgeLabel = computed(() => {
    switch (this.category()) {
      case 'smoke':
        return 'Czujka dymu';
      case 'fan':
        return 'Wentylator';
      case 'vacuum':
        return 'Odkurzacz';
      case 'climate':
        return 'Głowica termostatyczna';
      case 'plug':
        return 'Gniazdko';
      case 'switch':
        if (this.isBasicZb1gsp()) return 'Przekaźnik DIN 32A';
        if (this.isDryContact()) return 'Suchy styk';
        return 'Wyłącznik';
      case 'contact':
        return 'Kontaktron';
      case 'occupancy':
        return 'Czujnik ruchu';
      case 'water_leak':
        return 'Czujnik zalania';
      case 'valve':
        return 'Zawór wody';
      case 'button':
        return 'Przycisk';
      default:
        return 'Czujnik';
    }
  });

  readonly categoryBadgeClass = computed(() => {
    switch (this.category()) {
      case 'smoke':
        return 'bg-red-500/10 text-red-400 border-red-500/30';
      case 'fan':
        return 'bg-cyan-500/10 text-cyan-400 border-cyan-500/20';
      case 'vacuum':
        return 'bg-teal-500/10 text-teal-300 border-teal-500/30';
      case 'climate':
        return 'bg-rose-500/10 text-rose-400 border-rose-500/20';
      case 'plug':
        return 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20';
      case 'switch':
        if (this.isBasicZb1gsp()) return 'bg-amber-500/10 text-amber-400 border-amber-500/30';
        return 'bg-cyan-500/10 text-cyan-400 border-cyan-500/20';
      case 'contact':
        return 'bg-indigo-500/10 text-indigo-400 border-indigo-500/20';
      case 'occupancy':
        return 'bg-purple-500/10 text-purple-400 border-purple-500/20';
      case 'water_leak':
        return 'bg-blue-500/10 text-blue-400 border-blue-500/20';
      case 'valve':
        return 'bg-sky-500/10 text-sky-300 border-sky-500/30';
      case 'button':
        return 'bg-pink-500/10 text-pink-400 border-pink-500/20';
      default:
        return 'bg-slate-800 text-slate-300 border-slate-700';
    }
  });

  // --- robot odkurzający ---

  readonly vacuumActivity = computed(() => vacuumActivity(this.device()));
  readonly vacuumBusy = computed(() => this.vacuumActivity() === 'cleaning');
  readonly vacuumLabel = computed(() => VACUUM_ACTIVITY_LABELS[this.vacuumActivity()]);
  readonly vacuumFault = computed(() => vacuumFaultText(this.device().vacuum_fault));
  readonly vacuumParts = computed(() => {
    const d = this.device();
    return [
      { part: 'edge_brush', label: 'Szczotka boczna', value: d.vacuum_edge_brush },
      { part: 'roll_brush', label: 'Szczotka główna', value: d.vacuum_roll_brush },
      { part: 'filter', label: 'Filtr', value: d.vacuum_filter },
    ].filter((p): p is { part: string; label: string; value: number } => typeof p.value === 'number');
  });

  vacuumModeLabel(mode: string): string {
    return VACUUM_MODE_LABELS[mode] ?? mode;
  }

  vacuumSuctionLabel(suction: string): string {
    return VACUUM_SUCTION_LABELS[suction] ?? suction;
  }

  /** Licznika nie da się cofnąć, więc najpierw pytamy. */
  async resetVacuumPart(part: string, label: string, event: Event): Promise<void> {
    event.stopPropagation();
    const ok = await this.confirmDialog.ask({
      title: `Zresetować licznik: ${label.toLowerCase()}?`,
      message: 'Zrób to po wymianie części. Licznik zacznie od nowa i nie da się tego cofnąć.',
      confirmLabel: 'Resetuj',
    });
    if (ok) this.vacuumCommand({ vacuum_reset: part }, event);
  }

  vacuumCommand(command: Record<string, unknown>, event: Event): void {
    event.stopPropagation();
    this.commandRequested.emit({ device: this.device(), command });
  }

  // --- elektrozawór wody ---

  readonly valveDurations = [5, 15, 30, 60];

  valveCommand(command: Record<string, unknown>, event?: Event): void {
    event?.stopPropagation();
    this.commandRequested.emit({ device: this.device(), command });
  }

  readonly valveProgramRunning = computed(() => {
    const w = this.device().valve_work_state;
    return w === 'working' || w === true || w === 'ON';
  });

  readonly valveAlarm = computed<string | null>(() => {
    const s = this.device().current_device_status ?? '';
    const leak = s.includes('water_leakage');
    const short = s.includes('water_shortage');
    if (leak && short) return 'Wyciek wody i brak wody na wejściu!';
    if (leak) return 'Wyciek wody za zaworem!';
    if (short) return 'Brak wody na wejściu zaworu.';
    return null;
  });

  readonly valveFlowText = computed(() => {
    const f = this.device().flow;
    if (f == null) return '—';
    const lpm = (f * 1000) / 60;
    return `${lpm >= 10 ? Math.round(lpm) : Math.round(lpm * 10) / 10} L/min`;
  });

  readonly valveLastText = computed(() => {
    const d = this.device();
    const v = d.real_time_irrigation_volume;
    const sec = d.real_time_irrigation_duration;
    if (v == null && sec == null) return '—';
    const parts: string[] = [];
    if (v != null) parts.push(`${v} L`);
    if (sec != null) parts.push(sec >= 60 ? `${Math.round(sec / 60)} min` : `${sec} s`);
    return parts.join(' / ');
  });

  readonly valveProgram = signal<{ mode: 'time' | 'volume'; count: number; amount: number; interval: number }>({ mode: 'time', count: 1, amount: 10, interval: 60 });

  patchValveProgram(patch: Partial<{ mode: 'time' | 'volume'; count: number; amount: number; interval: number }>): void {
    this.valveProgram.update((p) => ({ ...p, ...patch }));
  }

  /** Program cykliczny w zaworze: N razy po X min (albo X litrów), co Y min. */
  startValveProgram(event: Event): void {
    const p = this.valveProgram();
    const count = Math.max(1, Math.min(100, Math.round(p.count || 1)));
    const interval = Math.max(0, Math.min(86400, Math.round((p.interval || 0) * 60)));
    const command =
      p.mode === 'time'
        ? { cyclic_timed_irrigation: { current_count: 0, total_number: count, irrigation_duration: Math.max(1, Math.min(86400, Math.round((p.amount || 1) * 60))), irrigation_interval: interval } }
        : { cyclic_quantitative_irrigation: { current_count: 0, total_number: count, irrigation_capacity: Math.max(1, Math.min(6500, Math.round(p.amount || 1))), irrigation_interval: interval } };
    this.valveCommand(command, event);
  }

  readonly isStateUnknown = computed(() => {
    const s = this.device().state;
    return s === undefined || s === null || s === '';
  });

  readonly isStateOn = computed(() => {
    const s = this.device().state;
    return s === 'ON' || s === 'true' || s === '1';
  });

  readonly setpointTemp = computed(() => {
    const s = this.device().current_heating_setpoint;
    return s !== undefined && s !== null ? s.toFixed(1) : '—';
  });

  readonly measuredTemp = computed(() => {
    const t = this.device().local_temperature ?? this.device().last_temperature;
    return t !== undefined && t !== null ? t.toFixed(1) : 'brak danych';
  });

  readonly hasTemp = computed(() => {
    const t = this.device().last_temperature;
    return t !== undefined && t !== null;
  });

  readonly hasHum = computed(() => {
    const h = this.device().last_humidity;
    return h !== undefined && h !== null;
  });

  readonly formattedTemp = computed(() => {
    const t = this.device().last_temperature;
    return t !== undefined && t !== null ? t.toFixed(1) : 'brak danych';
  });

  readonly formattedHum = computed(() => {
    const h = this.device().last_humidity;
    return h !== undefined && h !== null ? h.toFixed(1) : 'brak danych';
  });

  readonly hasPressure = computed(() => {
    const p = this.device().last_pressure;
    return p !== undefined && p !== null;
  });

  readonly formattedPressure = computed(() => {
    const p = this.device().last_pressure;
    return p !== undefined && p !== null ? Math.round(p).toString() : 'brak danych';
  });

  readonly batteryIcon = computed(() => {
    const b = this.device().battery;
    if (b === undefined || b === null) return 'battery_unknown';
    if (b > 80) return 'battery_full';
    if (b > 50) return 'battery_5_bar';
    if (b > 25) return 'battery_3_bar';
    return 'battery_alert';
  });

  readonly batteryColorClass = computed(() => {
    const b = this.device().battery;
    if (b === undefined || b === null) return 'text-slate-500';
    if (b > 60) return 'text-emerald-400';
    if (b > 25) return 'text-amber-400';
    return 'text-rose-400 animate-pulse';
  });

  readonly lqiColorClass = computed(() => {
    const lqi = this.device().linkquality ?? 0;
    if (lqi > 100) return 'text-emerald-400';
    if (lqi > 50) return 'text-cyan-400';
    return 'text-amber-400';
  });

  readonly formattedAbsoluteTime = computed(() => {
    const dateStr = this.device().last_seen;
    if (!dateStr) return 'Brak zarejestrowanej transmisji';
    return `Ostatnia transmisja: ${formatEuropeanDateTime(dateStr, true)}`;
  });

  readonly relativeTime = computed(() => {
    const dateStr = this.device().last_seen;
    if (!dateStr) return 'brak danych';
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;

    const diffSec = Math.floor((Date.now() - d.getTime()) / 1000);
    if (diffSec < 15) return 'przed chwilą';
    if (diffSec < 60) return `${diffSec} sek temu`;
    const min = Math.floor(diffSec / 60);
    if (min === 1) return '1 minutę temu';
    if (min < 5) return `${min} minuty temu`;
    if (min < 60) return `${min} minut temu`;
    const h = Math.floor(min / 60);
    if (h === 1) return '1 godzinę temu';
    if (h < 5) return `${h} godziny temu`;
    if (h < 24) return `${h} godzin temu`;
    if (diffSec < 86400 * 2) return `Wczoraj (${format24hTime(d)})`;
    return formatEuropeanDate(d);
  });

  onRenameClick(event: MouseEvent): void {
    event.stopPropagation();
    this.renameRequested.emit(this.device());
  }

  /** Krótka blokada przycisku po kliknięciu — gniazdka Wi-Fi (ESP) zawieszają się przy serii szybkich poleceń. */
  readonly toggleCooldown = signal<boolean>(false);

  async togglePowerState(event: MouseEvent): Promise<void> {
    event.stopPropagation();
    if (this.toggleCooldown()) return;
    const nextState = this.isStateOn() ? 'OFF' : 'ON';
    // Przekaźnik na szynę DIN odcina zasilanie całego obwodu — wyłączenie wymaga potwierdzenia
    if (nextState === 'OFF' && this.isHighPowerSwitch()) {
      if (!(await this.confirmDialog.confirmDinOff(this.device().friendly_name))) return;
    }
    // Tryb impulsowy (np. brama garażowa): każde załączenie rusza napęd — pytamy przed wysłaniem
    const impulse = this.impulseTime();
    if (nextState === 'ON' && impulse !== null) {
      const ok = await this.confirmDialog.ask({
        title: `Wysłać impuls do „${this.device().friendly_name}”?`,
        message: `Styk zostanie zwarty na ${impulse} s i sam się rozłączy.`,
        confirmLabel: 'Wyślij impuls',
        icon: 'touch_app',
      });
      if (!ok) return;
    }
    this.toggleCooldown.set(true);
    setTimeout(() => this.toggleCooldown.set(false), 2000);
    this.commandRequested.emit({
      device: this.device(),
      command: { state: nextState },
    });
  }

  adjustSetpoint(delta: number, event: MouseEvent): void {
    event.stopPropagation();
    const current = this.device().current_heating_setpoint;
    // Bez odczytanej nastawy nie zgadujemy punktu wyjścia
    if (current === undefined || current === null) return;
    const { min, max } = this.exposeRange('occupied_heating_setpoint', 4, 35, 0.5);
    const next = Math.min(max, Math.max(min, parseFloat((current + delta).toFixed(1))));
    this.commandRequested.emit({
      device: this.device(),
      command: { current_heating_setpoint: next },
    });
  }

  setSystemMode(mode: 'heat' | 'auto' | 'off', event: MouseEvent): void {
    event.stopPropagation();
    this.commandRequested.emit({
      device: this.device(),
      command: { system_mode: mode },
    });
  }

  toggleChildLock(event: MouseEvent): void {
    event.stopPropagation();
    const nextLock = this.device().child_lock === 'LOCK' ? 'UNLOCK' : 'LOCK';
    this.commandRequested.emit({
      device: this.device(),
      command: { child_lock: nextLock },
    });
  }

  /** Funkcje z mapy DP; urządzenie bez mapy (np. stary wpis) pokazuje wszystkie przyciski jak dotąd. */
  hasFanFeature(feature: string): boolean {
    const caps = this.device().fan_caps;
    if (!caps) return ['fan_oscillation', 'fan_ionizer', 'fan_humidifier', 'fan_uv'].includes(feature);
    return caps.features.includes(feature);
  }

  fanFeatureCount(): number {
    return Math.max(1, ['fan_oscillation', 'fan_ionizer', 'fan_humidifier', 'fan_uv'].filter((f) => this.hasFanFeature(f)).length);
  }

  fanSpeedMax(): number {
    return this.device().fan_caps?.speed_max ?? 12;
  }

  fanModes(): string[] {
    return this.device().fan_caps?.modes ?? [];
  }

  private static readonly FAN_MODE_LABELS: Record<string, [string, string]> = {
    close: ['Normalny', 'toys'],
    normal: ['Normalny', 'toys'],
    fresh: ['Naturalny', 'eco'],
    nature: ['Naturalny', 'eco'],
    natural: ['Naturalny', 'eco'],
    sleep: ['Sen', 'bedtime'],
    heavy: ['Mocny', 'air'],
    strong: ['Mocny', 'air'],
    auto: ['Auto', 'hdr_auto'],
  };

  fanModeLabel(mode: string): string {
    return DeviceCard.FAN_MODE_LABELS[mode]?.[0] ?? mode;
  }

  fanModeIcon(mode: string): string {
    return DeviceCard.FAN_MODE_LABELS[mode]?.[1] ?? 'tune';
  }

  setFanMode(mode: string, event: MouseEvent): void {
    event.stopPropagation();
    this.commandRequested.emit({ device: this.device(), command: { fan_mode: mode } });
  }

  adjustFanTargetTemp(delta: number, event: MouseEvent): void {
    event.stopPropagation();
    const current = Number(this.device().fan_target_temp ?? 22);
    const next = Math.min(35, Math.max(5, current + delta));
    this.commandRequested.emit({ device: this.device(), command: { fan_target_temp: next } });
  }

  adjustFanSpeed(delta: number, event: MouseEvent): void {
    event.stopPropagation();
    const current = Number(this.device().fan_speed ?? 1);
    const next = Math.min(this.fanSpeedMax(), Math.max(1, current + delta));
    this.commandRequested.emit({
      device: this.device(),
      command: { fan_speed: next, state: 'ON' },
    });
  }

  toggleFanFeature(feature: 'fan_oscillation' | 'fan_ionizer' | 'fan_humidifier' | 'fan_uv' | 'fan_heat' | 'fan_beep', event: MouseEvent): void {
    event.stopPropagation();
    const currentVal = Boolean(this.device()[feature]);
    this.commandRequested.emit({
      device: this.device(),
      command: { [feature]: !currentVal },
    });
  }
}
