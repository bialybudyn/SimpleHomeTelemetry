import { Rooms } from '../../services/rooms';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  PLATFORM_ID,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { Icon } from '../../utils/icon';
import { BUTTON_CLICK_CODES, BUTTON_CLICK_NAMES, Device, HistoryResponse, HistoryStats, TelemetryPoint } from '../../models/telemetry.models';
import { Telemetry } from '../../services/telemetry';
import { Chart, registerables } from 'chart.js';
import { formatEuropeanDateTime, formatChartTimeLabel } from '../../utils/date-format';
import { Hint } from '../../utils/hint';
import { pointDewPoint } from '../../utils/dew-point';
import { VacuumPanel } from '../vacuum-panel/vacuum-panel';
import { VACUUM_ACTIVITY_LABELS, vacuumActivity } from '../../models/vacuum.models';

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-analytics-modal',
  imports: [Hint, Icon, VacuumPanel],
  template: `
    @if (device()) {
      <div class="fixed inset-0 z-50 flex items-center justify-center p-4 animate-in fade-in duration-150">
        <!-- Tło modala jako dostępny przycisk zamykający -->
        <button
          type="button"
          class="fixed inset-0 w-full h-full bg-slate-950/80 backdrop-blur-sm border-none cursor-default"
          aria-label="Zamknij modal"
          (click)="closed.emit()"
        ></button>
        <div class="relative z-10 bg-slate-900 border border-slate-800 rounded-2xl max-w-4xl w-full max-h-[92vh] flex flex-col shadow-2xl overflow-hidden">
          <!-- Nagłówek modala -->
          <div class="p-5 border-b border-slate-800 flex items-center justify-between gap-4">
            <div class="flex items-center gap-3 min-w-0">
              <div class="w-10 h-10 rounded-xl bg-cyan-950/80 border border-cyan-800/80 flex items-center justify-center text-cyan-400 shrink-0">
                <mat-icon class="text-xl">insights</mat-icon>
              </div>
              <div class="min-w-0">
                <div class="flex items-center gap-2">
                  @if (!isEditingName()) {
                    <h3 class="text-base font-bold text-white truncate">{{ device()?.friendly_name }}</h3>
                    <button
                      (click)="startEditingName()"
                      class="text-slate-400 hover:text-cyan-400 p-1 rounded transition-colors"
                      title="Zmień nazwę czujnika"
                    >
                      <mat-icon class="text-xs !w-4 !h-4 leading-none">edit</mat-icon>
                    </button>
                  } @else {
                    <div class="flex items-center gap-1.5">
                      <input
                        #nameInput
                        type="text"
                        [value]="device()?.friendly_name"
                        class="px-2 py-0.5 text-xs bg-slate-950 border border-cyan-500 rounded text-white font-medium focus:outline-none"
                        (keydown.enter)="saveNewName(nameInput.value)"
                        (keydown.escape)="cancelEditingName()"
                      />
                      <button
                        (click)="saveNewName(nameInput.value)"
                        class="p-1 text-emerald-400 hover:text-emerald-300"
                        title="Zapisz"
                      >
                        <mat-icon class="text-xs !w-4 !h-4">check</mat-icon>
                      </button>
                      <button
                        (click)="cancelEditingName()"
                        class="p-1 text-slate-400 hover:text-white"
                        title="Anuluj"
                      >
                        <mat-icon class="text-xs !w-4 !h-4">close</mat-icon>
                      </button>
                    </div>
                  }
                </div>
                <div class="flex items-center gap-2 text-xs font-mono text-slate-400 mt-0.5">
                  <span>{{ device()?.ieee_address }}</span>
                  <span class="text-slate-600">·</span>
                  <span class="text-slate-500">{{ device()?.model }}</span>
                </div>
                <!-- Pomieszczenie (lista z Ustawień → Pomieszczenia) -->
                <label class="mt-2 inline-flex items-center gap-1.5 text-xs text-slate-400">
                  <mat-icon class="!text-sm !w-4 !h-4 text-sky-400">meeting_room</mat-icon>
                  <span>Pomieszczenie:</span>
                  <select
                    class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-slate-100 text-xs outline-none focus:border-cyan-500 cursor-pointer"
                    [value]="currentRoom() ?? ''"
                    [disabled]="roomSaving()"
                    (change)="setRoom($any($event.target).value)"
                    aria-label="Pomieszczenie urządzenia"
                  >
                    <option value="" [selected]="!currentRoom()">— bez pomieszczenia —</option>
                    @for (r of roomOptions(); track r) {
                      <option [value]="r" [selected]="r === currentRoom()">{{ r }}</option>
                    }
                  </select>
                  @if (!rooms.list().length) {
                    <span class="text-slate-500">(dodaj pomieszczenia w Ustawieniach)</span>
                  }
                  @if (roomError()) {
                    <span class="text-rose-400">{{ roomError() }}</span>
                  }
                </label>
                <!-- Światło czy nie: polecenia głosowe „zgaś światło w salonie” -->
                @if (canBeLight()) {
                  <label class="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-slate-400">
                    <mat-icon class="!text-sm !w-4 !h-4 text-amber-400">lightbulb</mat-icon>
                    <span>To światło:</span>
                    <select
                      class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-slate-100 text-xs outline-none focus:border-cyan-500 cursor-pointer"
                      [disabled]="roomSaving()"
                      (change)="setLight($any($event.target).value)"
                      aria-label="Czy urządzenie steruje światłem"
                    >
                      <option value="auto" [selected]="currentLight() === null">automatycznie</option>
                      <option value="yes" [selected]="currentLight() === true">tak — gaśnie z „zgaś światło”</option>
                      <option value="no" [selected]="currentLight() === false">nie (np. gniazdko) — tylko po nazwie</option>
                    </select>
                  </label>
                }
              </div>
            </div>

            <button
              (click)="closed.emit()"
              class="p-2 text-slate-400 hover:text-white hover:bg-slate-800 rounded-lg transition-colors"
              title="Zamknij"
            >
              <mat-icon class="text-xl">close</mat-icon>
            </button>
          </div>

          <!-- Treść modala -->
          <div class="p-5 space-y-6 overflow-y-auto">
            @if (category() === 'vacuum') {
              <app-vacuum-panel [device]="device()!" />
            }
            <!-- Wybór zakresu czasowego -->
            <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <span class="text-xs font-medium text-slate-400">Zakres analizy telemetrycznej:</span>
              <div class="inline-flex rounded-lg bg-slate-950 border border-slate-800 p-1 gap-1 text-xs font-mono">
                @for (range of ranges; track range.key) {
                  <button
                    (click)="setRange(range.key)"
                    class="px-2.5 py-1 rounded-md transition-colors whitespace-nowrap"
                    [class.bg-cyan-600]="activeRange() === range.key"
                    [class.text-white]="activeRange() === range.key"
                    [class.font-semibold]="activeRange() === range.key"
                    [class.shadow-sm]="activeRange() === range.key"
                    [class.text-slate-400]="activeRange() !== range.key"
                    [class.hover:text-white]="activeRange() !== range.key"
                  >
                    {{ range.label }}
                  </button>
                }
              </div>
            </div>

            <!-- Specjalny panel sterowania dla głowic TRVZB oraz Smart Plugów w modalu -->
            @if (device()?.current_heating_setpoint !== undefined || device()?.category === 'climate') {
              <div class="p-4 rounded-xl bg-gradient-to-r from-rose-950/40 via-slate-950 to-slate-950 border border-rose-800/60 flex flex-wrap items-center justify-between gap-4">
                <div class="flex items-center gap-3">
                  <div class="w-10 h-10 rounded-xl bg-rose-950 border border-rose-800 flex items-center justify-center text-rose-400">
                    <mat-icon>thermostat</mat-icon>
                  </div>
                  <div>
                    <div class="text-xs text-rose-300 font-bold">Sonoff TRVZB / TRVZB Gen 2 — Nastawa Termostatu</div>
                    <div class="text-xs text-slate-400 font-mono">
                      Aktualna nastawa: <strong class="text-white">{{ device()?.current_heating_setpoint ?? '—' }}°C</strong> • Stan zaworu: <span class="text-orange-400 font-semibold">{{ device()?.running_state === 'heat' ? 'Grzeje' : 'Czuwanie' }}</span> • Tryb: <span class="uppercase text-cyan-300">{{ device()?.system_mode ?? '—' }}</span>
                    </div>
                  </div>
                </div>

                <div class="flex items-center gap-2">
                  <span class="text-xs font-mono text-slate-400">Blokada: {{ device()?.child_lock === 'LOCK' ? 'Włączona (Lock)' : 'Wyłączona' }}</span>
                </div>
              </div>
            } @else if (device()?.power !== undefined || device()?.category === 'plug') {
              <div class="p-4 rounded-xl bg-gradient-to-r from-emerald-950/40 via-slate-950 to-slate-950 border border-emerald-800/60 flex flex-wrap items-center justify-between gap-4">
                <div class="flex items-center gap-3">
                  <div class="w-10 h-10 rounded-xl bg-emerald-950 border border-emerald-800 flex items-center justify-center text-emerald-400">
                    <mat-icon>power</mat-icon>
                  </div>
                  <div>
                    <div class="text-xs text-emerald-300 font-bold">Monitor Energii Elektrycznej 230V</div>
                    <div class="text-xs text-slate-400 font-mono">
                      Moc chwilowa: <strong class="text-white">{{ device()?.power ?? '—' }} W</strong> • Napięcie: <strong class="text-cyan-300">{{ device()?.voltage ?? '—' }} V</strong> • Łączne zużycie: <strong class="text-emerald-300">{{ device()?.energy ?? '—' }} kWh</strong>
                    </div>
                  </div>
                </div>
                <div class="text-xs font-mono font-bold" [class.text-emerald-400]="device()?.state === 'ON'" [class.text-slate-400]="device()?.state !== 'ON'">
                  Stan: {{ device()?.state || 'OFF' }}
                </div>
              </div>
            }

            @if (category() === 'button') {
              <!-- PRZYCISK / PILOT: kliknięcia zamiast pomiarów -->
              <div class="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800/80">
                  <div class="text-slate-400 mb-1 flex items-center justify-between">
                    <span>Kliknięcia</span>
                    <mat-icon class="text-pink-400 !w-3.5 !h-3.5 text-xs">radio_button_checked</mat-icon>
                  </div>
                  <div class="text-xl font-bold font-mono text-pink-300 tabular-nums">{{ clicks().length }}</div>
                  <div class="text-[11px] text-slate-500 mt-1">Zakres: {{ activeRange() }}</div>
                </div>
                <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800/80 sm:col-span-2">
                  <div class="text-slate-400 mb-1">Rodzaje kliknięć</div>
                  <div class="flex flex-wrap gap-1.5 mt-1">
                    @for (k of clickKinds(); track k.code) {
                      <span class="px-2 py-0.5 rounded-md bg-pink-950/60 border border-pink-900 text-pink-200 font-mono">{{ k.name }}: {{ k.count }}</span>
                    } @empty { <span class="text-slate-500">brak kliknięć w tym zakresie</span> }
                  </div>
                </div>
                <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800/80">
                  <div class="text-slate-400 mb-1 flex items-center justify-between">
                    <span>Bateria</span>
                    <mat-icon class="text-emerald-400 !w-3.5 !h-3.5 text-xs">battery_full</mat-icon>
                  </div>
                  <div class="text-xl font-bold font-mono text-emerald-400">{{ device()?.battery ?? '—' }}{{ device()?.battery != null ? ' %' : '' }}</div>
                  <div class="text-[11px] text-slate-500 mt-1">Ostatni odczyt</div>
                </div>
              </div>
              <div class="rounded-xl bg-slate-950/80 border border-slate-800/80 p-3">
                <div class="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-2">Ostatnie kliknięcia</div>
                @if (clicks().length) {
                  <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-72 overflow-y-auto pr-1">
                    @for (c of clicks(); track c.timestamp + c.code) {
                      <div class="flex items-center justify-between gap-2 px-3 py-1.5 rounded-lg bg-slate-900/70 border border-slate-800 text-xs">
                        <span class="font-bold text-pink-300">{{ clickName(c.code) }}</span>
                        <span class="font-mono text-slate-400">{{ formatPointTime(c.timestamp) }}</span>
                      </div>
                    }
                  </div>
                } @else {
                  <div appHint class="text-xs text-slate-500">
                    @if (longRange()) { Lista kliknięć jest dostępna dla zakresów do 7 dni. }
                    @else { W wybranym zakresie nie zapisano kliknięć. }
                    @if (device()?.last_action_at) { Ostatnie: {{ clickName(codeOf(device()!.last_action!)) }}, {{ formatPointTime(device()!.last_action_at!) }}. }
                    Panel zapisuje kliknięcia od tej wersji.
                  </div>
                }
              </div>
            } @else if (isEventSensor()) {
              <!-- 1. KARTY STATYSTYK DLA CZUJNIKÓW ZDARZENIOWYCH (Ruch, Drzwi, Zalanie) -->
              <div class="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                @if (category() === 'occupancy') {
                  <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800/80">
                    <div class="text-slate-400 mb-1 flex items-center justify-between">
                      <span>Detekcje ruchu</span>
                      <mat-icon class="text-cyan-400 !w-3.5 !h-3.5 text-xs">directions_walk</mat-icon>
                    </div>
                    <div class="text-xl font-bold font-mono text-cyan-400 tabular-nums">
                      {{ motionEventsCount() }} zdarzeń
                    </div>
                    <div class="text-[11px] text-slate-500 mt-1">Zakres: {{ activeRange() }}</div>
                  </div>

                  <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800/80">
                    <div class="text-slate-400 mb-1 flex items-center justify-between">
                      <span>Aktualny stan</span>
                      <mat-icon class="!w-3.5 !h-3.5 text-xs" [class.text-cyan-400]="device()?.occupancy" [class.text-slate-500]="!device()?.occupancy">
                        {{ device()?.occupancy ? 'radar' : 'person_off' }}
                      </mat-icon>
                    </div>
                    <div class="text-lg font-bold font-mono" [class.text-cyan-400]="device()?.occupancy" [class.text-slate-400]="!device()?.occupancy">
                      {{ device()?.occupancy === undefined || device()?.occupancy === null ? 'BRAK DANYCH' : device()?.occupancy ? 'WYKRYTO RUCH' : 'BRAK RUCHU' }}
                    </div>
                    <div class="text-[11px] text-slate-500 mt-1">Ostatni odczyt</div>
                  </div>
                } @else if (category() === 'contact') {
                  <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800/80">
                    <div class="text-slate-400 mb-1 flex items-center justify-between">
                      <span>Liczba otwarć</span>
                      <mat-icon class="text-amber-400 !w-3.5 !h-3.5 text-xs">meeting_room</mat-icon>
                    </div>
                    <div class="text-xl font-bold font-mono text-amber-400 tabular-nums">
                      {{ openEventsCount() }} razy
                    </div>
                    <div class="text-[11px] text-slate-500 mt-1">Zakres: {{ activeRange() }}</div>
                  </div>

                  <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800/80">
                    <div class="text-slate-400 mb-1 flex items-center justify-between">
                      <span>Aktualny stan</span>
                      <mat-icon class="!w-3.5 !h-3.5 text-xs" [class.text-emerald-400]="device()?.contact" [class.text-rose-400]="!device()?.contact">
                        {{ device()?.contact ? 'door_front' : 'meeting_room' }}
                      </mat-icon>
                    </div>
                    <div class="text-lg font-bold font-mono" [class.text-emerald-400]="device()?.contact" [class.text-rose-400]="!device()?.contact">
                      {{ device()?.contact === undefined || device()?.contact === null ? 'BRAK DANYCH' : device()?.contact ? 'ZAMKNIĘTE' : 'OTWARTE!' }}
                    </div>
                    <div class="text-[11px] text-slate-500 mt-1">Ostatni odczyt</div>
                  </div>
                } @else {
                  <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800/80">
                    <div class="text-slate-400 mb-1 flex items-center justify-between">
                      <span>Alerty zalania</span>
                      <mat-icon class="text-rose-400 !w-3.5 !h-3.5 text-xs">water_damage</mat-icon>
                    </div>
                    <div class="text-xl font-bold font-mono text-rose-400 tabular-nums">
                      {{ leakEventsCount() }} zdarzeń
                    </div>
                    <div class="text-[11px] text-slate-500 mt-1">Zakres: {{ activeRange() }}</div>
                  </div>

                  <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800/80">
                    <div class="text-slate-400 mb-1 flex items-center justify-between">
                      <span>Stan sondy</span>
                      <mat-icon class="!w-3.5 !h-3.5 text-xs" [class.text-rose-400]="device()?.water_leak" [class.text-emerald-400]="!device()?.water_leak">
                        {{ device()?.water_leak ? 'water_damage' : 'water_drop' }}
                      </mat-icon>
                    </div>
                    <div class="text-lg font-bold font-mono" [class.text-rose-400]="device()?.water_leak" [class.text-emerald-400]="!device()?.water_leak">
                      {{ device()?.water_leak === undefined || device()?.water_leak === null ? 'BRAK DANYCH' : device()?.water_leak ? 'ALARM ZALANIA!' : 'SUCHO' }}
                    </div>
                    <div class="text-[11px] text-slate-500 mt-1">Ostatni odczyt</div>
                  </div>
                }

                <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800/80">
                  <div class="text-slate-400 mb-1 flex items-center justify-between">
                    <span>Ostatnie zdarzenie</span>
                    <mat-icon class="text-slate-400 !w-3.5 !h-3.5 text-xs">schedule</mat-icon>
                  </div>
                  <div class="text-sm font-bold font-mono text-white truncate">
                    {{ lastEventTimeFormatted() }}
                  </div>
                  <div class="text-[11px] text-slate-500 mt-1">Czas rejestracji</div>
                </div>

                <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800/80">
                  <div class="text-slate-400 mb-1 flex items-center justify-between">
                    <span>Bateria</span>
                    <mat-icon class="text-emerald-400 !w-3.5 !h-3.5 text-xs">battery_charging_full</mat-icon>
                  </div>
                  <div class="text-xl font-bold font-mono text-emerald-400 tabular-nums">
                    {{ device()?.battery !== undefined && device()?.battery !== null ? device()?.battery + ' %' : 'brak danych' }}
                  </div>
                  <div class="text-[11px] text-slate-500 mt-1">{{ device()?.linkquality ?? '—' }} LQI</div>
                </div>
              </div>

              <!-- 2. DZIENNIK ZDARZEŃ W CZASIE RZECZYWISTYM DLA CZUJNIKÓW BINARNYCH -->
              <div class="bg-slate-950 border border-slate-800 rounded-xl p-4 relative min-h-[350px]">
                <div class="flex items-center justify-between border-b border-slate-800/80 pb-3 mb-3">
                  <div class="flex items-center gap-2">
                    <mat-icon class="text-cyan-400 text-sm !w-4 !h-4">list_alt</mat-icon>
                    <span class="text-xs font-bold text-white uppercase tracking-wider">
                      Dziennik Zdarzeń (Rejestr detekcji w czasie rzeczywistym)
                    </span>
                  </div>
                  <span class="text-[11px] font-mono text-slate-400">
                    Łącznie wpisów: <strong class="text-white">{{ historyPoints().length }}</strong>
                  </span>
                </div>

                @if (isLoading()) {
                  <div class="flex items-center justify-center py-16 text-cyan-400">
                    <div class="flex items-center gap-2 text-xs font-mono">
                      <mat-icon class="animate-spin text-base">refresh</mat-icon>
                      Ładowanie dziennika zdarzeń z bazy...
                    </div>
                  </div>
                } @else if (historyPoints().length > 0) {
                  <div class="overflow-x-auto max-h-[320px] overflow-y-auto">
                    <table class="w-full text-left text-xs font-mono">
                      <thead class="text-[11px] text-slate-400 border-b border-slate-800/60 sticky top-0 bg-slate-950">
                        <tr>
                          <th class="py-2 px-3">Godzina i Data</th>
                          <th class="py-2 px-3">Zdarzenie / Stan</th>
                          <th class="py-2 px-3">Bateria</th>
                          <th class="py-2 px-3">Zasięg LQI</th>
                        </tr>
                      </thead>
                      <tbody class="divide-y divide-slate-900">
                        @for (point of reversedHistory(); track point.id) {
                          <tr class="hover:bg-slate-900/50 transition-colors">
                            <td class="py-2 px-3 text-slate-300 font-bold whitespace-nowrap">
                              {{ formatPointTime(point.timestamp) }}
                            </td>
                            <td class="py-2 px-3">
                              @if (category() === 'occupancy') {
                                @if (point.occupancy) {
                                  <span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-cyan-950/80 text-cyan-300 border border-cyan-800 text-[11px] font-bold">
                                    <mat-icon class="text-xs !w-3.5 !h-3.5">directions_walk</mat-icon>
                                    Wykryto ruch
                                  </span>
                                } @else {
                                  <span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-slate-900 text-slate-400 border border-slate-800 text-[11px]">
                                    <mat-icon class="text-xs !w-3.5 !h-3.5">person_off</mat-icon>
                                    Brak obecności
                                  </span>
                                }
                              } @else if (category() === 'contact') {
                                @if (point.contact === false) {
                                  <span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-rose-950/80 text-rose-300 border border-rose-800 text-[11px] font-bold">
                                    <mat-icon class="text-xs !w-3.5 !h-3.5">meeting_room</mat-icon>
                                    Otwarto drzwi / okno
                                  </span>
                                } @else {
                                  <span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-emerald-950/80 text-emerald-300 border border-emerald-800 text-[11px]">
                                    <mat-icon class="text-xs !w-3.5 !h-3.5">door_front</mat-icon>
                                    Zamknięto
                                  </span>
                                }
                              } @else if (category() === 'water_leak') {
                                @if (point.water_leak) {
                                  <span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-rose-950/80 text-rose-300 border border-rose-800 text-[11px] font-bold animate-pulse">
                                    <mat-icon class="text-xs !w-3.5 !h-3.5">water_damage</mat-icon>
                                    WYKRYTO ZALANIE!
                                  </span>
                                } @else {
                                  <span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-emerald-950/80 text-emerald-300 border border-emerald-800 text-[11px]">
                                    <mat-icon class="text-xs !w-3.5 !h-3.5">water_drop</mat-icon>
                                    Sucho / norma
                                  </span>
                                }
                              }
                            </td>
                            <td class="py-2 px-3 text-slate-400">
                              {{ point.battery !== undefined && point.battery !== null ? point.battery + '%' : '—' }}
                            </td>
                            <td class="py-2 px-3 text-slate-400">
                              {{ point.linkquality !== undefined && point.linkquality !== null ? point.linkquality + ' LQI' : '—' }}
                            </td>
                          </tr>
                        }
                      </tbody>
                    </table>
                  </div>
                } @else {
                  <div class="flex flex-col items-center justify-center h-[280px] text-center p-6 border border-dashed border-slate-800/80 rounded-xl">
                    <mat-icon class="text-4xl text-slate-600 mb-2">event_busy</mat-icon>
                    <p class="text-sm font-semibold text-slate-300">Brak zarejestrowanych zdarzeń</p>
                    <p appHint class="text-xs text-slate-500 max-w-sm mt-1">
                      W wybranym przedziale czasu ({{ activeRange() }}) czujnik nie zarejestrował zmian stanu. Aplikacja nie generuje sztucznych zdarzeń.
                    </p>
                  </div>
                }
              </div>
            } @else if (isSwitch()) {
              <!-- Przełączniki, przekaźniki i gniazdka: stan wł./wył. zamiast temperatury -->
              <div class="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800/80">
                  <div class="text-slate-400 mb-1 flex items-center justify-between">
                    <span>Aktualny stan</span>
                    <mat-icon class="!w-3.5 !h-3.5 text-xs" [class.text-emerald-400]="device()?.state === 'ON'" [class.text-slate-500]="device()?.state !== 'ON'">power_settings_new</mat-icon>
                  </div>
                  <div class="text-xl font-bold font-mono tabular-nums" [class.text-emerald-400]="device()?.state === 'ON'" [class.text-slate-300]="device()?.state !== 'ON'">
                    {{ vacuumLabel() ?? (device()?.state === 'ON' ? 'WŁĄCZONY' : device()?.state === 'OFF' ? 'WYŁĄCZONY' : 'brak danych') }}
                  </div>
                  <div class="text-[11px] text-slate-500 mt-1">
                    Ostatnia zmiana: <span class="text-slate-300 font-mono">{{ stats()?.last_state_change ? formatPointTime(stats()!.last_state_change!) : 'brak w zakresie' }}</span>
                  </div>
                </div>

                <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800/80">
                  <div class="text-slate-400 mb-1 flex items-center justify-between">
                    <span>Załączenia</span>
                    <mat-icon class="text-amber-400 !w-3.5 !h-3.5 text-xs">toggle_on</mat-icon>
                  </div>
                  <div class="text-xl font-bold font-mono text-amber-300 tabular-nums">
                    {{ stats()?.switch_on_count ?? 'brak danych' }}
                  </div>
                  <div class="text-[11px] text-slate-500 mt-1">Ile razy włączono w zakresie</div>
                </div>

                <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800/80">
                  <div class="text-slate-400 mb-1 flex items-center justify-between">
                    <span>Czas włączenia</span>
                    <mat-icon class="text-cyan-400 !w-3.5 !h-3.5 text-xs">schedule</mat-icon>
                  </div>
                  <div class="text-xl font-bold font-mono text-cyan-400 tabular-nums">
                    {{ stats()?.on_time_ms !== undefined ? formatDuration(stats()!.on_time_ms!) : 'brak danych' }}
                  </div>
                  <div class="text-[11px] text-slate-500 mt-1">
                    @if (stats()?.on_ratio !== undefined) {
                      {{ (stats()!.on_ratio! * 100).toFixed(1) }}% czasu
                      @if (switchDataShorter()) { · od {{ formatPointTime(stats()!.switch_since!) }} }
                    } @else {
                      Brak zapisanych zmian stanu
                    }
                  </div>
                </div>

                <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800/80">
                  @if (hasPower()) {
                    <div class="text-slate-400 mb-1 flex items-center justify-between">
                      <span>Średnia moc</span>
                      <mat-icon class="text-orange-400 !w-3.5 !h-3.5 text-xs">bolt</mat-icon>
                    </div>
                    <div class="text-xl font-bold font-mono text-orange-300 tabular-nums">
                      {{ stats()?.avg_power !== undefined ? stats()?.avg_power + ' W' : 'brak danych' }}
                    </div>
                    <div class="text-[11px] text-slate-500 font-mono mt-1">Max: <span class="text-slate-300">{{ stats()?.max_power !== undefined ? stats()?.max_power + ' W' : '—' }}</span></div>
                  } @else if (category() === 'vacuum') {
                    <div class="text-slate-400 mb-1 flex items-center justify-between">
                      <span>Bateria</span>
                      <mat-icon class="text-slate-400 !w-3.5 !h-3.5 text-xs">battery_full</mat-icon>
                    </div>
                    <div class="text-xl font-bold font-mono text-slate-200 tabular-nums">{{ device()?.battery ?? '—' }}%</div>
                    <div class="text-[11px] text-slate-500 mt-1">Ostatni odczyt</div>
                  } @else if (device()?.protocol === 'wifi') {
                    <div class="text-slate-400 mb-1 flex items-center justify-between">
                      <span>Połączenie</span>
                      <mat-icon class="text-slate-400 !w-3.5 !h-3.5 text-xs">wifi</mat-icon>
                    </div>
                    <div class="text-xl font-bold font-mono text-slate-200">Wi-Fi</div>
                    <div class="text-[11px] text-slate-500 font-mono mt-1">{{ device()?.ip_address || 'brak adresu IP' }}</div>
                  } @else {
                    <div class="text-slate-400 mb-1 flex items-center justify-between">
                      <span>Sygnał (LQI)</span>
                      <mat-icon class="text-slate-400 !w-3.5 !h-3.5 text-xs">signal_cellular_alt</mat-icon>
                    </div>
                    <div class="text-xl font-bold font-mono text-slate-200 tabular-nums">
                      {{ device()?.linkquality ?? 'brak danych' }}
                    </div>
                    <div class="text-[11px] text-slate-500 mt-1">Ostatni odczyt</div>
                  }
                </div>
              </div>

              <div class="bg-slate-950 border border-slate-800 rounded-xl p-4 relative min-h-[300px]">
                @if (isLoading()) {
                  <div class="absolute inset-0 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center text-cyan-400 z-10">
                    <div class="flex items-center gap-2 text-xs font-mono">
                      <mat-icon class="animate-spin text-base">refresh</mat-icon>
                      Pobieranie historii z bazy SQLite...
                    </div>
                  </div>
                }
                @if (statePoints().length > 0) {
                  <div class="w-full h-[280px]">
                    <canvas #chartCanvas></canvas>
                  </div>
                } @else if (!isLoading()) {
                  <div class="flex flex-col items-center justify-center h-[260px] text-center p-6 border border-dashed border-slate-800/80 rounded-xl">
                    <mat-icon class="text-4xl text-slate-600 mb-2">toggle_off</mat-icon>
                    <p class="text-sm font-semibold text-slate-300">brak zmian stanu</p>
                    <p class="text-xs text-slate-500 max-w-sm mt-1">W wybranym zakresie ({{ activeRange() }}) nie zapisano stanu włączenia tego urządzenia.</p>
                  </div>
                }
              </div>

              @if (stateChanges().length > 0) {
                <div class="space-y-1.5">
                  <div class="text-[11px] font-bold uppercase tracking-wider text-slate-400">Ostatnie przełączenia</div>
                  <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-56 overflow-y-auto pr-1">
                    @for (c of stateChanges(); track c.timestamp) {
                      <div class="flex items-center justify-between gap-2 px-3 py-1.5 rounded-lg bg-slate-950/70 border border-slate-800/80 text-xs">
                        <span class="flex items-center gap-1.5 font-bold" [class.text-emerald-400]="c.on" [class.text-slate-400]="!c.on">
                          <mat-icon class="!text-[16px] !w-4 !h-4">{{ c.on ? 'toggle_on' : 'toggle_off' }}</mat-icon>
                          {{ c.on ? 'Włączono' : 'Wyłączono' }}
                        </span>
                        <span class="font-mono text-slate-400">{{ formatPointTime(c.timestamp) }}</span>
                      </div>
                    }
                  </div>
                </div>
              }
            } @else {
              <!-- Standardowe karty statystyk dla czujników temperatury i klimatyzacji -->
              <div class="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800/80">
                  <div class="text-slate-400 mb-1 flex items-center justify-between">
                    <span>Średnia temp.</span>
                    <mat-icon class="text-cyan-400 !w-3.5 !h-3.5 text-xs">thermostat</mat-icon>
                  </div>
                  <div class="text-xl font-bold font-mono text-cyan-400 tabular-nums">
                    {{ stats()?.avg_temp !== undefined ? stats()?.avg_temp + ' °C' : 'brak danych' }}
                  </div>
                  <div class="text-[11px] text-slate-500 font-mono mt-1">
                    Min: <span class="text-slate-300">{{ stats()?.min_temp !== undefined ? stats()?.min_temp + '°' : 'brak danych' }}</span> / Max: <span class="text-slate-300">{{ stats()?.max_temp !== undefined ? stats()?.max_temp + '°' : 'brak danych' }}</span>
                  </div>
                </div>

                <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800/80">
                  <div class="text-slate-400 mb-1 flex items-center justify-between">
                    <span>Średnia wilgotność</span>
                    <mat-icon class="text-blue-400 !w-3.5 !h-3.5 text-xs">water_drop</mat-icon>
                  </div>
                  <div class="text-xl font-bold font-mono text-blue-400 tabular-nums">
                    {{ stats()?.avg_hum !== undefined ? stats()?.avg_hum + ' %' : 'brak danych' }}
                  </div>
                  <div class="text-[11px] text-slate-500 font-mono mt-1">
                    Min: <span class="text-slate-300">{{ stats()?.min_hum !== undefined ? stats()?.min_hum + '%' : 'brak danych' }}</span> / Max: <span class="text-slate-300">{{ stats()?.max_hum !== undefined ? stats()?.max_hum + '%' : 'brak danych' }}</span>
                  </div>
                </div>

                <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800/80">
                  <div class="text-slate-400 mb-1 flex items-center justify-between">
                    <span>Bateria</span>
                    <mat-icon class="text-emerald-400 !w-3.5 !h-3.5 text-xs">battery_charging_full</mat-icon>
                  </div>
                  <div class="text-xl font-bold font-mono text-emerald-400 tabular-nums">
                    {{ device()?.battery !== undefined && device()?.battery !== null ? device()?.battery + ' %' : 'brak danych' }}
                  </div>
                  <div class="text-[11px] text-slate-500 mt-1">Ostatni odczyt</div>
                </div>

                <div class="p-3.5 rounded-xl bg-slate-950/80 border border-slate-800/80">
                  <div class="text-slate-400 mb-1 flex items-center justify-between">
                    <span>Liczba pomiarów</span>
                    <mat-icon class="text-slate-400 !w-3.5 !h-3.5 text-xs">storage</mat-icon>
                  </div>
                  <div class="text-xl font-bold font-mono text-slate-200 tabular-nums">
                    {{ (stats()?.count ?? historyPoints().length) > 0 ? (stats()?.count ?? historyPoints().length) : 'brak danych' }}
                  </div>
                  <div class="text-[11px] text-slate-500 mt-1">Zarejestrowane rekordy</div>
                </div>
              </div>

              <!-- Obszar wykresu Chart.js -->
              <div class="bg-slate-950 border border-slate-800 rounded-xl p-4 relative min-h-[350px]">
                @if (isLoading()) {
                  <div class="absolute inset-0 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center text-cyan-400 z-10">
                    <div class="flex items-center gap-2 text-xs font-mono">
                      <mat-icon class="animate-spin text-base">refresh</mat-icon>
                      Pobieranie historii z bazy SQLite...
                    </div>
                  </div>
                }
                @if (historyPoints().length > 0) {
                  <div class="w-full h-[320px]">
                    <canvas #chartCanvas></canvas>
                  </div>
                } @else if (!isLoading()) {
                  <div class="flex flex-col items-center justify-center h-[320px] text-center p-6 border border-dashed border-slate-800/80 rounded-xl">
                    <mat-icon class="text-4xl text-slate-600 mb-2">signal_wifi_bad</mat-icon>
                    <p class="text-sm font-semibold text-slate-300">brak danych</p>
                    <p appHint class="text-xs text-slate-500 max-w-sm mt-1">
                      Brak odnotowanych próbek w bazie SQLite dla wybranego zakresu czasu ({{ activeRange() }}). Dane nie są sztucznie syntetyzowane.
                    </p>
                  </div>
                }
              </div>
            }
          </div>

          <!-- Stopka modala -->
          <div class="p-4 border-t border-slate-800 bg-slate-900/50 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-400">
            @if (category() === 'button') {
              <div class="flex items-center gap-2">
                <span class="inline-block w-2 h-2 rounded-full bg-pink-400"></span>
                <span>Każde kliknięcie zapisane osobno</span>
              </div>
            } @else if (isEventSensor()) {
              <div class="flex items-center gap-2">
                <span class="inline-block w-2 h-2 rounded-full bg-cyan-400"></span>
                <span>Dziennik zdarzeń w czasie rzeczywistym</span>
                <span class="text-slate-600">·</span>
                <span class="text-slate-400">Brak syntetycznych danych (rejestr 1:1)</span>
              </div>
            } @else if (isSwitch()) {
              <div class="flex items-center gap-2">
                <span class="inline-block w-2 h-2 rounded-full bg-emerald-400"></span>
                <span>Stan: włączony / wyłączony{{ longRange() ? ' (udział włączenia w godzinie)' : '' }}</span>
                @if (hasPower()) {
                  <span class="text-slate-600">·</span>
                  <span class="inline-block w-2 h-2 rounded-full bg-orange-400"></span>
                  <span>Prawa oś: Moc (W)</span>
                }
              </div>
            } @else {
              <div class="flex items-center gap-2">
                <span class="inline-block w-2 h-2 rounded-full bg-cyan-400"></span>
                <span>Lewa oś: Temperatura (°C)</span>
                <span class="text-slate-600">·</span>
                <span class="inline-block w-2 h-2 rounded-full bg-blue-500"></span>
                <span>Prawa oś: Wilgotność (%)</span>
              </div>
            }
            <button
              (click)="closed.emit()"
              class="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-white rounded-lg font-medium transition-colors"
            >
              Zamknij
            </button>
          </div>
        </div>
      </div>
    }
  `,
})
export class AnalyticsModal {
  readonly device = input<Device | null>(null);
  readonly closed = output<void>();

