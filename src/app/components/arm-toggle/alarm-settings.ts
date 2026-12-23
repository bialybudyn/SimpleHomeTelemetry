import { ChangeDetectionStrategy, Component, computed, inject, output, signal } from '@angular/core';
import { Icon } from '../../utils/icon';
import { Telemetry } from '../../services/telemetry';
import { CctvCameras } from '../../services/cctv-cameras';
import { ALARM_DEFAULTS, ALARM_PHOTO_BURST as BURST_FRAMES, effectiveAlarmSensors, looksLikeEntry, type AlarmConfig, type AlarmSensor } from '../../models/arm.models';
import { PinPad } from './pin-pad';
import { CAMERA_ALARM_LABELS, cameraAlarmKind } from '../../models/cctv-vendor.models';
import { isOpenSensor, type Device } from '../../models/telemetry.models';
import { Hint } from '../../utils/hint';

/** Ustawienia alarmu: które czujniki go wywołują, czasy na wyjście / wejście, syrena, kamery. */
@Component({
  selector: 'app-alarm-settings',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Hint, Icon, PinPad],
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
      <p appHint class="text-xs text-slate-400">
        Przy uzbrojonym domu otwarcie zaznaczonego okna/drzwi albo ruch na czujniku wywołuje alarm: powiadomienie krytyczne
        (e-mail / Telegram / push), syrenę i czerwony ekran w panelach, komunikat na telewizorach, alarm kamer
        i automatyzacje z wyzwalaczem „Alarm (włamanie)”.
      </p>

      @if (armed()) {
        <div class="p-3 rounded-xl bg-amber-950/60 border border-amber-800 text-amber-200 text-xs">Dom jest uzbrojony — ustawienia (czujniki, PIN) zmienisz po rozbrojeniu.</div>
      }

      <div>
        <div class="text-xs font-bold text-slate-300 mb-2">Czujniki alarmu</div>
        <label class="flex items-start gap-2 mb-2 p-3 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-200 cursor-pointer">
          <input type="checkbox" class="accent-rose-500 mt-0.5" [checked]="cfg().allContacts" (change)="patch({ allContacts: $any($event.target).checked })" />
          <span><b>Wszystkie czujniki otwarcia</b> (okna i drzwi, także dodane później) — nie trzeba niczego tworzyć dla każdego czujnika.
            Odznacz poniżej te, które mają nie uzbrajać (np. okno dachowe zostawiane na mikrouchyle). Czujniki ruchu zaznacz ręcznie.</span>
        </label>
        @if (!sensors().length) {
          <div class="text-xs text-slate-500">Brak czujników otwarcia ani ruchu.</div>
        }
        <div class="grid gap-1.5 sm:grid-cols-2">
          @for (d of sensors(); track d.ieee_address) {
            <div class="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 rounded-xl bg-slate-950 border" [class.border-rose-800]="on(d)" [class.border-slate-800]="!on(d)">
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
                <label class="flex items-center gap-1 text-[11px] text-slate-400 shrink-0 cursor-pointer" title="Pełnoekranowy, głośny alarm na telefonie dla tego czujnika. Bez zaznaczenia — zwykłe powiadomienie krytyczne (bez przejmowania ekranu).">
                  <input type="checkbox" class="accent-rose-500" [checked]="fullscreen(d)" (change)="setFullscreen(d, $any($event.target).checked)" />
                  pełny ekran
                </label>
              }
            </div>
          }
        </div>
        <div appHint class="text-[11px] text-slate-500 mt-1.5">Uzbraja: {{ activeCount() }} czujników. „wejście” zaznacz przy drzwiach, którymi wchodzisz (i czujniku ruchu w przedpokoju) — dają czas na rozbrojenie. Okna włączają alarm od razu. „pełny ekran” (domyślnie wł.) — czy ten czujnik odpala na telefonie głośny, pełnoekranowy alarm; bez niego dostaniesz samo powiadomienie krytyczne.</div>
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
        <div class="pt-1 text-xs text-slate-300">Alarm dźwiękowy w kamerach</div>
        <label class="flex items-start gap-2 text-xs text-slate-300 cursor-pointer">
          <input type="checkbox" class="accent-rose-500 mt-0.5" [checked]="cfg().allAlarmCameras" (change)="patch({ allAlarmCameras: $any($event.target).checked })" />
          <span>Wszystkie kamery, które mają alarm (także dodane później)</span>
        </label>
        @if (!cfg().allAlarmCameras) {
          <div class="ml-5 space-y-1">
            @for (c of cameras(); track c.id) {
              @if (alarmKind(c); as kind) {
                <label class="flex items-start gap-2 text-xs text-slate-300 cursor-pointer">
                  <input type="checkbox" class="accent-rose-500 mt-0.5" [checked]="cfg().cameraIds.includes(c.id)" (change)="toggleCamera(c.id, $any($event.target).checked)" />
                  <span>{{ c.name }} <span class="text-slate-500">— {{ alarmLabels[kind] }}</span></span>
                </label>
              } @else {
                <div class="flex items-start gap-2 text-xs text-slate-500" title="Odstraszanie: kamera Sonoff z hasłem panelu WWW. Wyjście alarmowe: kamera z API Hikvision albo Hanwha (CCTV → ustawienia kamery).">
                  <input type="checkbox" disabled class="mt-0.5" />
                  <span>{{ c.name }} — bez alarmu (ustaw API producenta w CCTV)</span>
                </div>
              }
            }
          </div>
        }
      </div>

      <div class="pt-3 border-t border-slate-800 space-y-2">
        <div class="text-xs font-bold text-slate-300 flex items-center gap-2"><mat-icon class="!text-base !w-4 !h-4 text-rose-400">photo_camera</mat-icon>Zdjęcia z kamer</div>
        <label class="flex items-start gap-2 text-xs text-slate-300 cursor-pointer">
          <input type="checkbox" class="accent-rose-500 mt-0.5" [checked]="cfg().photos" (change)="patch({ photos: $any($event.target).checked })" />
          <span>Przy uzbrojonym domu każdy ruch / otwarcie na czujniku alarmu i każde wykrycie przez kamerę robi serię {{ burst }} zdjęć
            (kamera obrotowa w tym czasie jedzie za ruchem). Zdjęcia trafiają do CCTV → Zdjęcia (48 h), na Pulpit i w powiadomieniu (push / Telegram / e-mail, najwyżej co minutę z jednej kamery).
            Nie trzeba do tego automatyzacji.</span>
        </label>
        @if (cfg().photos) {
          <label class="flex items-center gap-2 text-xs text-slate-300 cursor-pointer ml-5">
            <input type="checkbox" class="accent-rose-500" [checked]="cfg().photoAllCameras" (change)="patch({ photoAllCameras: $any($event.target).checked })" />
            Wszystkie kamery (także dodane później)
          </label>
          @if (!cfg().photoAllCameras) {
            <div class="ml-5 grid gap-1 sm:grid-cols-2">
              @for (c of cameras(); track c.id) {
                <label class="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                  <input type="checkbox" class="accent-rose-500" [checked]="cfg().photoCameraIds.includes(c.id)" (change)="togglePhotoCamera(c.id, $any($event.target).checked)" />
                  {{ c.name }}
                </label>
              }
            </div>
          }
          <div appHint class="ml-5 text-[11px] text-slate-500">Czujnik z przypisaną kamerą (CCTV przy czujniku) robi zdjęcia zawsze z tej kamery. Kamera zewnętrzna przy wietrze potrafi często zgłaszać ruch — wtedy odznacz „wszystkie” i wybierz kamery w domu.</div>
        }
      </div>

      <div class="pt-3 border-t border-slate-800 space-y-2">
        <div class="text-xs font-bold text-slate-300 flex items-center gap-2"><mat-icon class="!text-base !w-4 !h-4 text-rose-400">pin</mat-icon>PIN do rozbrajania</div>
        <div class="text-[11px] text-slate-500">
          {{ hasPin() ? 'PIN jest ustawiony: rozbrojenie i wyciszenie syreny wymagają PIN-u (5 błędów = blokada na 5 min i powiadomienie). Głosem nie da się wtedy rozbroić.' : 'Bez PIN-u rozbroi każdy, kto ma otwarty panel. Ustaw 4–8 cyfr.' }}
          Zapomniany PIN usunie administrator przyciskiem poniżej.
        </div>
        @switch (pinStep()) {
          @case ('current') {
            <app-pin-pad label="Obecny PIN" [busy]="busy()" [error]="pinMsg()" (submitted)="currentPin($event)" />
          }
          @case ('new') {
            <app-pin-pad label="Nowy PIN (4–8 cyfr)" [busy]="busy()" [error]="pinMsg()" (submitted)="pinNew.set($event); pinStep.set('repeat'); pinMsg.set(null)" />
          }
          @case ('repeat') {
            <app-pin-pad label="Powtórz nowy PIN" [busy]="busy()" [error]="pinMsg()" (submitted)="repeatPin($event)" />
          }
        }
        <div class="flex flex-wrap gap-2">
          @if (pinStep() === 'idle') {
            <button (click)="startPin(false)" [disabled]="armed()" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold cursor-pointer disabled:opacity-40">{{ hasPin() ? 'Zmień PIN' : 'Ustaw PIN' }}</button>
            @if (hasPin()) {
              <button (click)="startPin(true)" [disabled]="armed()" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs cursor-pointer disabled:opacity-40">Usuń PIN</button>
              <button (click)="adminReset()" [disabled]="armed()" class="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-slate-400 text-xs cursor-pointer disabled:opacity-40" title="Tylko konto administratora">Nie pamiętam PIN-u (administrator)</button>
            }
          } @else {
            <button (click)="cancelPin()" class="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-300 text-xs cursor-pointer">Anuluj</button>
          }
          @if (pinStep() === 'idle' && pinMsg(); as m) { <span class="text-xs text-slate-300 self-center">{{ m }}</span> }
        </div>
      </div>

      <div class="flex items-center justify-end gap-2">
        @if (msg(); as m) { <span class="text-xs mr-auto" [class.text-emerald-400]="m.ok" [class.text-rose-400]="!m.ok">{{ m.text }}</span> }
        <button (click)="save()" [disabled]="busy() || armed()" class="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-bold cursor-pointer disabled:opacity-50">Zapisz</button>
      </div>
    </div>
  `,
})
export class AlarmSettings {
  private readonly telemetry = inject(Telemetry);
  private readonly cctv = inject(CctvCameras);
  readonly closed = output<void>();
  readonly cfg = signal<AlarmConfig>({ ...ALARM_DEFAULTS, ...structuredClone(this.telemetry.alarmConfig() ?? ALARM_DEFAULTS) });
  readonly busy = signal(false);
  readonly msg = signal<{ ok: boolean; text: string } | null>(null);

  readonly sensors = computed(() =>
    this.telemetry
      .devices()
      .filter((d) => typeof d.contact === 'boolean' || typeof d.occupancy === 'boolean')
      .sort((a, b) => Number(isOpenSensor(b)) - Number(isOpenSensor(a)) || a.friendly_name.localeCompare(b.friendly_name, 'pl')),
  );
  readonly armed = computed(() => (this.telemetry.alarmStatus()?.phase ?? 'off') !== 'off');
  readonly hasPin = computed(() => this.telemetry.alarmStatus()?.pin === true);
  readonly activeCount = computed(() => effectiveAlarmSensors(this.cfg(), this.telemetry.devices()).length);
  readonly pinStep = signal<'idle' | 'current' | 'new' | 'repeat' | 'save'>('idle');
  readonly pinRemove = signal(false);
  readonly pinCurrent = signal('');
  readonly pinNew = signal('');
  readonly pinMsg = signal<string | null>(null);
  readonly alarmLabels = CAMERA_ALARM_LABELS;
  alarmKind(c: Parameters<typeof cameraAlarmKind>[0]) {
    return cameraAlarmKind(c);
  }
  readonly cameras = computed(() => this.cctv.cameras().filter((c) => c.enabled));
  readonly burst = BURST_FRAMES;

  constructor() {
    void this.cctv.load();
  }

  isOpen(d: Device): boolean {
    return isOpenSensor(d);
  }
  private effective(d: Device) {
    return effectiveAlarmSensors(this.cfg(), [d]).find((s) => s.id === d.ieee_address);
  }
  on(d: Device): boolean {
    return !!this.effective(d);
  }
  delayed(d: Device): boolean {
    return this.effective(d)?.delayed === true;
  }
  fullscreen(d: Device): boolean {
    return this.effective(d)?.fullscreen !== false;
  }
  val(e: Event): string {
    return (e.target as HTMLSelectElement).value;
  }
  patch(p: Partial<AlarmConfig>): void {
    this.cfg.update((c) => ({ ...c, ...p }));
    this.msg.set(null);
  }
  toggleSensor(d: Device, on: boolean): void {
    const c = this.cfg();
    const rest = c.sensors.filter((s) => s.id !== d.ieee_address);
    const excluded = c.excluded.filter((x) => x !== d.ieee_address);
    const auto = c.allContacts && isOpenSensor(d);
    if (on) {
      // czujnik otwarcia przy „wszystkich”: wystarczy zdjąć wykluczenie
      this.patch({ excluded, sensors: auto ? rest : [...rest, { id: d.ieee_address, delayed: looksLikeEntry(d.friendly_name), fullscreen: true }] });
    } else {
      this.patch({ sensors: rest, excluded: auto ? [...excluded, d.ieee_address] : excluded });
    }
  }
  /** Zmienia flagę czujnika, zachowując pozostałe (dla auto-kontaktronów tworzy jawny wpis z bieżącymi wartościami). */
  private upsertSensor(d: Device, changes: Partial<AlarmSensor>): void {
    const cur = this.effective(d);
    const base: AlarmSensor = cur ?? { id: d.ieee_address, delayed: looksLikeEntry(d.friendly_name), fullscreen: true };
    const rest = this.cfg().sensors.filter((s) => s.id !== d.ieee_address);
    this.patch({ sensors: [...rest, { ...base, id: d.ieee_address, ...changes }] });
  }
  setDelayed(d: Device, delayed: boolean): void {
    this.upsertSensor(d, { delayed });
  }
  setFullscreen(d: Device, fullscreen: boolean): void {
    this.upsertSensor(d, { fullscreen });
  }

  startPin(remove: boolean): void {
    this.pinRemove.set(remove);
    this.pinCurrent.set('');
    this.pinMsg.set(null);
    this.pinStep.set(this.hasPin() ? 'current' : 'new');
  }
  cancelPin(): void {
    this.pinStep.set('idle');
    this.pinMsg.set(null);
  }
  currentPin(pin: string): void {
    this.pinCurrent.set(pin);
    this.pinMsg.set(null);
    if (this.pinRemove()) void this.savePin('');
    else this.pinStep.set('new');
  }
  repeatPin(pin: string): void {
    if (pin !== this.pinNew()) {
      this.pinMsg.set('PIN-y się różnią — wpisz nowy jeszcze raz.');
      this.pinStep.set('new');
      return;
    }
    void this.savePin(pin);
  }
  async savePin(pin: string): Promise<void> {
    this.busy.set(true);
    try {
      const on = await this.telemetry.setAlarmPin(pin, this.pinCurrent() || undefined);
      this.pinStep.set('idle');
      this.pinMsg.set(on ? 'PIN zapisany.' : 'PIN usunięty.');
    } catch (err) {
      this.pinMsg.set(this.telemetry.alarmError(err, 'Nie udało się zapisać PIN-u.'));
      this.pinStep.set(this.hasPin() ? 'current' : 'new');
    } finally {
      this.busy.set(false);
    }
  }
  async adminReset(): Promise<void> {
    if (!confirm('Usunąć PIN alarmu? Wymaga konta administratora panelu.')) return;
    try {
      await this.telemetry.resetAlarmPin();
      this.pinMsg.set('PIN usunięty przez administratora.');
    } catch (err) {
      this.pinMsg.set((err as { error?: { detail?: string; message?: string } })?.error?.detail ?? this.telemetry.alarmError(err, 'Nie udało się.'));
    }
  }
  togglePhotoCamera(id: string, on: boolean): void {
    const rest = this.cfg().photoCameraIds.filter((c) => c !== id);
    this.patch({ photoCameraIds: on ? [...rest, id] : rest });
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
