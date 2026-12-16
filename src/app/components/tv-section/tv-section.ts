import { DeviceSearch } from '../../services/device-search';
import { ChangeDetectionStrategy, Component, computed, inject, output, signal } from '@angular/core';
import { Icon } from '../../utils/icon';
import { Telemetry } from '../../services/telemetry';
import type { Device } from '../../models/telemetry.models';
import { TvCard, type TvCommandEvent } from './tv-card';
import { TvPairingModal } from './tv-pairing-modal';

/** Sekcja „Telewizory” w Pulpicie Urządzeń Wi-Fi. */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-tv-section',
  imports: [Icon, TvCard, TvPairingModal],
  template: `
    <section class="mt-8" aria-labelledby="tv-section-title">
      <div class="flex flex-wrap items-center justify-between gap-3 mb-4">
        <h3 id="tv-section-title" class="flex items-center gap-2 text-sm font-bold text-white">
          <mat-icon class="text-violet-400 text-lg !w-5 !h-5">tv</mat-icon>
          Telewizory
          <span class="text-xs font-semibold text-slate-400">({{ tvs().length }})</span>
          @if (onCount() > 0) {
            <span class="ml-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-violet-500/15 text-violet-300 border border-violet-500/30">{{ onCount() }} włączone</span>
          }
        </h3>
        <button
          (click)="showPairing.set(true)"
          class="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-violet-600 hover:bg-violet-500 text-white text-xs font-bold shadow-lg shadow-violet-950/40 cursor-pointer"
        >
          <mat-icon class="text-sm !w-4 !h-4">add</mat-icon>
          Dodaj telewizor
        </button>
      </div>

      @if (tvs().length) {
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-5">
          @for (tv of tvs(); track tv.ieee_address) {
            <app-tv-card
              [device]="tv"
              (commandRequested)="onCommand($event)"
              (cardClicked)="cardClicked.emit($event)"
              (renameRequested)="renameRequested.emit($event)"
            />
          }
        </div>
      } @else {
        <div class="p-6 rounded-2xl border border-dashed border-violet-900/50 bg-violet-950/10 text-center text-xs text-slate-400">
          Brak telewizorów. Obsługiwane: LG webOS (2014+), Philips (JointSPACE 2011+) i każdy Android TV / Google TV.
          <button (click)="showPairing.set(true)" class="block mx-auto mt-2 text-violet-300 font-semibold hover:underline cursor-pointer">Wyszukaj i sparuj telewizor</button>
        </div>
      }
    </section>

    @if (showPairing()) {
      <app-tv-pairing-modal (closed)="showPairing.set(false)" (paired)="telemetry.fetchDevices()" />
    }
  `,
})
export class TvSection {
  readonly telemetry = inject(Telemetry);
  readonly cardClicked = output<Device>();
  readonly renameRequested = output<Device>();
  readonly showPairing = signal(false);

  private readonly search = inject(DeviceSearch);
  readonly tvs = computed(() => this.telemetry.devices().filter((d) => (d.driver === 'tv' || d.category === 'tv') && this.search.matches(d)));
  readonly onCount = computed(() => this.tvs().filter((d) => d.state === 'ON' && d.connection_status !== 'offline').length);

  async onCommand(e: TvCommandEvent): Promise<void> {
    const ok = await this.telemetry.sendDeviceCommand(e.device.ieee_address, e.command);
    if (!ok) this.telemetry.showActionMessage(this.telemetry.devices().find((d) => d.ieee_address === e.device.ieee_address)?.last_error || 'Telewizor nie wykonał polecenia.', false);
  }
}