  private telemetry = inject(Telemetry);
  private platformId = inject(PLATFORM_ID);
  readonly rooms = inject(Rooms);
  readonly roomSaving = signal(false);
  readonly roomError = signal<string | null>(null);

  /** Pomieszczenie z bieżącej listy urządzeń (okno dostaje kopię urządzenia z chwili otwarcia). */
  readonly currentRoom = computed<string | null>(() => {
    const d = this.device();
    if (!d) return null;
    const live = this.telemetry.devices().find((x) => x.ieee_address === d.ieee_address);
    return (live ?? d).room ?? null;
  });

  /** Lista z ustawień + bieżące pomieszczenie, gdyby go na niej nie było. */
  readonly roomOptions = computed<string[]>(() => {
    const list = this.rooms.list();
    const cur = this.currentRoom();
    return cur && !list.includes(cur) ? [...list, cur] : list;
  });

  /** Przełączniki i gniazdka mogą sterować światłem — o tym decyduje użytkownik. */
  readonly canBeLight = computed(() => {
    const c = this.device()?.category;
    return c === 'switch' || c === 'plug';
  });

  readonly currentLight = computed<boolean | null>(() => {
    const d = this.device();
    if (!d) return null;
    const live = this.telemetry.devices().find((x) => x.ieee_address === d.ieee_address);
    return (live ?? d).voice_light ?? null;
  });

