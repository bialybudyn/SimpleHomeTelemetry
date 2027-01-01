import { ConfirmDialog } from '../../services/confirm-dialog';
import { cameraAlarmKind } from '../../models/cctv-vendor.models';
import { Rooms } from '../../services/rooms';
import { Assistant } from '../../services/assistant';
import type { AutomationDraft } from '../../models/assistant.models';
import { ChangeDetectionStrategy, Component, DestroyRef, PLATFORM_ID, computed, effect, inject, signal, untracked } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { AnnouncePanel } from '../tv-section/announce-panel';
import { Icon } from '../../utils/icon';
import { HelpIcon } from '../help-icon/help-icon';
import { DeviceSelect } from '../device-select/device-select';
import { firstValueFrom } from 'rxjs';
import { Telemetry } from '../../services/telemetry';
import type {
  Automation,
  AutomationAction,
  AutomationCondition,
  AutomationOp,
  InverterMetric,
  SceneEnd,
  SceneEndCondition,
} from '../../models/automation.models';
import { APPROACH_RADIUS_M, BUTTON_ACTION_LABELS, DEFAULT_MIN_AWAY_MIN, DEFAULT_SCENE_ICON, SCENE_ICONS, SCENE_MAX_MIN, TEXT_VARS, activeWindowLabel } from '../../models/automation.models';
import type { PresenceSnapshot } from '../../models/presence.models';
import type { Device } from '../../models/telemetry.models';
import type { FireplaceMode, HeatingController, HeatingStatus } from '../../models/heating.models';
import { ACTION_LABELS, MODE_LABELS, type SwitchLink } from '../../models/switch-link.models';
import { HeatingModal } from '../heating-modal/heating-modal';
import { CctvCameras } from '../../services/cctv-cameras';
import { SnapshotCalibrator } from '../../services/snapshot-calibrator';
import { offsetLabel, type CalibrationWatch } from '../../models/snapshot-calibration.models';
import { PTZ_OP_LABELS, type PtzActionOp, type PtzState } from '../../models/cctv-ptz.models';
import { SwitchLinkModal } from '../switch-link-modal/switch-link-modal';
import { Hint } from '../../utils/hint';
import { fanFields, fanFieldValue, withFanField, withoutFanFields, type FanField } from '../../utils/fan';

const OPS: { v: AutomationOp; label: string }[] = [
  { v: '<', label: '<' },
  { v: '<=', label: '≤' },
  { v: '>', label: '>' },
  { v: '>=', label: '≥' },
  { v: '==', label: '=' },
  { v: '!=', label: '≠' },
  { v: 'changed', label: 'zmieni się' },
];
/** Atrybuty urządzeń: liczbowe (porównania) albo dwustanowe (tylko =, ≠, zmieni się i wybór stanu). */
interface AttrDef {
  v: string;
  label: string;
  /** Dwie wartości do wyboru (pierwsza = stan „aktywny”); brak = liczba. */
  states?: { value: boolean | string; label: string }[];
  /** Kategoria urządzenia, przy której atrybut jest dostępny nawet bez odczytu. */
  category?: string;
}
const ATTR_DEFS: AttrDef[] = [
  { v: 'occupancy', label: 'Ruch', category: 'occupancy', states: [{ value: true, label: 'ruch wykryty' }, { value: false, label: 'brak ruchu' }] },
  { v: 'contact', label: 'Drzwi / okno', category: 'contact', states: [{ value: false, label: 'otwarte' }, { value: true, label: 'zamknięte' }] },
  { v: 'water_leak', label: 'Zalanie', category: 'water_leak', states: [{ value: true, label: 'zalanie' }, { value: false, label: 'sucho' }] },
  { v: 'state', label: 'Włączenie', states: [{ value: 'ON', label: 'włączone' }, { value: 'OFF', label: 'wyłączone' }] },
  { v: 'current_device_status', label: 'Stan zaworu', category: 'valve', states: [{ value: 'water_leakage', label: 'wyciek' }, { value: 'normal_state', label: 'normalny' }] },
  { v: 'flow', label: 'Przepływ (m³/h)', category: 'valve' },
  { v: 'daily_irrigation_volume', label: 'Woda dziś (L)', category: 'valve' },
  { v: 'last_temperature', label: 'Temperatura (°C)' },
  { v: 'last_humidity', label: 'Wilgotność (%)' },
  { v: 'last_pressure', label: 'Ciśnienie (hPa)' },
  { v: 'illuminance', label: 'Natężenie światła (lx)' },
  { v: 'power', label: 'Moc (W)' },
  { v: 'voltage', label: 'Napięcie (V)' },
  { v: 'current', label: 'Prąd (A)' },
  { v: 'energy', label: 'Energia (kWh)' },
  { v: 'battery', label: 'Bateria (%)' },
];
const METRICS: { v: InverterMetric; label: string }[] = [
  { v: 'pv_power', label: 'Moc PV (W)' },
  { v: 'battery_soc', label: 'Naładowanie baterii (%)' },
  { v: 'load_power', label: 'Pobór / obciążenie (W)' },
  { v: 'grid_power', label: 'Moc z/do sieci (W)' },
  { v: 'battery_power', label: 'Moc baterii (W)' },
];
const DAYS = [
  { v: 1, l: 'Pn' }, { v: 2, l: 'Wt' }, { v: 3, l: 'Śr' }, { v: 4, l: 'Cz' }, { v: 5, l: 'Pt' }, { v: 6, l: 'So' }, { v: 0, l: 'Nd' },
];

