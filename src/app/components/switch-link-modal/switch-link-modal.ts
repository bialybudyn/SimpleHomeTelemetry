import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Icon } from '../../utils/icon';
import { HelpIcon } from '../help-icon/help-icon';
import { DeviceSelect } from '../device-select/device-select';
import { firstValueFrom } from 'rxjs';
import { Telemetry } from '../../services/telemetry';
import { ConfirmDialog } from '../../services/confirm-dialog';
import type { Device } from '../../models/telemetry.models';
import { ACTION_LABELS, MODE_LABELS, type SwitchLink, type SwitchLinkMode, type SwitchLinkRule } from '../../models/switch-link.models';
import { flattenExposes } from '../../../backend/state-mapper';

const emptyLink = (): SwitchLink => ({ id: '', name: '', enabled: true, sourceId: '', targetIds: [], rules: [] });

/** Akcje przycisku zgłaszane przez Zigbee2MQTT (pole `action` w exposes). */
export function actionValues(dev: Device | undefined): string[] {
  const f = flattenExposes(dev?.exposes).find((x) => x.property === 'action');
  return Array.isArray(f?.values) ? f!.values.map(String).filter((v) => v !== '') : [];
}

/** Domyślne reguły dla wybranego włącznika. */
export function defaultRules(dev: Device | undefined): SwitchLinkRule[] {
  const actions = actionValues(dev);
  if (actions.length > 0) {
    const rules: SwitchLinkRule[] = [];
    if (actions.includes('single')) rules.push({ trigger: { kind: 'action', action: 'single' }, mode: 'toggle' });
    if (actions.includes('long')) rules.push({ trigger: { kind: 'action', action: 'long' }, mode: 'off' });
    if (actions.includes('on')) rules.push({ trigger: { kind: 'action', action: 'on' }, mode: 'on' });
    if (actions.includes('off')) rules.push({ trigger: { kind: 'action', action: 'off' }, mode: 'off' });
    if (rules.length === 0) rules.push({ trigger: { kind: 'action', action: actions[0] }, mode: 'toggle' });
    return rules;
  }
  return [{ trigger: { kind: 'state' }, mode: 'mirror' }];
}

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-switch-link-modal',
  imports: [DeviceSelect, HelpIcon, Icon],
  template: `
    <div class="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-slate-950/85 backdrop-blur-md" (click)="closed.emit()">
      <div class="w-full max-w-xl bg-slate-900 border border-slate-800 rounded-3xl shadow-2xl flex flex-col max-h-[96vh]" (click)="$event.stopPropagation()">
        <div class="px-5 py-4 border-b border-slate-800 flex items-center justify-between gap-3">
          <div class="flex items-center gap-3">
            <div class="w-10 h-10 rounded-xl bg-cyan-500/15 text-cyan-400 flex items-center justify-center"><mat-icon>toggle_on</mat-icon></div>
            <div>
              <h3 class="font-bold text-white">{{ draft().id ? draft().name : 'Włącznik → sterownik' }}</h3>
              <div class="text-[11px] text-slate-400">Szablon: połącz włącznik ze sterownikiem dopuszkowym</div>
            </div>
          </div>
          <button (click)="closed.emit()" class="text-slate-400 hover:text-white cursor-pointer" aria-label="Zamknij"><mat-icon>close</mat-icon></button>
        </div>

        <div class="p-5 overflow-y-auto space-y-4 text-sm">
          @if (message(); as m) {
            <div class="p-2.5 rounded-xl border text-xs" [class]="m.ok ? 'bg-emerald-950/40 border-emerald-800 text-emerald-300' : 'bg-rose-950/40 border-rose-800 text-rose-300'">{{ m.text }}</div>
          }

          <label class="block"><span class="lbl">Nazwa</span><input class="field" [value]="draft().name" (input)="patch({ name: val($event) })" placeholder="np. Światło w łazience" /></label>

          <label class="block">
            <span class="lbl">Włącznik</span>
            <app-device-select class="block" label="Włącznik" emptyLabel="— wybierz (np. SNZB-01P, włącznik ścienny) —" [devices]="sources()" [detail]="sourceDetail" [value]="draft().sourceId" (valueChange)="setSource($event)" />
          </label>

          <div>
            <span class="lbl">Sterowniki ({{ draft().targetIds.length }})</span>
            <div class="pick">
              @for (d of targets(); track d.ieee_address) {
                <label class="pick-row">
                  <input type="checkbox" [checked]="draft().targetIds.includes(d.ieee_address)" (change)="toggleTarget(d.ieee_address)" />
                  <span class="flex-1">{{ d.friendly_name }}</span>
                  <span class="text-slate-500 font-mono text-[11px]">{{ d.model }} · {{ d.state === 'ON' ? 'wł.' : d.state === 'OFF' ? 'wył.' : '?' }}</span>
                </label>
              } @empty { <span class="text-slate-500 text-xs">Brak przekaźników.</span> }
            </div>
          </div>

          @if (source(); as src) {
            <div class="space-y-2">
              <span class="lbl">Co robi włącznik</span>
              @if (buttonActions().length > 0) {
                @for (a of buttonActions(); track a) {
                  <div class="flex items-center gap-2">
                    <span class="w-44 text-xs text-slate-300">{{ actionLabel(a) }}</span>
                    <select class="field" (change)="setActionMode(a, val($event))">
                      <option value="" [selected]="!modeFor(a)">— nic —</option>
                      @for (m of actionModes; track m) { <option [value]="m" [selected]="modeFor(a) === m">{{ modeLabel(m) }}</option> }
                    </select>
                  </div>
                }
              } @else {
                <select class="field" (change)="setStateMode(val($event))">
                  @for (m of stateModes; track m) { <option [value]="m" [selected]="stateMode() === m">{{ modeLabel(m) }}</option> }
                </select>
                <div class="hint">Działa w obie strony.</div>
              }
            </div>
          }

          @if (draft().id && (canBind() || draft().zigbeeBound)) {
            <div class="p-3 rounded-xl bg-slate-950/60 border border-slate-800 space-y-2">
              <div class="flex items-center gap-2 text-xs font-bold" [class]="draft().zigbeeBound ? 'text-emerald-300' : 'text-slate-300'">
                <mat-icon class="text-sm !w-4 !h-4">hub</mat-icon>
                {{ draft().zigbeeBound ? 'Połączone bezpośrednio w sieci Zigbee' : 'Połączenie bezpośrednie w sieci Zigbee (bind)' }}
              </div>
              <div class="hint !mt-0 flex items-center gap-1">Kliknij włącznik tuż przed połączeniem. <app-help-icon topic="zigbeeBind" /></div>
              <button (click)="bind(!draft().zigbeeBound)" [disabled]="busy()" class="btn-secondary w-full disabled:opacity-50">
                {{ busy() ? 'Czekam na Zigbee2MQTT…' : draft().zigbeeBound ? 'Rozłącz w sieci Zigbee' : 'Połącz bezpośrednio' }}
              </button>
            </div>
          }
        </div>

        <div class="px-5 py-4 border-t border-slate-800 flex items-center gap-2">
          @if (draft().id) {
            <button (click)="remove()" class="px-3 py-2 rounded-xl text-xs bg-rose-950/60 hover:bg-rose-900 text-rose-300 cursor-pointer flex items-center gap-1"><mat-icon class="text-sm !w-4 !h-4">delete</mat-icon>Usuń</button>
            <label class="flex items-center gap-2 text-xs text-slate-300 ml-2"><input type="checkbox" class="accent-cyan-500" [checked]="draft().enabled" (change)="patch({ enabled: chk($event) })" />Włączone</label>
          }
          <div class="ml-auto flex gap-2">
            <button (click)="closed.emit()" class="btn-secondary">Zamknij</button>
            <button (click)="save()" [disabled]="busy()" class="btn-primary">{{ draft().id ? 'Zapisz' : 'Połącz' }}</button>
          </div>
        </div>
      </div>
    </div>
  `,
  styles: [
    `.lbl { display:block; font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:.05em; color:#94a3b8; margin-bottom:.35rem; }
     .hint { display:block; font-size:11px; color:#64748b; margin-top:.25rem; line-height:1.35; }
     .field { width:100%; background:#020617; border:1px solid #334155; border-radius:.6rem; padding:.45rem .6rem; color:#e2e8f0; font-size:.85rem; }
     .field:focus { outline:none; border-color:#06b6d4; }
     .pick { max-height:11rem; overflow-y:auto; border:1px solid #1e293b; border-radius:.6rem; padding:.25rem; background:rgba(2,6,23,.5); }
     .pick-row { display:flex; align-items:center; gap:.5rem; padding:.3rem .4rem; font-size:12px; color:#e2e8f0; border-radius:.4rem; cursor:pointer; }
     .pick-row:hover { background:#0f172a; }
     .pick-row input { accent-color:#06b6d4; width:1rem; height:1rem; }
     .btn-primary { background:#0891b2; color:#fff; font-weight:700; font-size:.85rem; padding:.5rem 1rem; border-radius:.75rem; cursor:pointer; }
     .btn-primary:disabled { opacity:.5; }
     .btn-secondary { background:#1e293b; color:#cbd5e1; font-size:.85rem; padding:.5rem 1rem; border-radius:.75rem; cursor:pointer; }`,
  ],
})
export class SwitchLinkModal {
  private readonly http = inject(HttpClient);
  private readonly telemetry = inject(Telemetry);
  private readonly confirmDialog = inject(ConfirmDialog);