  async setLight(value: string): Promise<void> {
    const d = this.device();
    if (!d) return;
    const v = value === 'yes' ? true : value === 'no' ? false : null;
    this.roomSaving.set(true);
    this.roomError.set(null);
    const ok = await this.telemetry.sendDeviceCommand(d.ieee_address, { voice_light: v });
    this.roomSaving.set(false);
    if (ok) this.telemetry.devices.update((list) => list.map((x) => (x.ieee_address === d.ieee_address ? { ...x, voice_light: v } : x)));
    else this.roomError.set('Nie udało się zapisać.');
  }

  async setRoom(value: string): Promise<void> {
    const d = this.device();
    if (!d) return;
    this.roomSaving.set(true);
    this.roomError.set(null);
    const ok = await this.rooms.assign(d.ieee_address, value || null);
    this.roomSaving.set(false);
    if (!ok) this.roomError.set('Nie udało się zapisać.');
  }
  private chartCanvas = viewChild<ElementRef<HTMLCanvasElement>>('chartCanvas');

  readonly ranges = [
    { key: '6h', label: '6h' },
    { key: '24h', label: '24h' },
    { key: '7d', label: '7 dni' },
    { key: '30d', label: '30 dni' },
    { key: '90d', label: '90 dni' },
    { key: '360d', label: '360 dni' },
    { key: '720d', label: '720 dni' },
  ];

