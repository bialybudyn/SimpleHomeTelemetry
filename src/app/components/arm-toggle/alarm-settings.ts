import { ChangeDetectionStrategy, Component, computed, inject, output, signal } from '@angular/core';
import { Icon } from '../../utils/icon';
import { Telemetry } from '../../services/telemetry';
import { CctvCameras } from '../../services/cctv-cameras';
import { ALARM_DEFAULTS, type AlarmConfig } from '../../models/arm.models';
import { isOpenSensor, type Device } from '../../models/telemetry.models';

/** Ustawienia alarmu: które czujniki go wywołują, czasy na wyjście / wejście, syrena, kamery. */
@Component({
  selector: 'app-alarm-settings',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon],
  styles: `
    .field { width: 100%; background: #020617; border: 1px solid #334155; border-radius: 0.6rem; padding: 0.45rem 0.6rem; color: #e2e8f0; font-size: 0.85rem; }
    .field:focus { outline: none; border-color: #f43f5e; }
  `,
  template: `
    <div class="mt-3 p-4 rounded-2xl bg-slate-900 border border-slate-800 space-y-4 text-sm">
      <div class="flex items-center gap-2">
        <mat-icon class="text-rose-400">tune</mat-icon>
        <h3 class="font-bold text-white flex-1">Ustawienia alarmu</h3>
        <button (click)="closed.emit()" class="text-slate-400 hover:text-white cursor-pointer" aria-label="Zamknij ustawienia alarmu"><mat-icon>close</mat-icon></button>
      </div>
      <p class="text-xs text-slate-400">
        Przy uzbrojonym domu otwarcie zaznaczonego okna/drzwi albo ruch na czujniku wywołuje alarm: powiadomienie krytyczne
        (e-mail / Telegram / push), syrenę i czerwony ekran w panelach, komunikat na telewizorach, alarm kamer
        i automatyzacje z wyzwalaczem „Alarm (włamanie)”.
      </p>

      <div>
        <div class="text-xs font-bold text-slate-300 mb-2">Czujniki alarmu</div>
        @if (!sensors().length) {
          <div class="text-xs text-slate-500">Brak czujników otwarcia ani ruchu.</div>
        }
        <div class="grid gap-1.5 sm:grid-cols-2">
          @for (d of sensors(); track d.ieee_address) {
            <div class="flex items-center gap-2 px-3 py-2 rounded-xl bg-slate-950 border" [class.border-rose-800]="on(d)" [class.border-slate-800]="!on(d)">
              <label class="flex items-center gap-2 flex-1 min-w-0 cursor-pointer">
                <input type="checkbox" class="accent-rose-500" [checked]="on(d)" (change)="toggleSensor(d, $any($event.target).checked)" />
                <mat-icon class="!text-base !w-4 !h-4 text-slate-400">{{ isOpen(d) ? 'sensor_door' : 'directions_run' }}</mat-icon>
                <span class="truncate text-slate-200">{{ d.friendly_name }}</span>
                @if (isOpen(d) && d.contact === false) { <span class="text-[10px] text-amber-300 shrink-0">otwarte</span> }
              </label>
              @if (on(d)) {
                <label class="flex items-center gap-1 text-[11px] text-slate-400 shrink-0 cursor-pointer" title="Drzwi wejściowe: najpierw czas na rozbrojenie, dopiero potem syrena. Bez zaznaczenia — alarm od razu (okna).">
                  <input type="checkbox" class="accent-amber-500" [checked]="delayed(d)" (change)="setDelayed(d, $any($event.target).checked)" />
                  wejście
                </label>
              }
            </div>
          }
        </div>
        <div class="text-[11px] text-slate-500 mt-1.5">„wejście” zaznacz przy drzwiach, którymi wchodzisz (i czujniku ruchu w przedpokoju) — dają czas na rozbrojenie. Okna włączają alarm od razu.</div>
      </div>

      <div class="grid gap-3 sm:grid-cols-3">
        <label class="block text-xs text-slate-300">Czas na wyjście
          <select class="field mt-1" (change)="patch({ exitDelaySec: +val($event) })">
            @for (s of [0, 15, 30, 45, 60, 90, 120, 180]; track s) { <option [value]="s" [selected]="cfg().exitDelaySec === s">{{ s ? s + ' s' : 'od razu' }}</option> }
          </select>
        </label>
        <label class="block text-xs text-slate-300">Czas na rozbrojenie po wejściu
          <select class="field mt-1" (change)="patch({ entryDelaySec: +val($event) })">
            @for (s of [0, 15, 30, 45, 60, 90, 120]; track s) { <option [value]="s" [selected]="cfg().entryDelaySec === s">{{ s ? s + ' s' : 'od razu' }}</option> }
          </select>
        </label>
        <label class="block text-xs text-slate-300">Jak długo syrena
          <select class="field mt-1" (change)="patch({ sirenSec: +val($event) })">
            @for (s of [30, 60, 120, 180, 300, 600]; track s) { <option [value]="s" [selected]="cfg().sirenSec === s">{{ s < 60 ? s + ' s' : s / 60 + ' min' }}</option> }
          </select>
        </label>
      </div>

      <div class="space-y-1.5">
        <label class="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
          <input type="checkbox" class="accent-rose-500" [checked]="cfg().panelSiren" (change)="patch({ panelSiren: $any($event.target).checked })" />
          Syrena i czerwony ekran w panelach (telefony, tablety, komputery z otwartym panelem)
        </label>
        <label class="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
          <input type="checkbox" class="accent-rose-500" [checked]="cfg().announce" (change)="patch({ announce: $any($event.target).checked })" />
          Komunikat „Uwaga! Alarm!” na telewizorach (z Ustawień komunikatów, także w ciszy nocnej)
        </label>
        @for (c of alarmCameras(); track c.id) {
          <label class="flex items-start gap-2 text-xs text-slate-300 cursor-pointer">
            <input type="checkbox" class="accent-rose-500 mt-0.5" [checked]="cfg().cameraIds.includes(c.id)" (change)="toggleCamera(c.id, $any($event.target).checked)" />
            <span>Kamera {{ c.name }}: {{ c.sonoff_api ? 'odstraszanie (zawyje sama, gdy wykryje ruch / człowieka)' : 'wyjście alarmowe (zewnętrzna syrena podłączona do kamery)' }}</span>
          </label>
        }
      </div>

      <div class="flex items-center justify-end gap-2">
        @if (msg(); as m) { <span class="text-xs mr-auto" [class.text-emerald-400]="m.ok" [class.text-rose-400]="!m.ok">{{ m.text }}</span> }
        <button (click)="save()" [disabled]="busy()" class="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-bold cursor-pointer disabled:opacity-50">Zapisz</button>
      </div>
    </div>
  `,
})
export class AlarmSettings {
  private readonly telemetry = inject(Telemetry);
  private readonly cctv = inject(CctvCameras);
  readonly closed = output<void>();
  readonly cfg = signal<AlarmConfig>(structuredClone(this.telemetry.alarmConfig() ?? ALARM_DEFAULTS));
  readonly busy = signal(false);
  readonly msg = signal<{ ok: boolean; text: string } | null>(null);