function newDraft(): Automation {
  return {
    id: '', name: '', enabled: true,
    trigger: { kind: 'device_state', deviceId: '', attribute: 'last_temperature', op: '<', value: 20 },
    conditions: { logic: 'AND', items: [] },
    actions: [{ kind: 'device_command', deviceId: '', command: { state: 'ON' } }],
    cooldownSec: 30,
  };
}

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-automations-view',
  imports: [DeviceSelect, HelpIcon, Hint, Icon, HeatingModal, SwitchLinkModal, AnnouncePanel],
  template: `
    <div class="max-w-5xl mx-auto space-y-4">
      <div class="flex items-center justify-between gap-3">
        <div>
          <h2 class="text-lg font-bold text-white flex items-center gap-2"><mat-icon class="text-fuchsia-400">auto_mode</mat-icon>Automatyzacje</h2>
        </div>
        <div class="flex flex-wrap gap-2 justify-end">
          <button (click)="openHeating(null)" class="px-3 py-2 rounded-xl bg-orange-600 hover:bg-orange-500 text-white text-sm font-bold flex items-center gap-1.5 cursor-pointer" title="Piec: regulator z harmonogramem i tryb Kominek">
            <mat-icon class="text-sm !w-4 !h-4">local_fire_department</mat-icon>Piec
            @if (fireplaceUntil(); as until) {
              <span class="ml-1 px-1.5 py-0.5 rounded-md bg-amber-300 text-amber-950 text-[10px] font-black flex items-center gap-0.5" title="Tryb kominka działa">
                <mat-icon class="text-xs !w-3.5 !h-3.5">fireplace</mat-icon>do {{ time(until) }}
              </span>
            }
          </button>
          <button (click)="openLink(null)" class="px-3 py-2 rounded-xl bg-cyan-700 hover:bg-cyan-600 text-white text-sm font-bold flex items-center gap-1.5 cursor-pointer" title="Szablon: włącznik steruje sterownikiem dopuszkowym">
            <mat-icon class="text-sm !w-4 !h-4">toggle_on</mat-icon>Włącznik → sterownik
          </button>
          @if (ptzCameras().length) {
            <button (click)="startMotionPtz()" class="px-3 py-2 rounded-xl bg-sky-700 hover:bg-sky-600 text-white text-sm font-bold flex items-center gap-1.5 cursor-pointer" title="Szablon: czujnik ruchu obraca kamerę w wybraną pozycję">
              <mat-icon class="text-sm !w-4 !h-4">videocam</mat-icon>Ruch → kamera
            </button>
          }
          @if (unassignedCount() > 0) {
            <button (click)="assignRoomsByName()" class="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-sky-300 text-sm font-semibold flex items-center gap-1.5 cursor-pointer" title="Automatyzacje bez pomieszczenia: pomieszczenie z nazwy (np. „Światła Kanciapa” → Kanciapa)">
              <mat-icon class="text-sm !w-4 !h-4">meeting_room</mat-icon>Przypisz pomieszczenia
            </button>
          }
          <button (click)="startScene()" class="px-3 py-2 rounded-xl bg-indigo-700 hover:bg-indigo-600 text-white text-sm font-bold flex items-center gap-1.5 cursor-pointer" title="Przycisk na Pulpicie, który wykonuje kilka akcji naraz">
            <mat-icon class="text-sm !w-4 !h-4">touch_app</mat-icon>Nowa scena
          </button>
          <button (click)="startNew()" class="px-3 py-2 rounded-xl bg-fuchsia-600 hover:bg-fuchsia-500 text-white text-sm font-bold flex items-center gap-1.5 cursor-pointer">
            <mat-icon class="text-sm !w-4 !h-4">add</mat-icon>Nowa automatyzacja
          </button>
        </div>
      </div>

      <!-- Komunikaty głosowe na telewizorach (mówienie, ustawienia, alarm burzowy) -->
      <app-announce-panel class="block -mt-1" />

      <!-- Piece (szablon „Piec”) -->
      @if (heating().length > 0) {
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          @for (h of heating(); track h.id) {
            <button (click)="openHeating(h)" class="text-left p-4 rounded-2xl bg-slate-900 border hover:border-orange-700 transition-colors cursor-pointer space-y-2" [class]="statusOf(h.id)?.relayOn ? 'border-orange-800/70' : 'border-slate-800'" [class.opacity-60]="!h.enabled">
              <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-2 min-w-0">
                  <mat-icon [class]="statusOf(h.id)?.relayOn ? 'text-orange-400 animate-pulse' : 'text-slate-500'">local_fire_department</mat-icon>
                  <span class="font-bold text-white truncate">{{ h.name }}</span>
                </div>
                <span class="text-[11px] px-2 py-0.5 rounded-lg border" [class]="statusOf(h.id)?.relayOn ? 'bg-orange-950/50 border-orange-800 text-orange-300' : 'bg-slate-950 border-slate-800 text-slate-400'">
                  {{ !h.enabled ? 'wyłączony' : statusOf(h.id)?.relayOn ? 'grzeje' : 'nie grzeje' }}
                </span>
              </div>
              @if (statusOf(h.id); as st) {
                <div class="flex items-baseline gap-3 font-mono">
                  <span class="text-2xl font-bold text-white">{{ st.currentTemp !== null ? st.currentTemp + '°' : '—' }}</span>
                  <span class="text-sm text-orange-300">→ {{ st.targetTemp !== null ? st.targetTemp + '°' : 'wył.' }}</span>
                  <span class="text-[11px] text-slate-500 ml-auto">{{ modeLabel(h) }}</span>
                </div>
                <div class="text-[11px] text-slate-400 truncate" [title]="st.reason">{{ st.reason }}</div>
              } @else {
                <div class="text-[11px] text-slate-500">{{ modeLabel(h) }}</div>
              }
            </button>
          }
        </div>
      }

      <!-- Włączniki (szablon „Włącznik → sterownik”) -->
      @if (links().length > 0) {
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          @for (l of links(); track l.id) {
            <button (click)="openLink(l)" class="text-left p-4 rounded-2xl bg-slate-900 border border-slate-800 hover:border-cyan-700 transition-colors cursor-pointer space-y-1.5" [class.opacity-60]="!l.enabled">
              <div class="flex items-center gap-2 min-w-0">
                <mat-icon class="text-cyan-400">toggle_on</mat-icon>
                <span class="font-bold text-white truncate">{{ l.name }}</span>
                @if (l.zigbeeBound) { <span class="ml-auto text-[10px] px-1.5 py-0.5 rounded bg-emerald-950/60 border border-emerald-800 text-emerald-300" title="Połączone bezpośrednio w sieci Zigbee">bind</span> }
              </div>
              <div class="text-[11px] text-slate-400">{{ deviceName(l.sourceId) }} → {{ targetsLabel(l) }}</div>
              <div class="text-[11px] text-slate-500">{{ linkRulesLabel(l) }}</div>
              @if (l.lastResult) { <div class="text-[11px] text-slate-400 truncate" [title]="l.lastResult">⟳ {{ l.lastResult }}</div> }
            </button>
          }
        </div>
      }

      @if (telemetry.lastAutomationRun(); as r) {
        <div class="px-3 py-2 rounded-xl bg-fuchsia-950/40 border border-fuchsia-800/60 text-fuchsia-200 text-xs flex items-center gap-2">
          <mat-icon class="text-sm !w-4 !h-4">play_circle</mat-icon>
          Ostatnio: <strong>{{ r.name }}</strong> — {{ r.result }} ({{ time(r.timestamp) }})
        </div>
      }

      <!-- Szkice od AI: nie działają, dopóki ktoś ich nie zapisze -->
      @if (aiDrafts().length > 0) {
        <section class="p-4 rounded-2xl bg-violet-950/30 border border-violet-800/60 space-y-2">
          <div class="flex items-center gap-2 font-bold text-white">
            <mat-icon class="text-violet-400">smart_toy</mat-icon>Szkice AI
            <app-help-icon topic="assistant" />
          </div>
          @for (x of aiDrafts(); track x.id) {
            <div class="flex flex-wrap items-center gap-2 p-3 rounded-xl bg-slate-900 border border-slate-800">
              <div class="min-w-0 flex-1 basis-48">
                <div class="font-semibold text-slate-100 break-words">{{ x.automation.name }}</div>
                <div class="text-[11px] text-slate-400 break-words">{{ x.note || triggerSummary(x.automation) }}</div>
              </div>
              <button (click)="openDraft(x)" class="px-3 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-500 text-white text-xs font-semibold cursor-pointer">Sprawdź</button>
              <button (click)="dropDraft(x.id)" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs cursor-pointer">Odrzuć</button>
            </div>
          }
        </section>
      }

      @if (automations().length === 0 && heating().length === 0 && links().length === 0) {
        <div class="p-8 text-center text-slate-500 rounded-2xl bg-slate-900 border border-slate-800">
          Brak automatyzacji. Dodaj piec, połącz włącznik ze sterownikiem albo utwórz własną regułę.
        </div>
      }

      <!-- Automatyzacje w zwijanych sekcjach po pomieszczeniach -->
      @for (g of automationGroups(); track g.room) {
        <section class="space-y-3">
          <button
            (click)="toggleRoom(g.room)"
            class="w-full flex items-center gap-2 px-3 py-2 rounded-xl bg-slate-900 border border-slate-800 hover:border-slate-700 text-left cursor-pointer transition-colors"
            [attr.aria-expanded]="!isRoomCollapsed(g.room)"
          >
            <mat-icon class="text-sm !w-4 !h-4" [class.text-sky-400]="g.room" [class.text-slate-400]="!g.room">{{ g.room ? 'meeting_room' : 'home' }}</mat-icon>
            <span class="font-bold text-white">{{ g.label }}</span>
            <span class="text-[11px] font-mono px-1.5 py-0.5 rounded-md bg-slate-950 border border-slate-800 text-slate-400">{{ g.items.length }}</span>
            <mat-icon class="ml-auto text-slate-500 !w-5 !h-5 transition-transform duration-200" [style.transform]="isRoomCollapsed(g.room) ? 'none' : 'rotate(180deg)'">expand_more</mat-icon>
          </button>

          @if (!isRoomCollapsed(g.room)) {
            <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
              @for (a of g.items; track a.id) {
                <div class="p-4 rounded-2xl bg-slate-900 border border-slate-800 space-y-2" [class.opacity-60]="!a.enabled">
                  <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0">
                      <div class="font-bold text-white truncate">{{ a.name }}</div>
                      <div class="text-[11px] text-slate-400 mt-0.5">@if (a.scene) { <span class="mr-1 px-1.5 py-0.5 rounded bg-fuchsia-950 text-fuchsia-300 border border-fuchsia-800/60">na Pulpicie</span> }{{ triggerSummary(a) }}@if (a.armedOnly) { <span class="ml-1 px-1.5 py-0.5 rounded bg-rose-950 text-rose-300 border border-rose-800/60">tylko gdy uzbrojony</span> }</div>
                    </div>
                    <button (click)="toggle(a)" class="shrink-0 w-11 h-6 rounded-full transition-colors cursor-pointer relative" [class.bg-emerald-600]="a.enabled" [class.bg-slate-700]="!a.enabled" [title]="a.enabled ? 'Włączona' : 'Wyłączona'">
                      <span class="absolute top-0.5 w-5 h-5 rounded-full bg-white transition-all" [style.left.px]="a.enabled ? 22 : 2"></span>
                    </button>
                  </div>
                  <div class="text-[11px] text-slate-500 flex items-center gap-1 flex-wrap">
                    <span class="inline-flex items-center gap-0.5" [class.text-sky-300]="a.active?.mode === 'window'" [title]="'Kiedy działa: ' + windowLabel(a)"><mat-icon class="text-xs !w-3.5 !h-3.5">schedule</mat-icon>{{ windowLabel(a) }}</span>
                    · {{ a.actions.length }} akcj(i) · {{ a.conditions.items.length }} warunk(ów)
                  </div>
                  @if (a.lastResult) { <div class="text-[11px] text-slate-400 truncate" [title]="a.lastResult">⟳ {{ a.lastResult }}</div> }
                  <div class="flex gap-2 pt-1">
                    <button (click)="run(a)" class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs cursor-pointer flex items-center gap-1"><mat-icon class="text-xs !w-3.5 !h-3.5">play_arrow</mat-icon>Uruchom</button>
                    <button (click)="edit(a)" class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs cursor-pointer flex items-center gap-1"><mat-icon class="text-xs !w-3.5 !h-3.5">edit</mat-icon>Edytuj</button>
                    <button (click)="remove(a)" class="px-2.5 py-1 rounded-lg bg-rose-950/60 hover:bg-rose-900 text-rose-300 text-xs cursor-pointer flex items-center gap-1"><mat-icon class="text-xs !w-3.5 !h-3.5">delete</mat-icon>Usuń</button>
                  </div>
                </div>
              }
            </div>
          }
        </section>
      }
    </div>

    @if (draft(); as d) {
      <div class="fixed inset-0 z-50 flex items-center justify-center p-3 bg-slate-950/85 backdrop-blur-md" (click)="cancel()">
        <div class="w-full max-w-2xl bg-slate-900 border border-slate-800 rounded-3xl shadow-2xl flex flex-col max-h-[94vh]" (click)="$event.stopPropagation()">
          <div class="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
            <h3 class="font-bold text-white">{{ d.id ? 'Edytuj automatyzację' : 'Nowa automatyzacja' }}</h3>
            <button (click)="cancel()" class="text-slate-400 hover:text-white cursor-pointer"><mat-icon>close</mat-icon></button>
          </div>
          <div class="p-5 space-y-5 overflow-y-auto">
            <!-- NAZWA I POMIESZCZENIE -->
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div class="sm:col-span-2">
                <label class="lbl">Nazwa</label>
                <input class="field" [value]="d.name" (input)="patch({ name: val($event) })" placeholder="np. Grzejnik gdy zimno" />
              </div>
              <div>
                <label class="lbl">Pomieszczenie</label>
                <select class="field" (change)="patch({ room: val($event) || null })" aria-label="Pomieszczenie automatyzacji">
                  <option value="" [selected]="!d.room">— cały dom —</option>
                  @for (r of roomOptions(d.room); track r) { <option [value]="r" [selected]="r === d.room">{{ r }}</option> }
                </select>
              </div>
            </div>

            <!-- PRZYCISK NA PULPICIE -->
            <div class="p-3 rounded-xl bg-slate-950/60 border border-slate-800 space-y-2">
              <label class="flex items-center gap-2 cursor-pointer text-sm text-slate-200">
                <input type="checkbox" class="accent-fuchsia-500" [checked]="!!d.scene" (change)="patch(checked($event) ? { scene: { icon: defaultSceneIcon } } : { scene: null, until: null })" />
                <mat-icon class="text-sm !w-4 !h-4 text-fuchsia-400">touch_app</mat-icon>
                Pokaż przycisk na Pulpicie (sekcja Sceny)
              </label>
              @if (d.scene; as sc) {
                <div class="flex flex-wrap gap-1.5" role="group" aria-label="Ikona sceny">
                  @for (i of sceneIcons; track i.icon) {
                    <button type="button" (click)="patch({ scene: { icon: i.icon } })" [title]="i.label" [attr.aria-label]="i.label" [attr.aria-pressed]="sc.icon === i.icon"
                      class="w-9 h-9 rounded-lg border flex items-center justify-center cursor-pointer" [class]="sc.icon === i.icon ? 'bg-fuchsia-950/60 border-fuchsia-500' : 'bg-slate-900 border-slate-700 hover:border-slate-500'">
                      <mat-icon class="text-lg !w-5 !h-5" [style.color]="i.color">{{ i.icon }}</mat-icon>
                    </button>
                  }
                </div>
                <!-- AUTOMATYCZNY KONIEC SCENY -->
                <label class="flex items-center gap-2 cursor-pointer text-sm text-slate-200 pt-1">
                  <input type="checkbox" class="accent-fuchsia-500" [checked]="!!d.until" (change)="setSceneEnd(checked($event))" />
                  <mat-icon class="text-sm !w-4 !h-4 text-orange-400">timer</mat-icon>
                  Zakończ automatycznie
                </label>
                @if (d.until; as u) {
                  <div class="space-y-2 pl-6">
                    @if (u.items.length > 1) {
                      <select class="field !w-auto" (change)="patchEnd({ logic: val($event) === 'AND' ? 'AND' : 'OR' })" aria-label="Łączenie warunków końca">
                        <option value="OR" [selected]="u.logic === 'OR'">Gdy spełniony którykolwiek</option>
                        <option value="AND" [selected]="u.logic === 'AND'">Gdy spełnione wszystkie</option>
                      </select>
                    }
                    @for (c of u.items; track $index) {
                      <div class="flex flex-wrap items-center gap-2 p-2 rounded-lg bg-slate-900 border border-slate-800">
                        <app-device-select label="Czujnik końca" emptyLabel="— wybierz czujnik —" [devices]="telemetry.devices()" [value]="c.deviceId" (valueChange)="setEndDevice($index, $event)" />
                        <select class="field !w-auto" (change)="setEndAttr($index, val($event))" aria-label="Odczyt">@for (at of attrsFor(c.deviceId); track at.v) { <option [value]="at.v" [selected]="at.v === c.attribute">{{ at.label }}</option> }</select>
                        <select class="field !w-16" (change)="patchEndItem($index, { op: val($event) })" aria-label="Porównanie">@for (o of opsFor(c.attribute, true); track o.v) { <option [value]="o.v" [selected]="o.v === c.op">{{ o.label }}</option> }</select>
                        @if (attrDef(c.attribute)?.states; as st) {
                          <select class="field !w-auto" (change)="patchEndItem($index, { value: stateValue(c.attribute, val($event)) })" aria-label="Stan">
                            @for (o of st; track $index) { <option [value]="'' + o.value" [selected]="sameValue(o.value, c.value)">{{ o.label }}</option> }
                          </select>
                        } @else {
                          <input class="field !w-20" inputmode="decimal" [value]="c.value ?? ''" (input)="patchEndItem($index, { value: val($event) })" aria-label="Wartość" />
                        }
                        @if (endReading(c); as now) { <span class="text-[11px] text-slate-400">teraz {{ now }}</span> }
                        <button (click)="removeEndItem($index)" class="ml-auto text-rose-400 hover:text-rose-300 cursor-pointer" aria-label="Usuń warunek końca"><mat-icon class="text-sm !w-4 !h-4">close</mat-icon></button>
                      </div>
                    }
                    <button (click)="addEndItem()" class="text-xs text-fuchsia-400 hover:text-fuchsia-300 cursor-pointer flex items-center gap-1"><mat-icon class="text-sm !w-4 !h-4">add</mat-icon>Dodaj warunek końca</button>
                    <label class="flex items-center gap-2 text-xs text-slate-300">
                      Najdłużej <input type="number" class="field !w-20 !py-1" [min]="sceneMaxMin.min" [max]="sceneMaxMin.max" [value]="u.maxMin" (input)="patchEnd({ maxMin: num($event) })" aria-label="Limit czasu w minutach" /> min
                    </label>
                  </div>
                }
                @if (d.trigger.kind !== 'manual') {
                  <div class="text-[11px] text-slate-500">Przycisk wykonuje akcje od razu, bez sprawdzania warunków i godzin. Wyzwalacz poniżej działa dalej.</div>
                }
              }
            </div>

            <!-- WYZWALACZ -->
            <div class="space-y-2">
              <label class="lbl">Wyzwalacz</label>
              <select class="field" [value]="d.trigger.kind" (change)="setTriggerKind(val($event))">
                <option value="manual">Tylko przyciskiem (scena) lub głosem</option>
                <option value="device_state">Stan urządzenia</option>
                <option value="schedule">Harmonogram (godzina)</option>
                <option value="sun">Wschód / zachód słońca</option>
                <option value="inverter">Falownik / PV</option>
                <option value="button">Kliknięcie przycisku</option>
                <option value="motion">Czujnik ruchu / otwarcia</option>
                <option value="weather_warning">Ostrzeżenie IMGW (burza, upał…)</option>
                <option value="storm_near">Burza w pobliżu (wyładowania)</option>
                <option value="arm">Uzbrojenie / rozbrojenie domu</option>
                <option value="alarm">Alarm (włamanie)</option>
                <option value="presence">Obecność domowników (geofencing)</option>
              </select>
              @switch (d.trigger.kind) {
                @case ('motion') {
                  <div class="space-y-2">
                    <div class="flex flex-wrap gap-1.5">
                      @for (dev of motionSensors(); track dev.ieee_address) {
                        <button (click)="toggleMotionSensor(dev.ieee_address)" class="px-2.5 py-1.5 rounded-lg text-xs cursor-pointer flex items-center gap-1"
                          [class.bg-fuchsia-600]="hasMotionSensor(dev.ieee_address)" [class.text-white]="hasMotionSensor(dev.ieee_address)"
                          [class.bg-slate-800]="!hasMotionSensor(dev.ieee_address)" [class.text-slate-300]="!hasMotionSensor(dev.ieee_address)">
                          @if (isContact(dev)) {
                            <mat-icon class="text-xs !w-3.5 !h-3.5" [class.text-amber-300]="dev.contact === false">{{ dev.contact === false ? 'door_open' : 'door_front' }}</mat-icon>{{ dev.friendly_name }}
                          } @else {
                            <mat-icon class="text-xs !w-3.5 !h-3.5" [class.text-amber-300]="dev.occupancy">{{ dev.occupancy ? 'directions_run' : 'sensors' }}</mat-icon>{{ dev.friendly_name }}
                          }
                        </button>
                      }
                    </div>
                    @if (!motionSensors().length) { <div class="text-[11px] text-amber-300">Brak sparowanych czujników ruchu ani otwarcia.</div> }
                    <div appHint class="text-[11px] text-slate-500">Działa, gdy którykolwiek z zaznaczonych czujników wykryje ruch (z „brak ruchu” na „ruch”) albo otwarcie (z „zamknięte” na „otwarte”).</div>
                  </div>
                }
                @case ('button') {
                  <div class="space-y-2">
                    <app-device-select class="block" label="Przycisk" emptyLabel="— wybierz przycisk —" [devices]="buttons()" [value]="anyTrig().deviceId ?? ''" (valueChange)="setButton($event)" />
                    @if (anyTrig().deviceId) {
                      <div class="flex flex-wrap gap-1.5">
                        @for (act of buttonActions(anyTrig().deviceId); track act) {
                          <button (click)="patchTrig({ action: act })" class="px-2.5 py-1.5 rounded-lg text-xs cursor-pointer"
                            [class.bg-fuchsia-600]="anyTrig().action === act" [class.text-white]="anyTrig().action === act"
                            [class.bg-slate-800]="anyTrig().action !== act" [class.text-slate-300]="anyTrig().action !== act">{{ actionName(act) }}</button>
                        }
                      </div>
                    }
                    @if (!buttons().length) { <div class="text-[11px] text-amber-300">Brak sparowanych przycisków.</div> }
                    <div appHint class="text-[11px] text-slate-500">Każde kliknięcie tego rodzaju uruchamia automatyzację. Dla innego rodzaju kliknięcia dodaj osobną automatyzację.</div>
                  </div>
                }
                @case ('device_state') {
                  <div class="grid grid-cols-2 gap-2">
                    <app-device-select class="block col-span-2" label="Urządzenie" emptyLabel="— wybierz urządzenie —" [devices]="telemetry.devices()" [value]="anyTrig().deviceId ?? ''" (valueChange)="setStateDevice(null, $event)" />
                    <select class="field" [value]="anyTrig().attribute" (change)="setStateAttr(null, val($event))">
                      @for (at of attrsFor(anyTrig().deviceId); track at.v) { <option [value]="at.v" [selected]="at.v === anyTrig().attribute">{{ at.label }}</option> }
                    </select>
                    <div class="flex gap-2">
                      <select class="field" [value]="anyTrig().op" (change)="patchTrig({ op: val($event) })">
                        @for (o of opsFor(anyTrig().attribute); track o.v) { <option [value]="o.v" [selected]="o.v === anyTrig().op">{{ o.label }}</option> }
                      </select>
                      @if (anyTrig().op !== 'changed') {
                        @if (attrDef(anyTrig().attribute)?.states; as st) {
                          <select class="field" (change)="patchTrig({ value: stateValue(anyTrig().attribute, val($event)) })" aria-label="Stan">
                            @for (o of st; track $index) { <option [value]="'' + o.value" [selected]="sameValue(o.value, anyTrig().value)">{{ o.label }}</option> }
                          </select>
                        } @else {
                          <input class="field" [value]="anyTrig().value ?? ''" (input)="patchTrig({ value: val($event) })" placeholder="wartość" />
                        }
                      }
                    </div>
                  </div>
                }
                @case ('schedule') {
                  <div class="flex flex-wrap items-center gap-2">
                    <input type="time" class="field !w-auto" [value]="anyTrig().time" (input)="patchTrig({ time: val($event) })" />
                    <div class="flex gap-1">
                      @for (day of days; track day.v) {
                        <button (click)="toggleDay(day.v)" class="w-8 h-8 rounded-lg text-xs font-bold cursor-pointer" [class.bg-fuchsia-600]="hasDay(day.v)" [class.text-white]="hasDay(day.v)" [class.bg-slate-800]="!hasDay(day.v)" [class.text-slate-400]="!hasDay(day.v)">{{ day.l }}</button>
                      }
                    </div>
                    <span class="text-[11px] text-slate-500">(brak zaznaczenia = codziennie)</span>
                  </div>
                }
                @case ('sun') {
                  <div class="flex items-center gap-2">
                    <select class="field !w-auto" [value]="anyTrig().event" (change)="patchTrig({ event: val($event) })">
                      <option value="sunrise">Wschód słońca</option>
                      <option value="sunset">Zachód słońca</option>
                    </select>
                    <input type="number" class="field !w-24" [value]="anyTrig().offsetMin ?? 0" (input)="patchTrig({ offsetMin: num($event) })" />
                    <span class="text-[11px] text-slate-500">minut przesunięcia (− wcześniej, + później)</span>
                  </div>
                }
                @case ('weather_warning') {
                  <div class="space-y-2">
                    <div class="flex flex-wrap items-center gap-2">
                      <span class="text-[11px] text-slate-400">od stopnia</span>
                      <select class="field !w-auto" [value]="anyTrig().minLevel" (change)="patchTrig({ minLevel: num($event) })">
                        <option value="1">1 (żółte)</option>
                        <option value="2">2 (pomarańczowe)</option>
                        <option value="3">3 (czerwone)</option>
                      </select>
                      <input class="field flex-1 min-w-[10rem]" maxlength="40" [value]="anyTrig().match ?? ''" (input)="patchTrig({ match: val($event) })"
                        placeholder="tylko zjawisko, np. burz (puste = każde)" aria-label="Zjawisko" />
                    </div>
                    <span class="text-[11px] text-slate-500 block">Każde nowe ostrzeżenie IMGW dla powiatu wybranego w Pogoda → Ostrzeżenia dla domu. W treści komunikatu użyj {{ '{' }}ostrzezenie{{ '}' }}.</span>
                  </div>
                }
                @case ('alarm') {
                  <span class="text-[11px] text-slate-500 block">Gdy alarm zadziała: czujnik z ustawień alarmu (Ustawienia → Alarm) przy uzbrojonym domu. Np. włącz wszystkie światła albo obróć kamerę.</span>
                }
                @case ('arm') {
                  <div class="flex flex-wrap items-center gap-2">
                    <select class="field !w-auto" [value]="anyTrig().armed ? '1' : '0'" (change)="patchTrig({ armed: val($event) === '1' })" aria-label="Uzbrojenie">
                      <option value="1" [selected]="anyTrig().armed">Dom uzbrojony</option>
                      <option value="0" [selected]="!anyTrig().armed">Dom rozbrojony</option>
                    </select>
                    <span class="text-[11px] text-slate-500">Przycisk „Uzbrój alarm” w menu, głos („uzbrój alarm”) albo akcja innej automatyzacji. Np. uzbrojenie → włącz syrenę w kamerze.</span>
                  </div>
                }
                @case ('storm_near') {
                  <span class="text-[11px] text-slate-500 block">Raz na burzę, gdy wyładowanie jest bliżej niż promień alarmu burzowego (Pogoda → Ostrzeżenia dla domu → Burza). Następna burza — po godzinie bez wyładowań w pobliżu. W treści: {{ '{' }}burza{{ '}' }} albo {{ '{' }}odleglosc{{ '}' }}.</span>
                }
                @case ('inverter') {
                  <div class="flex gap-2">
                    <select class="field" [value]="anyTrig().metric" (change)="patchTrig({ metric: val($event) })">
                      @for (m of metrics; track m.v) { <option [value]="m.v" [selected]="m.v === anyTrig().metric">{{ m.label }}</option> }
                    </select>
                    <select class="field !w-24" [value]="anyTrig().op" (change)="patchTrig({ op: val($event) })">
                      @for (o of ops; track o.v) { <option [value]="o.v" [selected]="o.v === anyTrig().op">{{ o.label }}</option> }
                    </select>
                    @if (anyTrig().op !== 'changed') { <input class="field !w-28" [value]="anyTrig().value ?? ''" (input)="patchTrig({ value: num($event) })" placeholder="np. 1000" /> }
                  </div>
                }
                @case ('presence') {
                  <div class="flex flex-wrap items-center gap-2">
                    <select class="field !w-auto" [value]="presenceWhoVal(anyTrig().who)" (change)="setPresenceWho(val($event))" aria-label="Kto">
                      <option value="anyone">ktokolwiek</option>
                      @for (p of people(); track p.accountId) { <option [value]="p.accountId" [selected]="presenceWhoVal(anyTrig().who) === ('' + p.accountId)">{{ p.name }}</option> }
                    </select>
                    <select class="field !w-auto" [value]="anyTrig().event" (change)="patchTrig({ event: val($event) })" aria-label="Zdarzenie">
                      <option value="arrive" [selected]="anyTrig().event === 'arrive'">przyjście</option>
                      <option value="leave" [selected]="anyTrig().event === 'leave'">wyjście</option>
                      <option value="approach" [selected]="anyTrig().event === 'approach'">podjazd pod dom</option>
                    </select>
                    @if (anyTrig().event === 'approach') {
                      <label class="basis-full flex items-center gap-2 text-xs text-slate-300">
                        <span>Gdy telefon jest bliżej niż</span>
                        <input type="number" class="field !w-24" [min]="approachRadius.min" [max]="approachRadius.max" step="50" [value]="anyTrig().radiusM ?? approachRadius.default" (input)="patchTrig({ radiusM: num($event) })" />
                        <span>m od domu</span>
                      </label>
                    }
                    @if (anyTrig().event !== 'leave') {
                      <label class="basis-full flex items-center gap-2 text-xs text-slate-300">
                        <span>Tylko po nieobecności co najmniej</span>
                        <input type="number" class="field !w-20" min="0" max="1440" [value]="anyTrig().minAwayMin ?? 0" (input)="patchTrig({ minAwayMin: num($event) })" />
                        <span>min</span>
                      </label>
                    }
                    @if (anyTrig().event === 'approach') {
                      <span class="basis-full text-[11px] text-slate-500">Działa z GPS telefonu. Godziny ustawisz niżej w harmonogramie zadziałania, a „tylko po zmroku” w warunkach.</span>
                      @if (!homeLocated()) { <span class="basis-full text-[11px] text-amber-300">Najpierw ustaw położenie domu: Ustawienia → Obecność.</span> }
                      @if (notSharing(); as names) { <span class="basis-full text-[11px] text-amber-300">Bez udostępniania pozycji w aplikacji nie zadziała: {{ names }}.</span> }
                    } @else {
                      <span class="basis-full text-[11px] text-slate-500">„ktokolwiek”: przyjście po pustym domu / wyjście ostatniej osoby.</span>
                    }
                    @if (!presenceConfigured()) { <span class="basis-full text-[11px] text-amber-300">Najpierw ustaw podsieć domową: Ustawienia → Obecność.</span> }
                  </div>
                }
              }
            </div>

            @if (d.trigger.kind !== 'manual') {
            <!-- WARUNKI -->
            <div class="space-y-2">
              <div class="flex items-center justify-between">
                <label class="lbl !mb-0">Warunki (strażniki)</label>
                <div class="flex items-center gap-2">
                  <button (click)="setLogic('AND')" class="px-2 py-1 rounded text-xs font-bold cursor-pointer" [class.bg-fuchsia-600]="d.conditions.logic==='AND'" [class.text-white]="d.conditions.logic==='AND'" [class.bg-slate-800]="d.conditions.logic!=='AND'" [class.text-slate-400]="d.conditions.logic!=='AND'">Wszystkie (AND)</button>
                  <button (click)="setLogic('OR')" class="px-2 py-1 rounded text-xs font-bold cursor-pointer" [class.bg-fuchsia-600]="d.conditions.logic==='OR'" [class.text-white]="d.conditions.logic==='OR'" [class.bg-slate-800]="d.conditions.logic!=='OR'" [class.text-slate-400]="d.conditions.logic!=='OR'">Dowolny (OR)</button>
                </div>
              </div>
              @for (c of d.conditions.items; track $index) {
                <div class="flex flex-wrap items-center gap-2 p-2 rounded-lg bg-slate-950/60 border border-slate-800">
                  <select class="field !w-auto" [value]="c.kind" (change)="setCondKind($index, val($event))">
                    <option value="device_state">Urządzenie</option>
                    <option value="inverter">Falownik</option>
                    <option value="time_between">Przedział czasu</option>
                    <option value="sun">Słońce</option>
                    <option value="presence">Obecność</option>
                  </select>
                  @switch (c.kind) {
                    @case ('device_state') {
                      <app-device-select label="Urządzenie" [devices]="telemetry.devices()" [value]="anyC(c).deviceId ?? ''" (valueChange)="setStateDevice($index, $event)" />
                      <select class="field !w-auto" [value]="anyC(c).attribute" (change)="setStateAttr($index, val($event))">@for (at of attrsFor(anyC(c).deviceId); track at.v) { <option [value]="at.v" [selected]="at.v === anyC(c).attribute">{{ at.label }}</option> }</select>
                      <select class="field !w-16" [value]="anyC(c).op" (change)="patchCond($index, { op: val($event) })">@for (o of opsFor(anyC(c).attribute, true); track o.v) { <option [value]="o.v" [selected]="o.v === anyC(c).op">{{ o.label }}</option> }</select>
                      @if (attrDef(anyC(c).attribute)?.states; as st) {
                        <select class="field !w-auto" (change)="patchCond($index, { value: stateValue(anyC(c).attribute, val($event)) })" aria-label="Stan">
                          @for (o of st; track $index) { <option [value]="'' + o.value" [selected]="sameValue(o.value, anyC(c).value)">{{ o.label }}</option> }
                        </select>
                      } @else {
                        <input class="field !w-24" [value]="anyC(c).value ?? ''" (input)="patchCond($index, { value: val($event) })" placeholder="wartość" />
                      }
                    }
                    @case ('inverter') {
                      <select class="field !w-auto" [value]="anyC(c).metric" (change)="patchCond($index, { metric: val($event) })">@for (m of metrics; track m.v) { <option [value]="m.v" [selected]="m.v === anyC(c).metric">{{ m.label }}</option> }</select>
                      <select class="field !w-16" [value]="anyC(c).op" (change)="patchCond($index, { op: val($event) })">@for (o of ops; track o.v) { <option [value]="o.v" [selected]="o.v === anyC(c).op">{{ o.label }}</option> }</select>
                      <input class="field !w-24" [value]="anyC(c).value ?? ''" (input)="patchCond($index, { value: num($event) })" placeholder="np. 50" />
                    }
                    @case ('time_between') {
                      <input type="time" class="field !w-auto" [value]="anyC(c).from" (input)="patchCond($index, { from: val($event) })" />
                      <span class="text-slate-400 text-xs">do</span>
                      <input type="time" class="field !w-auto" [value]="anyC(c).to" (input)="patchCond($index, { to: val($event) })" />
                    }
                    @case ('sun') {
                      <select class="field !w-auto" (change)="patchCond($index, { is: val($event) })" aria-label="Pora dnia">
                        <option value="dark" [selected]="anyC(c).is === 'dark'">po zachodzie (ciemno, do wschodu)</option>
                        <option value="light" [selected]="anyC(c).is === 'light'">za dnia (od wschodu do zachodu)</option>
                      </select>
                      <span class="text-slate-400 text-xs">zapas</span>
                      <input type="number" min="-180" max="180" step="5" class="field !w-20" [value]="anyC(c).offsetMin ?? 0" (input)="patchCond($index, { offsetMin: num($event) })" aria-label="Zapas w minutach" />
                      <span class="text-slate-400 text-xs">min</span>
                      <span class="basis-full text-[11px] text-slate-500">Zapas wydłuża ciemność: 30 = „ciemno” już 30 min przed zachodem i jeszcze 30 min po wschodzie (ujemny skraca). Godziny słońca liczone dla lokalizacji z ustawień automatyzacji.</span>
                    }
                    @case ('presence') {
                      <select class="field !w-auto" [value]="presenceWhoVal(anyC(c).who)" (change)="setPresenceCondWho($index, val($event))" aria-label="Kto">
                        <option value="anyone">ktokolwiek</option>
                        @for (p of people(); track p.accountId) { <option [value]="p.accountId" [selected]="presenceWhoVal(anyC(c).who) === ('' + p.accountId)">{{ p.name }}</option> }
                      </select>
                      <select class="field !w-auto" [value]="anyC(c).state" (change)="patchCond($index, { state: val($event) })" aria-label="Stan">
                        <option value="home" [selected]="anyC(c).state === 'home'">w domu</option>
                        <option value="away" [selected]="anyC(c).state === 'away'">poza domem</option>
                      </select>
                    }
                  }
                  <button (click)="removeCond($index)" class="ml-auto text-rose-400 hover:text-rose-300 cursor-pointer"><mat-icon class="text-sm !w-4 !h-4">close</mat-icon></button>
                </div>
              }
              <button (click)="addCond()" class="text-xs text-fuchsia-400 hover:text-fuchsia-300 cursor-pointer flex items-center gap-1"><mat-icon class="text-sm !w-4 !h-4">add</mat-icon>Dodaj warunek</button>
            </div>
            }

            <!-- AKCJE -->
            <div class="space-y-2">
              <label class="lbl">Akcje (kilka = scena)</label>
              @for (act of d.actions; track $index) {
                <div class="flex flex-wrap items-center gap-2 p-2 rounded-lg bg-slate-950/60 border border-slate-800">
                  <select class="field !w-auto" [value]="act.kind" (change)="setActKind($index, val($event))">
                    <option value="device_command" [selected]="act.kind === 'device_command'">Steruj urządzeniem</option>
                    <option value="notification" [selected]="act.kind === 'notification'">Powiadomienie</option>
                    @if (ptzCameras().length) { <option value="cctv_ptz" [selected]="act.kind === 'cctv_ptz'">Obróć kamerę</option> }
                    <option value="announce" [selected]="act.kind === 'announce'">Powiedz na telewizorze</option>
                    <option value="arm" [selected]="act.kind === 'arm'">Uzbrój / rozbrój dom</option>
                    @if (roomsSvc.floors().length) { <option value="floor_power" [selected]="act.kind === 'floor_power'">Całe piętro</option> }
                    @if (alarmCameras().length) { <option value="cctv_alarm" [selected]="act.kind === 'cctv_alarm'">Alarm dźwiękowy kamery</option> }
                    @if (photoCameras().length) { <option value="telegram_photo" [selected]="act.kind === 'telegram_photo'">Zdjęcie z kamery na Telegram</option> }
                  </select>
                  @if (act.kind === 'telegram_photo') {
                    @for (c of photoCameras(); track c.id) {
                      <label class="flex items-center gap-1 text-xs text-slate-200">
                        <input type="checkbox" class="accent-sky-500" [checked]="(anyA(act).cameraIds ?? []).includes(c.id)" (change)="togglePhotoCam($index, c.id, checked($event))" />{{ c.name }}
                      </label>
                      @if ((anyA(act).cameraIds ?? []).includes(c.id)) {
                        <button type="button" (click)="calibrateTelegram($index, c.id)" class="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] text-white flex items-center gap-1 cursor-pointer" [title]="'Moment zdjęcia: ' + c.name">
                          <mat-icon class="text-sm !w-3.5 !h-3.5 text-sky-400">tune</mat-icon>{{ momentLabel(anyA(act).offsets?.[c.id]) }}
                        </button>
                      }
                    }
                    <input class="field flex-1 min-w-[12rem]" maxlength="200" [value]="anyA(act).caption ?? ''" (input)="patchAct($index, { caption: val($event) })"
                      placeholder="Podpis (opcjonalnie), np. Ktoś przy bramie" aria-label="Podpis zdjęcia" />
                  }
                  @if (act.kind === 'floor_power') {
                    <select class="field !w-auto" [value]="anyA(act).on ? '1' : '0'" (change)="patchAct($index, { on: val($event) === '1' })" aria-label="Włącz albo wyłącz">
                      <option value="0" [selected]="!anyA(act).on">Wyłącz</option>
                      <option value="1" [selected]="anyA(act).on">Włącz</option>
                    </select>
                    <select class="field !w-auto" [value]="anyA(act).what" (change)="patchAct($index, { what: val($event) })" aria-label="Co na piętrze">
                      <option value="lights" [selected]="anyA(act).what !== 'all'">światła</option>
                      <option value="all" [selected]="anyA(act).what === 'all'">wszystkie urządzenia</option>
                    </select>
                    <span class="text-xs text-slate-400">na piętrze</span>
                    <select class="field !w-auto" [value]="anyA(act).floor" (change)="patchAct($index, { floor: val($event) })" aria-label="Piętro">
                      <option value="">— piętro —</option>
                      @for (f of roomsSvc.floors(); track f.name) { <option [value]="f.name" [selected]="f.name === anyA(act).floor">{{ f.name }} ({{ f.rooms.length }})</option> }
                    </select>
                    @if (anyA(act).what === 'all') {
                      <span class="text-[11px] text-slate-500 basis-full">Gniazdka, przełączniki, wentylatory i telewizory z pomieszczeń piętra — bez pieca i styczników (DIN).</span>
                    }
                  }
                  @if (act.kind === 'arm') {
                    <select class="field !w-auto" [value]="anyA(act).armed ? '1' : '0'" (change)="patchAct($index, { armed: val($event) === '1' })" aria-label="Uzbrojenie">
                      <option value="1" [selected]="anyA(act).armed">Uzbrój dom</option>
                      <option value="0" [selected]="!anyA(act).armed">Rozbrój dom</option>
                    </select>
                  }
                  @if (act.kind === 'cctv_alarm') {
                    <select class="field !w-auto" [value]="anyA(act).cameraId" (change)="patchAct($index, { cameraId: val($event) })" aria-label="Kamera z alarmem">
                      <option value="">— kamera —</option>
                      @for (c of alarmCameras(); track c.id) { <option [value]="c.id" [selected]="c.id === anyA(act).cameraId">{{ c.name }}</option> }
                    </select>
                    <select class="field !w-auto" [value]="anyA(act).on ? '1' : '0'" (change)="patchAct($index, { on: val($event) === '1' })" aria-label="Włącz albo wyłącz alarm">
                      <option value="1" [selected]="anyA(act).on">Włącz</option>
                      <option value="0" [selected]="!anyA(act).on">Wyłącz</option>
                    </select>
                    <span class="text-[11px] text-slate-500 basis-full">{{ alarmHint(anyA(act).cameraId) }}</span>
                  }
                  @if (act.kind === 'announce') {
                    <input class="field flex-1 min-w-[12rem]" maxlength="400" [value]="anyA(act).text ?? ''" (input)="patchAct($index, { text: val($event) })"
                      placeholder="Np. Pranie skończone" aria-label="Treść komunikatu" />
                    <span class="text-[11px] text-slate-500 basis-full">Mówi na telewizorach wybranych wyżej w Komunikatach głosowych. Wstawki:
                      @for (tv of textVars(d.trigger.kind); track tv.v) {
                        <button type="button" class="text-fuchsia-300 hover:text-fuchsia-200 cursor-pointer mr-1" [title]="tv.label" (click)="patchAct($index, { text: ((anyA(act).text ?? '') + ' ' + tv.v).trim() })">{{ tv.v }}</button>
                      }
                    </span>
                  } @else if (act.kind === 'cctv_ptz') {
                    <select class="field !w-auto" [value]="anyA(act).cameraId" (change)="setPtzCamera($index, val($event))" aria-label="Kamera">
                      <option value="">— kamera —</option>
                      @for (c of ptzCameras(); track c.id) { <option [value]="c.id" [selected]="c.id === anyA(act).cameraId">{{ c.name }}</option> }
                    </select>
                    <select class="field !w-auto" [value]="anyA(act).op" (change)="patchAct($index, { op: val($event), target: '', snapshotOffsetMs: undefined })" aria-label="Polecenie">
                      @for (o of ptzOps; track o) { <option [value]="o" [selected]="o === anyA(act).op">{{ ptzOpLabels[o] }}</option> }
                    </select>
                    @if (anyA(act).op === 'preset' || anyA(act).op === 'tour') {
                      <select class="field !w-auto" [value]="anyA(act).target" (change)="patchAct($index, { target: val($event), snapshotOffsetMs: undefined })" aria-label="Pozycja albo trasa">
                        <option value="">— {{ anyA(act).op === 'tour' ? 'trasa' : 'pozycja' }} —</option>
                        @for (o of ptzTargets(anyA(act).cameraId, anyA(act).op); track o.id) { <option [value]="o.id" [selected]="o.id === anyA(act).target">{{ o.name }}</option> }
                      </select>
                    }
                    @if (anyA(act).op === 'preset') {
                      <label class="basis-full flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                        <input type="checkbox" class="accent-fuchsia-500" [checked]="(anyA(act).returnAfterSec ?? 0) > 0" (change)="patchAct($index, { returnAfterSec: checked($event) ? 60 : 0 })" />
                        potem wróć do pozycji domowej
                        @if ((anyA(act).returnAfterSec ?? 0) > 0) {
                          po <input type="number" min="5" max="86400" class="field !w-20 !py-1" [value]="anyA(act).returnAfterSec" (input)="patchAct($index, { returnAfterSec: num($event) })" aria-label="Sekundy do powrotu" /> s
                          <span class="text-slate-500">{{ d.trigger.kind === 'motion' ? '(liczone od ostatniego ruchu)' : '' }}</span>
                        }
                      </label>
                      <label class="basis-full flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                        <input type="checkbox" class="accent-fuchsia-500" [checked]="anyA(act).snapshot === true" (change)="patchAct($index, { snapshot: checked($event) })" />
                        zrób zdjęcie po dojechaniu
                        <span class="text-slate-500">(np. kto wchodzi drzwiami; pokaże się w okienku na Pulpicie)</span>
                      </label>
                      @if (anyA(act).snapshot === true && anyA(act).cameraId && anyA(act).target) {
                        <button type="button" (click)="calibratePtz($index)" class="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] text-white flex items-center gap-1 cursor-pointer" title="Zobacz klatki sprzed i po wyzwoleniu i wybierz właściwą">
                          <mat-icon class="text-sm !w-3.5 !h-3.5 text-fuchsia-400">tune</mat-icon>{{ momentLabel(anyA(act).snapshotOffsetMs) }}
                        </button>
                      }
                    }
                  } @else if (act.kind === 'device_command') {
                    <app-device-select label="Urządzenie" [devices]="telemetry.devices()" [value]="anyA(act).deviceId ?? ''" (valueChange)="setActDevice($index, $event)" />
                    @if (fanFieldsOf(anyA(act).deviceId); as fields) {
                      <select class="field !w-auto" [value]="fanCmdMode(act)" (change)="setFanCmd($index, val($event))" aria-label="Co zrobić">
                        <option value="on">Włącz</option>
                        <option value="off">Wyłącz</option>
                        <option value="set">Tylko ustaw</option>
                      </select>
                      @if (fanCmdMode(act) !== 'off') {
                        @for (f of fields; track f.attr) {
                          <select class="field !w-auto" (change)="setFanField($index, f, val($event))" [attr.aria-label]="f.label">
                            <option value="" [selected]="fanVal(act, f.attr) === ''">{{ f.label }}: bez zmian</option>
                            @for (o of f.options; track o.value) { <option [value]="'' + o.value" [selected]="fanVal(act, f.attr) === '' + o.value">{{ f.label }}: {{ o.label }}</option> }
                          </select>
                        }
                      }
                    } @else if (isValve(anyA(act).deviceId)) {
                      <select class="field !w-auto" [value]="cmdMode(act)" (change)="setCmd($index, val($event))">
                        <option value="on">Otwórz</option>
                        <option value="off">Zamknij</option>
                        <option value="timed">Otwórz na (min)</option>
                      </select>
                      @if (cmdMode(act) === 'timed') { <input type="number" min="1" max="1440" class="field !w-20" [value]="timedVal(act)" (input)="setTimed($index, num($event))" aria-label="Minuty" /> }
                    } @else {
                      <select class="field !w-auto" [value]="cmdMode(act)" (change)="setCmd($index, val($event))">
                        <option value="on">Włącz</option>
                        <option value="off">Wyłącz</option>
                        <option value="setpoint">Nastawa °C</option>
                      </select>
                      @if (cmdMode(act) === 'setpoint') { <input type="number" class="field !w-20" [value]="setpointVal(act)" (input)="setSetpoint($index, num($event))" /> }
                    }
                  } @else if (act.kind === 'notification') {
                    <select class="field !w-auto" [value]="anyA(act).level" (change)="patchAct($index, { level: val($event) })"><option value="info">Info</option><option value="warning">Ostrzeżenie</option><option value="critical">Krytyczne</option></select>
                    <input class="field !w-auto flex-1" [value]="anyA(act).subject" (input)="patchAct($index, { subject: val($event) })" placeholder="Tytuł" />
                    <input class="field !w-auto flex-1" [value]="anyA(act).message" (input)="patchAct($index, { message: val($event) })" placeholder="Treść" />
                  }
                  <button (click)="removeAct($index)" class="ml-auto text-rose-400 hover:text-rose-300 cursor-pointer"><mat-icon class="text-sm !w-4 !h-4">close</mat-icon></button>
                  <!-- Opóźnienie: np. zgaś światło 60 s po zamknięciu drzwi -->
                  <label class="basis-full flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                    <input type="checkbox" class="accent-fuchsia-500" [checked]="(act.delaySec ?? 0) > 0" (change)="patchAct($index, { delaySec: checked($event) ? 60 : 0 })" />
                    wykonaj z opóźnieniem
                    @if ((act.delaySec ?? 0) > 0) {
                      po <input type="number" min="1" max="86400" class="field !w-20 !py-1" [value]="act.delaySec" (input)="patchAct($index, { delaySec: num($event) })" aria-label="Opóźnienie w sekundach" /> s
                      <span class="text-slate-500">{{ delayHint(d.trigger.kind) }}</span>
                    }
                  </label>
                </div>
              }
              <button (click)="addAct()" class="text-xs text-fuchsia-400 hover:text-fuchsia-300 cursor-pointer flex items-center gap-1"><mat-icon class="text-sm !w-4 !h-4">add</mat-icon>Dodaj akcję</button>
            </div>

            @if (d.trigger.kind !== 'manual') {
            <!-- HARMONOGRAM ZADZIAŁANIA -->
            <div class="space-y-2">
              <label class="lbl">Kiedy działa</label>
              <div class="flex items-center gap-2">
                <button (click)="setWindowMode('always')" class="px-2.5 py-1 rounded text-xs font-bold cursor-pointer" [class.bg-fuchsia-600]="d.active?.mode !== 'window'" [class.text-white]="d.active?.mode !== 'window'" [class.bg-slate-800]="d.active?.mode === 'window'" [class.text-slate-400]="d.active?.mode === 'window'">Zawsze</button>
                <button (click)="setWindowMode('window')" class="px-2.5 py-1 rounded text-xs font-bold cursor-pointer" [class.bg-fuchsia-600]="d.active?.mode === 'window'" [class.text-white]="d.active?.mode === 'window'" [class.bg-slate-800]="d.active?.mode !== 'window'" [class.text-slate-400]="d.active?.mode !== 'window'">W wybranych godzinach i dniach</button>
              </div>
              @if (d.active?.mode === 'window') {
                <div class="flex flex-wrap items-center gap-2 p-2 rounded-lg bg-slate-950/60 border border-slate-800">
                  <span class="text-slate-400 text-xs">od</span>
                  <input type="time" class="field !w-auto" [value]="d.active!.from" (input)="patchWindow({ from: val($event) })" aria-label="Od godziny" />
                  <span class="text-slate-400 text-xs">do</span>
                  <input type="time" class="field !w-auto" [value]="d.active!.to" (input)="patchWindow({ to: val($event) })" aria-label="Do godziny" />
                  <div class="flex gap-1">
                    @for (day of days; track day.v) {
                      <button (click)="toggleWindowDay(day.v)" class="w-8 h-8 rounded-lg text-xs font-bold cursor-pointer" [class.bg-fuchsia-600]="d.active!.days.includes(day.v)" [class.text-white]="d.active!.days.includes(day.v)" [class.bg-slate-800]="!d.active!.days.includes(day.v)" [class.text-slate-400]="!d.active!.days.includes(day.v)">{{ day.l }}</button>
                    }
                  </div>
                  <span class="text-[11px] text-slate-500 basis-full">Brak zaznaczonych dni = codziennie. Okno przez północ (np. 22:00–06:00) liczy się do dnia, w którym się zaczyna. Takie same godziny = cała doba w wybrane dni.</span>
                </div>
              }
            </div>

            <label class="flex items-center gap-2 cursor-pointer text-sm text-slate-300">
              <input type="checkbox" class="accent-rose-500" [checked]="d.armedOnly === true" (change)="patch({ armedOnly: checked($event) })" />
              <mat-icon class="text-sm !w-4 !h-4 text-rose-400">shield</mat-icon>
              Tylko gdy dom uzbrojony
              <span class="text-[11px] text-slate-500">(przycisk „Uzbrój alarm” w menu albo głosem)</span>
            </label>

            @if (showCancelOnRevert(d)) {
              <label class="flex items-start gap-2 cursor-pointer text-sm text-slate-300">
                <input type="checkbox" class="accent-fuchsia-500 mt-0.5" [checked]="effectiveCancelOnRevert(d)" (change)="patch({ cancelOnRevert: checked($event) })" />
                <mat-icon class="text-sm !w-4 !h-4 text-fuchsia-400 mt-0.5">timer_off</mat-icon>
                <span>
                  Anuluj akcję z opóźnieniem, jeśli stan wróci wcześniej
                  <span class="block text-[11px] text-slate-500">np. komunikat odezwie się tylko, gdy drzwi zostaną otwarte przez całe opóźnienie. Wyłącz, by akcja (np. zdjęcie przy uzbrojeniu) wykonała się mimo szybkiego zamknięcia.</span>
                </span>
              </label>
            }

            <div class="flex items-center gap-2">
              <label class="lbl !mb-0">Odstęp między odpaleniami (s)</label>
              <input type="number" class="field !w-24" [value]="d.cooldownSec ?? 30" (input)="patch({ cooldownSec: num($event) })" />
            </div>
            }

            @if (error()) { <div class="text-rose-400 text-sm">{{ error() }}</div> }
          </div>
          <div class="px-5 py-4 border-t border-slate-800 flex justify-end gap-2">
            <button (click)="cancel()" class="btn-secondary">Anuluj</button>
            <button (click)="save()" [disabled]="saving()" class="btn-primary">{{ saving() ? 'Zapisywanie…' : 'Zapisz' }}</button>
          </div>
        </div>
      </div>
    }

    @if (heatingOpen()) {
      @defer (on immediate) {
        <app-heating-modal [controller]="heatingSel()" [status]="heatingSel() ? statusOf(heatingSel()!.id) : null" (closed)="heatingOpen.set(false)" (changed)="loadTemplates()" />
      }
    }
    @if (linkOpen()) {
      @defer (on immediate) {
        <app-switch-link-modal [link]="linkSel()" (closed)="linkOpen.set(false)" (changed)="loadTemplates()" />
      }
    }
  `,
  styles: [
    `.lbl { display:block; font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:.05em; color:#94a3b8; margin-bottom:.35rem; }
     .field { width:100%; background:#020617; border:1px solid #334155; border-radius:.6rem; padding:.45rem .6rem; color:#e2e8f0; font-size:.85rem; }
     .field:focus { outline:none; border-color:#a855f7; }
     .btn-primary { background:#c026d3; color:#fff; font-weight:700; font-size:.85rem; padding:.5rem 1rem; border-radius:.75rem; cursor:pointer; }
     .btn-primary:disabled { opacity:.5; cursor:default; }
     .btn-secondary { background:#1e293b; color:#cbd5e1; font-size:.85rem; padding:.5rem 1rem; border-radius:.75rem; cursor:pointer; }`,
  ],
})
export class AutomationsView {
  readonly telemetry = inject(Telemetry);
  private readonly http = inject(HttpClient);
  private readonly confirmDlg = inject(ConfirmDialog);
  readonly unassignedCount = computed(() => this.automations().filter((a) => !a.room).length);

