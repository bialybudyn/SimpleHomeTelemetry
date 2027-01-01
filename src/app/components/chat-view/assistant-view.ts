import { ChangeDetectionStrategy, Component, ElementRef, effect, inject, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Icon } from '../../utils/icon';
import { HelpIcon } from '../help-icon/help-icon';
import { Assistant } from '../../services/assistant';
import { Auth } from '../../services/auth';
import { ASSISTANT_MAX_TEXT } from '../../models/assistant.models';

/** Rozmowa z asystentem AI w oknie czatu. */
@Component({
  selector: 'app-assistant-view',
  imports: [FormsModule, Icon, HelpIcon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex-1 min-h-0 flex flex-col rounded-2xl border border-slate-800 bg-slate-900/60 overflow-hidden">
      <div class="flex items-center gap-2 px-4 py-3 border-b border-slate-800">
        <mat-icon class="text-base !w-5 !h-5 text-violet-400">smart_toy</mat-icon>
        <span class="font-bold text-slate-100">Asystent</span>
        <app-help-icon topic="assistant" />
        @if (ai.messages().length) {
          <button type="button" (click)="ai.reset()" class="ml-auto text-xs text-slate-400 hover:text-violet-300 cursor-pointer">Nowa rozmowa</button>
        }
      </div>

      <div #scroller class="flex-1 overflow-y-auto px-4 py-3 space-y-2" aria-live="polite">
        @for (m of ai.messages(); track m.id) {
          <div class="flex" [class.justify-end]="m.role === 'user'">
            <div
              class="max-w-[88%] rounded-2xl px-3 py-2 shadow-sm"
              [class.bg-emerald-600]="m.role === 'user'"
              [class.text-white]="m.role === 'user'"
              [class.bg-slate-800]="m.role !== 'user' && !m.error"
              [class.text-slate-100]="m.role !== 'user' && !m.error"
              [class.bg-rose-950]="m.error"
              [class.text-rose-200]="m.error"
            >
              <div class="whitespace-pre-wrap break-words text-sm leading-snug">{{ m.text }}</div>
              @for (d of m.drafts ?? []; track d.id) {
                <button type="button" (click)="ai.draftToOpen.set(d.id)" class="mt-2 w-full flex items-center gap-2 px-3 py-2 rounded-xl bg-violet-600 hover:bg-violet-500 text-white text-sm text-left cursor-pointer">
                  <mat-icon class="text-base !w-5 !h-5">auto_mode</mat-icon>
                  <span class="min-w-0 break-words">Sprawdź szkic: {{ d.name }}</span>
                </button>
              }
            </div>
          </div>
        } @empty {
          <div class="h-full flex flex-col items-center justify-center gap-2">
            @for (e of examples(); track e) {
              <button type="button" (click)="send(e)" class="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-sm text-slate-200 cursor-pointer">{{ e }}</button>
            }
          </div>
        }
        @if (ai.busy()) {
          <div class="flex items-center gap-2 text-sm text-slate-400">
            <mat-icon class="text-base !w-5 !h-5 animate-spin">progress_activity</mat-icon>Sprawdzam…
          </div>
        }
      </div>

      @if (ai.error()) { <div class="px-4 pt-2 text-[11px] text-rose-300">{{ ai.error() }}</div> }
      <div class="flex items-end gap-2 px-3 py-3 border-t border-slate-800">
        <textarea
          rows="1"
          [attr.maxlength]="maxText"
          [ngModel]="text()"
          (ngModelChange)="text.set($event)"
          (keydown)="onKey($event)"
          placeholder="Zapytaj o dom…"
          aria-label="Pytanie do asystenta"
          class="flex-1 resize-none max-h-32 rounded-xl bg-slate-800 border border-slate-700 px-3 py-2 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-violet-500"
        ></textarea>
        <button
          type="button"
          (click)="send(text())"
          [disabled]="!text().trim() || ai.busy()"
          class="shrink-0 w-10 h-10 rounded-full bg-violet-600 hover:bg-violet-500 disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center cursor-pointer transition-colors"
          aria-label="Wyślij"
        >
          <mat-icon class="text-base !w-5 !h-5 text-white">send</mat-icon>
        </button>
      </div>
    </div>
  `,
})
export class AssistantView {
  readonly ai = inject(Assistant);
  private readonly auth = inject(Auth);
  readonly maxText = ASSISTANT_MAX_TEXT;
  readonly text = signal('');
  private readonly scroller = viewChild<ElementRef<HTMLElement>>('scroller');

  examples(): string[] {
    return this.auth.user()?.access ? ['Co jest teraz włączone?'] : ['Co się działo w nocy?', 'Ile prądu poszło wczoraj?', 'Które urządzenia nie działają?'];
  }

  constructor() {
    void this.ai.load();
    effect(() => {
      this.ai.messages();
      this.ai.busy();
      setTimeout(() => {
        const el = this.scroller()?.nativeElement;
        if (el) el.scrollTop = el.scrollHeight;
      }, 40);
    });
  }

  async send(raw: string): Promise<void> {
    const q = raw.trim();
    if (!q || this.ai.busy()) return;
    if (await this.ai.ask(q)) this.text.set('');
  }

  onKey(e: KeyboardEvent): void {
    if (e.key !== 'Enter' || e.shiftKey) return;
    e.preventDefault();
    void this.send(this.text());
  }
}