  readonly sensors = computed(() =>
    this.telemetry
      .devices()
      .filter((d) => typeof d.contact === 'boolean' || typeof d.occupancy === 'boolean')
      .sort((a, b) => Number(isOpenSensor(b)) - Number(isOpenSensor(a)) || a.friendly_name.localeCompare(b.friendly_name, 'pl')),
  );
  readonly alarmCameras = computed(() => this.cctv.cameras().filter((c) => c.sonoff_api || c.vendor_api === 'hanwha'));

  constructor() {
    void this.cctv.load();
  }

  isOpen(d: Device): boolean {
    return isOpenSensor(d);
  }
  on(d: Device): boolean {
    return this.cfg().sensors.some((s) => s.id === d.ieee_address);
  }
  delayed(d: Device): boolean {
    return this.cfg().sensors.find((s) => s.id === d.ieee_address)?.delayed === true;
  }
  val(e: Event): string {
    return (e.target as HTMLSelectElement).value;
  }
  patch(p: Partial<AlarmConfig>): void {
    this.cfg.update((c) => ({ ...c, ...p }));
    this.msg.set(null);
  }
  toggleSensor(d: Device, on: boolean): void {
    const rest = this.cfg().sensors.filter((s) => s.id !== d.ieee_address);
    // drzwi z kamerą (wejście) domyślnie z czasem na rozbrojenie, okna od razu
    this.patch({ sensors: on ? [...rest, { id: d.ieee_address, delayed: /drzwi|wej[sś]/i.test(d.friendly_name) }] : rest });
  }
  setDelayed(d: Device, delayed: boolean): void {
    this.patch({ sensors: this.cfg().sensors.map((s) => (s.id === d.ieee_address ? { ...s, delayed } : s)) });
  }
  toggleCamera(id: string, on: boolean): void {
    const rest = this.cfg().cameraIds.filter((c) => c !== id);
    this.patch({ cameraIds: on ? [...rest, id] : rest });
  }

  async save(): Promise<void> {
    this.busy.set(true);
    try {
      this.cfg.set(await this.telemetry.saveAlarmConfig(this.cfg()));
      this.msg.set({ ok: true, text: 'Zapisano.' });
    } catch {
      this.msg.set({ ok: false, text: 'Nie udało się zapisać.' });
    } finally {
      this.busy.set(false);
    }
  }
}