  /** Pomieszczenia z nazw automatyzacji: najpierw propozycje, po potwierdzeniu zapis. */
  async assignRoomsByName(): Promise<void> {
    type Res = { assigned: { id: string; name: string; room: string }[] };
    try {
      const preview = await firstValueFrom(this.http.post<Res>('/api/rooms/assign-automations', { apply: false }));
      if (!preview.assigned.length) {
        await this.confirmDlg.ask({
          title: 'Brak propozycji',
          message: 'Żadna nazwa automatyzacji bez pomieszczenia nie zawiera nazwy pomieszczenia z Ustawień. Przypisz je ręcznie w edytorze.',
          confirmLabel: 'OK',
          icon: 'meeting_room',
        });
        return;
      }
      const ok = await this.confirmDlg.ask({
        title: `Przypisać pomieszczenia (${preview.assigned.length})?`,
        message: preview.assigned.map((x) => `${x.name} → ${x.room}`).join('\n'),
        confirmLabel: 'Przypisz',
        icon: 'meeting_room',
      });
      if (!ok) return;
      await firstValueFrom(this.http.post<Res>('/api/rooms/assign-automations', { apply: true }));
      await this.load();
    } catch {
      this.error.set('Nie udało się przypisać pomieszczeń.');
    }
  }
  private readonly cctv = inject(CctvCameras);
  private readonly calibrator = inject(SnapshotCalibrator);
  /** Kamery obrotowe do akcji „Obróć kamerę”. */
  readonly ptzCameras = computed(() => this.cctv.cameras().filter((c) => c.ptz));
  /** Kamery z alarmem dźwiękowym (odstraszanie albo wyjście alarmowe). */
  readonly alarmCameras = computed(() => this.cctv.cameras().filter((c) => cameraAlarmKind(c)));
  readonly photoCameras = computed(() => this.cctv.cameras().filter((c) => c.enabled !== false));

