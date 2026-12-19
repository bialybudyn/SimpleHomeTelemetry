import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Icon } from '../../utils/icon';
import { Telemetry } from '../../services/telemetry';
import { formatEuropeanDateTime } from '../../utils/date-format';
import { AlarmSettings } from './alarm-settings';
import { PinPad } from './pin-pad';
import { AlarmPhotos } from './alarm-photos';
import { effectiveAlarmSensors } from '../../models/arm.models';

/**
 * Pulpit: uzbrojenie domu. Uzbrojony dom uruchamia automatyzacje oznaczone „tylko gdy dom uzbrojony”
 * i te z wyzwalaczem „dom uzbrojony” (np. syrena w kamerze). Głosem: „uzbrój alarm”.
 */
@Component({
  selector: 'app-arm-toggle',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, AlarmSettings, PinPad, AlarmPhotos],
  template: `
    @if (state(); as s) {
      <div class="p-4 rounded-2xl border flex flex-wrap items-center gap-3 shadow-xl"
        [class.bg-rose-950]="s.armed" [class.border-rose-700]="s.armed" [class.bg-slate-900]="!s.armed" [class.border-slate-800]="!s.armed">
        <div class="w-10 h-10 rounded-xl flex items-center justify-center shrink-0"
          [class.bg-rose-600]="s.armed" [class.text-white]="s.armed" [class.bg-slate-800]="!s.armed" [class.text-slate-400]="!s.armed">
          <mat-icon class="text-xl !w-6 !h-6">{{ s.armed ? 'shield' : 'remove_moderator' }}</mat-icon>
        </div>
        <div class="min-w-0 flex-1">
          <div class="font-bold" [class.text-rose-200]="s.armed" [class.text-white]="!s.armed">{{ s.armed ? 'Dom uzbrojony' : 'Alarm rozbrojony' }}</div>
          <div class="text-[11px]" [class.text-rose-300]="s.armed" [class.text-slate-500]="!s.armed">
            @if (s.since) { od {{ when(s.since) }}@if (s.by) { · {{ s.by }} } } @else { Uzbrojenie włącza alarm i automatyzacje „tylko gdy dom uzbrojony”. }
          </div>
          <div class="text-[11px]" [class.text-rose-300]="s.armed" [class.text-slate-500]="!s.armed">
            @if (sensorCount(); as n) { Czujniki alarmu: {{ n }} } @else { <span class="text-amber-300">Alarm nie ma czujników — wybierz je w ustawieniach (⚙).</span> }
            · {{ alarm()?.pin ? 'rozbrajanie PIN-em' : 'bez PIN-u' }}
            @if (alarm()?.lastAlarm; as la) { · ostatni alarm {{ when(la.at) }} ({{ la.sensor }}) }
          </div>
          @if (error(); as e) { <div class="text-[11px] text-amber-300">{{ e }}</div> }
        </div>
        @if (s.armed) { <div class="basis-full order-last empty:hidden"><app-alarm-photos [minutes]="12 * 60" /></div> }
        <button (click)="settingsOpen.set(!settingsOpen())" class="w-9 h-9 rounded-xl flex items-center justify-center cursor-pointer bg-slate-800/70 hover:bg-slate-700 text-slate-300"
          [attr.aria-expanded]="settingsOpen()" aria-label="Ustawienia alarmu" title="Ustawienia alarmu">
          <mat-icon class="text-lg !w-5 !h-5">settings</mat-icon>
        </button>
        @if (confirming() && alarm()?.pin) {
          <div class="basis-full flex flex-col items-center gap-2 pt-2">
            <app-pin-pad label="PIN — rozbrój alarm" [busy]="busy()" [error]="error()" (submitted)="toggle(false, $event)" />
            <button (click)="confirming.set(false); error.set(null)" class="text-xs text-rose-200 underline cursor-pointer">Anuluj</button>
          </div>
        } @else if (confirming()) {
          <span class="text-xs text-rose-200">Na pewno rozbroić?</span>
          <button (click)="toggle(false)" [disabled]="busy()" class="px-3 py-2 rounded-xl bg-slate-200 hover:bg-white text-slate-900 text-sm font-bold cursor-pointer disabled:opacity-50">Rozbrój</button>
          <button (click)="confirming.set(false)" class="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-sm cursor-pointer">Anuluj</button>
        } @else if (s.armed) {
          <button (click)="confirming.set(true)" [disabled]="busy()" class="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-sm font-bold cursor-pointer flex items-center gap-1.5 disabled:opacity-50">
            <mat-icon class="text-sm !w-4 !h-4">lock_open</mat-icon>Rozbrój alarm
          </button>
        } @else {
          <button (click)="toggle(true)" [disabled]="busy()" class="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-sm font-bold cursor-pointer flex items-center gap-1.5 disabled:opacity-50">
            <mat-icon class="text-sm !w-4 !h-4">shield</mat-icon>Uzbrój alarm
          </button>
        }
      </div>
      @if (settingsOpen()) {
        <app-alarm-settings (closed)="settingsOpen.set(false)" />
      }
    }
  `,
})
export class ArmToggle {
  private readonly telemetry = inject(Telemetry);
  readonly state = computed(() => this.telemetry.armState());
  readonly busy = signal(false);
  readonly confirming = signal(false);
  readonly settingsOpen = signal(false);
  readonly alarm = computed(() => this.telemetry.alarmStatus());
  readonly sensorCount = computed(() => {
    const cfg = this.telemetry.alarmConfig();
    return cfg ? effectiveAlarmSensors(cfg, this.telemetry.devices()).length : 0;
  });
  readonly error = signal<string | null>(null);

  async toggle(armed: boolean, pin?: string): Promise<void> {
    this.busy.set(true);
    this.error.set(null);
    try {
      await this.telemetry.setArmed(armed, pin);
      this.confirming.set(false);
    } catch (err) {
      this.error.set(this.telemetry.alarmError(err, 'Nie udało się zmienić stanu alarmu.'));
    } finally {
      this.busy.set(false);
    }
  }

  when(iso: string): string {
    return formatEuropeanDateTime(iso);
  }
}