  readonly link = input<SwitchLink | null>(null);
  readonly closed = output<void>();
  readonly changed = output<void>();

  readonly draft = signal<SwitchLink>(emptyLink());
  readonly busy = signal(false);
  readonly message = signal<{ text: string; ok: boolean } | null>(null);
  readonly actionModes: SwitchLinkMode[] = ['toggle', 'on', 'off'];
  readonly stateModes: SwitchLinkMode[] = ['mirror', 'follow', 'toggle'];

  private readonly devices = computed(() => this.telemetry.devices().filter((d) => !d.is_deleted));
  readonly sources = computed(() => this.devices().filter((d) => this.isButton(d) || d.category === 'switch' || d.category === 'plug'));
  readonly targets = computed(() => this.devices().filter((d) => (d.category === 'switch' || d.category === 'plug') && d.ieee_address !== this.draft().sourceId));
  readonly source = computed(() => this.devices().find((d) => d.ieee_address === this.draft().sourceId));
  /** Połączenie bezpośrednie działa tylko między urządzeniami Zigbee (z Wi-Fi się nie da). */
  readonly canBind = computed(() => {
    const zigbee = (id: string) => this.devices().find((d) => d.ieee_address === id)?.driver === 'zigbee2mqtt';
    const { sourceId, targetIds } = this.draft();
    return zigbee(sourceId) && targetIds.length > 0 && targetIds.every(zigbee);
  });
  readonly buttonActions = computed(() => actionValues(this.source()));
  readonly stateMode = computed(() => this.draft().rules.find((r) => r.trigger.kind === 'state')?.mode ?? 'mirror');

