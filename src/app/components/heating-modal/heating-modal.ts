import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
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
import { HttpClient } from '@angular/common/http';
import { Icon } from '../../utils/icon';
import { FireplacePanel } from './fireplace-panel';
import { HeatingWizard } from './heating-wizard';
import { firstValueFrom } from 'rxjs';
import { Chart, registerables } from 'chart.js';
import { Telemetry } from '../../services/telemetry';
import { Auth } from '../../services/auth';
import { ConfirmDialog } from '../../services/confirm-dialog';
import type { Device, HistoryResponse } from '../../models/telemetry.models';
import {
  fullTrvWindow,
  newHeatingController,
  type HeatingController,
  type HeatingDayStat,
  type HeatingSchedulePoint,
  type HeatingStatus,
  type HeatingTargetHistory,
} from '../../models/heating.models';
import { Hint } from '../../utils/hint';

type Tab = 'control' | 'schedule' | 'settings';

/** Kolejność dni w edytorze: od poniedziałku. Wartość = indeks w harmonogramie (0 = niedziela). */
const DAYS = [
  { v: 1, l: 'Pn', full: 'Poniedziałek' },
  { v: 2, l: 'Wt', full: 'Wtorek' },
  { v: 3, l: 'Śr', full: 'Środa' },
  { v: 4, l: 'Cz', full: 'Czwartek' },
  { v: 5, l: 'Pt', full: 'Piątek' },
  { v: 6, l: 'So', full: 'Sobota' },
  { v: 0, l: 'Nd', full: 'Niedziela' },
];

/** Przybliżona wartość opałowa gazu ziemnego (kWh/m³) do szacowania zużycia. */
const GAS_KWH_PER_M3 = 10.5;

const toMin = (t: string): number => {
  const [h, m] = t.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
};