  readonly activeRange = signal<string>('24h');
  readonly isLoading = signal<boolean>(false);
  readonly stats = signal<HistoryStats | null>(null);
  readonly historyPoints = signal<TelemetryPoint[]>([]);
  readonly isEditingName = signal<boolean>(false);

  readonly category = computed(() => {
    const d = this.device();
    if (!d) return 'sensor';
    if (d.category) return d.category;
    const m = (d.model || '').toLowerCase();
    const f = (d.friendly_name || '').toLowerCase();
    if (m.includes('contact') || m.includes('door') || f.includes('drzwi') || f.includes('okno') || f.includes('otwarcie') || f.includes('kontaktron') || d.contact !== undefined) return 'contact';
    if (m.includes('motion') || m.includes('pir') || m.includes('presence') || m.includes('occupancy') || f.includes('ruch') || f.includes('ruchu') || f.includes('obecno') || d.occupancy !== undefined) return 'occupancy';
    if (m.includes('water') || m.includes('leak') || f.includes('zalani') || f.includes('woda') || d.water_leak !== undefined) return 'water_leak';
    if (f.includes('czujnik c') || f.includes('czujnik temp') || f.includes('temperatura') || f.includes('wilgotn')) return 'sensor';
    if (m.includes('trv') || m.includes('thermostat') || m.includes('termostat') || m.includes('sonoff trvzb') || f.includes('termostat') || f.includes('glowica') || f.includes('głowica') || d.occupied_heating_setpoint !== undefined) return 'climate';
    return 'sensor';
  });