  constructor() {
    effect(() => {
      const l = this.link();
      untracked(() => this.draft.set(structuredClone(l ?? emptyLink())));
    });
  }

  readonly sourceDetail = (d: Device): string => `${d.model}${this.isButton(d) ? ' (przycisk)' : ''}`;
  isButton(d: Device): boolean {
    return actionValues(d).length > 0 && d.category !== 'switch' && d.category !== 'plug';
  }
  actionLabel(a: string): string {
    return ACTION_LABELS[a] ? `${ACTION_LABELS[a]} (${a})` : a;
  }
  modeLabel(m: SwitchLinkMode): string {
    return MODE_LABELS[m];
  }
  modeFor(action: string): SwitchLinkMode | '' {
    return this.draft().rules.find((r) => r.trigger.kind === 'action' && r.trigger.action === action)?.mode ?? '';
  }
  val(e: Event): string {
    return (e.target as HTMLInputElement).value;
  }
  chk(e: Event): boolean {
    return (e.target as HTMLInputElement).checked;
  }
  patch(p: Partial<SwitchLink>): void {
    this.draft.update((d) => ({ ...d, ...p }));
  }

  setSource(id: string): void {
    const dev = this.devices().find((d) => d.ieee_address === id);
    this.draft.update((d) => ({
      ...d,
      sourceId: id,
      targetIds: d.targetIds.filter((t) => t !== id),
      rules: defaultRules(dev),
      name: d.name || (dev ? `${dev.friendly_name} → sterownik` : ''),
    }));
  }
  toggleTarget(id: string): void {
    this.draft.update((d) => ({ ...d, targetIds: d.targetIds.includes(id) ? d.targetIds.filter((x) => x !== id) : [...d.targetIds, id] }));
  }
  setActionMode(action: string, mode: string): void {
    this.draft.update((d) => {
      const rules = d.rules.filter((r) => !(r.trigger.kind === 'action' && r.trigger.action === action));
      if (mode) rules.push({ trigger: { kind: 'action', action }, mode: mode as SwitchLinkMode });
      return { ...d, rules };
    });
  }
  setStateMode(mode: string): void {
    this.patch({ rules: [{ trigger: { kind: 'state' }, mode: mode as SwitchLinkMode }] });
  }

  async save(): Promise<void> {
    const d = this.draft();
    this.busy.set(true);
    try {
      const res = d.id
        ? await firstValueFrom(this.http.put<{ link: SwitchLink }>(`/api/switch-links/${d.id}`, d))
        : await firstValueFrom(this.http.post<{ link: SwitchLink }>('/api/switch-links', d));
      this.draft.set(structuredClone(res.link));
      this.flash(d.id ? 'Zapisano.' : 'Połączono. Kliknij włącznik, żeby sprawdzić.', true);
      this.changed.emit();
    } catch (e) {
      this.flash((e as { error?: { message?: string } })?.error?.message || 'Nie udało się zapisać.', false);
    } finally {
      this.busy.set(false);
    }
  }

  async bind(on: boolean): Promise<void> {
    this.busy.set(true);
    try {
      const res = await firstValueFrom(
        this.http.post<{ link: SwitchLink; message: string }>(`/api/switch-links/${this.draft().id}/bind`, { unbind: !on }),
      );
      this.patch({ zigbeeBound: res.link.zigbeeBound });
      this.flash(on ? 'Połączono w sieci Zigbee.' : 'Rozłączono w sieci Zigbee.', true);
      this.changed.emit();
    } catch (e) {
      this.flash((e as { error?: { message?: string } })?.error?.message || 'Zigbee2MQTT nie wykonał połączenia.', false);
    } finally {
      this.busy.set(false);
    }
  }

  async remove(): Promise<void> {
    const ok = await this.confirmDialog.ask({ title: `Usunąć „${this.draft().name}”?`, confirmLabel: 'Usuń', danger: true });
    if (!ok) return;
    await firstValueFrom(this.http.delete(`/api/switch-links/${this.draft().id}`));
    this.changed.emit();
    this.closed.emit();
  }

  private flash(text: string, ok: boolean): void {
    this.message.set({ text, ok });
  }
}
