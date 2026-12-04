import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { MatIconModule } from '@angular/material/icon';
import { firstValueFrom } from 'rxjs';
import { Telemetry } from '../../services/telemetry';
import type {
  Automation,
  AutomationAction,
  AutomationCondition,
  AutomationOp,
  InverterMetric,
} from '../../models/automation.models';

const OPS: { v: AutomationOp; label: string }[] = [
  { v: '<', label: '<' },
  { v: '<=', label: '≤' },
  { v: '>', label: '>' },
  { v: '>=', label: '≥' },
  { v: '==', label: '=' },
  { v: '!=', label: '≠' },
  { v: 'changed', label: 'zmieni się' },
];
const ATTRS = ['state', 'last_temperature', 'last_humidity', 'power', 'voltage', 'current', 'energy', 'occupancy', 'contact', 'water_leak', 'illuminance', 'battery'];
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
  imports: [MatIconModule],
  template: `
    <div class="max-w-5xl mx-auto space-y-4">
      <div class="flex items-center justify-between gap-3">
        <div>
          <h2 class="text-lg font-bold text-white flex items-center gap-2"><mat-icon class="text-fuchsia-400">bolt_auto</mat-icon>Automatyzacje</h2>
          <p class="text-xs text-slate-400">Reguły: wyzwalacz → warunki (AND/OR) → akcje. Działają obok alarmów, nie zastępują ich.</p>
        </div>
        <button (click)="startNew()" class="px-3 py-2 rounded-xl bg-fuchsia-600 hover:bg-fuchsia-500 text-white text-sm font-bold flex items-center gap-1.5 cursor-pointer">
          <mat-icon class="text-sm !w-4 !h-4">add</mat-icon>Nowa automatyzacja
        </button>
      </div>

      @if (telemetry.lastAutomationRun(); as r) {
        <div class="px-3 py-2 rounded-xl bg-fuchsia-950/40 border border-fuchsia-800/60 text-fuchsia-200 text-xs flex items-center gap-2">
          <mat-icon class="text-sm !w-4 !h-4">play_circle</mat-icon>
          Ostatnio: <strong>{{ r.name }}</strong> — {{ r.result }} ({{ time(r.timestamp) }})
        </div>
      }

      @if (automations().length === 0) {
        <div class="p-8 text-center text-slate-500 rounded-2xl bg-slate-900 border border-slate-800">
          Brak automatyzacji. Kliknij „Nowa automatyzacja”, aby dodać pierwszą regułę.
        </div>
      }

      <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
        @for (a of automations(); track a.id) {
          <div class="p-4 rounded-2xl bg-slate-900 border border-slate-800 space-y-2" [class.opacity-60]="!a.enabled">
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0">
                <div class="font-bold text-white truncate">{{ a.name }}</div>
                <div class="text-[11px] text-slate-400 mt-0.5">{{ triggerSummary(a) }}</div>
              </div>
              <button (click)="toggle(a)" class="shrink-0 w-11 h-6 rounded-full transition-colors cursor-pointer relative" [class.bg-emerald-600]="a.enabled" [class.bg-slate-700]="!a.enabled" [title]="a.enabled ? 'Włączona' : 'Wyłączona'">
                <span class="absolute top-0.5 w-5 h-5 rounded-full bg-white transition-all" [style.left.px]="a.enabled ? 22 : 2"></span>
              </button>
            </div>
            <div class="text-[11px] text-slate-500">{{ a.actions.length }} akcj(i) · {{ a.conditions.items.length }} warunk(ów)</div>
            @if (a.lastResult) { <div class="text-[11px] text-slate-400 truncate" [title]="a.lastResult">⟳ {{ a.lastResult }}</div> }
            <div class="flex gap-2 pt-1">
              <button (click)="run(a)" class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs cursor-pointer flex items-center gap-1"><mat-icon class="text-xs !w-3.5 !h-3.5">play_arrow</mat-icon>Uruchom</button>
              <button (click)="edit(a)" class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs cursor-pointer flex items-center gap-1"><mat-icon class="text-xs !w-3.5 !h-3.5">edit</mat-icon>Edytuj</button>
              <button (click)="remove(a)" class="px-2.5 py-1 rounded-lg bg-rose-950/60 hover:bg-rose-900 text-rose-300 text-xs cursor-pointer flex items-center gap-1"><mat-icon class="text-xs !w-3.5 !h-3.5">delete</mat-icon>Usuń</button>
            </div>
          </div>
        }
      </div>
    </div>

    @if (draft(); as d) {
      <div class="fixed inset-0 z-50 flex items-center justify-center p-3 bg-slate-950/85 backdrop-blur-md" (click)="cancel()">
        <div class="w-full max-w-2xl bg-slate-900 border border-slate-800 rounded-3xl shadow-2xl flex flex-col max-h-[94vh]" (click)="$event.stopPropagation()">
          <div class="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
            <h3 class="font-bold text-white">{{ d.id ? 'Edytuj automatyzację' : 'Nowa automatyzacja' }}</h3>
            <button (click)="cancel()" class="text-slate-400 hover:text-white cursor-pointer"><mat-icon>close</mat-icon></button>
          </div>
          <div class="p-5 space-y-5 overflow-y-auto">
            <!-- NAZWA -->
            <div>
              <label class="lbl">Nazwa</label>
              <input class="field" [value]="d.name" (input)="patch({ name: val($event) })" placeholder="np. Grzejnik gdy zimno" />
            </div>

            <!-- WYZWALACZ -->
            <div class="space-y-2">
              <label class="lbl">Wyzwalacz</label>
              <select class="field" [value]="d.trigger.kind" (change)="setTriggerKind(val($event))">
                <option value="device_state">Stan urządzenia</option>
                <option value="schedule">Harmonogram (godzina)</option>
                <option value="sun">Wschód / zachód słońca</option>
                <option value="inverter">Falownik / PV</option>
              </select>
              @switch (d.trigger.kind) {
                @case ('device_state') {
                  <div class="grid grid-cols-2 gap-2">
                    <select class="field col-span-2" [value]="anyTrig().deviceId" (change)="patchTrig({ deviceId: val($event) })">
                      <option value="">— wybierz urządzenie —</option>
                      @for (dev of telemetry.devices(); track dev.ieee_address) { <option [value]="dev.ieee_address">{{ dev.friendly_name }}</option> }
                    </select>
                    <select class="field" [value]="anyTrig().attribute" (change)="patchTrig({ attribute: val($event) })">
                      @for (at of attrs; track at) { <option [value]="at">{{ at }}</option> }
                    </select>
                    <div class="flex gap-2">
                      <select class="field" [value]="anyTrig().op" (change)="patchTrig({ op: val($event) })">
                        @for (o of ops; track o.v) { <option [value]="o.v">{{ o.label }}</option> }
                      </select>
                      @if (anyTrig().op !== 'changed') { <input class="field" [value]="anyTrig().value ?? ''" (input)="patchTrig({ value: val($event) })" placeholder="wartość" /> }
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
                @case ('inverter') {
                  <div class="flex gap-2">
                    <select class="field" [value]="anyTrig().metric" (change)="patchTrig({ metric: val($event) })">
                      @for (m of metrics; track m.v) { <option [value]="m.v">{{ m.label }}</option> }
                    </select>
                    <select class="field !w-24" [value]="anyTrig().op" (change)="patchTrig({ op: val($event) })">
                      @for (o of ops; track o.v) { <option [value]="o.v">{{ o.label }}</option> }
                    </select>
                    @if (anyTrig().op !== 'changed') { <input class="field !w-28" [value]="anyTrig().value ?? ''" (input)="patchTrig({ value: num($event) })" placeholder="np. 1000" /> }
                  </div>
                }
              }
            </div>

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
                  </select>
                  @switch (c.kind) {
                    @case ('device_state') {
                      <select class="field !w-auto" [value]="anyC(c).deviceId" (change)="patchCond($index, { deviceId: val($event) })"><option value="">— urządzenie —</option>@for (dev of telemetry.devices(); track dev.ieee_address) { <option [value]="dev.ieee_address">{{ dev.friendly_name }}</option> }</select>
                      <select class="field !w-auto" [value]="anyC(c).attribute" (change)="patchCond($index, { attribute: val($event) })">@for (at of attrs; track at) { <option [value]="at">{{ at }}</option> }</select>
                      <select class="field !w-16" [value]="anyC(c).op" (change)="patchCond($index, { op: val($event) })">@for (o of ops; track o.v) { <option [value]="o.v">{{ o.label }}</option> }</select>
                      <input class="field !w-24" [value]="anyC(c).value ?? ''" (input)="patchCond($index, { value: val($event) })" placeholder="wartość" />
                    }
                    @case ('inverter') {
                      <select class="field !w-auto" [value]="anyC(c).metric" (change)="patchCond($index, { metric: val($event) })">@for (m of metrics; track m.v) { <option [value]="m.v">{{ m.label }}</option> }</select>
                      <select class="field !w-16" [value]="anyC(c).op" (change)="patchCond($index, { op: val($event) })">@for (o of ops; track o.v) { <option [value]="o.v">{{ o.label }}</option> }</select>
                      <input class="field !w-24" [value]="anyC(c).value ?? ''" (input)="patchCond($index, { value: num($event) })" placeholder="np. 50" />
                    }
                    @case ('time_between') {
                      <input type="time" class="field !w-auto" [value]="anyC(c).from" (input)="patchCond($index, { from: val($event) })" />
                      <span class="text-slate-400 text-xs">do</span>
                      <input type="time" class="field !w-auto" [value]="anyC(c).to" (input)="patchCond($index, { to: val($event) })" />
                    }
                  }
                  <button (click)="removeCond($index)" class="ml-auto text-rose-400 hover:text-rose-300 cursor-pointer"><mat-icon class="text-sm !w-4 !h-4">close</mat-icon></button>
                </div>
              }
              <button (click)="addCond()" class="text-xs text-fuchsia-400 hover:text-fuchsia-300 cursor-pointer flex items-center gap-1"><mat-icon class="text-sm !w-4 !h-4">add</mat-icon>Dodaj warunek</button>
            </div>

            <!-- AKCJE -->
            <div class="space-y-2">
              <label class="lbl">Akcje (kilka = scena)</label>
              @for (act of d.actions; track $index) {
                <div class="flex flex-wrap items-center gap-2 p-2 rounded-lg bg-slate-950/60 border border-slate-800">
                  <select class="field !w-auto" [value]="act.kind" (change)="setActKind($index, val($event))">
                    <option value="device_command">Steruj urządzeniem</option>
                    <option value="notification">Powiadomienie</option>
                  </select>
                  @if (act.kind === 'device_command') {
                    <select class="field !w-auto" [value]="anyA(act).deviceId" (change)="patchAct($index, { deviceId: val($event) })"><option value="">— urządzenie —</option>@for (dev of telemetry.devices(); track dev.ieee_address) { <option [value]="dev.ieee_address">{{ dev.friendly_name }}</option> }</select>
                    <select class="field !w-auto" [value]="cmdMode(act)" (change)="setCmd($index, val($event))">
                      <option value="on">Włącz</option>
                      <option value="off">Wyłącz</option>
                      <option value="setpoint">Nastawa °C</option>
                    </select>
                    @if (cmdMode(act) === 'setpoint') { <input type="number" class="field !w-20" [value]="setpointVal(act)" (input)="setSetpoint($index, num($event))" /> }
                  } @else {
                    <select class="field !w-auto" [value]="anyA(act).level" (change)="patchAct($index, { level: val($event) })"><option value="info">Info</option><option value="warning">Ostrzeżenie</option><option value="critical">Krytyczne</option></select>
                    <input class="field !w-auto flex-1" [value]="anyA(act).subject" (input)="patchAct($index, { subject: val($event) })" placeholder="Tytuł" />
                    <input class="field !w-auto flex-1" [value]="anyA(act).message" (input)="patchAct($index, { message: val($event) })" placeholder="Treść" />
                  }
                  <button (click)="removeAct($index)" class="ml-auto text-rose-400 hover:text-rose-300 cursor-pointer"><mat-icon class="text-sm !w-4 !h-4">close</mat-icon></button>
                </div>
              }
              <button (click)="addAct()" class="text-xs text-fuchsia-400 hover:text-fuchsia-300 cursor-pointer flex items-center gap-1"><mat-icon class="text-sm !w-4 !h-4">add</mat-icon>Dodaj akcję</button>
            </div>

            <div class="flex items-center gap-2">
              <label class="lbl !mb-0">Odstęp między odpaleniami (s)</label>
              <input type="number" class="field !w-24" [value]="d.cooldownSec ?? 30" (input)="patch({ cooldownSec: num($event) })" />
            </div>

            @if (error()) { <div class="text-rose-400 text-sm">{{ error() }}</div> }
          </div>
          <div class="px-5 py-4 border-t border-slate-800 flex justify-end gap-2">
            <button (click)="cancel()" class="btn-secondary">Anuluj</button>
            <button (click)="save()" [disabled]="saving()" class="btn-primary">{{ saving() ? 'Zapisywanie…' : 'Zapisz' }}</button>
          </div>
        </div>
      </div>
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

  readonly automations = signal<Automation[]>([]);
  readonly draft = signal<Automation | null>(null);
  readonly saving = signal(false);
  readonly error = signal<string | null>(null);

  readonly ops = OPS;
  readonly attrs = ATTRS;
  readonly metrics = METRICS;
  readonly days = DAYS;

  constructor() {
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      const res = await firstValueFrom(this.http.get<{ automations: Automation[] }>('/api/automations'));
      this.automations.set(res.automations ?? []);
    } catch {
      this.automations.set([]);
    }
  }

  // --- helpers do odczytu pól draftu w szablonie (typy sumaryczne) ---
  anyTrig(): any { return this.draft()!.trigger as any; }
  anyC(c: AutomationCondition): any { return c as any; }
  anyA(a: AutomationAction): any { return a as any; }

  deviceName(id: string): string {
    return this.telemetry.devices().find((d) => d.ieee_address === id)?.friendly_name ?? id;
  }
  time(iso: string): string {
    const d = new Date(iso);
    return isNaN(d.getTime()) ? '' : d.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
  }

  triggerSummary(a: Automation): string {
    const t = a.trigger;
    if (t.kind === 'device_state') return `${this.deviceName(t.deviceId)}: ${t.attribute} ${t.op}${t.op === 'changed' ? '' : ' ' + t.value}`;
    if (t.kind === 'schedule') return `o ${t.time}${t.days.length ? ' (' + t.days.map((d) => DAYS.find((x) => x.v === d)?.l).join(',') + ')' : ' codziennie'}`;
    if (t.kind === 'sun') return `${t.event === 'sunrise' ? 'wschód' : 'zachód'} słońca${t.offsetMin ? (t.offsetMin > 0 ? ' +' : ' ') + t.offsetMin + ' min' : ''}`;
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
      if (kind === 'device_state') d.trigger = { kind, deviceId: '', attribute: 'last_temperature', op: '<', value: 20 };
      else if (kind === 'schedule') d.trigger = { kind, time: '07:00', days: [] };
      else if (kind === 'sun') d.trigger = { kind, event: 'sunset', offsetMin: 0 };
      else d.trigger = { kind: 'inverter', metric: 'pv_power', op: '>', value: 1000 };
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
      else d.conditions.items[i] = { kind: 'time_between', from: '22:00', to: '06:00' };
    });
  }

  // actions
  addAct(): void { this.set((d) => d.actions.push({ kind: 'device_command', deviceId: '', command: { state: 'ON' } })); }
  removeAct(i: number): void { this.set((d) => d.actions.splice(i, 1)); }
  patchAct(i: number, p: Record<string, unknown>): void { this.set((d) => Object.assign(d.actions[i] as Record<string, unknown>, p)); }
  setActKind(i: number, kind: string): void {
    this.set((d) => {
      d.actions[i] = kind === 'notification'
        ? { kind, level: 'info', subject: '', message: '' }
        : { kind: 'device_command', deviceId: '', command: { state: 'ON' } };
    });
  }
  cmdMode(a: AutomationAction): string {
    if (a.kind !== 'device_command') return 'on';
    if ('current_heating_setpoint' in a.command) return 'setpoint';
    return a.command['state'] === 'OFF' ? 'off' : 'on';
  }
  setpointVal(a: AutomationAction): number { return a.kind === 'device_command' ? Number(a.command['current_heating_setpoint'] ?? 21) : 21; }
  setCmd(i: number, mode: string): void {
    this.set((d) => {
      const act = d.actions[i];
      if (act.kind !== 'device_command') return;
      act.command = mode === 'off' ? { state: 'OFF' } : mode === 'setpoint' ? { current_heating_setpoint: 21 } : { state: 'ON' };
    });
  }
  setSetpoint(i: number, v: number): void { this.set((d) => { const a = d.actions[i]; if (a.kind === 'device_command') a.command = { current_heating_setpoint: v }; }); }

  // --- list actions ---
  startNew(): void { this.error.set(null); this.draft.set(newDraft()); }
  edit(a: Automation): void { this.error.set(null); this.draft.set(structuredClone(a)); }
  cancel(): void { this.draft.set(null); }

  async save(): Promise<void> {
    const d = this.draft();
    if (!d) return;
    if (!d.name.trim()) { this.error.set('Podaj nazwę.'); return; }
    // koercja wartości tekstowych na liczby tam, gdzie to liczba
    const body = this.coerce(d);
    this.saving.set(true);
    this.error.set(null);
    try {
      if (d.id) await firstValueFrom(this.http.put(`/api/automations/${d.id}`, body));
      else await firstValueFrom(this.http.post('/api/automations', body));
      this.draft.set(null);
      await this.load();
    } catch (e: any) {
      this.error.set(e?.error?.message || 'Nie udało się zapisać.');
    } finally {
      this.saving.set(false);
    }
  }

  private coerce(d: Automation): Automation {
    const c = structuredClone(d);
    const fixOp = (o: any) => { if (o && o.op && o.op !== 'changed' && o.value !== undefined && o.value !== '' && !isNaN(Number(o.value))) o.value = Number(o.value); };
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
