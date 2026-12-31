import { ChangeDetectionStrategy, Component, OnDestroy, computed, inject, input, signal } from '@angular/core';
import { Icon } from '../../utils/icon';
import { HelpIcon } from '../help-icon/help-icon';
import type { Device, Z2mExpose } from '../../models/telemetry.models';
import { Telemetry } from '../../services/telemetry';
import { ConfirmDialog } from '../../services/confirm-dialog';
import { flattenExposes } from '../../../backend/state-mapper';
import { INCHING_KEY, Inching, ZigbeeSettingDef, readInching } from './zigbee-settings.defs';

/** Bit "zapis" w polu access cechy Zigbee2MQTT. */
const ACCESS_SET = 0b010;
/** Bit "odczyt na żądanie" (/get). */
const ACCESS_GET = 0b100;

/**
 * Ustawienia urządzenia Zigbee zapisywane przez Zigbee2MQTT (/set).
 * Pokazuje tylko te pola z listy, które urządzenie zgłasza w "exposes", z zakresami podanymi przez Zigbee2MQTT.
 * Zmiany zbierają się w szkicu i są wysyłane razem po potwierdzeniu.
 */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-zigbee-settings',
  imports: [Icon, HelpIcon],
  template: `
    @if (fields().length > 0 || hasInching()) {
      <div class="mb-3 rounded-xl bg-slate-950/70 border border-slate-800/80" (click)="$event.stopPropagation()" (keydown)="$event.stopPropagation()">
        <button
          (click)="open.set(!open())"
          class="w-full flex items-center justify-between gap-2 px-3 py-2 text-[11px] font-bold text-slate-300 hover:text-white cursor-pointer"
          [attr.aria-expanded]="open()"
        >
          <span class="flex items-center gap-1.5">
            <mat-icon class="text-sm !w-4 !h-4 text-amber-400">tune</mat-icon>
            <span>{{ title() }}</span>
            @if (dirtyKeys().length > 0) {
              <span class="px-1.5 rounded bg-amber-500/20 text-amber-300 text-[10px]">{{ dirtyKeys().length }} niezapisane</span>
            }
          </span>
          <mat-icon class="text-sm !w-4 !h-4 text-slate-500">{{ open() ? 'expand_less' : 'expand_more' }}</mat-icon>
        </button>

        @if (open()) {
          <div class="px-3 pb-3 space-y-2 text-[11px]">
            @if (helpTopic(); as t) {
              <div class="flex justify-end"><app-help-icon [topic]="t" /></div>
            }
            @if (sleepyHint()) {
              <div class="p-2 rounded-lg bg-sky-950/40 border border-sky-900 text-sky-300 flex gap-1.5 leading-snug">
                <mat-icon class="text-sm !w-4 !h-4 shrink-0">touch_app</mat-icon>
                <span>{{ isButton() ? 'Kliknij przycisk tuż przed zapisem.' : 'Czujnik na baterii śpi. Przed zapisem krótko naciśnij przycisk z tyłu, żeby go wybudzić; inaczej zmiana trafi do niego przy następnym zgłoszeniu.' }}</span>
              </div>
            }

            @for (f of fields(); track f.key) {
              <label
                class="flex items-center justify-between gap-2 py-1 border-b border-slate-800/50"
                [class.opacity-50]="isDisabledByParent(f)"
                [title]="f.hint ?? ''"
              >
                <span class="min-w-0">
                  <span class="block text-slate-300" [class.text-amber-300]="isDirty(f.key)">{{ f.label }}</span>
                  @if (f.hint) {
                    <span class="block text-[10px] text-slate-500 leading-tight">{{ f.hint }}</span>
                  }
                </span>
                @switch (f.kind) {
                  @case ('toggle') {
                    <input
                      type="checkbox"
                      class="w-4 h-4 accent-amber-500 cursor-pointer shrink-0"
                      [checked]="isToggleOn(f.key)"
                      (change)="setToggle(f.key, $any($event.target).checked)"
                    />
                  }
                  @case ('number') {
                    <span class="flex items-center gap-1 shrink-0">
                      <input
                        type="number"
                        class="w-20 px-2 py-1 rounded bg-slate-900 border border-slate-700 text-white font-mono text-right"
                        [min]="f.min"
                        [max]="f.max"
                        [step]="f.step"
                        [value]="valueOf(f.key) ?? ''"
                        (change)="setNumber(f.key, $any($event.target).value)"
                      />
                      <span class="text-slate-500 w-6">{{ f.unit }}</span>
                    </span>
                  }
                  @case ('select') {
                    <select
                      class="max-w-[55%] px-2 py-1 rounded bg-slate-900 border border-slate-700 text-white cursor-pointer"
                      (change)="setValue(f.key, $any($event.target).value)"
                    >
                      @if (isUnknown(f.key)) {
                        <option value="" selected disabled>—</option>
                      }
                      @for (o of f.options; track o) {
                        <option [value]="o" [selected]="valueOf(f.key) === o">{{ f.optionLabels?.[o] ?? o }}</option>
                      }
                    </select>
                  }
                }
              </label>
            }

            @if (hasInching()) {
              <div class="p-2 rounded-lg bg-slate-900 border space-y-1.5" [class.border-amber-500/50]="isDirty(inchingKey)" [class.border-slate-800]="!isDirty(inchingKey)">
                <label class="flex items-center justify-between gap-2">
                  <span>
                    <span class="block text-slate-300">Tryb impulsowy (inching)</span>
                    <span class="block text-[10px] text-slate-500 leading-tight">Przekaźnik sam przełączy się z powrotem po czasie — np. impuls do sterownika bramy.</span>
                  </span>
                  <input
                    type="checkbox"
                    class="w-4 h-4 accent-amber-500 cursor-pointer shrink-0"
                    [checked]="inching().inching_control === 'ENABLE'"
                    (change)="setInching({ inching_control: $any($event.target).checked ? 'ENABLE' : 'DISABLE' })"
                  />
                </label>
                <div class="flex flex-wrap items-center gap-2" [class.opacity-50]="inching().inching_control !== 'ENABLE'">
                  <select
                    class="px-2 py-1 rounded bg-slate-950 border border-slate-700 text-white cursor-pointer"
                    (change)="setInching({ inching_mode: $any($event.target).value })"
                  >
                    <option value="OFF" [selected]="inching().inching_mode === 'OFF'">wyłącz po czasie od załączenia</option>
                    <option value="ON" [selected]="inching().inching_mode === 'ON'">załącz po czasie od wyłączenia</option>
                  </select>
                  <span class="flex items-center gap-1">
                    <input
                      type="number"
                      class="w-20 px-2 py-1 rounded bg-slate-950 border border-slate-700 text-white font-mono text-right"
                      [min]="inchingRange().min"
                      [max]="inchingRange().max"
                      step="0.5"
                      [value]="inching().inching_time"
                      (change)="setInching({ inching_time: +$any($event.target).value })"
                    />
                    <span class="text-slate-500">s</span>
                  </span>
                </div>
                @if (!device().raw_state?.[inchingKey]) {
                  <div class="text-[10px] text-slate-500">Przekaźnik nie raportuje tego ustawienia — panel pokaże je po pierwszym zapisie.</div>
                }
              </div>
            }

            @if (message(); as m) {
              <div class="p-2 rounded-lg border" [class]="m.ok ? 'bg-emerald-950/40 border-emerald-800 text-emerald-300' : 'bg-rose-950/40 border-rose-800 text-rose-300'">
                {{ m.text }}
              </div>
            }

            <div class="flex flex-wrap items-center justify-end gap-2 pt-1">
              @if (readableKeys().length > 0 && !sleepyHint()) {
                <button (click)="readSettings()" class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer" title="Zapytaj urządzenie o aktualne ustawienia">
                  Odczytaj
                </button>
              }
              @if (dirtyKeys().length > 0) {
                <button (click)="discard()" class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer">Odrzuć</button>
              }
              <button
                (click)="save()"
                [disabled]="dirtyKeys().length === 0 || busy()"
                class="px-3 py-1 rounded-lg font-bold bg-amber-600 hover:bg-amber-500 text-white cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Zapisz ({{ dirtyKeys().length }})
              </button>
            </div>
          </div>
        }
      </div>
    }
  `,
})
export class ZigbeeSettings implements OnDestroy {
  private readonly telemetry = inject(Telemetry);
  private readonly confirmDialog = inject(ConfirmDialog);