  /** Przycisk: kliknięcia z historii (najnowsze pierwsze). */
  readonly clicks = computed(() =>
    // Powyżej 7 dni historia to średnie godzinowe — kodów kliknięć nie da się z nich odczytać
    (this.longRange() ? [] : this.historyPoints())
      .filter((p) => typeof p.values?.['click'] === 'number')
      .map((p) => ({ timestamp: p.timestamp, code: Math.round(p.values!['click']) }))
      .reverse(),
  );
  readonly clickKinds = computed(() => {
    const m = new Map<number, number>();
    for (const c of this.clicks()) m.set(c.code, (m.get(c.code) ?? 0) + 1);
    return [...m].sort((a, b) => a[0] - b[0]).map(([code, count]) => ({ code, count, name: this.clickName(code) }));
  });
  clickName(code: number): string {
    return BUTTON_CLICK_NAMES[code] ?? 'inne';
  }
  codeOf(action: string): number {
    return BUTTON_CLICK_CODES[action] ?? 9;
  }

  readonly isEventSensor = computed(() => {
    const cat = this.category();
    return cat === 'contact' || cat === 'occupancy' || cat === 'water_leak';
  });

  /** Przełącznik, przekaźnik, gniazdko, wentylator, telewizor, zawór: historia stanu wł./wył., a nie temperatury. */
  readonly isSwitch = computed(() => {
    const d = this.device();
    if (!d || this.isEventSensor()) return false;
    const cat = this.category();
    // Telewizor i elektrozawór też: nie mierzą temperatury, a karty „Średnia temp.” były puste
    if (cat === 'switch' || cat === 'plug' || cat === 'fan' || cat === 'tv' || cat === 'valve' || cat === 'vacuum') return true;
    // Urządzenie bez kategorii, ze stanem i bez czujnika temperatury
    return cat === 'sensor' && d.state != null && d.last_temperature == null;
  });