/** Kolor temperatury na pasku harmonogramu (od chłodnej do ciepłej). */
export function tempColor(t: number): string {
  const x = Math.max(0, Math.min(1, (t - 16) / 5));
  const hue = 220 - x * 200;
  return `hsl(${hue} 70% ${38 + x * 8}%)`;
}

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-heating-modal',
  imports: [Hint, Icon, FireplacePanel, HeatingWizard],
  template: `
    <div class="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-slate-950/85 backdrop-blur-md" (click)="closed.emit()">
      <div class="w-full max-w-3xl bg-slate-900 border border-slate-800 rounded-3xl shadow-2xl flex flex-col max-h-[96vh]" (click)="$event.stopPropagation()">
        <!-- Nagłówek -->
        <div class="px-5 py-4 border-b border-slate-800 flex items-center justify-between gap-3">
          <div class="flex items-center gap-3 min-w-0">
            <div class="w-10 h-10 rounded-xl flex items-center justify-center shrink-0" [class]="status()?.relayOn ? 'bg-orange-500/20 text-orange-400' : 'bg-slate-800 text-slate-500'">
              <mat-icon [class.animate-pulse]="status()?.relayOn">local_fire_department</mat-icon>
            </div>
            <div class="min-w-0">
              <h3 class="font-bold text-white truncate">{{ draft().id ? draft().name : 'Nowy piec' }}</h3>
              <div class="text-[11px] text-slate-400">Szablon „Piec” · regulator z harmonogramem</div>
            </div>
          </div>
          <button (click)="closed.emit()" class="text-slate-400 hover:text-white cursor-pointer" aria-label="Zamknij"><mat-icon>close</mat-icon></button>
        </div>

        <!-- Zakładki (edycja/konfiguracja tylko dla admina; nie-admin zostaje na podglądzie sterowania) -->
        <div class="flex gap-1 px-5 pt-3" [class.hidden]="wizard() || !isAdmin()">
          @for (t of tabs; track t.id) {
            <button
              (click)="tab.set(t.id)"
              [disabled]="!draft().id && t.id === 'control'"
              class="px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
              [class]="tab() === t.id ? 'bg-orange-600 text-white' : 'bg-slate-800 text-slate-400 hover:text-white'"
            >
              <mat-icon class="text-sm !w-4 !h-4">{{ t.icon }}</mat-icon>{{ t.label }}
            </button>
          }
        </div>

        <div class="p-5 overflow-y-auto space-y-4 text-sm">
          @if (message(); as m) {
            <div class="p-2.5 rounded-xl border text-xs" [class]="m.ok ? 'bg-emerald-950/40 border-emerald-800 text-emerald-300' : 'bg-rose-950/40 border-rose-800 text-rose-300'">{{ m.text }}</div>
          }

          @if (wizard()) {
            <app-heating-wizard [start]="draft()" [saving]="saving()" (done)="wizardDone($event)" (cancel)="wizardCancel()" />
          } @else {
          <app-fireplace-panel (changed)="changed.emit()" />

          @if (!isAdmin()) {
            <div class="mx-5 mt-2 p-2.5 rounded-xl bg-slate-800/60 border border-slate-700 text-xs text-slate-300 flex items-center gap-2">
              <mat-icon class="text-sm !w-4 !h-4 text-slate-400">lock</mat-icon>
              <span>Tylko podgląd — nastawę pieca ustawia administrator.</span>
            </div>
          }

          @switch (tab()) {
            <!-- ================= STEROWANIE ================= -->
            @case ('control') {
              @if (status(); as s) {
                <div class="grid grid-cols-3 gap-3">
                  <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800">
                    <div class="text-[11px] text-slate-400">Temperatura</div>
                    <div class="text-2xl font-bold font-mono text-white">{{ s.currentTemp !== null ? fmt(s.currentTemp) + '°' : '—' }}</div>
                  </div>
                  <div class="p-3 rounded-xl bg-slate-950/70 border border-slate-800">
                    <div class="text-[11px] text-slate-400">Cel</div>
                    <div class="text-2xl font-bold font-mono" [class]="s.targetTemp !== null ? 'text-orange-300' : 'text-slate-500'">{{ s.targetTemp !== null ? fmt(s.targetTemp) + '°' : '—' }}</div>
                  </div>
                  <div class="p-3 rounded-xl border" [class]="s.relayOn ? 'bg-orange-950/40 border-orange-800/60' : 'bg-slate-950/70 border-slate-800'">
                    <div class="text-[11px] text-slate-400">Piec</div>
                    <div class="text-base font-bold mt-1" [class]="s.relayOn ? 'text-orange-300' : 'text-slate-400'">
                      {{ s.relayOn === null ? 'stan nieznany' : s.relayOn ? 'GRZEJE' : 'nie grzeje' }}
                    </div>
                    @if (s.relaySince) { <div class="text-[10px] text-slate-500">od {{ time(s.relaySince) }}</div> }
                  </div>
                </div>

                <div class="p-2.5 rounded-xl bg-slate-950/50 border border-slate-800 text-xs text-slate-300 flex items-start gap-2">
                  <mat-icon class="text-sm !w-4 !h-4 text-slate-500 shrink-0">info</mat-icon>
                  <span>{{ s.reason }}</span>
                </div>

                <!-- Piec grzeje tylko przez głowice, choć średnia już wystarcza — wyjaśnienie + zmiana źródła na miejscu -->
                @if (s.trvOnly && s.relayOn) {
                  <div class="p-3 rounded-xl bg-amber-950/30 border border-amber-800/60 space-y-2 text-xs">
                    <div class="flex items-start gap-2 text-amber-100">
                      <mat-icon class="text-sm !w-4 !h-4 text-amber-400 shrink-0">device_thermostat</mat-icon>
                      <span>Piec grzeje, bo <b>głowica woła o ciepło</b>, choć średnia<span class="font-mono"> {{ s.currentTemp !== null ? fmt(s.currentTemp) + '°' : '—' }}</span> już przekracza cel<span class="font-mono"> {{ s.targetTemp !== null ? fmt(s.targetTemp) + '°' : '—' }}</span>. To nie awaria — tak działa źródło „{{ demandLabel(draft().demandSource) }}”.</span>
                    </div>
                    @if (isAdmin()) {
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span class="text-amber-200/80">Grzej według:</span>
                      <button (click)="control({ demandSource: 'sensors' })" class="btn-mini" [class.!bg-orange-600]="draft().demandSource === 'sensors'">tylko czujników</button>
                      <button (click)="control({ demandSource: 'both' })" class="btn-mini" [class.!bg-orange-600]="draft().demandSource === 'both'">czujników lub głowic</button>
                      <button (click)="tab.set('settings')" class="ml-auto text-amber-300 hover:text-amber-200 cursor-pointer flex items-center gap-0.5">więcej<mat-icon class="text-sm !w-4 !h-4">chevron_right</mat-icon></button>
                    </div>
                    }
                  </div>
                }

                @if (isAdmin()) {
                <!-- Tryby -->
                <div class="space-y-2">
                  <div class="lbl">Tryb</div>
                  <div class="grid grid-cols-3 gap-2">
                    <button (click)="control({ mode: 'auto' })" class="mode" [class.mode-on]="draft().mode === 'auto'"><mat-icon class="text-base">schedule</mat-icon>Harmonogram</button>
                    <button (click)="control({ mode: 'manual' })" class="mode" [class.mode-on]="draft().mode === 'manual'"><mat-icon class="text-base">thermostat</mat-icon>Ręcznie</button>
                    <button (click)="control({ mode: 'off' })" class="mode" [class.mode-on]="draft().mode === 'off'"><mat-icon class="text-base">power_settings_new</mat-icon>Wyłączony</button>
                  </div>
                  @if (draft().mode === 'manual') {
                    <div class="flex items-center justify-center gap-3 p-2 rounded-xl bg-slate-950/60 border border-slate-800">
                      <button (click)="control({ manualTemp: draft().manualTemp - 0.5 })" class="w-9 h-9 rounded-lg bg-slate-800 hover:bg-slate-700 text-white cursor-pointer"><mat-icon>remove</mat-icon></button>
                      <span class="text-2xl font-mono font-bold text-orange-300 w-24 text-center">{{ fmt(draft().manualTemp) }}°C</span>
                      <button (click)="control({ manualTemp: draft().manualTemp + 0.5 })" class="w-9 h-9 rounded-lg bg-slate-800 hover:bg-slate-700 text-white cursor-pointer"><mat-icon>add</mat-icon></button>
                    </div>
                  }
                  @if (draft().mode === 'off') {
                    <div class="text-[11px] text-slate-500">Ochrona przed zamarzaniem działa dalej: poniżej {{ draft().frostTemp }}°C piec się włączy.</div>
                  }
                </div>

                <!-- Boost i urlop -->
                <div class="grid sm:grid-cols-2 gap-3">
                  <div class="p-3 rounded-xl bg-slate-950/60 border border-slate-800 space-y-2">
                    <div class="lbl !mb-0 !flex items-center gap-1"><mat-icon class="text-sm !w-4 !h-4 text-amber-400">rocket_launch</mat-icon>Boost</div>
                    @if (s.boostUntil) {
                      <div class="text-xs text-amber-300">+{{ draft().boostDelta }}°C do {{ time(s.boostUntil) }}</div>
                      <button (click)="control({ boost: false })" class="btn-secondary w-full">Zakończ boost</button>
                    } @else {
                      <div class="text-xs text-slate-400">+{{ draft().boostDelta }}°C na {{ draft().boostMinutes }} min, potem wraca do trybu.</div>
                      <button (click)="control({ boost: true })" class="btn-amber w-full">Włącz boost</button>
                    }
                  </div>
                  <div class="p-3 rounded-xl bg-slate-950/60 border border-slate-800 space-y-2">
                    <div class="lbl !mb-0 !flex items-center gap-1"><mat-icon class="text-sm !w-4 !h-4 text-sky-400">luggage</mat-icon>Urlop</div>
                    @if (draft().vacationUntil) {
                      <div class="text-xs text-sky-300">{{ fmt(draft().vacationTemp) }}°C do {{ date(draft().vacationUntil!) }}</div>
                      <button (click)="control({ vacationUntil: null })" class="btn-secondary w-full">Zakończ urlop</button>
                    } @else {
                      <div class="flex gap-2">
                        <input type="date" class="field" [min]="today()" [value]="vacationDate()" (input)="vacationDate.set(val($event))" />
                        <input type="number" class="field !w-20" step="0.5" [value]="draft().vacationTemp" (input)="patch({ vacationTemp: num($event) })" title="Temperatura na czas urlopu" />
                      </div>
                      <button (click)="startVacation()" [disabled]="!vacationDate()" class="btn-sky w-full">Ustaw urlop</button>
                    }
                  </div>
                </div>
                }

                <!-- Szczegóły -->
                <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
                  <div class="chip"><span class="text-slate-500">Na zewnątrz</span><span class="text-white font-mono">{{ s.outdoorTemp !== null ? fmt(s.outdoorTemp) + '°C' : '—' }}{{ s.summer ? ' · lato' : '' }}</span></div>
                  <div class="chip"><span class="text-slate-500">Następna zmiana</span><span class="text-white font-mono">{{ s.nextChange ? time(s.nextChange.at) + ' → ' + fmt(s.nextChange.temp) + '°' : '—' }}</span></div>
                  <div class="chip"><span class="text-slate-500">Tempo nagrzewania</span><span class="text-white font-mono">{{ fmt(s.heatRate) }} °C/h</span></div>
                  <div class="chip"><span class="text-slate-500">Okna</span><span class="font-mono" [class]="s.windowOpen.length ? 'text-amber-300' : 'text-white'">{{ s.windowOpen.length ? s.windowOpen.join(', ') : 'zamknięte' }}</span></div>
                </div>
                @if (s.trvDemand.length) {
                  <div class="text-[11px] text-orange-300">Głowice chcą grzać: {{ s.trvDemand.join(', ') }}</div>
                }
                <div class="flex flex-wrap gap-2 text-[11px]">
                  @for (x of s.sensors; track x.id) {
                    <span class="px-2 py-1 rounded-lg border" [class]="x.stale ? 'border-rose-800 bg-rose-950/40 text-rose-300' : 'border-slate-800 bg-slate-950/60 text-slate-300'">
                      {{ x.name }}: {{ x.temp !== null ? fmt(x.temp) + '°C' : '—' }}{{ x.stale ? ' (brak świeżego odczytu)' : '' }}
                    </span>
                  }
                </div>
              } @else {
                <div class="text-slate-500 text-xs">Wczytywanie stanu…</div>
              }

              <!-- Wykres -->
              <div class="space-y-2">
                <div class="flex items-center justify-between">
                  <div class="lbl !mb-0">Temperatura i praca pieca</div>
                  <div class="flex gap-1">
                    @for (r of ranges; track r.v) {
                      <button (click)="range.set(r.v)" class="px-2 py-0.5 rounded text-[11px] cursor-pointer" [class]="range() === r.v ? 'bg-orange-600 text-white' : 'bg-slate-800 text-slate-400'">{{ r.l }}</button>
                    }
                  </div>
                </div>
                <div class="h-64 rounded-xl bg-slate-950/60 border border-slate-800 p-2"><canvas #chart></canvas></div>
                <div appHint class="text-[11px] text-slate-500">
                  Turkusowa maska: temperatura zadana ± histereza ({{ fmt(draft().hysteresis) }}°C), przerywana linia: sama zadana.
                  Biała linia to temperatura, którą steruje piec ({{ draft().aggregate === 'min' ? 'najzimniejszy czujnik' : 'średnia z czujników' }}); na czerwono, gdy spada poniżej maski.
                  Przerwa w masce = piec wyłączony. Zadana sprzed włączenia zapisu historii jest odtworzona z harmonogramu.
                </div>
              </div>

              <!-- Statystyki -->
              @if (stats().length > 0) {
                <div class="space-y-2">
                  <div class="lbl !mb-0">Ostatnie 7 dni</div>
                  <div class="grid grid-cols-7 gap-1 items-end h-24">
                    @for (d of stats(); track d.day) {
                      <div class="flex flex-col items-center justify-end h-full gap-1" [title]="d.day + ': ' + hours(d.onMs) + ' h, ' + d.starts + ' startów'">
                        <div class="w-full rounded-t bg-orange-500/70" [style.height.%]="barHeight(d.onMs)"></div>
                        <span class="text-[10px] text-slate-500">{{ weekday(d.day) }}</span>
                      </div>
                    }
                  </div>
                  <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
                    <div class="chip"><span class="text-slate-500">Czas pracy</span><span class="text-white font-mono">{{ hours(totalMs()) }} h</span></div>
                    <div class="chip"><span class="text-slate-500">Starty</span><span class="text-white font-mono">{{ totalStarts() }}</span></div>
                    <div class="chip" title="Moc kotła × czas pracy (górne oszacowanie — kocioł modulujący zużywa mniej)"><span class="text-slate-500">Gaz (szac.)</span><span class="text-white font-mono">~{{ fmt(totalKwh() / gasKwh) }} m³</span></div>
                    <div class="chip"><span class="text-slate-500">Koszt (szac.)</span><span class="text-white font-mono">~{{ fmt(totalKwh() * draft().pricePerKwh) }} zł</span></div>
                  </div>
                </div>
              }
            }

            <!-- ================= HARMONOGRAM ================= -->
            @case ('schedule') {
              @if (scheduleTrvs().length) {
                <div class="flex flex-wrap items-center gap-1 text-[11px]">
                  <span class="text-slate-500 mr-1">Harmonogram dla:</span>
                  <button (click)="scheduleFor.set('')" class="btn-mini" [class.!bg-orange-600]="scheduleFor() === ''">🏠 cały dom</button>
                  @for (id of scheduleTrvs(); track id) {
                    <button (click)="scheduleFor.set(id)" class="btn-mini" [class.!bg-orange-600]="scheduleFor() === id" [class.opacity-60]="!draft().trvIds.includes(id)"
                      [title]="!draft().trvIds.includes(id) ? 'Głowica nie jest podłączona do tego pieca' : ownSchedule(id) ? 'Głowica ma własny harmonogram' : 'Głowica idzie za harmonogramem domu'">
                      {{ trvName(id) }}@if (ownSchedule(id)) { <span class="text-orange-300"> ★</span> }
                    </button>
                  }
                </div>
              }
              @if (scheduleFor() && !ownSchedule(scheduleFor())) {
                <div class="p-3 rounded-xl bg-slate-950/60 border border-slate-800 space-y-2 text-xs text-slate-300">
                  @if (draft().trvIds.includes(scheduleFor())) {
                    <p><b class="text-white">{{ trvName(scheduleFor()) }}</b> grzeje według harmonogramu całego domu.</p>
                  } @else {
                    <p><b class="text-white">{{ trvName(scheduleFor()) }}</b> nie jest podłączona do tego pieca — ma własną nastawę i piec o niej nie wie.</p>
                    <p class="text-slate-400">Ustawienie własnego harmonogramu podłączy ją do pieca: dostanie temperatury z harmonogramu, a gdy zechce grzać, uruchomi piec.</p>
                  }
                  <p class="text-slate-400">Własny harmonogram ustawia tej głowicy inne temperatury, np. cieplej w łazience rano. Wyłączenie ogrzewania, urlop, otwarte okno i tryb letni dalej działają dla całego domu.</p>
                  <button (click)="startOwnSchedule()" class="btn-mini !bg-orange-600">Ustaw własny harmonogram</button>
                </div>
              } @else {
              @if (scheduleFor()) {
                <div class="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                  <span>Własny harmonogram: <b class="text-white">{{ trvName(scheduleFor()) }}</b></span>
                  @if (trvNow(scheduleFor()); as t) {
                    <span class="chip">teraz {{ t.target ?? '—' }}°C{{ t.preheat ? ' (wcześniejszy start)' : t.own ? '' : ' (jak dom)' }}</span>
                  }
                  <button (click)="dropOwnSchedule()" class="ml-auto text-rose-400 hover:text-rose-300 cursor-pointer">wróć do harmonogramu domu</button>
                </div>
                @if (draft().demandSource === 'sensors') {
                  <div class="p-2 rounded-lg bg-amber-950/40 border border-amber-800/60 text-[11px] text-amber-200">
                    Piec słucha teraz tylko czujników, więc głowica z wyższą temperaturą sama go nie uruchomi. Ustaw w „Ustawieniach” źródło „Czujniki lub głowice”.
                  </div>
                }
              }
              <div class="space-y-1.5">
                @for (d of days; track d.v) {
                  <button (click)="day.set(d.v)" class="w-full flex items-center gap-2 cursor-pointer group">
                    <span class="w-6 text-[11px] font-bold" [class]="day() === d.v ? 'text-orange-300' : 'text-slate-500'">{{ d.l }}</span>
                    <div class="flex-1 h-6 rounded-md overflow-hidden flex border" [class]="day() === d.v ? 'border-orange-500' : 'border-slate-800 group-hover:border-slate-600'">
                      @for (seg of segments(d.v); track $index) {
                        <div class="h-full text-[9px] text-white/90 flex items-center justify-center overflow-hidden" [style.width.%]="seg.width" [style.background]="color(seg.temp)" [title]="seg.from + ' – ' + seg.to + ': ' + seg.temp + '°C'">
                          @if (seg.width > 7) { {{ seg.temp }}° }
                        </div>
                      }
                    </div>
                  </button>
                }
                <div class="flex justify-between text-[9px] text-slate-600 pl-8"><span>0:00</span><span>6:00</span><span>12:00</span><span>18:00</span><span>24:00</span></div>
              </div>

              <div class="p-3 rounded-xl bg-slate-950/60 border border-slate-800 space-y-2">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <div class="font-bold text-white text-sm">{{ dayName(day()) }}</div>
                  <div class="flex flex-wrap gap-1 text-[11px]">
                    <span class="text-slate-500 self-center">Kopiuj na:</span>
                    <button (click)="copyDay('workdays')" class="btn-mini">dni robocze</button>
                    <button (click)="copyDay('weekend')" class="btn-mini">weekend</button>
                    <button (click)="copyDay('all')" class="btn-mini">cały tydzień</button>
                  </div>
                </div>
                @for (p of activeSchedule()[day()]; track $index) {
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="text-[11px] text-slate-500 w-5">od</span>
                    <input type="time" class="field !w-28" [value]="p.time" (change)="setPoint($index, { time: val($event) })" />
                    <input type="number" step="0.5" min="5" max="30" class="field !w-20" [value]="p.temp" (change)="setPoint($index, { temp: num($event) })" />
                    <span class="text-slate-500 text-xs">°C</span>
                    <div class="flex gap-1">
                      <button (click)="setPoint($index, { temp: draft().presets.comfort })" class="btn-mini" title="Komfort">☀ {{ draft().presets.comfort }}°</button>
                      <button (click)="setPoint($index, { temp: draft().presets.eco })" class="btn-mini" title="Eko">🍃 {{ draft().presets.eco }}°</button>
                      <button (click)="setPoint($index, { temp: draft().presets.night })" class="btn-mini" title="Noc">☾ {{ draft().presets.night }}°</button>
                    </div>
                    <button (click)="removePoint($index)" class="ml-auto text-rose-400 hover:text-rose-300 cursor-pointer" title="Usuń"><mat-icon class="text-base">close</mat-icon></button>
                  </div>
                }
                <button (click)="addPoint()" class="text-xs text-orange-400 hover:text-orange-300 cursor-pointer flex items-center gap-1"><mat-icon class="text-sm !w-4 !h-4">add</mat-icon>Dodaj zmianę temperatury</button>
              </div>
              }

              <div class="grid grid-cols-3 gap-2">
                <label class="text-[11px] text-slate-400">☀ Komfort<input type="number" step="0.5" class="field mt-1" [value]="draft().presets.comfort" (change)="setPreset('comfort', num($event))" /></label>
                <label class="text-[11px] text-slate-400">🍃 Eko<input type="number" step="0.5" class="field mt-1" [value]="draft().presets.eco" (change)="setPreset('eco', num($event))" /></label>
                <label class="text-[11px] text-slate-400">☾ Noc<input type="number" step="0.5" class="field mt-1" [value]="draft().presets.night" (change)="setPreset('night', num($event))" /></label>
              </div>
            }

            <!-- ================= USTAWIENIA ================= -->
            @case ('settings') {
              <button (click)="wizard.set(true)" class="w-full p-3 rounded-xl border border-orange-800/60 bg-orange-950/30 hover:bg-orange-950/50 text-left flex items-center gap-3 cursor-pointer">
                <mat-icon class="text-orange-400">auto_fix_high</mat-icon>
                <span class="flex-1"><span class="block text-sm font-bold text-orange-200">Kreator konfiguracji</span><span class="block text-[11px] text-slate-400">Przejdź przez ustawienia pytanie po pytaniu.</span></span>
                <mat-icon class="text-slate-500">chevron_right</mat-icon>
              </button>
              <section class="space-y-3">
                <div class="sec"><mat-icon class="text-sm !w-4 !h-4">tune</mat-icon>Podstawowe</div>
                <label class="block"><span class="lbl">Nazwa</span><input class="field" [value]="draft().name" (input)="patch({ name: val($event) })" /></label>
                <label class="block">
                  <span class="lbl">Przekaźnik pieca</span>
                  <select class="field" (change)="patch({ boilerId: val($event) })">
                    <option value="" [selected]="!draft().boilerId">— wybierz (np. MINI-ZBD na zaciskach termostatu) —</option>
                    @for (d of relays(); track d.ieee_address) { <option [value]="d.ieee_address" [selected]="draft().boilerId === d.ieee_address">{{ d.friendly_name }} · {{ d.model }}</option> }
                  </select>
                </label>
                <div>
                  <span class="lbl">Skąd wiadomo, że trzeba grzać</span>
                  <div class="grid grid-cols-3 gap-2">
                    <button (click)="patch({ demandSource: 'sensors' })" class="mode !py-2" [class.mode-on]="draft().demandSource === 'sensors'">Czujniki</button>
                    <button (click)="patch({ demandSource: 'trv' })" class="mode !py-2" [class.mode-on]="draft().demandSource === 'trv'">Głowice TRV</button>
                    <button (click)="patch({ demandSource: 'both' })" class="mode !py-2" [class.mode-on]="draft().demandSource === 'both'">Czujniki lub głowice</button>
                  </div>
                  <span appHint class="hint">
                    @switch (draft().demandSource) {
                      @case ('sensors') { Decyduje średnia/harmonogram domu. }
                      @case ('trv') { Decyduje wołanie głowic. }
                      @default { Średnia lub głowica — co pierwsze. }
                    }
                  </span>
                </div>
                @if (draft().demandSource !== 'sensors' && draft().trvIds.length) {
                  <div class="p-2.5 rounded-xl bg-slate-950/60 border border-slate-800">
                    <label class="flex items-center gap-2 text-xs text-slate-200"><input type="checkbox" [checked]="draft().trvWindowEnabled" (change)="patch({ trvWindowEnabled: chk($event) })" />Ogranicz wołanie głowic do wybranych godzin</label>
                    @if (draft().trvWindowEnabled) {
                      <span appHint class="hint">Kiedy głowica może załączyć piec.</span>
                      <div class="flex flex-wrap gap-1.5 my-2 text-[11px]">
                        <button (click)="fillWindow('all')" class="btn-mini">całą dobę</button>
                        <button (click)="fillWindow('day')" class="btn-mini">tylko dzień (6–22)</button>
                        <button (click)="fillWindow('none')" class="btn-mini">wyczyść</button>
                      </div>
                      <div class="overflow-x-auto">
                        <table class="border-separate" style="border-spacing: 2px">
                          <thead>
                            <tr><th></th>@for (h of windowHours; track h) { <th class="text-[9px] text-slate-500 font-normal w-5">{{ h }}</th> }</tr>
                          </thead>
                          <tbody>
                            @for (dd of days; track dd.v) {
                              <tr>
                                <td class="text-[10px] text-slate-400 pr-1 text-right">{{ dd.l }}</td>
                                @for (h of windowHours; track h) {
                                  <td><button type="button" (click)="toggleWindow(dd.v, h)" class="w-5 h-5 rounded-sm" [class]="windowAt(dd.v, h) ? 'bg-orange-600' : 'bg-slate-800'" [title]="dd.full + ' ' + h + ':00'"></button></td>
                                }
                              </tr>
                            }
                          </tbody>
                        </table>
                      </div>
                    }
                  </div>
                }
                <div>
                  <span class="lbl">Czujniki temperatury ({{ draft().sensorIds.length }})</span>
                  <div class="pick">
                    @for (d of tempSensors(); track d.ieee_address) {
                      <label class="pick-row"><input type="checkbox" [checked]="draft().sensorIds.includes(d.ieee_address)" (change)="toggleId('sensorIds', d.ieee_address)" /><span class="flex-1">{{ d.friendly_name }}</span><span class="font-mono text-slate-500">{{ d.last_temperature }}°C</span></label>
                    } @empty { <span class="text-slate-500 text-xs">Brak czujników temperatury.</span> }
                  </div>
                  @if (draft().sensorIds.length > 1) {
                    <div class="flex items-center gap-2 mt-2 text-xs">
                      <span class="text-slate-400">Z kilku czujników licz:</span>
                      <button (click)="patch({ aggregate: 'avg' })" class="btn-mini" [class.!bg-orange-600]="draft().aggregate === 'avg'">średnią</button>
                      <button (click)="patch({ aggregate: 'min' })" class="btn-mini" [class.!bg-orange-600]="draft().aggregate === 'min'">najzimniejsze pomieszczenie</button>
                    </div>
                    @if (draft().aggregate === 'avg') {
                      <div class="mt-2 p-2.5 rounded-xl bg-slate-950/60 border border-slate-800">
                        <label class="flex items-center gap-2 text-xs text-slate-200"><input type="checkbox" [checked]="draft().roomMinTemp !== null" (change)="patch({ roomMinTemp: chk($event) ? 18 : null })" />Pilnuj minimum w każdym pomieszczeniu</label>
                        @if (draft().roomMinTemp !== null) {
                          <div class="flex items-center gap-2 mt-1 text-xs text-slate-400">grzej, gdy którykolwiek czujnik pokaże mniej niż<input type="number" step="0.5" min="5" max="30" class="field !w-20" [value]="draft().roomMinTemp" (change)="patch({ roomMinTemp: num($event) })" />°C</div>
                        }
                        <span appHint class="hint">Chroni najzimniejszy pokój.</span>
                      </div>
                    }
                  }
                </div>
                <div>
                  <span class="lbl">Głowice TRV ({{ draft().trvIds.length }})</span>
                  <div class="pick">
                    @for (d of trvs(); track d.ieee_address) {
                      <label class="pick-row"><input type="checkbox" [checked]="draft().trvIds.includes(d.ieee_address)" (change)="toggleId('trvIds', d.ieee_address)" /><span class="flex-1">{{ d.friendly_name }}</span><span class="font-mono text-slate-500">{{ d.running_state === 'heat' ? 'grzeje' : '' }}</span></label>
                    } @empty { <span class="text-slate-500 text-xs">Brak głowic.</span> }
                  </div>
                  @if (draft().trvIds.length) {
                    <label class="flex items-center gap-2 mt-2 text-xs text-slate-300"><input type="checkbox" [checked]="draft().syncTrvSetpoints" (change)="patch({ syncTrvSetpoints: chk($event) })" />Ustawiaj temperaturę głowic według harmonogramu pieca</label>
                  }
                </div>
                <label class="block"><span class="lbl">Histereza (°C)</span><input type="number" step="0.1" min="0.1" max="2" class="field !w-28" [value]="draft().hysteresis" (change)="patch({ hysteresis: num($event) })" />
                  <span class="hint">Piec rusza przy {{ fmt(21 - draft().hysteresis) }}°C, gdy cel to 21°C, i staje po osiągnięciu 21°C.</span></label>
              </section>

              <section class="space-y-3">
                <div class="sec"><mat-icon class="text-sm !w-4 !h-4">health_and_safety</mat-icon>Bezpieczeństwo</div>
                <div class="grid sm:grid-cols-2 gap-3">
                  <label><span class="lbl">Ochrona przed zamarzaniem (°C)</span><input type="number" step="0.5" class="field" [value]="draft().frostTemp" (change)="patch({ frostTemp: num($event) })" /></label>
                  <label><span class="lbl">Brak odczytu czujnika po (min)</span><input type="number" class="field" [value]="draft().sensorTimeoutMin" (change)="patch({ sensorTimeoutMin: num($event) })" /></label>
                  <label><span class="lbl">Minimalny czas pracy (min)</span><input type="number" step="0.5" class="field" [value]="draft().minOnSec / 60" (change)="patch({ minOnSec: num($event) * 60 })" /></label>
                  <label><span class="lbl">Minimalny postój (min)</span><input type="number" step="0.5" class="field" [value]="draft().minOffSec / 60" (change)="patch({ minOffSec: num($event) * 60 })" /></label>
                  <label><span class="lbl">Powiadom o pracy bez przerwy po (min)</span><input type="number" class="field" [value]="draft().maxRunMin" (change)="patch({ maxRunMin: num($event) })" /></label>
                  <label><span class="lbl">Powiadom, gdy temperatura nie rośnie po (min, 0 = nie)</span><input type="number" class="field" [value]="draft().noRiseAlertMin" (change)="patch({ noRiseAlertMin: num($event) })" /></label>
                </div>
                <div>
                  <span class="lbl">Gdy żaden czujnik nie podaje temperatury</span>
                  <div class="flex flex-wrap items-center gap-2 text-xs">
                    <button (click)="patch({ failsafe: 'off' })" class="btn-mini" [class.!bg-orange-600]="draft().failsafe === 'off'">wyłącz piec</button>
                    <button (click)="patch({ failsafe: 'duty' })" class="btn-mini" [class.!bg-orange-600]="draft().failsafe === 'duty'">tryb awaryjny</button>
                    @if (draft().failsafe === 'duty') {
                      <input type="number" class="field !w-20" [value]="draft().failsafeDutyPercent" (change)="patch({ failsafeDutyPercent: num($event) })" /><span class="text-slate-400">% każdej godziny</span>
                    }
                  </div>
                </div>
                <div class="p-3 rounded-xl bg-slate-950/60 border border-slate-800 space-y-1.5">
                  <label class="flex items-center gap-2 text-xs text-slate-200"><input type="checkbox" [checked]="draft().heartbeat" (change)="patch({ heartbeat: chk($event) })" />Sygnał „żyję” (zalecane)</label>
                  <div class="hint">Panel załącza piec z automatycznym wyłączeniem po
                    <input type="number" class="field !w-16 !py-0.5 inline" [value]="draft().heartbeatMin" (change)="patch({ heartbeatMin: num($event) })" /> min i odnawia to co {{ fmt(draft().heartbeatMin / 3) }} min.
                    Gdy serwer panelu przestanie działać, piec sam się wyłączy zamiast grzać bez kontroli. Wymaga obsługi <code>on_time</code> w przekaźniku — po pierwszym uruchomieniu sprawdź, czy piec nie wyłącza się co kilkanaście minut.</div>
                </div>
              </section>

              <section class="space-y-3">
                <div class="sec"><mat-icon class="text-sm !w-4 !h-4">auto_awesome</mat-icon>Dodatki</div>
                <div>
                  <span class="lbl">Otwarte okno wstrzymuje grzanie ({{ draft().windowSensorIds.length }})</span>
                  <div class="pick">
                    @for (d of contacts(); track d.ieee_address) {
                      <label class="pick-row"><input type="checkbox" [checked]="draft().windowSensorIds.includes(d.ieee_address)" (change)="toggleId('windowSensorIds', d.ieee_address)" /><span class="flex-1">{{ d.friendly_name }}</span><span class="text-slate-500">{{ d.contact === false ? 'otwarte' : 'zamknięte' }}</span></label>
                    } @empty { <span class="text-slate-500 text-xs">Brak kontaktronów.</span> }
                  </div>
                  @if (draft().windowSensorIds.length) {
                    <label class="flex items-center gap-2 mt-2 text-xs text-slate-400">po<input type="number" class="field !w-20" [value]="draft().windowDelaySec / 60" (change)="patch({ windowDelaySec: num($event) * 60 })" />min otwarcia</label>
                  }
                </div>
                <div class="grid sm:grid-cols-2 gap-3">
                  <div>
                    <label class="flex items-center gap-2 text-xs text-slate-200"><input type="checkbox" [checked]="draft().summerCutoff !== null" (change)="patch({ summerCutoff: chk($event) ? 16 : null })" />Tryb letni</label>
                    @if (draft().summerCutoff !== null) {
                      <div class="flex items-center gap-2 mt-1 text-xs text-slate-400">nie grzej, gdy na zewnątrz ≥<input type="number" class="field !w-20" [value]="draft().summerCutoff" (change)="patch({ summerCutoff: num($event) })" />°C</div>
                      <select class="field mt-2" (change)="patch({ outdoorSensorId: val($event) || null })">
                        <option value="" [selected]="!draft().outdoorSensorId">temperatura z prognozy (lokalizacja z automatyzacji)</option>
                        @for (d of tempSensors(); track d.ieee_address) { <option [value]="d.ieee_address" [selected]="draft().outdoorSensorId === d.ieee_address">czujnik: {{ d.friendly_name }}</option> }
                      </select>
                    }
                  </div>
                  <div>
                    <label class="flex items-center gap-2 text-xs text-slate-200"><input type="checkbox" [checked]="draft().optimumStart" (change)="patch({ optimumStart: chk($event) })" />Wcześniejszy start</label>
                    <div class="hint">Grzeje z wyprzedzeniem, by zdążyć.</div>
                    @if (draft().optimumStart) {
                      <div class="flex items-center gap-2 mt-1 text-xs text-slate-400">najwyżej<input type="number" class="field !w-20" [value]="draft().maxPreheatMin" (change)="patch({ maxPreheatMin: num($event) })" />min wcześniej</div>
                    }
                  </div>
                  <label><span class="lbl">Boost: o ile °C</span><input type="number" step="0.5" class="field" [value]="draft().boostDelta" (change)="patch({ boostDelta: num($event) })" /></label>
                  <label><span class="lbl">Boost: na ile minut</span><input type="number" class="field" [value]="draft().boostMinutes" (change)="patch({ boostMinutes: num($event) })" /></label>
                  <label><span class="lbl">Moc kotła (kW)</span><input type="number" class="field" [value]="draft().boilerKw" (change)="patch({ boilerKw: num($event) })" /></label>
                  <label><span class="lbl">Cena gazu (zł/kWh)</span><input type="number" step="0.01" class="field" [value]="draft().pricePerKwh" (change)="patch({ pricePerKwh: num($event) })" /></label>
                </div>
              </section>
            }
          }
          }
        </div>

        <div class="px-5 py-4 border-t border-slate-800 flex items-center gap-2" [class.hidden]="wizard() || !isAdmin()">
          @if (draft().id) {
            <button (click)="remove()" class="px-3 py-2 rounded-xl text-xs bg-rose-950/60 hover:bg-rose-900 text-rose-300 cursor-pointer flex items-center gap-1"><mat-icon class="text-sm !w-4 !h-4">delete</mat-icon>Usuń</button>
            <label class="flex items-center gap-2 text-xs text-slate-300 ml-2"><input type="checkbox" [checked]="draft().enabled" (change)="patch({ enabled: chk($event) })" />Regulator włączony</label>
          }
          <div class="ml-auto flex gap-2">
            <button (click)="closed.emit()" class="btn-secondary">Zamknij</button>
            @if (tab() !== 'control') {
              <button (click)="save()" [disabled]="saving()" class="btn-primary">{{ saving() ? 'Zapisywanie…' : draft().id ? 'Zapisz' : 'Utwórz piec' }}</button>
            }
          </div>
        </div>
      </div>
    </div>
  `,
  styles: [
    `.lbl { display:block; font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:.05em; color:#94a3b8; margin-bottom:.35rem; }
     .sec { display:flex; align-items:center; gap:.35rem; font-size:12px; font-weight:700; color:#fdba74; border-bottom:1px solid #1e293b; padding-bottom:.35rem; }
     .hint { display:block; font-size:11px; color:#64748b; margin-top:.25rem; line-height:1.35; }
     .hint.hint-clamp:not(.hint-open) { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:1; overflow:hidden; }
     .field { width:100%; background:#020617; border:1px solid #334155; border-radius:.6rem; padding:.45rem .6rem; color:#e2e8f0; font-size:.85rem; }
     .field:focus { outline:none; border-color:#f97316; }
     .mode { display:flex; flex-direction:column; align-items:center; gap:.15rem; padding:.6rem .4rem; border-radius:.8rem; background:#0f172a; border:1px solid #1e293b; color:#94a3b8; font-size:12px; font-weight:700; cursor:pointer; }
     .mode-on { background:rgba(234,88,12,.18); border-color:#ea580c; color:#fdba74; }
     .chip { display:flex; flex-direction:column; gap:.1rem; padding:.45rem .6rem; border-radius:.6rem; background:rgba(2,6,23,.6); border:1px solid #1e293b; }
     .pick { max-height:9.5rem; overflow-y:auto; border:1px solid #1e293b; border-radius:.6rem; padding:.25rem; background:rgba(2,6,23,.5); }
     .pick-row { display:flex; align-items:center; gap:.5rem; padding:.3rem .4rem; font-size:12px; color:#e2e8f0; border-radius:.4rem; cursor:pointer; }
     .pick-row:hover { background:#0f172a; }
     .pick-row input, label input[type=checkbox] { accent-color:#f97316; width:1rem; height:1rem; }
     .btn-mini { padding:.2rem .5rem; border-radius:.45rem; background:#1e293b; color:#cbd5e1; font-size:11px; cursor:pointer; }
     .btn-primary { background:#ea580c; color:#fff; font-weight:700; font-size:.85rem; padding:.5rem 1rem; border-radius:.75rem; cursor:pointer; }
     .btn-primary:disabled { opacity:.5; cursor:default; }
     .btn-secondary { background:#1e293b; color:#cbd5e1; font-size:.85rem; padding:.5rem 1rem; border-radius:.75rem; cursor:pointer; }
     .btn-amber { background:#b45309; color:#fff; font-weight:700; font-size:.8rem; padding:.45rem; border-radius:.65rem; cursor:pointer; }
     .btn-sky { background:#0369a1; color:#fff; font-weight:700; font-size:.8rem; padding:.45rem; border-radius:.65rem; cursor:pointer; }
     .btn-sky:disabled { opacity:.4; cursor:default; }`,
  ],
})
export class HeatingModal implements OnDestroy {
  private readonly http = inject(HttpClient);
  private readonly telemetry = inject(Telemetry);
  private readonly confirmDialog = inject(ConfirmDialog);
  private readonly auth = inject(Auth);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));

  /** Tylko admin zmienia nastawę pieca; pozostali mają podgląd (nastawę wybiera admin). */
  readonly isAdmin = computed(() => this.auth.isAdmin());

  /** Istniejący regulator albo null (nowy). */
  readonly controller = input<HeatingController | null>(null);
  readonly status = input<HeatingStatus | null>(null);
  readonly closed = output<void>();
  readonly changed = output<void>();

  readonly tabs: { id: Tab; label: string; icon: string }[] = [
    { id: 'control', label: 'Sterowanie', icon: 'local_fire_department' },
    { id: 'schedule', label: 'Harmonogram', icon: 'calendar_month' },
    { id: 'settings', label: 'Ustawienia', icon: 'settings' },
  ];
  readonly days = DAYS;
  readonly ranges = [
    { v: '24h', l: '24 h' },
    { v: '7d', l: '7 dni' },
  ];
  readonly gasKwh = GAS_KWH_PER_M3;
  readonly color = tempColor;

  readonly draft = signal<HeatingController>(newHeatingController());
  readonly tab = signal<Tab>('settings');
  readonly day = signal<number>(1);
  /** Czyj harmonogram edytujemy: '' = cały dom, inaczej id głowicy. */
  readonly scheduleFor = signal<string>('');
  /** Głowice do wyboru: podłączone do pieca, potem pozostałe (można je podłączyć własnym harmonogramem). */
  readonly scheduleTrvs = computed(() => {
    const attached = this.draft().trvIds;
    const others = this.telemetry
      .devices()
      .filter((d) => !d.is_deleted && d.category === 'climate' && !attached.includes(d.ieee_address))
      .map((d) => d.ieee_address);
    return [...attached, ...others];
  });
  readonly activeSchedule = computed(() => {
    const d = this.draft();
    const id = this.scheduleFor();
    return (id && d.trvSchedules?.[id]) || d.schedule;
  });
  readonly range = signal<string>('24h');
  readonly vacationDate = signal<string>('');
  readonly saving = signal(false);
  /** Kreator krok po kroku (domyślnie przy nowym piecu). */
  readonly wizard = signal(false);
  readonly message = signal<{ text: string; ok: boolean } | null>(null);
  readonly stats = signal<HeatingDayStat[]>([]);
  private readonly chartCanvas = viewChild<ElementRef<HTMLCanvasElement>>('chart');
  private chart: Chart | null = null;
  private messageTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly devices = computed(() => this.telemetry.devices().filter((d) => !d.is_deleted));
  readonly relays = computed(() => this.devices().filter((d) => d.category === 'switch' || d.category === 'plug'));
  readonly tempSensors = computed(() => this.devices().filter((d) => typeof d.last_temperature === 'number' && d.category !== 'climate'));
  readonly trvs = computed(() => this.devices().filter((d) => d.category === 'climate'));
  readonly contacts = computed(() => this.devices().filter((d) => d.category === 'contact'));

  readonly totalMs = computed(() => this.stats().reduce((s, d) => s + d.onMs, 0));
  readonly totalStarts = computed(() => this.stats().reduce((s, d) => s + d.starts, 0));
  readonly totalKwh = computed(() => (this.totalMs() / 3600_000) * this.draft().boilerKw);
  private readonly maxDayMs = computed(() => Math.max(3600_000, ...this.stats().map((d) => d.onMs)));

  constructor() {
    if (this.browser) Chart.register(...registerables);
    // Wejściowy regulator → szkic (tylko przy zmianie identyfikatora, żeby odświeżanie stanu nie kasowało edycji)
    let loadedId: string | null | undefined;
    effect(() => {
      const c = this.controller();
      const id = c?.id ?? null;
      if (id === loadedId) return;
      loadedId = id;
      untracked(() => {
        this.draft.set(structuredClone(c ?? newHeatingController()));
        this.tab.set(c ? 'control' : 'settings');
        this.wizard.set(!c);
        this.day.set(new Date().getDay());
        if (c) void this.loadStats(c.id);
      });
    });
    effect(() => {
      const canvas = this.chartCanvas()?.nativeElement;
      const range = this.range();
      const d = this.draft();
      if (!canvas || !d.id) return;
      untracked(() => void this.drawChart(canvas, d, range));
    });
  }

  ngOnDestroy(): void {
    this.chart?.destroy();
    if (this.messageTimer) clearTimeout(this.messageTimer);
  }

  // --- formatowanie ---
  fmt(v: number): string {
    return (Math.round(v * 10) / 10).toLocaleString('pl-PL', { maximumFractionDigits: 1 });
  }
  time(iso: string): string {
    const d = new Date(iso);
    const sameDay = d.toDateString() === new Date().toDateString();
    const t = d.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
    return sameDay ? t : `${d.toLocaleDateString('pl-PL', { weekday: 'short' })} ${t}`;
  }
  date(iso: string): string {
    return new Date(iso).toLocaleDateString('pl-PL');
  }
  today(): string {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  hours(ms: number): string {
    return this.fmt(ms / 3600_000);
  }
  barHeight(ms: number): number {
    return Math.max(2, (ms / this.maxDayMs()) * 100);
  }
  weekday(day: string): string {
    return new Date(`${day}T12:00:00`).toLocaleDateString('pl-PL', { weekday: 'short' });
  }
  dayName(v: number): string {
    return DAYS.find((d) => d.v === v)?.full ?? '';
  }
  val(e: Event): string {
    return (e.target as HTMLInputElement).value;
  }
  num(e: Event): number {
    return Number((e.target as HTMLInputElement).value);
  }
  chk(e: Event): boolean {
    return (e.target as HTMLInputElement).checked;
  }

  // --- edycja szkicu ---
  patch(p: Partial<HeatingController>): void {
    this.draft.update((d) => ({ ...d, ...p }));
  }
  toggleId(key: 'sensorIds' | 'trvIds' | 'windowSensorIds', id: string): void {
    if (key === 'trvIds' && this.scheduleFor() === id) this.scheduleFor.set('');
    this.draft.update((d) => {
      const list = d[key].includes(id) ? d[key].filter((x) => x !== id) : [...d[key], id];
      return { ...d, [key]: list };
    });
  }
  setPreset(key: 'comfort' | 'eco' | 'night', v: number): void {
    this.draft.update((d) => ({ ...d, presets: { ...d.presets, [key]: v } }));
  }

  // --- okno godzin głowic ---
  readonly windowHours = Array.from({ length: 24 }, (_, h) => h);
  windowAt(day: number, hour: number): boolean {
    return this.draft().trvWindow?.[day]?.[hour] !== false;
  }
  toggleWindow(day: number, hour: number): void {
    this.draft.update((d) => {
      const grid = (d.trvWindow ?? fullTrvWindow()).map((row) => [...row]);
      grid[day][hour] = !grid[day][hour];
      return { ...d, trvWindow: grid };
    });
  }
  fillWindow(mode: 'all' | 'day' | 'none'): void {
    this.draft.update((d) => ({
      ...d,
      trvWindow: fullTrvWindow().map((row) => row.map((_, h) => (mode === 'all' ? true : mode === 'none' ? false : h >= 6 && h < 22))),
    }));
  }

  /** Odcinki doby z temperaturą (do paska harmonogramu). */
  segments(day: number): { from: string; to: string; temp: number; width: number }[] {
    const schedule = this.activeSchedule();
    const points = [...(schedule[day] ?? [])].sort((a, b) => toMin(a.time) - toMin(b.time));
    // Temperatura na początku doby: ostatni punkt z wcześniejszych dni
    let carry: number | null = null;
    for (let back = 1; back <= 7 && carry === null; back++) {
      const prev = schedule[(day - back + 7) % 7] ?? [];
      if (prev.length) carry = [...prev].sort((a, b) => toMin(a.time) - toMin(b.time)).at(-1)!.temp;
    }
    const segs: { from: string; to: string; temp: number; width: number }[] = [];
    let cursor = 0;
    let temp = carry ?? points[0]?.temp ?? 20;
    for (const p of points) {
      const m = toMin(p.time);
      if (m > cursor) segs.push({ from: this.hm(cursor), to: p.time, temp, width: ((m - cursor) / 1440) * 100 });
      cursor = m;
      temp = p.temp;
    }
    segs.push({ from: this.hm(cursor), to: '24:00', temp, width: ((1440 - cursor) / 1440) * 100 });
    return segs.filter((s) => s.width > 0);
  }
  private hm(min: number): string {
    return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
  }

  /** Edytowany harmonogram: domu albo własny wybranej głowicy. */
  private writeSchedule(fn: (s: HeatingSchedulePoint[][]) => HeatingSchedulePoint[][]): void {
    const id = this.scheduleFor();
    this.draft.update((d) => {
      if (!id) return { ...d, schedule: fn(d.schedule.map((x) => x.map((p) => ({ ...p })))) };
      const own = (d.trvSchedules?.[id] ?? d.schedule).map((x) => x.map((p) => ({ ...p })));
      return { ...d, trvSchedules: { ...(d.trvSchedules ?? {}), [id]: fn(own) } };
    });
  }
  private setDay(day: number, points: HeatingSchedulePoint[]): void {
    this.writeSchedule((s) => s.map((x, i) => (i === day ? points : x)));
  }
  ownSchedule(id: string): boolean {
    return !!this.draft().trvSchedules?.[id];
  }
  trvName(id: string): string {
    return this.telemetry.devices().find((d) => d.ieee_address === id)?.friendly_name ?? id;
  }
  trvNow(id: string): { target: number | null; own: boolean; preheat: boolean } | null {
    return this.status()?.trvTargets?.find((t) => t.id === id) ?? null;
  }
  startOwnSchedule(): void {
    const id = this.scheduleFor();
    if (id && !this.draft().trvIds.includes(id)) this.draft.update((d) => ({ ...d, trvIds: [...d.trvIds, id] }));
    this.writeSchedule((s) => s);
    this.flash('Skopiowano harmonogram domu — zmień temperatury i zapisz.', true);
  }
  dropOwnSchedule(): void {
    const id = this.scheduleFor();
    this.draft.update((d) => {
      const rest = { ...(d.trvSchedules ?? {}) };
      delete rest[id];
      return { ...d, trvSchedules: rest };
    });
    this.flash('Głowica wróci do harmonogramu domu po zapisaniu.', true);
  }
  setPoint(i: number, p: Partial<HeatingSchedulePoint>): void {
    const points = this.activeSchedule()[this.day()].map((x, j) => (j === i ? { ...x, ...p } : { ...x }));
    this.setDay(this.day(), points.sort((a, b) => toMin(a.time) - toMin(b.time)));
  }
  removePoint(i: number): void {
    this.setDay(this.day(), this.activeSchedule()[this.day()].filter((_, j) => j !== i));
  }
  addPoint(): void {
    const points = this.activeSchedule()[this.day()];
    const last = points.at(-1);
    const next = last ? Math.min(23 * 60 + 30, toMin(last.time) + 60) : 6 * 60;
    this.setDay(this.day(), [...points.map((p) => ({ ...p })), { time: this.hm(next), temp: this.draft().presets.comfort }].sort((a, b) => toMin(a.time) - toMin(b.time)));
  }
  copyDay(to: 'workdays' | 'weekend' | 'all'): void {
    const src = this.activeSchedule()[this.day()];
    const targets = to === 'workdays' ? [1, 2, 3, 4, 5] : to === 'weekend' ? [6, 0] : [0, 1, 2, 3, 4, 5, 6];
    this.writeSchedule((s) => s.map((x, i) => (targets.includes(i) ? src.map((p) => ({ ...p })) : x)));
    this.flash(`Skopiowano ${this.dayName(this.day()).toLowerCase()} — zapisz, żeby zatwierdzić.`, true);
  }

  // --- zapis ---
  async save(): Promise<void> {
    if (!this.isAdmin()) return;
    const d = this.draft();
    this.saving.set(true);
    try {
      const res = d.id
        ? await firstValueFrom(this.http.put<{ controller: HeatingController }>(`/api/heating/${d.id}`, d))
        : await firstValueFrom(this.http.post<{ controller: HeatingController }>('/api/heating', d));
      this.draft.set(structuredClone(res.controller));
      this.flash(d.id ? 'Zapisano.' : 'Piec utworzony — regulator działa.', true);
      this.changed.emit();
      if (!d.id) {
        this.tab.set('control');
        void this.loadStats(res.controller.id);
      }
    } catch (e) {
      this.flash((e as { error?: { message?: string } })?.error?.message || 'Nie udało się zapisać.', false);
    } finally {
      this.saving.set(false);
    }
  }

  async wizardDone(c: HeatingController): Promise<void> {
    this.draft.set(c);
    await this.save();
    // Po błędzie (np. przekaźnik zajęty) zostajemy w kreatorze — komunikat jest nad nim
    if (this.message()?.ok) {
      this.wizard.set(false);
      this.tab.set('control');
    }
  }

  wizardCancel(): void {
    this.wizard.set(false);
    this.tab.set(this.draft().id ? 'control' : 'settings');
  }

  /** Szybkie sterowanie (tryb, boost, urlop) — zapisuje od razu, bez reszty edycji. */
  async control(body: Record<string, unknown>): Promise<void> {
    if (!this.isAdmin()) return;
    const id = this.draft().id;
    if (!id) return;
    try {
      const res = await firstValueFrom(this.http.post<{ controller: HeatingController }>(`/api/heating/${id}/control`, body));
      // Pola sterowania z serwera, reszta szkicu (np. niezapisany harmonogram) zostaje
      const c = res.controller;
      this.patch({ mode: c.mode, manualTemp: c.manualTemp, boostUntil: c.boostUntil, vacationUntil: c.vacationUntil, vacationTemp: c.vacationTemp, demandSource: c.demandSource });
      this.changed.emit();
    } catch (e) {
      this.flash((e as { error?: { message?: string } })?.error?.message || 'Nie udało się zmienić trybu.', false);
    }
  }

  demandLabel(s: HeatingController['demandSource']): string {
    return s === 'sensors' ? 'Czujniki' : s === 'trv' ? 'Głowice TRV' : 'Czujniki lub głowice';
  }

  startVacation(): void {
    const date = this.vacationDate();
    if (!date) return;
    void this.control({ vacationUntil: new Date(`${date}T23:59:00`).toISOString(), vacationTemp: this.draft().vacationTemp });
    this.vacationDate.set('');
  }

  async remove(): Promise<void> {
    if (!this.isAdmin()) return;
    const d = this.draft();
    const ok = await this.confirmDialog.ask({
      title: `Usunąć piec „${d.name}”?`,
      message: 'Regulator przestanie działać, a przekaźnik pieca zostanie wyłączony.',
      confirmLabel: 'Usuń',
      danger: true,
    });
    if (!ok) return;
    await firstValueFrom(this.http.delete(`/api/heating/${d.id}`));
    this.changed.emit();
    this.closed.emit();
  }

  private async loadStats(id: string): Promise<void> {
    try {
      const res = await firstValueFrom(this.http.get<{ days: HeatingDayStat[] }>(`/api/heating/${id}/stats?days=7`));
      this.stats.set(res.days);
    } catch {
      this.stats.set([]);
    }
  }

  private flash(text: string, ok: boolean): void {
    this.message.set({ text, ok });
    if (this.messageTimer) clearTimeout(this.messageTimer);
    this.messageTimer = setTimeout(() => this.message.set(null), 6000);
  }

  // --- wykres: temperatury czujników + praca pieca (oś czasu liczbowa, bez adaptera dat) ---
  private async drawChart(canvas: HTMLCanvasElement, c: HeatingController, range: string): Promise<void> {
    if (!this.browser) return;
    const ids = [...c.sensorIds, c.boilerId];
    const long = range !== '24h';
    const [results, th] = await Promise.all([
      Promise.all(ids.map((id) => firstValueFrom(this.telemetry.fetchDeviceHistory(id, range)).catch(() => null as HistoryResponse | null))),
      firstValueFrom(this.http.get<HeatingTargetHistory>(`/api/heating/${encodeURIComponent(c.id)}/target-history?hours=${long ? 168 : 24}`)).catch(() => null),
    ]);
    const palette = ['#38bdf8', '#a78bfa', '#facc15', '#f472b6', '#a3e635', '#60a5fa', '#c084fc'];
    const datasets: Chart['data']['datasets'] = [];
    c.sensorIds.forEach((id, i) => {
      const pts = (results[i]?.history ?? [])
        .filter((p) => typeof p.temperature === 'number')
        .map((p) => ({ x: Date.parse(p.timestamp), y: p.temperature as number }));
      datasets.push({
        label: this.deviceName(id),
        data: pts,
        borderColor: palette[i % palette.length],
        backgroundColor: palette[i % palette.length],
        borderWidth: 2,
        pointRadius: 0,
        tension: 0.3,
        yAxisID: 'y',
      });
    });
    const boilerPts = (results.at(-1)?.history ?? [])
      .filter((p) => p.values?.['state'] !== undefined)
      .map((p) => ({ x: Date.parse(p.timestamp), y: p.values!['state'] >= 0.5 ? 1 : 0 }));
    if (boilerPts.length) boilerPts.push({ x: Date.now(), y: boilerPts.at(-1)!.y });
    datasets.push({
      label: 'Piec grzeje',
      data: boilerPts,
      borderColor: 'rgba(249,115,22,0.7)',
      backgroundColor: 'rgba(249,115,22,0.18)',
      borderWidth: 1,
      pointRadius: 0,
      stepped: 'before',
      fill: true,
      yAxisID: 'y1',
    });

    // Maska temperatury zadanej (jak w oscyloskopie): pas zadana ± histereza, przerwa gdy piec wyłączony
    if (th?.segments.length) {
      const hyst = th.hysteresis;
      const band = (delta: number) => {
        const pts: { x: number; y: number | null }[] = [];
        for (const seg of th.segments) {
          if (seg.target === null) {
            pts.push({ x: seg.from, y: null });
            continue;
          }
          pts.push({ x: seg.from, y: seg.target + delta }, { x: seg.to, y: seg.target + delta });
        }
        return pts;
      };
      const targetAt = (x: number): number | null => th.segments.find((sg) => x >= sg.from && x <= sg.to)?.target ?? null;
      datasets.unshift(
        {
          label: 'Zadana − histereza',
          data: band(-hyst),
          borderColor: 'rgba(45,212,191,0.6)',
          backgroundColor: 'transparent',
          borderWidth: 1,
          pointRadius: 0,
          spanGaps: false,
          yAxisID: 'y',
          order: 10,
        },
        {
          label: `Maska (zadana ± ${hyst}°C)`,
          data: band(hyst),
          borderColor: 'rgba(45,212,191,0.6)',
          backgroundColor: 'rgba(45,212,191,0.14)',
          borderWidth: 1,
          pointRadius: 0,
          spanGaps: false,
          fill: '-1',
          yAxisID: 'y',
          order: 10,
        },
        {
          label: 'Zadana',
          data: band(0),
          borderColor: 'rgba(153,246,228,0.95)',
          backgroundColor: 'rgba(153,246,228,0.95)',
          borderDash: [6, 4],
          borderWidth: 1.5,
          pointRadius: 0,
          spanGaps: false,
          yAxisID: 'y',
          order: 9,
        },
      );
      if (th.temps.length) {
        const below = (x: number, y: number) => {
          const t = targetAt(x);
          return t !== null && y < t - hyst;
        };
        datasets.push({
          label: c.aggregate === 'min' ? 'Sterująca (najzimniejszy)' : 'Sterująca (średnia)',
          data: th.temps.map((p) => ({ x: p.ts, y: p.value })),
          borderColor: '#f8fafc',
          backgroundColor: '#f8fafc',
          borderWidth: 2.5,
          pointRadius: 0,
          tension: 0.2,
          yAxisID: 'y',
          order: 0,
          segment: {
            borderColor: (ctx) => (below(ctx.p1.parsed.x ?? 0, ctx.p1.parsed.y ?? 0) ? '#f43f5e' : '#f8fafc'),
          },
        });
      }
    }

    this.chart?.destroy();
    this.chart = new Chart(canvas, {
      type: 'line',
      data: { datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        parsing: false,
        interaction: { mode: 'nearest', axis: 'x', intersect: false },
        plugins: {
          legend: { labels: { color: '#94a3b8', boxWidth: 10, font: { size: 10 }, filter: (item) => item.text !== 'Zadana − histereza' } },
          tooltip: {
            callbacks: {
              title: (items) => new Date(items[0].parsed.x ?? 0).toLocaleString('pl-PL', { weekday: 'short', hour: '2-digit', minute: '2-digit' }),
              label: (item) => (item.dataset.yAxisID === 'y1' ? (item.parsed.y ? 'piec: grzeje' : 'piec: nie grzeje') : `${item.dataset.label}: ${Math.round((item.parsed.y ?? 0) * 10) / 10}°C`),
            },
          },
        },
        scales: {
          x: {
            type: 'linear',
            min: Date.now() - (long ? 7 * 86400_000 : 86400_000),
            max: Date.now(),
            ticks: {
              color: '#64748b',
              maxTicksLimit: 8,
              callback: (v) => {
                const d = new Date(Number(v));
                return long ? d.toLocaleDateString('pl-PL', { weekday: 'short' }) : d.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
              },
            },
            grid: { color: 'rgba(51,65,85,0.3)' },
          },
          y: { ticks: { color: '#64748b', callback: (v) => `${v}°` }, grid: { color: 'rgba(51,65,85,0.3)' } },
          y1: { display: false, min: 0, max: 4 },
        },
      },
    });
  }

  private deviceName(id: string): string {
    return this.telemetry.devices().find((d: Device) => d.ieee_address === id)?.friendly_name ?? id;
  }
}