  readonly device = input.required<Device>();
  readonly defs = input.required<ZigbeeSettingDef[]>();
  readonly title = input<string>('Ustawienia urządzenia');

  readonly helpTopic = input<string | null>(null);

  readonly isButton = computed(() => this.device().category === 'button');
  readonly inchingKey = INCHING_KEY;
  readonly open = signal(false);
  readonly busy = signal(false);
  readonly message = signal<{ text: string; ok: boolean } | null>(null);
  /** Zmiany czekające na zapis (atrybut Zigbee2MQTT -> nowa wartość). */
  readonly draft = signal<Record<string, unknown>>({});
  private messageTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly exposes = computed(() => {
    const map = new Map<string, Z2mExpose>();
    for (const f of flattenExposes(this.device().exposes)) if (f.property) map.set(f.property, f);
    return map;
  });

  private readonly raw = computed<Record<string, unknown>>(() => this.device().raw_state ?? {});

  /** Pola z listy, które urządzenie naprawdę ma i pozwala zapisać. */
  readonly fields = computed(() => {
    const ex = this.exposes();
    return this.defs()
      .filter((d) => {
        const e = ex.get(d.key);
        return !!e && (typeof e.access !== 'number' || (e.access & ACCESS_SET) !== 0);
      })
      .map((d) => {
        const e = ex.get(d.key)!;
        const options = Array.isArray(e.values) && e.values.length > 0 ? e.values.map(String) : Object.keys(d.optionLabels ?? {});
        return { ...d, min: e.value_min ?? d.min, max: e.value_max ?? d.max, step: e.value_step ?? d.step, options };
      });
  });