  togglePhotoCam(i: number, id: string, on: boolean): void {
    this.set((d) => {
      const act = d.actions[i] as { cameraIds?: string[] };
      const ids = new Set(act.cameraIds ?? []);
      if (on) ids.add(id);
      else ids.delete(id);
      act.cameraIds = [...ids];
    });
  }
  momentLabel(ms: number | undefined): string {
    return ms === undefined ? 'Kalibruj moment' : offsetLabel(ms);
  }

  /** Moment zdjęcia: klatki sprzed i po wyzwoleniu tej automatyzacji (warunki i godziny są przy tym pomijane). */
  private calibrate(i: number, cameraId: string, current: number | undefined, ptz?: { preset: string; returnHome: boolean }): Promise<number | null | undefined> {
    const d = this.draft();
    const t = d?.trigger;
    const name = (id: string) => this.telemetry.devices().find((x) => x.ieee_address === id)?.friendly_name ?? 'urządzenie';
    let watch: CalibrationWatch = { kind: 'manual' };
    let triggerName = 'wyzwolenie przyciskiem';
    if (t?.kind === 'motion' && t.deviceIds.length) {
      watch = { kind: 'sensors', deviceIds: [...t.deviceIds] };
      triggerName = t.deviceIds.map(name).join(', ');
    } else if (t?.kind === 'device_state' && t.deviceId && t.op !== 'changed') {
      watch = { kind: 'state', deviceId: t.deviceId, attribute: t.attribute, op: t.op, value: t.value };
      triggerName = name(t.deviceId);
    }
    return this.calibrator.open({
      cameraName: this.cctv.cameras().find((c) => c.id === cameraId)?.name ?? 'kamera',
      triggerName,
      current: current ?? null,
      request: { cameraId, watch, delaySec: Number(d?.actions[i]?.delaySec ?? 0), ...ptz },
    });
  }

