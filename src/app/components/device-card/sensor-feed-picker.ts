import { ChangeDetectionStrategy, Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { Icon } from '../../utils/icon';
import { DeviceSelect } from '../device-select/device-select';
import type { Device } from '../../models/telemetry.models';
import type { SensorFeedKind } from '../../models/sensor-feed.models';
import { SensorFeeds } from '../../services/sensor-feeds';
import { Telemetry } from '../../services/telemetry';
import { formatEuropeanDateTime } from '../../utils/date-format';
import { Hint } from '../../utils/hint';

/**
 * Wybór czujnika, którego odczyt panel przekazuje do urządzenia:
 * głowica reguluje według niego, a wyświetlacz go pokazuje.
 */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-sensor-feed-picker',
  imports: [DeviceSelect, Hint, Icon],
  template: `
    <div class="p-2.5 rounded-lg bg-slate-900 border border-slate-800 space-y-1.5 text-xs">
      <div class="flex items-center gap-1.5 text-slate-300 font-semibold">
        <mat-icon class="!w-4 !h-4 text-base text-cyan-300">sensors</mat-icon>
        {{ kind() === 'trv' ? 'Reguluj według czujnika w pokoju' : slot() === 2 ? 'Drugi czujnik na ekranie' : 'Na ekranie pokaż' }}
      </div>
      <app-device-select
        class="block compact"
        [label]="kind() === 'trv' ? 'Czujnik dla głowicy' : 'Czujnik na ekranie'"
        [emptyLabel]="kind() === 'trv' ? 'Własny czujnik głowicy (przy kaloryferze)' : slot() === 2 ? 'Brak' : 'Własny pomiar'"
        [devices]="sources()"
        [detail]="tempDetail"
        [value]="feed()?.sourceId ?? ''"
        [disabled]="busy()"
        (valueChange)="choose($event)"
      />
      @if (feed(); as f) {
        @if (f.fallback || f.lastError) {
          <div class="text-amber-300 text-[11px]">{{ f.lastError }}</div>
        } @else if (f.lastSentAt) {
          <div class="text-slate-500 text-[11px]">
            Wysłano {{ f.lastTemperature }}°C{{ f.kind === 'display' && f.lastHumidity != null ? ' / ' + f.lastHumidity + '%' : '' }} · {{ time(f.lastSentAt) }}
          </div>
        }
      }
      @if (error()) {
        <div class="text-rose-300 text-[11px]">{{ error() }}</div>
      }
      @if (slot() === 1) {
      <div appHint class="text-slate-500 text-[11px]">
        @if (kind() === 'trv') {
          Głowica mierzy temperaturę tuż przy gorącym kaloryferze i zamyka się za wcześnie. Panel przekazuje jej odczyt z czujnika w pokoju (od razu po zmianie i co 10 min). Gdy czujnik zamilknie na 1,5 h, głowica wraca do własnego pomiaru.
        } @else {
          Panel przesyła na ekran odczyt innego czujnika (np. temperaturę na zewnątrz). Ekran odświeża się, gdy urządzenie się wybudzi.
        }
      </div>
      }
    </div>
  `,
})
export class SensorFeedPicker implements OnInit {
  private readonly feeds = inject(SensorFeeds);
  private readonly telemetry = inject(Telemetry);
  readonly device = input.required<Device>();
  readonly kind = input.required<SensorFeedKind>();
  readonly slot = input<1 | 2>(1);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);

  readonly feed = computed(() => this.feeds.feedFor(this.device().ieee_address, this.slot()));

  /** Czujniki z temperaturą (bez samego urządzenia i bez innych głowic). */
  readonly sources = computed(() =>
    this.telemetry
      .allDevices()
      .filter((d) => !d.is_deleted && d.ieee_address !== this.device().ieee_address && typeof d.last_temperature === 'number' && d.category !== 'climate')
      .sort((a, b) => a.friendly_name.localeCompare(b.friendly_name, 'pl')),
  );

  readonly tempDetail = (d: Device): string => `${d.last_temperature}°C`;

  ngOnInit(): void {
    void this.feeds.load();
  }

  async choose(sourceId: string): Promise<void> {
    this.busy.set(true);
    this.error.set(null);
    this.error.set(await this.feeds.set(this.device().ieee_address, sourceId || null, this.slot()));
    this.busy.set(false);
  }

  time(iso: string): string {
    return formatEuropeanDateTime(iso);
  }
}
