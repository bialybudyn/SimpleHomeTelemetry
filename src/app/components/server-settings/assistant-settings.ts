import { ChangeDetectionStrategy, Component, PLATFORM_ID, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { Icon } from '../../utils/icon';
import { HelpIcon } from '../help-icon/help-icon';
import { Assistant } from '../../services/assistant';
import { ASSISTANT_LIMIT_USD, ASSISTANT_MODELS, type AssistantConfig, type AssistantModel } from '../../models/assistant.models';

/** Ustawienia asystenta AI (administrator): klucz API, model, miesięczny limit i stan wtyczki. */
@Component({
  selector: 'app-assistant-settings',
  imports: [Icon, HelpIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="p-5 rounded-2xl bg-slate-900/60 border border-slate-800 space-y-4">
      <div class="flex items-center gap-2">
        <mat-icon class="text-base !w-5 !h-5 text-violet-400">smart_toy</mat-icon>
        <h3 class="text-lg font-bold text-white">Asystent AI</h3>
        <app-help-icon topic="assistant" />
      </div>

      @if (cfg(); as c) {
        <div class="space-y-1">
          <label class="text-xs font-semibold text-slate-400" for="ai-key">Klucz API Claude</label>
          <div class="flex flex-wrap items-center gap-2">
            <input
              id="ai-key" type="password" autocomplete="off" spellcheck="false"
              class="flex-1 min-w-[12rem] rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-sm text-slate-100"
              [value]="key()" (input)="key.set(val($event))"
              [placeholder]="c.hasKey ? 'Zapisany. Wklej nowy, aby zmienić' : 'sk-ant-api…'"
            />
            <button (click)="saveKey()" [disabled]="busy() || !key().trim()" class="px-4 py-2 rounded-lg bg-violet-600 text-white text-sm font-semibold cursor-pointer disabled:opacity-50">{{ busy() ? 'Sprawdzam…' : 'Zapisz klucz' }}</button>
            @if (c.hasKey) {
              <button (click)="save({ apiKey: null })" [disabled]="busy()" class="px-3 py-2 rounded-lg bg-slate-800 text-rose-300 text-sm cursor-pointer disabled:opacity-50">Usuń</button>
            }
          </div>
        </div>

        <label class="flex items-center gap-2 cursor-pointer select-none">
          <input type="checkbox" [checked]="c.enabled" [disabled]="busy()" (change)="save({ enabled: checked($event) })" class="w-4 h-4 accent-violet-500" />
          <span class="text-sm text-slate-200">Asystent w czacie</span>
        </label>

        <div class="flex flex-wrap gap-4">
          <div class="space-y-1">
            <label class="text-xs font-semibold text-slate-400 block" for="ai-model">Model</label>
            <select id="ai-model" [disabled]="busy()" (change)="setModel($event)" class="rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-sm text-slate-100">
              @for (m of models; track m.id) { <option [value]="m.id" [selected]="m.id === c.model">{{ m.label }} ({{ m.hint }})</option> }
            </select>
          </div>
          <div class="space-y-1">
            <label class="text-xs font-semibold text-slate-400 block" for="ai-limit">Limit miesięczny (USD)</label>
            <input id="ai-limit" type="number" [min]="limit.min" [max]="limit.max" step="1" [value]="c.limitUsd" [disabled]="busy()" (change)="setLimit($event)" class="w-28 rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-sm text-slate-100" />
          </div>
        </div>

        <div class="text-sm text-slate-300">W tym miesiącu: ok. {{ money(c.spentUsd) }} USD · pytań: {{ c.questions }}</div>
        <div class="text-sm text-slate-300">Wtyczka w aplikacji Claude: {{ c.pluginUsedAt ? 'użyta ' + when(c.pluginUsedAt) : 'jeszcze nieużyta' }}</div>
      } @else if (!error()) {
        <div class="text-sm text-slate-400">Wczytywanie…</div>
      }
      @if (saved()) { <div class="text-emerald-400 text-xs">Zapisano.</div> }
      @if (error()) { <div class="text-rose-400 text-xs">{{ error() }}</div> }
    </div>
  `,
})
export class AssistantSettings {
  private readonly ai = inject(Assistant);
  readonly models = ASSISTANT_MODELS;
  readonly limit = ASSISTANT_LIMIT_USD;
  readonly cfg = signal<AssistantConfig | null>(null);
  readonly key = signal('');
  readonly busy = signal(false);
  readonly saved = signal(false);
  readonly error = signal('');

  constructor() {
    if (isPlatformBrowser(inject(PLATFORM_ID))) {
      this.ai.config().then((c) => this.cfg.set(c)).catch(() => this.error.set('Nie udało się wczytać.'));
    }
  }

  val(e: Event): string { return (e.target as HTMLInputElement | HTMLSelectElement).value; }
  checked(e: Event): boolean { return (e.target as HTMLInputElement).checked; }
  money(n: number): string { return n.toLocaleString('pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  when(ts: number): string { return new Date(ts).toLocaleString('pl-PL', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }); }

  setModel(e: Event): void { void this.save({ model: this.val(e) as AssistantModel }); }
  setLimit(e: Event): void { void this.save({ limitUsd: Number(this.val(e)) }); }

  async saveKey(): Promise<void> {
    if (await this.save({ apiKey: this.key().trim() })) this.key.set('');
  }

  async save(patch: Parameters<Assistant['save']>[0]): Promise<boolean> {
    this.busy.set(true);
    this.saved.set(false);
    this.error.set('');
    const res = await this.ai.save(patch);
    this.busy.set(false);
    if (res.config) {
      this.cfg.set(res.config);
      this.saved.set(true);
      return true;
    }
    this.error.set(res.error ?? '');
    return false;
  }
}