  readonly vacuumLabel = computed(() => {
    const d = this.device();
    return d && this.category() === 'vacuum' ? VACUUM_ACTIVITY_LABELS[vacuumActivity(d)] : null;
  });

  readonly hasPower = computed(() => {
    const d = this.device();
    return d?.power != null || this.historyPoints().some((p) => p.power != null);
  });

  /** Zakres dłuższy niż 7 dni: serwer zwraca średnie godzinowe (stan = udział włączenia). */
  readonly longRange = computed(() => ['30d', '90d', '360d', '720d'].includes(this.activeRange()));

  /** Punkty ze stanem urządzenia (wykres przełącznika). */
  readonly statePoints = computed(() => this.historyPoints().filter((p) => p.values?.['state'] !== undefined));

  /** Zmiany stanu (bez powtórzeń tej samej wartości), od najnowszej. */
  readonly stateChanges = computed(() => {
    if (this.longRange()) return [];
    const out: { timestamp: string; on: boolean }[] = [];
    let prev: boolean | null = null;
    for (const p of this.statePoints()) {
      const on = (p.values?.['state'] ?? 0) >= 0.5;
      if (on !== prev) out.push({ timestamp: p.timestamp, on });
      prev = on;
    }
    return out.reverse().slice(0, 30);
  });

