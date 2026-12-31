import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { Icon } from '../../utils/icon';
import { Help } from '../../services/help';
import { HELP_TOPICS } from '../../help/help-content';
import { buildDeviceGuides, type DeviceGuide } from '../../help/device-guide';
import { Telemetry } from '../../services/telemetry';
import { normalizeSearch } from '../../services/device-search';
import { NgTemplateOutlet } from '@angular/common';

/**
 * Moduł „Instrukcja obsługi" w Ustawieniach: pełne wyjaśnienia funkcji panelu w jednym miejscu.
 * Ikony „i" przy kafelkach prowadzą tu i przewijają do właściwego tematu.
 */
@Component({
  selector: 'app-help-manual',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, NgTemplateOutlet],
  template: `
    <div class="space-y-4">
      <div class="p-5 rounded-2xl bg-slate-900/80 border border-slate-800">
        <h3 class="text-lg font-bold text-white flex items-center gap-2">
          <mat-icon class="!w-5 !h-5 text-cyan-300">menu_book</mat-icon>Instrukcja obsługi
        </h3>
        <p class="text-xs text-slate-400 mt-1">Jak działają najważniejsze funkcje domu. Ikona „i" przy kafelkach prowadzi tutaj.</p>
      </div>

      @if (guides().length) {
        <section class="p-5 rounded-2xl bg-slate-900/80 border border-slate-800 space-y-3">
          <h4 class="text-sm font-bold text-white flex items-center gap-2">
            <mat-icon class="!w-5 !h-5 text-cyan-300">devices_other</mat-icon>Twoje urządzenia
          </h4>
          <input
            type="search"
            class="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
            placeholder="Szukaj: nazwa, model, funkcja…"
            aria-label="Szukaj urządzenia lub funkcji"
            [value]="query()"
            (input)="query.set($any($event.target).value)"
          />
          @for (g of found(); track g.key) {
            <div [id]="'help-' + g.key" class="rounded-xl border bg-slate-950/60 scroll-mt-24" [class.border-slate-800]="help.topic() !== g.key" [class.border-cyan-600]="help.topic() === g.key">
              <button type="button" (click)="toggle(g.key)" [attr.aria-expanded]="isOpen(g.key)" class="w-full flex items-center gap-3 px-3 py-2.5 text-left cursor-pointer">
                <mat-icon class="!w-5 !h-5 text-cyan-300 shrink-0">{{ g.icon }}</mat-icon>
                <span class="min-w-0 flex-1">
                  <span class="block text-sm font-semibold text-white">{{ g.name }}</span>
                  <span class="block text-[11px] text-slate-500 truncate">{{ g.model }} · {{ g.devices.join(', ') }}</span>
                </span>
                <mat-icon class="!w-5 !h-5 text-slate-500 shrink-0">{{ isOpen(g.key) ? 'expand_less' : 'expand_more' }}</mat-icon>
              </button>
              @if (isOpen(g.key)) {
                <div class="px-3 pb-4 space-y-4 text-[13px] text-slate-300 leading-relaxed">
                  <p>{{ g.about }}</p>
                  @if (g.devices.length > 1) {
                    <p class="text-slate-400">W domu: {{ g.devices.join(', ') }}.</p>
                  }
                  <ng-container *ngTemplateOutlet="list; context: { $implicit: g.reads, title: 'Co pokazuje' }" />
                  <ng-container *ngTemplateOutlet="list; context: { $implicit: g.settings, title: 'Co ustawisz' }" />
                  @if (g.panel.length) {
                    <div>
                      <h5 class="font-bold text-white mb-1">Co jeszcze zrobisz w panelu</h5>
                      <ul class="list-disc pl-5 space-y-1">
                        @for (p of g.panel; track p) { <li>{{ p }}</li> }
                      </ul>
                    </div>
                  }
                  <ng-container *ngTemplateOutlet="list; context: { $implicit: g.missing, title: 'Czego nie ma w panelu' }" />
                  @if (g.tips.length) {
                    <div>
                      <h5 class="font-bold text-white mb-1">Warto wiedzieć</h5>
                      <ul class="list-disc pl-5 space-y-1">
                        @for (p of g.tips; track p) { <li>{{ p }}</li> }
                      </ul>
                    </div>
                  }
                </div>
              }
            </div>
          } @empty {
            <p class="text-sm text-slate-500">Nic nie znaleziono.</p>
          }
        </section>
      }

      <ng-template #list let-items let-title="title">
        @if (items.length) {
          <div>
            <h5 class="font-bold text-white mb-1">{{ title }}</h5>
            <dl class="divide-y divide-slate-800">
              @for (i of items; track i.label) {
                <div class="py-1.5">
                  <dt class="font-semibold text-slate-100">
                    {{ i.label }}@if (i.range) {<span class="ml-2 font-normal text-slate-500 whitespace-nowrap">{{ i.range }}</span>}
                  </dt>
                  <dd>{{ i.text }}</dd>
                  @if (i.where) {
                    <dd class="text-[11px] text-cyan-300/80">{{ i.where }}</dd>
                  }
                </div>
              }
            </dl>
          </div>
        }
      </ng-template>

      @for (t of topics; track t.key) {
        <section
          [id]="'help-' + t.key"
          class="p-5 rounded-2xl border transition-colors scroll-mt-24"
          [class.bg-slate-900/80]="help.topic() !== t.key"
          [class.border-slate-800]="help.topic() !== t.key"
          [class.bg-cyan-950/40]="help.topic() === t.key"
          [class.border-cyan-600]="help.topic() === t.key"
        >
          <h4 class="text-sm font-bold text-white flex items-center gap-2">
            <mat-icon class="!w-5 !h-5 text-cyan-300">{{ t.icon }}</mat-icon>{{ t.title }}
          </h4>
          <div class="mt-2 space-y-2">
            @for (p of t.body; track p) {
              <p class="text-[13px] text-slate-300 leading-relaxed">{{ p }}</p>
            }
          </div>
        </section>
      }
    </div>
  `,
})
export class HelpManual {
  readonly help = inject(Help);
  readonly topics = Object.entries(HELP_TOPICS).map(([key, t]) => ({ key, ...t }));

  private readonly telemetry = inject(Telemetry);
  readonly query = signal('');
  private readonly opened = signal<ReadonlySet<string>>(new Set());
  readonly guides = computed(() => buildDeviceGuides(this.telemetry.allDevices().filter((d) => !d.is_deleted)));
  readonly found = computed(() => {
    const words = normalizeSearch(this.query()).split(/\s+/).filter(Boolean);
    return words.length ? this.guides().filter((g) => words.every((w) => this.haystack(g).includes(w))) : this.guides();
  });

  private haystack(g: DeviceGuide): string {
    return normalizeSearch([g.name, g.model, ...g.devices, ...[...g.reads, ...g.settings, ...g.missing].map((i) => i.label)].join(' '));
  }

  isOpen(key: string): boolean {
    return this.opened().has(key);
  }

  toggle(key: string): void {
    this.opened.update((s) => {
      const next = new Set(s);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }

  constructor() {
    // Po wejściu z ikony „i" przewiń do wybranego tematu.
    effect(() => {
      const t = this.help.topic();
      if (!t) return;
      if (t.startsWith('device-')) untracked(() => this.opened.update((s) => new Set(s).add(t)));
      setTimeout(() => {
        document.getElementById('help-' + t)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 60);
    });
  }
}