  readonly hasInching = computed(() => this.exposes().has(INCHING_KEY));

  readonly inchingRange = computed(() => {
    const f = this.exposes().get(INCHING_KEY)?.features?.find((x) => x.property === 'inching_time' || x.name === 'inching_time');
    return { min: f?.value_min ?? 0.5, max: f?.value_max ?? 3599.5 };
  });

  readonly inching = computed<Inching>(() => {
    const cur = readInching(this.raw());
    const d = (this.draft()[INCHING_KEY] ?? {}) as Partial<Inching>;
    return {
      inching_control: d.inching_control ?? cur.inching_control,
      inching_time: d.inching_time ?? cur.inching_time,
      inching_mode: d.inching_mode ?? cur.inching_mode,
    };
  });

  readonly dirtyKeys = computed(() => Object.keys(this.draft()));

  /** Bateryjne urządzenie śpi: odczyt na żądanie nie zadziała, zapis wymaga wybudzenia. */
  readonly sleepyHint = computed(() => this.device().power_source === 'Battery' || (this.device().battery ?? null) !== null);

  readonly readableKeys = computed(() => {
    const ex = this.exposes();
    return this.fields()
      .map((f) => f.key)
      .filter((k) => {
        const a = ex.get(k)?.access;
        return typeof a === 'number' && (a & ACCESS_GET) !== 0;
      });
  });

  ngOnDestroy(): void {
    if (this.messageTimer) clearTimeout(this.messageTimer);
  }

  valueOf(key: string): unknown {
    const d = this.draft();
    return key in d ? d[key] : this.raw()[key];
  }

  isUnknown(key: string): boolean {
    const v = this.valueOf(key);
    return v === undefined || v === null || v === '';
  }

  isDirty(key: string): boolean {
    return key in this.draft();
  }

  private onOff(key: string): { on: unknown; off: unknown } {
    const e = this.exposes().get(key);
    return { on: e?.value_on ?? true, off: e?.value_off ?? false };
  }

  isToggleOn(key: string): boolean {
    const v = this.valueOf(key);
    return v === this.onOff(key).on || v === true || v === 'ON';
  }

  isDisabledByParent(f: ZigbeeSettingDef): boolean {
    return !!f.enabledBy && !this.isToggleOn(f.enabledBy);
  }

  setToggle(key: string, checked: boolean): void {
    const { on, off } = this.onOff(key);
    this.setValue(key, checked ? on : off);
  }

