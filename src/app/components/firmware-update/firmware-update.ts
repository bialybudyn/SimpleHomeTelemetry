import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { Icon } from '../../utils/icon';
import { HelpIcon } from '../help-icon/help-icon';
import type { Device } from '../../models/telemetry.models';
import { Telemetry } from '../../services/telemetry';
import { ConfirmDialog } from '../../services/confirm-dialog';
import { featuresOutdated, firmwareFinishing, firmwareVersion, needsScheduledUpdate, readFirmware, recentResult } from '../../utils/firmware';

/** Aktualizacja oprogramowania urządzenia Zigbee: dostępna wersja, start po potwierdzeniu, postęp i wynik. */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-firmware-update',
  imports: [Icon, HelpIcon],
  template: `
    <div class="mb-3 px-3 py-2 rounded-xl bg-slate-950/70 border border-slate-800/80 text-[11px] space-y-1.5" (click)="$event.stopPropagation()" (keydown)="$event.stopPropagation()">
      @if (fw(); as f) {
        @if (f.state !== 'idle') {
          <div class="flex items-center justify-between gap-2">
            <span class="flex items-center gap-1.5 min-w-0 text-slate-300">
              <mat-icon class="text-sm !w-4 !h-4 text-cyan-400 shrink-0">system_update</mat-icon>
              <span class="min-w-0">
                @switch (f.state) {
                  @case ('available') { Nowe oprogramowanie {{ version(f.latest) }} <span class="text-slate-500">(jest {{ version(f.installed) }})</span> }
                  @case ('scheduled') { Aktualizacja zaplanowana <span class="block text-[10px] text-slate-500 leading-tight">Ruszy, gdy urządzenie samo zgłosi się po aktualizację.</span> }
                  @case ('updating') { @if (finishing()) { Wgrane, czekam na potwierdzenie <span class="block text-[10px] text-slate-500 leading-tight">Może potrwać ponad godzinę.</span> } @else { Aktualizuję… {{ percent() }}% @if (timeLeft(); as t) { <span class="text-slate-500">· zostało {{ t }}</span> } } }
                }
              </span>
            </span>
            @if (f.state === 'available') {
              <button (click)="start()" [disabled]="busy()" class="px-2.5 py-1 rounded-lg font-bold bg-cyan-700 hover:bg-cyan-600 text-white cursor-pointer disabled:opacity-40 shrink-0">
                {{ busy() ? 'Wysyłam…' : 'Aktualizuj' }}
              </button>
            } @else {
              <button (click)="cancel()" [disabled]="busy()" class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer disabled:opacity-40 shrink-0">
                {{ f.state === 'updating' ? 'Przerwij' : 'Odwołaj' }}
              </button>
            }
          </div>
          @if (f.state === 'updating') {
            <div class="h-1.5 rounded-full bg-slate-800 overflow-hidden">
              <div class="h-full bg-cyan-500" [style.width.%]="percent()"></div>
            </div>
          }
        }
      }
      @if (outdated()) {
        <div class="flex items-center justify-between gap-2 text-slate-300">
          <span class="flex items-center gap-1">Nieodczytane nowe funkcje <app-help-icon topic="firmwareFeatures" /></span>
          <button (click)="send('interview')" [disabled]="busy()" class="px-2.5 py-1 rounded-lg font-bold bg-cyan-700 hover:bg-cyan-600 text-white cursor-pointer disabled:opacity-40 shrink-0">
            {{ busy() ? 'Odczytuję…' : 'Odczytaj' }}
          </button>
        </div>
      }
      @if (error(); as e) {
        <div class="text-rose-300">{{ e }}</div>
      } @else if (result(); as r) {
        <div [class.text-emerald-300]="r.ok" [class.text-rose-300]="!r.ok">{{ r.text }}</div>
      }
    </div>
  `,
})
export class FirmwareUpdate {
  private readonly telemetry = inject(Telemetry);
  private readonly confirmDialog = inject(ConfirmDialog);

  readonly device = input.required<Device>();
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);

  readonly fw = computed(() => readFirmware(this.device().raw_state));
  readonly outdated = computed(() => featuresOutdated(this.device()));
  readonly result = computed(() => recentResult(this.device()));
  readonly finishing = computed(() => firmwareFinishing(this.fw()));
  readonly percent = computed(() => Math.max(0, Math.min(100, Math.round(this.fw()?.progress ?? 0))));
  readonly timeLeft = computed(() => {
    const s = this.fw()?.remaining;
    if (s === null || s === undefined) return null;
    const min = Math.max(1, Math.round(s / 60));
    return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
  });

  version(v: number | null): string {
    return firmwareVersion(v, this.device().vendor);
  }

  async start(): Promise<void> {
    const d = this.device();
    const f = this.fw();
    if (!f) return;
    const lines = [`Wersja ${this.version(f.installed)} → ${this.version(f.latest)}.`];
    if (needsScheduledUpdate(d)) {
      lines.push('Urządzenie jest na baterii i zwykle śpi, więc aktualizacja ruszy dopiero, gdy samo się po nią zgłosi. Bateria nie powinna być słaba.');
    } else {
      lines.push('Potrwa to zwykle kilkanaście minut lub dłużej. Nie odłączaj w tym czasie zasilania urządzenia.');
      if (d.category === 'switch' || d.category === 'plug') lines.push('Na koniec urządzenie uruchomi się ponownie i przekaźnik może się przełączyć — upewnij się, że podłączony sprzęt można na chwilę wyłączyć.');
    }
    if (f.notes) lines.push(`Co nowego (opis producenta):\n${f.notes}`);
    const ok = await this.confirmDialog.ask({
      title: `Zaktualizować „${d.friendly_name}”?`,
      message: lines.join('\n\n'),
      confirmLabel: needsScheduledUpdate(d) ? 'Zaplanuj' : 'Aktualizuj',
      icon: 'system_update',
    });
    if (ok) await this.send('start');
  }

  async cancel(): Promise<void> {
    if (this.fw()?.state === 'updating') {
      const ok = await this.confirmDialog.ask({
        title: 'Przerwać aktualizację?',
        message: `„${this.device().friendly_name}” zostanie przy obecnej wersji. Aktualizację można później zacząć od nowa.`,
        confirmLabel: 'Przerwij',
        danger: true,
        icon: 'system_update',
      });
      if (!ok) return;
    }
    await this.send('cancel');
  }

  async send(action: 'start' | 'cancel' | 'interview'): Promise<void> {
    this.busy.set(true);
    this.error.set(null);
    const res = await this.telemetry.firmware(this.device().ieee_address, action);
    this.busy.set(false);
    if (!res.success) this.error.set(res.message);
  }
}