  async calibrateTelegram(i: number, cameraId: string): Promise<void> {
    const act = this.draft()?.actions[i];
    if (act?.kind !== 'telegram_photo') return;
    const ms = await this.calibrate(i, cameraId, act.offsets?.[cameraId]);
    if (ms === undefined) return;
    const offsets = { ...act.offsets };
    if (ms === null) delete offsets[cameraId];
    else offsets[cameraId] = ms;
    this.patchAct(i, { offsets });
  }

  async calibratePtz(i: number): Promise<void> {
    const act = this.draft()?.actions[i];
    if (act?.kind !== 'cctv_ptz') return;
    const ms = await this.calibrate(i, act.cameraId, act.snapshotOffsetMs, { preset: act.target ?? '', returnHome: (act.returnAfterSec ?? 0) > 0 });
    if (ms !== undefined) this.patchAct(i, { snapshotOffsetMs: ms ?? undefined });
  }

  alarmHint(id: string): string {
    const c = this.cctv.cameras().find((x) => x.id === id);
    if (!c) return '';
    const prefix = 'Przy uzbrojonym domu tego nie potrzebujesz: alarm sam włącza kamery zaznaczone w Ustawieniach serwera → Alarm, a rozbrojenie je wycisza. ';
    return prefix + (cameraAlarmKind(c) === 'deterrent'
      ? 'Włącza odstraszanie — kamera sama zawyje i błyśnie światłem, gdy wykryje ruch albo człowieka (dźwięk, czas i rodzaj ustawisz w CCTV → ustawienia kamery). Nie da się jej kazać zawyć od razu.'
      : 'Przełącza wyjście alarmowe kamery (przekaźnik). Zadziała tylko z podłączoną do kamery syreną. Wyłącz po czasie: druga akcja „Wyłącz” z opóźnieniem.');
  }
  readonly ptzOps: PtzActionOp[] = ['preset', 'tour', 'stop_tour', 'home'];
  readonly ptzOpLabels = PTZ_OP_LABELS;
  private readonly ptzStates = signal<Record<string, PtzState>>({});

