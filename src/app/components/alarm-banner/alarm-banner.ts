import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Icon } from '../../utils/icon';
import { Telemetry, type ActiveAlarm } from '../../services/telemetry';

const TYPE_INFO: Record<string, { label: string; icon: string }> = {
  smoke: { label: 'Dym', icon: 'local_fire_department' },
  water_leak_alarm: { label: 'Wyciek wody', icon: 'water_damage' },
  motion_detected: { label: 'Ruch', icon: 'directions_run' },
  contact_opened: { label: 'Otwarcie', icon: 'sensor_door' },
  temp_low: { label: 'Za zimno', icon: 'ac_unit' },
  temp_high: { label: 'Za gorąco', icon: 'thermostat' },
  person_detected: { label: 'Osoba', icon: 'person' },
};

/**
 * Czerwony baner na górze strony, gdy zadziała alarm (oprócz sygnału dźwiękowego).
 * Przyklejony do góry razem z paskiem nawigacji; na telefonie zwarty, z dużymi przyciskami
 * i odstępem od wcięcia ekranu (safe-area).
 */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-alarm-banner',
  imports: [Icon],
  template: `
    @if (alarms().length) {
      <div
        role="alert"
        aria-live="assertive"
        class="alarm-banner bg-red-700 text-white border-b-2 border-red-400 shadow-lg shadow-red-950/60"
      >
        <div class="max-w-7xl mx-auto px-3 sm:px-4 lg:px-8 py-2 sm:py-2.5 flex flex-col gap-1.5">
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2 min-w-0">
              <mat-icon class="text-xl !w-6 !h-6 shrink-0 animate-pulse">notifications_active</mat-icon>
              <span class="text-sm sm:text-base font-black uppercase tracking-wide truncate">
                {{ alarms().length === 1 ? 'Alarm' : 'Alarmy (' + alarms().length + ')' }}
              </span>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <button
                (click)="telemetry.toggleMuted()"
                class="h-9 px-2.5 rounded-lg bg-red-900/60 hover:bg-red-900 border border-red-400/40 flex items-center gap-1 text-xs font-bold cursor-pointer"
                [title]="telemetry.isMuted() ? 'Włącz dźwięk alarmu' : 'Wycisz dźwięk alarmu'"
              >
                <mat-icon class="text-base !w-5 !h-5">{{ telemetry.isMuted() ? 'volume_off' : 'volume_up' }}</mat-icon>
                <span class="hidden sm:inline">{{ telemetry.isMuted() ? 'Wyciszony' : 'Wycisz' }}</span>
              </button>
              @if (alarms().length > 1) {
                <button
                  (click)="ackAll()"
                  class="h-9 px-3 rounded-lg bg-white text-red-700 hover:bg-red-50 text-xs font-black cursor-pointer"
                >
                  <span class="sm:hidden">Potwierdź</span><span class="hidden sm:inline">Potwierdź wszystkie</span>
                </button>
              }
            </div>
          </div>

          <ul class="flex flex-col gap-1">
            @for (a of visible(); track a.key) {
              <li class="flex items-center justify-between gap-2 rounded-lg bg-red-900/50 border border-red-400/30 px-2.5 py-1.5">
                <div class="flex items-center gap-2 min-w-0">
                  <mat-icon class="text-lg !w-5 !h-5 shrink-0 text-red-100">{{ info(a).icon }}</mat-icon>
                  <div class="min-w-0 leading-tight">
                    <div class="text-sm font-bold break-words">
                      {{ a.device_name || 'Urządzenie' }}
                      <span class="font-semibold text-red-100">· {{ info(a).label }}</span>
                      @if (a.count > 1) {
                        <span class="ml-1 px-1.5 py-0.5 rounded-full bg-white/20 text-[10px] font-black align-middle">×{{ a.count }}</span>
                      }
                    </div>
                    <div class="text-xs text-red-100/90 break-words">{{ a.message }} <span class="font-mono text-red-200/80">{{ time(a.timestamp) }}</span>
                      @if (cameraOf(a); as cam) {
                        <a [href]="'/api/cctv/cameras/' + cam + '/person-snapshot'" target="_blank" rel="noopener" class="ml-1 underline font-bold text-white">Zdjęcie</a>
                      }
                    </div>
                  </div>
                </div>
                <button
                  (click)="ack(a)"
                  class="shrink-0 h-9 px-3 rounded-lg bg-white/15 hover:bg-white/25 border border-white/30 text-xs font-bold cursor-pointer"
                  [attr.aria-label]="'Potwierdź alarm: ' + (a.device_name || 'urządzenie')"
                >
                  OK
                </button>
              </li>
            }
          </ul>
          @if (hiddenCount() > 0) {
            <button (click)="expanded.set(true)" class="self-start text-xs font-bold text-red-100 underline cursor-pointer">
              Pokaż jeszcze {{ hiddenCount() }}
            </button>
          } @else if (expanded() && alarms().length > collapsedLimit) {
            <button (click)="expanded.set(false)" class="self-start text-xs font-bold text-red-100 underline cursor-pointer">Zwiń</button>
          }
        </div>
      </div>
    }
  `,
  styles: `
    .alarm-banner {
      padding-top: env(safe-area-inset-top, 0px);
      animation: alarm-flash 1.2s ease-in-out 3;
    }
    @keyframes alarm-flash {
      0%, 100% { background-color: rgb(185 28 28); }
      50% { background-color: rgb(220 38 38); }
    }
    @media (prefers-reduced-motion: reduce) {
      .alarm-banner { animation: none; }
    }
  `,
})
export class AlarmBanner {
  readonly telemetry = inject(Telemetry);
  readonly expanded = signal(false);
  readonly collapsedLimit = 3;

  readonly alarms = this.telemetry.activeAlarms;
  readonly visible = computed(() => (this.expanded() ? this.alarms() : this.alarms().slice(0, this.collapsedLimit)));
  readonly hiddenCount = computed(() => this.alarms().length - this.visible().length);

  info(a: ActiveAlarm): { label: string; icon: string } {
    return TYPE_INFO[a.type] ?? { label: 'Alarm', icon: 'warning' };
  }

  time(ts: string): string {
    const d = new Date(ts);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
  }

  /** Alarm z kamery (wykrycie osoby): id kamery do zdjęcia z chwili wykrycia. */
  cameraOf(a: ActiveAlarm): string | null {
    return a.type === 'person_detected' && a.device_ieee.startsWith('cctv:') ? encodeURIComponent(a.device_ieee.slice(5)) : null;
  }

  ack(a: ActiveAlarm): void {
    this.telemetry.acknowledgeAlarms(a.ids);
  }

  ackAll(): void {
    this.telemetry.acknowledgeAlarms(this.alarms().flatMap((a) => a.ids));
    this.expanded.set(false);
  }
}