  setNumber(key: string, raw: string): void {
    if (raw.trim() === '') return;
    this.setValue(key, Number(raw));
  }

  setValue(key: string, value: unknown): void {
    this.draft.update((d) => {
      const next = { ...d };
      // Wartość równa obecnej w urządzeniu nie jest zmianą
      if (value === this.raw()[key]) delete next[key];
      else next[key] = value;
      return next;
    });
  }

  setInching(patch: Partial<Inching>): void {
    this.draft.update((d) => ({ ...d, [INCHING_KEY]: { ...this.inching(), ...patch } }));
  }

  discard(): void {
    this.draft.set({});
  }

  /** Sprawdza zakresy przed wysłaniem; zwraca opis błędu albo null. */
  validate(patch: Record<string, unknown>): string | null {
    for (const f of this.fields()) {
      if (f.kind !== 'number' || !(f.key in patch)) continue;
      const v = patch[f.key];
      if (typeof v !== 'number' || !Number.isFinite(v)) return `${f.label}: podaj liczbę.`;
      if ((f.min !== undefined && v < f.min) || (f.max !== undefined && v > f.max)) {
        return `${f.label}: dozwolony zakres ${f.min}–${f.max} ${f.unit ?? ''}.`.trim();
      }
    }
    const inch = patch[INCHING_KEY] as Inching | undefined;
    if (inch) {
      const { min, max } = this.inchingRange();
      const t = inch.inching_time;
      if (!Number.isFinite(t) || t < min || t > max || Math.round(t * 2) !== t * 2) {
        return `Tryb impulsowy: czas od ${min} do ${max} s, co 0,5 s.`;
      }
    }
    return null;
  }

  private describe(key: string, value: unknown): string {
    if (key === INCHING_KEY) {
      const i = value as Inching;
      return i.inching_control === 'ENABLE'
        ? `tryb impulsowy: ${i.inching_mode === 'OFF' ? 'wyłącz' : 'załącz'} po ${i.inching_time} s`
        : 'tryb impulsowy: wyłączony';
    }
    const f = this.fields().find((x) => x.key === key);
    const label = f?.label ?? key;
    if (f?.kind === 'toggle') return `${label}: ${this.isToggleOn(key) ? 'włączone' : 'wyłączone'}`;
    if (f?.kind === 'select') return `${label}: ${f.optionLabels?.[String(value)] ?? value}`;
    return `${label}: ${value} ${f?.unit ?? ''}`.trim();
  }

  async save(): Promise<void> {
    const patch = { ...this.draft() };
    const error = this.validate(patch);
    if (error) return this.flash(error, false);
    const confirmed = await this.confirmDialog.ask({
      title: `Zapisać ustawienia w „${this.device().friendly_name}”?`,
      message: Object.entries(patch)
        .map(([k, v]) => `• ${this.describe(k, v)}`)
        .join('\n'),
      confirmLabel: 'Zapisz',
      icon: 'tune',
    });
    if (!confirmed) return;
    this.busy.set(true);
    const ok = await this.telemetry.sendDeviceCommand(this.device().ieee_address, patch);
    this.busy.set(false);
    if (!ok) return this.flash(this.device().last_error || 'Zigbee2MQTT nie przyjął zmian.', false);
    this.draft.set({});
    this.flash(
      this.sleepyHint()
        ? this.isButton()
          ? 'Wysłano. Kliknij przycisk, żeby odebrał zmianę.'
          : 'Wysłano. Czujnik przyjmie zmiany po wybudzeniu (przycisk z tyłu).'
        : 'Wysłano. Wartości odświeżą się, gdy urządzenie potwierdzi zmianę.',
      true,
    );
  }

  async readSettings(): Promise<void> {
    const res = await this.telemetry.readDeviceAttributes(this.device().ieee_address, this.readableKeys());
    this.flash(res.success ? 'Zapytano urządzenie o ustawienia — wyniki pojawią się za chwilę.' : res.message, res.success);
  }

  private flash(text: string, ok: boolean): void {
    this.message.set({ text, ok });
    if (this.messageTimer) clearTimeout(this.messageTimer);
    this.messageTimer = setTimeout(() => this.message.set(null), 6000);
  }
}