  /** Dane o stanie zaczynają się później niż wybrany zakres (starsze próbki usunięto). */
  readonly switchDataShorter = computed(() => {
    const since = this.stats()?.switch_since;
    const span = { '6h': 6, '24h': 24, '7d': 168, '30d': 720, '90d': 2160, '360d': 8640, '720d': 17280 }[this.activeRange()] ?? 24;
    return !!since && Date.parse(since) > Date.now() - span * 3600_000 + 3600_000;
  });

  formatDuration(ms: number): string {
    const min = Math.round(ms / 60_000);
    if (min < 60) return `${min} min`;
    const h = Math.floor(min / 60);
    if (h < 48) return `${h} h ${min % 60} min`;
    return `${Math.floor(h / 24)} d ${h % 24} h`;
  }

  readonly reversedHistory = computed(() => {
    return [...this.historyPoints()].reverse();
  });

  readonly motionEventsCount = computed(() => {
    const st = this.stats();
    if (st?.motion_count !== undefined) return st.motion_count;
    return this.historyPoints().filter((p) => p.occupancy === true).length;
  });

  readonly openEventsCount = computed(() => {
    const st = this.stats();
    if (st?.open_count !== undefined) return st.open_count;
    return this.historyPoints().filter((p) => p.contact === false).length;
  });

  readonly leakEventsCount = computed(() => {
    const st = this.stats();
    if (st?.leak_count !== undefined) return st.leak_count;
    return this.historyPoints().filter((p) => p.water_leak === true).length;
  });

  /** Czas ostatniego ruchu / otwarcia / zalania w zakresie — liczony przez serwer, nie ostatni dowolny raport. */
  readonly lastEventTimeFormatted = computed(() => {
    const t = this.stats()?.last_event_time;
    return t ? this.formatPointTime(t) : 'brak zdarzeń';
  });

  formatPointTime(timestamp: string): string {
    return formatEuropeanDateTime(timestamp, true);
  }

  private chartInstance: Chart | null = null;

  constructor() {
    void this.rooms.load();
    if (isPlatformBrowser(this.platformId)) {
      Chart.register(...registerables);
    }

    effect(() => {
      const dev = this.device();
      const range = this.activeRange();
      if (dev) {
        this.loadHistory(dev.ieee_address, range);
      }
    });

    // Wykres rysujemy, gdy płótno już istnieje (pojawia się dopiero razem z danymi)
    effect(() => {
      const canvas = this.chartCanvas();
      const points = this.historyPoints();
      if (!canvas) {
        untracked(() => this.destroyChart());
        return;
      }
      untracked(() => (this.isSwitch() ? this.renderSwitchChart(points, this.activeRange()) : this.renderChart(points, this.activeRange())));
    });
  }

  setRange(range: string): void {
    this.activeRange.set(range);
  }

  startEditingName(): void {
    this.isEditingName.set(true);
  }

  cancelEditingName(): void {
    this.isEditingName.set(false);
  }

  saveNewName(newName: string): void {
    const dev = this.device();
    if (dev && newName.trim() && newName.trim() !== dev.friendly_name) {
      this.telemetry.renameDevice(dev.ieee_address, newName.trim());
    }
    this.isEditingName.set(false);
  }

  private loadHistory(ieee: string, range: string): void {
    this.isLoading.set(true);
    this.telemetry.fetchDeviceHistory(ieee, range).subscribe({
      next: (res: HistoryResponse) => {
        this.isLoading.set(false);
        this.stats.set(res.stats || null);
        this.historyPoints.set(res.history || []);
      },
      error: (err: unknown) => {
        this.isLoading.set(false);
        console.error('Błąd pobierania historii:', err);
      },
    });
  }

  private destroyChart(): void {
    this.chartInstance?.destroy();
    this.chartInstance = null;
  }