  readonly automations = signal<Automation[]>([]);
  /** Osoby (konta) do wyboru w wyzwalaczu/warunku „obecność”. */
  readonly people = signal<{ accountId: number; name: string; sharing: boolean }[]>([]);
  readonly presenceConfigured = signal(false);
  readonly homeLocated = signal(false);
  readonly approachRadius = APPROACH_RADIUS_M;
  /** Osoby z wyzwalacza, których telefon nie podaje pozycji („ktokolwiek”: tylko gdy nikt nie podaje). */
  readonly notSharing = computed(() => {
    const t = this.draft()?.trigger;
    if (t?.kind !== 'presence') return '';
    if (t.who === 'anyone') return this.people().some((p) => p.sharing) ? '' : 'nikt nie udostępnia';
    return this.people().filter((p) => p.accountId === t.who && !p.sharing).map((p) => p.name).join(', ');
  });
  readonly roomsSvc = inject(Rooms);
  /** Zwinięte sekcje pomieszczeń (klucz: nazwa pomieszczenia, '' = Cały dom). Domyślnie rozwinięte. */
  readonly collapsedRooms = signal<Set<string>>(new Set());
  /**
   * Automatyzacje pogrupowane w sekcje po pomieszczeniach: nazwane pokoje alfabetycznie (pl),
   * na końcu „Cały dom” (reguły bez pomieszczenia). Każda nowa reguła trafia do swojej sekcji,
   * więc jest zawsze widoczna (bez filtra, który potrafił ją ukryć).
   */
  readonly automationGroups = computed(() => {
    const groups = new Map<string, Automation[]>();
    for (const a of this.automations()) {
      const key = a.room ?? '';
      const arr = groups.get(key);
      if (arr) arr.push(a);
      else groups.set(key, [a]);
    }
    const keys = [...groups.keys()].sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b, 'pl')));
    return keys.map((room) => ({ room, label: room || 'Cały dom', items: groups.get(room)! }));
  });
  isRoomCollapsed(room: string): boolean {
    return this.collapsedRooms().has(room);
  }
  toggleRoom(room: string): void {
    this.collapsedRooms.update((s) => {
      const next = new Set(s);
      next.has(room) ? next.delete(room) : next.add(room);
      return next;
    });
  }
  /** Pomieszczenia z ustawień + bieżące, gdyby go na liście nie było. */
  roomOptions(current: string | null | undefined): string[] {
    const list = this.roomsSvc.list();
    return current && !list.includes(current) ? [...list, current] : list;
  }
  readonly draft = signal<Automation | null>(null);
  private readonly assistant = inject(Assistant);
  readonly aiDrafts = signal<AutomationDraft[]>([]);
  /** Szkic AI otwarty w edytorze — znika z listy dopiero po zapisaniu. */
  private aiDraftId: string | null = null;
  private readonly openRequested = effect(() => {
    const id = this.assistant.draftToOpen();
    if (!id) return;
    untracked(() => void this.loadDrafts().then(() => {
      this.assistant.draftToOpen.set(null);
      const x = this.aiDrafts().find((d) => d.id === id);
      if (x) this.openDraft(x);
    }));
  });
  readonly saving = signal(false);
  readonly error = signal<string | null>(null);

  readonly ops = OPS;
  readonly metrics = METRICS;
  readonly days = DAYS;

  readonly heating = signal<HeatingController[]>([]);
  /** Koniec trybu kominka (null = nie działa) — znacznik na przycisku „Piec”. */
  readonly fireplaceUntil = signal<string | null>(null);
  readonly heatingStatus = signal<HeatingStatus[]>([]);
  readonly heatingOpen = signal(false);
  readonly heatingSel = signal<HeatingController | null>(null);
  readonly links = signal<SwitchLink[]>([]);
  readonly linkOpen = signal(false);
  readonly linkSel = signal<SwitchLink | null>(null);

  constructor() {
    void this.load();
    void this.loadTemplates();
    void this.roomsSvc.load();
    // Stan pieców odświeżany na bieżąco, gdy zakładka jest otwarta
    if (isPlatformBrowser(inject(PLATFORM_ID))) {
      const timer = setInterval(() => void this.loadHeating(), 10_000);
      inject(DestroyRef).onDestroy(() => clearInterval(timer));
    }
  }

  async loadTemplates(): Promise<void> {
    await Promise.all([this.loadHeating(), this.loadLinks()]);
  }
  private async loadHeating(): Promise<void> {
    try {
      const res = await firstValueFrom(this.http.get<{ controllers: HeatingController[]; statuses: HeatingStatus[]; fireplace?: FireplaceMode }>('/api/heating'));
      this.heating.set(res.controllers ?? []);
      const f = res.fireplace;
      this.fireplaceUntil.set(f?.active && f.until && Date.parse(f.until) > Date.now() ? f.until : null);
      this.heatingStatus.set(res.statuses ?? []);
      // Otwarte okienko dostaje świeży obiekt regulatora (np. po zmianie trybu)
      const sel = this.heatingSel();
      if (sel) this.heatingSel.set(res.controllers.find((c) => c.id === sel.id) ?? sel);
    } catch {
      // brak połączenia — zostają poprzednie dane
    }
  }
  private async loadLinks(): Promise<void> {
    try {
      const res = await firstValueFrom(this.http.get<{ links: SwitchLink[] }>('/api/switch-links'));
      this.links.set(res.links ?? []);
    } catch {
      // jw.
    }
  }
  statusOf(id: string): HeatingStatus | null {
    return this.heatingStatus().find((s) => s.id === id) ?? null;
  }
  openHeating(h: HeatingController | null): void {
    this.heatingSel.set(h);
    this.heatingOpen.set(true);
  }
  openLink(l: SwitchLink | null): void {
    this.linkSel.set(l);
    this.linkOpen.set(true);
  }
  modeLabel(h: HeatingController): string {
    if (h.vacationUntil) return `urlop do ${new Date(h.vacationUntil).toLocaleDateString('pl-PL')}`;
    if (h.boostUntil) return 'boost';
    return h.mode === 'auto' ? 'harmonogram' : h.mode === 'manual' ? `ręcznie ${h.manualTemp}°C` : 'wyłączony';
  }
  targetsLabel(l: SwitchLink): string {
    return l.targetIds.map((id) => this.deviceName(id)).join(', ');
  }
  linkRulesLabel(l: SwitchLink): string {
    return l.rules
      .map((r) => (r.trigger.kind === 'action' ? `${ACTION_LABELS[r.trigger.action] ?? r.trigger.action}: ${MODE_LABELS[r.mode]}` : MODE_LABELS[r.mode]))
      .join(' · ');
  }

  private async load(): Promise<void> {
    void this.loadDrafts();
    try {
      const res = await firstValueFrom(this.http.get<{ automations: Automation[] }>('/api/automations'));
      this.automations.set(res.automations ?? []);
    } catch {
      this.automations.set([]);
    }
    try {
      const snap = await firstValueFrom(this.http.get<PresenceSnapshot>('/api/presence'));
      this.people.set((snap.people ?? []).map((p) => ({ accountId: p.accountId, name: p.name, sharing: p.sharing })));
      this.presenceConfigured.set(!!snap.configured);
      this.homeLocated.set(!!snap.home);
    } catch {
      /* obecność jest opcjonalna — brak nie przeszkadza w edycji pozostałych reguł */
    }
  }

  // --- helpers do odczytu pól draftu w szablonie (typy sumaryczne) ---
  anyTrig(): any { return this.draft()!.trigger as any; }
  anyC(c: AutomationCondition): any { return c as any; }
  anyA(a: AutomationAction): any { return a as any; }

  // --- obecność (geofencing): wybór osoby w wyzwalaczu/warunku ---
  presenceWhoVal(who: unknown): string { return who === 'anyone' ? 'anyone' : String(who); }
  presenceWhoLabel(who: 'anyone' | number): string {
    if (who === 'anyone') return 'ktokolwiek';
    return this.people().find((p) => p.accountId === who)?.name ?? `konto #${who}`;
  }
  setPresenceWho(v: string): void { this.patchTrig({ who: v === 'anyone' ? 'anyone' : Number(v) }); }
  setPresenceCondWho(i: number, v: string): void { this.patchCond(i, { who: v === 'anyone' ? 'anyone' : Number(v) }); }

  deviceName(id: string): string {
    return this.telemetry.devices().find((d) => d.ieee_address === id)?.friendly_name ?? id;
  }
  time(iso: string): string {
    const d = new Date(iso);
    return isNaN(d.getTime()) ? '' : d.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
  }

  /** Czujniki ruchu i otwarcia (kategoria albo pole occupancy / contact). */
  readonly motionSensors = computed(() =>
    this.telemetry.devices().filter((d) => d.category === 'occupancy' || d.category === 'contact' || typeof d.occupancy === 'boolean' || typeof d.contact === 'boolean'),
  );

  isContact(d: Device): boolean {
    return d.category === 'contact' || (typeof d.contact === 'boolean' && typeof d.occupancy !== 'boolean');
  }
  hasMotionSensor(id: string): boolean {
    const t = this.draft()?.trigger;
    return t?.kind === 'motion' && t.deviceIds.includes(id);
  }
  toggleMotionSensor(id: string): void {
    this.set((d) => {
      if (d.trigger.kind !== 'motion') return;
      const s = new Set(d.trigger.deviceIds);
      s.has(id) ? s.delete(id) : s.add(id);
      d.trigger.deviceIds = [...s];
    });
  }

  // --- atrybuty zależne od urządzenia ---
  attrDef(attr: string): AttrDef | undefined { return ATTR_DEFS.find((a) => a.v === attr); }
  /** Atrybuty, które urządzenie faktycznie zgłasza (albo wynikają z kategorii); bez urządzenia — wszystkie. */
  attrsFor(deviceId: string): AttrDef[] {
    const dev = this.telemetry.devices().find((d) => d.ieee_address === deviceId) as unknown as Record<string, unknown> | undefined;
    if (!dev) return ATTR_DEFS;
    const list = ATTR_DEFS.filter((a) => (dev[a.v] !== undefined && dev[a.v] !== null) || (a.category && a.category === dev['category']));
    return list.length ? list : ATTR_DEFS;
  }
  /** Operatory: dla stanów dwuwartościowych tylko =, ≠ (i „zmieni się” w wyzwalaczu). */
  opsFor(attr: string, condition = false): { v: AutomationOp; label: string }[] {
    const ops = this.attrDef(attr)?.states ? OPS.filter((o) => o.v === '==' || o.v === '!=' || o.v === 'changed') : OPS;
    return condition ? ops.filter((o) => o.v !== 'changed') : ops;
  }
  stateValue(attr: string, raw: string): boolean | string {
    return this.attrDef(attr)?.states?.find((s) => String(s.value) === raw)?.value ?? raw;
  }
  sameValue(a: unknown, b: unknown): boolean { return String(a) === String(b); }
  /** Domyślny operator i wartość dla atrybutu (stan: „= aktywny”, liczba: „< 20”). */
  private attrDefaults(attr: string): { op: AutomationOp; value: number | string | boolean } {
    const st = this.attrDef(attr)?.states;
    return st ? { op: '==', value: st[0].value } : { op: '<', value: 20 };
  }
  private stateTarget(d: Automation, i: number | null, end = false): Record<string, unknown> | null {
    const t = end ? d.until?.items[i!] : i === null ? d.trigger : d.conditions.items[i];
    return t && t.kind === 'device_state' ? (t as unknown as Record<string, unknown>) : null;
  }
  setStateDevice(i: number | null, deviceId: string, end = false): void {
    const attrs = this.attrsFor(deviceId);
    this.set((d) => {
      const t = this.stateTarget(d, i, end);
      if (!t) return;
      t['deviceId'] = deviceId;
      if (!attrs.some((a) => a.v === t['attribute'])) Object.assign(t, { attribute: attrs[0].v }, this.attrDefaults(attrs[0].v));
    });
  }
  setStateAttr(i: number | null, attr: string, end = false): void {
    this.set((d) => {
      const t = this.stateTarget(d, i, end);
      if (!t) return;
      const wasState = !!this.attrDef(String(t['attribute']))?.states;
      const isState = !!this.attrDef(attr)?.states;
      t['attribute'] = attr;
      if (wasState || isState) Object.assign(t, this.attrDefaults(attr));
    });
  }
  // --- automatyczny koniec sceny ---
  readonly sceneMaxMin = SCENE_MAX_MIN;
  setSceneEnd(on: boolean): void {
    this.set((d) => (d.until = on ? { logic: 'OR', items: [this.newEndItem(d.room)], maxMin: SCENE_MAX_MIN.default } : null));
  }
  /** Najczęstszy przypadek: temperatura z czujnika w pomieszczeniu sceny. */
  private newEndItem(room: string | null | undefined): SceneEndCondition {
    const sensor = this.telemetry.devices().find((x) => x.category === 'sensor' && x.last_temperature != null && !!room && x.room === room);
    return { kind: 'device_state', deviceId: sensor?.ieee_address ?? '', attribute: 'last_temperature', op: '>=', value: 21 };
  }
  addEndItem(): void { this.set((d) => d.until?.items.push(this.newEndItem(null))); }
  removeEndItem(i: number): void { this.set((d) => d.until?.items.splice(i, 1)); }
  patchEnd(p: Partial<SceneEnd>): void { this.set((d) => { if (d.until) Object.assign(d.until, p); }); }
  patchEndItem(i: number, p: Record<string, unknown>): void { this.set((d) => { if (d.until) Object.assign(d.until.items[i], p); }); }
  setEndDevice(i: number, id: string): void { this.setStateDevice(i, id, true); }
  setEndAttr(i: number, attr: string): void { this.setStateAttr(i, attr, true); }
  /** Bieżący odczyt przy warunku końca — od razu widać, czy to dobry czujnik. */
  endReading(c: SceneEndCondition): string | null {
    const v = (this.telemetry.devices().find((x) => x.ieee_address === c.deviceId) as unknown as Record<string, unknown> | undefined)?.[c.attribute];
    return v === undefined || v === null ? null : this.valueLabel(c.attribute, v).replace('.', ',');
  }

  private valueLabel(attr: string, v: unknown): string {
    return this.attrDef(attr)?.states?.find((s) => String(s.value) === String(v))?.label ?? String(v);
  }

  /** Przełącznik „anuluj przy powrocie” ma sens tylko dla wyzwalaczy, które wracają, i gdy jest akcja z opóźnieniem. */
  showCancelOnRevert(d: Automation): boolean {
    const k = d.trigger.kind;
    const revertable = k === 'device_state' || k === 'inverter' || k === 'motion';
    return revertable && d.actions.some((x) => Number((x as { delaySec?: number }).delaySec ?? 0) > 0);
  }
  /** Efektywna wartość flagi (gdy niezapisana: „stan urządzenia” i „falownik” anulują, „ruch” nie). */
  effectiveCancelOnRevert(d: Automation): boolean {
    return d.cancelOnRevert ?? (d.trigger.kind === 'device_state' || d.trigger.kind === 'inverter');
  }

  windowLabel(a: Automation): string { return activeWindowLabel(a.active); }
  setWindowMode(mode: 'always' | 'window'): void {
    this.set((d) => {
      if (mode === 'always') d.active = undefined;
      else d.active = { mode: 'window', from: d.active?.from ?? '22:00', to: d.active?.to ?? '06:00', days: d.active?.days ?? [] };
    });
  }
  patchWindow(p: { from?: string; to?: string }): void { this.set((d) => { if (d.active) Object.assign(d.active, p); }); }
  toggleWindowDay(v: number): void {
    this.set((d) => { if (d.active) { const s = new Set(d.active.days); s.has(v) ? s.delete(v) : s.add(v); d.active.days = [...s].sort(); } });
  }
  checked(e: Event): boolean { return (e.target as HTMLInputElement).checked; }

  /** Przyciski i piloty (kategoria „button” albo zdarzenia „action” w exposes). */
  readonly buttons = computed(() => this.telemetry.devices().filter((d) => d.category === 'button' || !!this.actionExpose(d)));
  private actionExpose(d: Device) {
    const flat = (d.exposes ?? []).flatMap((e) => [e, ...((e as { features?: typeof d.exposes }).features ?? [])]);
    return flat.find((e) => e?.property === 'action');
  }
  /** Rodzaje kliknięć, które zgłasza dany przycisk (z Zigbee2MQTT), bez technicznych zdarzeń. */
  buttonActions(id: string): string[] {
    const dev = this.telemetry.devices().find((d) => d.ieee_address === id);
    const values = (dev && (this.actionExpose(dev) as { values?: unknown[] } | undefined)?.values) ?? [];
    const list = values.filter((v): v is string => typeof v === 'string' && v !== '');
    return list.length ? list : ['single', 'double', 'long'];
  }
  actionName(a: string): string {
    return BUTTON_ACTION_LABELS[a] ?? a;
  }
  setButton(id: string): void {
    const acts = id ? this.buttonActions(id) : [];
    this.set((d) => {
      if (d.trigger.kind !== 'button') return;
      d.trigger.deviceId = id;
      if (!acts.includes(d.trigger.action)) d.trigger.action = acts[0] ?? 'single';
    });
  }

  /** Wstawki do treści komunikatu (te z ostrzeżenia tylko przy wyzwalaczu IMGW). */
  textVars(kind: string) {
    return TEXT_VARS.filter((v) => (!v.warningOnly || kind === 'weather_warning') && (!v.stormOnly || kind === 'storm_near'));
  }

  triggerSummary(a: Automation): string {
    const t = a.trigger;
    if (t.kind === 'button') return `${this.deviceName(t.deviceId)}: ${this.actionName(t.action)}`;
    if (t.kind === 'device_state') {
      const label = this.attrDef(t.attribute)?.label ?? t.attribute;
      if (t.op === 'changed') return `${this.deviceName(t.deviceId)}: ${label} zmieni się`;
      if (this.attrDef(t.attribute)?.states) return `${this.deviceName(t.deviceId)}: ${t.op === '!=' ? 'nie ' : ''}${this.valueLabel(t.attribute, t.value)}`;
      return `${this.deviceName(t.deviceId)}: ${label} ${OPS.find((o) => o.v === t.op)?.label ?? t.op} ${t.value}`;
    }
    if (t.kind === 'schedule') return `o ${t.time}${t.days.length ? ' (' + t.days.map((d) => DAYS.find((x) => x.v === d)?.l).join(',') + ')' : ' codziennie'}`;
    if (t.kind === 'storm_near') return 'burza w pobliżu (wyładowania)';
    if (t.kind === 'arm') return t.armed ? 'dom uzbrojony' : 'dom rozbrojony';
    if (t.kind === 'alarm') return 'alarm (włamanie)';
    if (t.kind === 'manual') return 'tylko przyciskiem lub głosem';
    if (t.kind === 'motion') return `ruch/otwarcie: ${t.deviceIds.map((id) => this.deviceName(id)).join(', ') || '—'}`;
    if (t.kind === 'weather_warning') return `ostrzeżenie IMGW od ${t.minLevel}°${t.match ? ` („${t.match}”)` : ''}`;
    if (t.kind === 'sun') return `${t.event === 'sunrise' ? 'wschód' : 'zachód'} słońca${t.offsetMin ? (t.offsetMin > 0 ? ' +' : ' ') + t.offsetMin + ' min' : ''}`;
    if (t.kind === 'presence') return `obecność: ${this.presenceWhoLabel(t.who)} — ${t.event === 'approach' ? `podjazd (do ${t.radiusM ?? APPROACH_RADIUS_M.default} m)` : t.event === 'arrive' ? 'przyjście' : 'wyjście'}${t.minAwayMin ? ` po min. ${t.minAwayMin} min nieobecności` : ''}`;
    return `falownik: ${METRICS.find((m) => m.v === t.metric)?.label} ${t.op}${t.op === 'changed' ? '' : ' ' + t.value}`;
  }

  // --- input helpers ---
  val(e: Event): string { return (e.target as HTMLInputElement | HTMLSelectElement).value; }
  num(e: Event): number { return Number((e.target as HTMLInputElement).value); }

  // --- draft mutation ---
  private set(mutator: (d: Automation) => void): void {
    const d = structuredClone(this.draft()!);
    mutator(d);
    this.draft.set(d);
  }
  patch(p: Partial<Automation>): void { this.set((d) => Object.assign(d, p)); }
  patchTrig(p: Record<string, unknown>): void { this.set((d) => Object.assign(d.trigger as Record<string, unknown>, p)); }

  setTriggerKind(kind: string): void {
    this.set((d) => {
      // Przycisk ma reagować na każde kliknięcie — 30 s przerwy gubiłoby kolejne
      if (kind === 'button' && (d.cooldownSec ?? 30) >= 30) d.cooldownSec = 1;
      else if (kind !== 'button' && kind !== 'weather_warning' && kind !== 'storm_near' && kind !== 'arm' && kind !== 'alarm' && d.cooldownSec === 1) d.cooldownSec = 30;
      if (kind === 'device_state') d.trigger = { kind, deviceId: '', attribute: 'last_temperature', op: '<', value: 20 };
      else if (kind === 'manual') {
        d.trigger = { kind };
        d.scene ??= { icon: DEFAULT_SCENE_ICON };
      } else if (kind === 'motion') d.trigger = { kind, deviceIds: [] };
      else if (kind === 'schedule') d.trigger = { kind, time: '07:00', days: [] };
      else if (kind === 'sun') d.trigger = { kind, event: 'sunset', offsetMin: 0 };
      else if (kind === 'button') {
        const first = this.buttons()[0]?.ieee_address ?? '';
        d.trigger = { kind, deviceId: first, action: first ? this.buttonActions(first)[0] : 'single' };
      } else if (kind === 'storm_near') {
        d.trigger = { kind };
        d.cooldownSec = 1;
      } else if (kind === 'arm') {
        d.trigger = { kind, armed: true };
        d.cooldownSec = 1;
      } else if (kind === 'alarm') {
        d.trigger = { kind };
        d.cooldownSec = 1;
      } else if (kind === 'weather_warning') {
        d.trigger = { kind, minLevel: 1, match: '' };
        d.cooldownSec = 1;
      } else if (kind === 'presence') {
        d.trigger = { kind, who: 'anyone', event: 'arrive', minAwayMin: DEFAULT_MIN_AWAY_MIN };
      } else d.trigger = { kind: 'inverter', metric: 'pv_power', op: '>', value: 1000 };
    });
  }
  hasDay(v: number): boolean { const t = this.draft()!.trigger; return t.kind === 'schedule' && t.days.includes(v); }
  toggleDay(v: number): void {
    this.set((d) => { if (d.trigger.kind === 'schedule') { const s = new Set(d.trigger.days); s.has(v) ? s.delete(v) : s.add(v); d.trigger.days = [...s].sort(); } });
  }

  // conditions
  setLogic(l: 'AND' | 'OR'): void { this.set((d) => (d.conditions.logic = l)); }
  addCond(): void { this.set((d) => d.conditions.items.push({ kind: 'device_state', deviceId: '', attribute: 'last_temperature', op: '<', value: 20 })); }
  removeCond(i: number): void { this.set((d) => d.conditions.items.splice(i, 1)); }
  patchCond(i: number, p: Record<string, unknown>): void { this.set((d) => Object.assign(d.conditions.items[i] as Record<string, unknown>, p)); }
  setCondKind(i: number, kind: string): void {
    this.set((d) => {
      if (kind === 'device_state') d.conditions.items[i] = { kind, deviceId: '', attribute: 'last_temperature', op: '<', value: 20 };
      else if (kind === 'inverter') d.conditions.items[i] = { kind, metric: 'pv_power', op: '>', value: 1000 };
      else if (kind === 'sun') d.conditions.items[i] = { kind: 'sun', is: 'dark', offsetMin: 0 };
      else if (kind === 'presence') d.conditions.items[i] = { kind, who: 'anyone', state: 'home' };
      else d.conditions.items[i] = { kind: 'time_between', from: '22:00', to: '06:00' };
    });
  }

  // actions
  addAct(): void { this.set((d) => d.actions.push({ kind: 'device_command', deviceId: '', command: { state: 'ON' } })); }
  removeAct(i: number): void { this.set((d) => d.actions.splice(i, 1)); }
  /** Co dzieje się z czekającą akcją, zależnie od wyzwalacza. */
  delayHint(kind: string): string {
    if (kind === 'device_state') return '— jeśli w tym czasie wyzwalacz przestanie być spełniony (np. drzwi znów otwarte), akcja się nie wykona';
    if (kind === 'motion') return '— liczone od ostatniego ruchu';
    return '— kolejne odpalenie liczy czas od nowa';
  }

  patchAct(i: number, p: Record<string, unknown>): void { this.set((d) => Object.assign(d.actions[i] as Record<string, unknown>, p)); }
  setActKind(i: number, kind: string): void {
    this.set((d) => {
      d.actions[i] = kind === 'notification'
        ? { kind, level: 'info', subject: '', message: '' }
        : kind === 'cctv_ptz'
          ? { kind, cameraId: '', op: 'preset', target: '' }
          : kind === 'announce'
            ? { kind, text: '' }
          : kind === 'arm'
            ? { kind, armed: true }
          : kind === 'floor_power'
            ? { kind, floor: this.roomsSvc.floors()[0]?.name ?? '', on: false, what: 'lights' as const }
          : kind === 'telegram_photo'
            ? { kind, cameraIds: this.photoCameras().map((c) => c.id).slice(0, 1), caption: '' }
          : kind === 'cctv_alarm'
            ? { kind, cameraId: this.alarmCameras()[0]?.id ?? '', on: true }
          : { kind: 'device_command', deviceId: '', command: { state: 'ON' } };
    });
  }
  cmdMode(a: AutomationAction): string {
    if (a.kind !== 'device_command') return 'on';
    if ('current_heating_setpoint' in a.command) return 'setpoint';
    if ('on_time' in a.command) return 'timed';
    return a.command['state'] === 'OFF' ? 'off' : 'on';
  }
  setpointVal(a: AutomationAction): number { return a.kind === 'device_command' ? Number(a.command['current_heating_setpoint'] ?? 21) : 21; }
  setCmd(i: number, mode: string): void {
    this.set((d) => {
      const act = d.actions[i];
      if (act.kind !== 'device_command') return;
      act.command = mode === 'off' ? { state: 'OFF' } : mode === 'setpoint' ? { current_heating_setpoint: 21 } : mode === 'timed' ? { state: 'ON', on_time: 600 } : { state: 'ON' };
    });
  }
  /** Zmiana urządzenia w akcji: ustawienia wentylatora pasują tylko do niego. */
  setActDevice(i: number, deviceId: string): void {
    this.set((d) => {
      const a = d.actions[i];
      if (a.kind !== 'device_command' || a.deviceId === deviceId) return;
      a.deviceId = deviceId;
      a.command = withoutFanFields(a.command);
    });
  }
  /** Ustawienia wentylatora do wyboru; null = inne urządzenie. */
  fanFieldsOf(id: string): FanField[] | null {
    const fields = fanFields(this.telemetry.devices().find((d) => d.ieee_address === id));
    return fields.length ? fields : null;
  }
  fanCmdMode(a: AutomationAction): string {
    if (a.kind !== 'device_command') return 'on';
    return a.command['state'] === 'OFF' ? 'off' : a.command['state'] === 'ON' ? 'on' : 'set';
  }
  setFanCmd(i: number, mode: string): void {
    this.set((d) => {
      const a = d.actions[i];
      if (a.kind !== 'device_command') return;
      const { state: _state, ...rest } = a.command;
      a.command = mode === 'off' ? { state: 'OFF' } : mode === 'on' ? { state: 'ON', ...rest } : rest;
    });
  }
  fanVal(a: AutomationAction, attr: string): string {
    return a.kind === 'device_command' ? String(fanFieldValue(a.command, attr) ?? '') : '';
  }
  setFanField(i: number, f: FanField, v: string): void {
    this.set((d) => {
      const a = d.actions[i];
      if (a.kind === 'device_command') a.command = withFanField(a.command, f.attr, f.options.find((o) => String(o.value) === v)?.value);
    });
  }
  /** Elektrozawór wody: akcje „otwórz / zamknij / otwórz na czas” zamiast „włącz / wyłącz”. */
  isValve(id: string): boolean {
    return this.telemetry.devices().find((d) => d.ieee_address === id)?.category === 'valve';
  }
  timedVal(a: AutomationAction): number { return a.kind === 'device_command' ? Math.round(Number(a.command['on_time'] ?? 600) / 60) : 10; }
  setTimed(i: number, min: number): void {
    this.set((d) => {
      const a = d.actions[i];
      if (a.kind === 'device_command') a.command = { state: 'ON', on_time: Math.max(1, Math.min(1440, Math.round(min || 1))) * 60 };
    });
  }
  setSetpoint(i: number, v: number): void { this.set((d) => { const a = d.actions[i]; if (a.kind === 'device_command') a.command = { current_heating_setpoint: v }; }); }

  // --- list actions ---
  readonly sceneIcons = SCENE_ICONS;
  readonly defaultSceneIcon = DEFAULT_SCENE_ICON;
  /** Nowa scena: sam przycisk na Pulpicie i lista akcji. */
  startScene(): void {
    this.aiDraftId = null;
    this.error.set(null);
    this.draft.set({ ...newDraft(), trigger: { kind: 'manual' }, scene: { icon: DEFAULT_SCENE_ICON } });
    void this.cctv.load();
  }
  startNew(): void { this.aiDraftId = null; this.error.set(null); this.draft.set(newDraft()); void this.cctv.load(); }
  /** Szablon: czujnik ruchu → kamera w pozycję, po minucie bez ruchu powrót. */
  startMotionPtz(): void {
    this.aiDraftId = null;
    this.error.set(null);
    const cam = this.ptzCameras()[0]?.id ?? '';
    this.draft.set({
      ...newDraft(),
      name: 'Ruch → kamera',
      trigger: { kind: 'motion', deviceIds: [] },
      actions: [{ kind: 'cctv_ptz', cameraId: cam, op: 'preset', target: '', returnAfterSec: 60 }],
      cooldownSec: 10,
    });
    void this.cctv.load();
    if (cam) void this.loadPtz(cam);
  }
  edit(a: Automation): void {
    this.aiDraftId = null;
    this.error.set(null);
    this.draft.set(structuredClone(a));
    void this.cctv.load();
    for (const act of a.actions) if (act.kind === 'cctv_ptz') void this.loadPtz(act.cameraId);
  }

  // --- akcja „Obróć kamerę” ---
  setPtzCamera(i: number, cameraId: string): void {
    this.patchAct(i, { cameraId, target: '', snapshotOffsetMs: undefined });
    if (cameraId) void this.loadPtz(cameraId);
  }
  ptzTargets(cameraId: string, op: string): { id: string; name: string }[] {
    const st = this.ptzStates()[cameraId];
    if (!st) return [];
    return op === 'tour' ? st.tours : st.presets;
  }
  private async loadPtz(cameraId: string): Promise<void> {
    if (!cameraId || this.ptzStates()[cameraId]) return;
    try {
      const res = await firstValueFrom(this.http.get<{ state: PtzState }>(`/api/cctv/cameras/${encodeURIComponent(cameraId)}/ptz/state`));
      this.ptzStates.update((m) => ({ ...m, [cameraId]: res.state }));
    } catch {
      // kamera nie odpowiada — lista pozycji pusta, reszta formularza działa
    }
  }
  cancel(): void { this.draft.set(null); }

  // --- szkice od AI ---
  private async loadDrafts(): Promise<void> {
    this.aiDrafts.set(await this.assistant.drafts());
  }
  openDraft(x: AutomationDraft): void {
    this.edit({ ...x.automation, id: '' });
    this.aiDraftId = x.id;
  }
  async dropDraft(id: string): Promise<void> {
    await this.assistant.dropDraft(id);
    await this.loadDrafts();
  }

  async save(): Promise<void> {
    const d = this.draft();
    if (!d) return;
    if (!d.name.trim()) { this.error.set('Podaj nazwę.'); return; }
    if (d.actions.some((a) => a.kind === 'device_command' && Object.keys(a.command).length === 0)) { this.error.set('Wybierz ustawienie wentylatora.'); return; }
    // koercja wartości tekstowych na liczby tam, gdzie to liczba
    const body = this.coerce(d);
    this.saving.set(true);
    this.error.set(null);
    try {
      const res = d.id
        ? await firstValueFrom(this.http.put<{ automation: Automation }>(`/api/automations/${d.id}`, body))
        : await firstValueFrom(this.http.post<{ automation: Automation }>('/api/automations', body));
      this.draft.set(null);
      if (this.aiDraftId) await this.dropDraft(this.aiDraftId);
      this.aiDraftId = null;
      await this.load();
      // Rozwiń sekcję pomieszczenia zapisanej reguły, żeby nowy kafelek był od razu widoczny.
      const room = res?.automation?.room ?? '';
      this.collapsedRooms.update((s) => {
        if (!s.has(room)) return s;
        const next = new Set(s);
        next.delete(room);
        return next;
      });
    } catch (e: any) {
      this.error.set(e?.error?.message || 'Nie udało się zapisać.');
    } finally {
      this.saving.set(false);
    }
  }

  private coerce(d: Automation): Automation {
    const c = structuredClone(d);
    const fixOp = (o: any) => { if (o && o.op && o.op !== 'changed' && typeof o.value === 'string' && o.value.trim() !== '' && !isNaN(Number(o.value))) o.value = Number(o.value); };
    fixOp(c.trigger);
    c.conditions.items.forEach(fixOp);
    return c;
  }

  async remove(a: Automation): Promise<void> {
    if (!confirm(`Usunąć automatyzację „${a.name}”?`)) return;
    await firstValueFrom(this.http.delete(`/api/automations/${a.id}`));
    await this.load();
  }
  async toggle(a: Automation): Promise<void> {
    await firstValueFrom(this.http.put(`/api/automations/${a.id}`, { ...a, enabled: !a.enabled }));
    await this.load();
  }
  async run(a: Automation): Promise<void> {
    await firstValueFrom(this.http.post(`/api/automations/${a.id}/run`, {}));
  }
}