  /** Stan wł./wył. jako linia schodkowa (0–100%) i moc na prawej osi, jeśli urządzenie ją mierzy. */
  private renderSwitchChart(history: TelemetryPoint[], range: string): void {
    if (!isPlatformBrowser(this.platformId)) return;
    const canvasRef = this.chartCanvas();
    if (!canvasRef) return;
    this.destroyChart();
    const ctx = canvasRef.nativeElement.getContext('2d');
    if (!ctx) return;

    const pts = history.filter((p) => p.values?.['state'] !== undefined || p.power != null);
    // Ostatni znany stan ciągniemy do „teraz”, żeby wykres nie kończył się na ostatniej zmianie
    const lastState = [...pts].reverse().find((p) => p.values?.['state'] !== undefined)?.values?.['state'];
    // Zegar przeglądarki bywa spóźniony względem serwera — „teraz” nie może wypaść przed ostatnim odczytem
    const now = new Date(Math.max(Date.now(), ...pts.slice(-1).map((p) => Date.parse(p.timestamp)))).toISOString();
    const series = lastState !== undefined ? [...pts, { timestamp: now, values: { state: lastState } } as unknown as TelemetryPoint] : pts;

    const labels = series.map((p) => formatChartTimeLabel(p.timestamp, range));
    const stateData = series.map((p) => (p.values?.['state'] !== undefined ? Math.round(p.values['state'] * 100) : null));
    const powerData = series.map((p) => p.power ?? null);
    const showPower = powerData.some((v) => v !== null);

    const grad = ctx.createLinearGradient(0, 0, 0, 280);
    grad.addColorStop(0, 'rgba(52, 211, 153, 0.30)');
    grad.addColorStop(1, 'rgba(52, 211, 153, 0.02)');

    this.chartInstance = new Chart(ctx, {
      type: 'line',
      data: {
        labels,
        datasets: [
          {
            label: this.longRange() ? 'Włączony (% godziny)' : 'Stan',
            data: stateData,
            borderColor: '#34d399',
            backgroundColor: grad,
            borderWidth: 2,
            stepped: this.longRange() ? false : 'before',
            pointRadius: 0,
            pointHoverRadius: 4,
            fill: true,
            spanGaps: true,
            yAxisID: 'yState',
          },
          ...(showPower
            ? [{
                label: 'Moc (W)',
                data: powerData,
                borderColor: '#fb923c',
                backgroundColor: 'transparent',
                borderWidth: 1.8,
                pointRadius: 0,
                pointHoverRadius: 4,
                tension: 0.3,
                spanGaps: true,
                yAxisID: 'yPower',
              }]
            : []),
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { position: 'top', align: 'end', labels: { color: '#94a3b8', usePointStyle: true, boxWidth: 8 } },
          tooltip: {
            backgroundColor: '#020617',
            borderColor: '#334155',
            borderWidth: 1,
            callbacks: {
              label: (item) => {
                if (item.dataset.yAxisID === 'yPower') return ` Moc: ${item.formattedValue} W`;
                const v = Number(item.raw);
                if (this.longRange()) return ` Włączony: ${v}% czasu`;
                return v >= 50 ? ' Stan: WŁĄCZONY' : ' Stan: WYŁĄCZONY';
              },
            },
          },
        },
        scales: {
          x: {
            grid: { color: 'rgba(51, 65, 85, 0.2)' },
            ticks: { color: '#64748b', font: { family: "'JetBrains Mono', monospace", size: 10 }, maxRotation: 0, autoSkip: true, maxTicksLimit: 8 },
          },
          yState: {
            type: 'linear',
            position: 'left',
            min: 0,
            max: 100,
            grid: { color: 'rgba(51, 65, 85, 0.2)' },
            ticks: {
              color: '#34d399',
              font: { family: "'JetBrains Mono', monospace", size: 11 },
              stepSize: this.longRange() ? 25 : 100,
              callback: (v) => (this.longRange() ? `${v}%` : Number(v) >= 50 ? 'WŁ' : 'WYŁ'),
            },
          },
          ...(showPower
            ? {
                yPower: {
                  type: 'linear' as const,
                  position: 'right' as const,
                  beginAtZero: true,
                  grid: { drawOnChartArea: false },
                  ticks: { color: '#fb923c', font: { family: "'JetBrains Mono', monospace", size: 11 }, callback: (v: string | number) => `${v} W` },
                },
              }
            : {}),
        },
      },
    });
  }

  private renderChart(history: TelemetryPoint[], range: string): void {
    if (!isPlatformBrowser(this.platformId)) return;
    const canvasRef = this.chartCanvas();
    if (!canvasRef) return;

    if (this.chartInstance) {
      this.chartInstance.destroy();
      this.chartInstance = null;
    }

    const labels = history.map((item) => formatChartTimeLabel(item.timestamp, range));

    const tempData = history.map((p) => p.temperature);
    const humData = history.map((p) => p.humidity);
    const dewData = history.map(pointDewPoint);

    const ctx = canvasRef.nativeElement.getContext('2d');
    if (!ctx) return;

    const tempGradient = ctx.createLinearGradient(0, 0, 0, 300);
    tempGradient.addColorStop(0, 'rgba(6, 182, 212, 0.28)');
    tempGradient.addColorStop(1, 'rgba(6, 182, 212, 0.0)');

    const humGradient = ctx.createLinearGradient(0, 0, 0, 300);
    humGradient.addColorStop(0, 'rgba(59, 130, 246, 0.2)');
    humGradient.addColorStop(1, 'rgba(59, 130, 246, 0.0)');

    this.chartInstance = new Chart(ctx, {
      type: 'line',
      data: {
        labels,
        datasets: [
          {
            label: 'Temperatura (°C)',
            data: tempData,
            borderColor: '#06b6d4',
            backgroundColor: tempGradient,
            borderWidth: 2.2,
            pointRadius: history.length > 70 ? 0 : 2.5,
            pointHoverRadius: 5,
            pointBackgroundColor: '#06b6d4',
            fill: true,
            tension: 0.35,
            yAxisID: 'yTemp',
          },
          {
            label: 'Wilgotność (%)',
            data: humData,
            borderColor: '#3b82f6',
            backgroundColor: humGradient,
            borderWidth: 2,
            pointRadius: history.length > 70 ? 0 : 2.5,
            pointHoverRadius: 5,
            pointBackgroundColor: '#3b82f6',
            fill: true,
            tension: 0.35,
            yAxisID: 'yHum',
          },
          // Tylko czujniki z wilgotnością; głowice i termometry nie mają z czego go policzyć
          ...(dewData.some((v) => v !== null)
            ? [
                {
                  label: 'Punkt rosy (°C)',
                  data: dewData,
                  borderColor: '#2dd4bf',
                  backgroundColor: '#2dd4bf',
                  borderWidth: 1.6,
                  borderDash: [5, 4],
                  pointRadius: 0,
                  pointHoverRadius: 5,
                  fill: false,
                  spanGaps: true,
                  tension: 0.35,
                  yAxisID: 'yTemp',
                },
              ]
            : []),
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: {
          mode: 'index',
          intersect: false,
        },
        plugins: {
          legend: {
            position: 'top',
            align: 'end',
            labels: {
              color: '#94a3b8',
              font: { family: "'Plus Jakarta Sans', sans-serif", size: 12 },
              usePointStyle: true,
              boxWidth: 8,
            },
          },
          tooltip: {
            backgroundColor: '#020617',
            titleColor: '#e2e8f0',
            bodyColor: '#f8fafc',
            borderColor: '#334155',
            borderWidth: 1,
            padding: 10,
            bodyFont: { family: "'JetBrains Mono', monospace" },
          },
        },
        scales: {
          x: {
            grid: { color: 'rgba(51, 65, 85, 0.2)' },
            ticks: {
              color: '#64748b',
              font: { family: "'JetBrains Mono', monospace", size: 10 },
              maxRotation: 0,
              autoSkip: true,
              maxTicksLimit: 8,
            },
          },
          yTemp: {
            type: 'linear',
            position: 'left',
            grid: { color: 'rgba(51, 65, 85, 0.2)' },
            ticks: {
              color: '#06b6d4',
              font: { family: "'JetBrains Mono', monospace", size: 11 },
              callback: (v) => `${v}°C`,
            },
          },
          yHum: {
            type: 'linear',
            position: 'right',
            grid: { drawOnChartArea: false },
            ticks: {
              color: '#3b82f6',
              font: { family: "'JetBrains Mono', monospace", size: 11 },
              callback: (v) => `${v}%`,
            },
            min: 0,
            max: 100,
          },
        },
      },
    });
  }
}
