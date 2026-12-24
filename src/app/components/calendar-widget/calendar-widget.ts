import { ChangeDetectionStrategy, Component, PLATFORM_ID, computed, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { Calendar } from '../../services/calendar';
import { Icon } from '../../utils/icon';
import { CalendarSettings } from '../server-settings/calendar-settings';
import { type CalendarEvent } from '../../models/calendar.models';

interface DayGroup {
  key: string;
  label: string;
  items: CalendarEvent[];
}

const OPEN_KEY = 'calendar.widget.open';

/** Zwijany widget „Kalendarz domowy" — między górnym paskiem a wyszukiwarką. Domyślnie zwinięty. */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-calendar-widget',
  imports: [Icon, CalendarSettings],
  template: `
    <section class="mb-4">
      <div class="rounded-2xl bg-slate-900/70 border border-slate-800 overflow-hidden shadow-lg">
        <div class="w-full flex items-center gap-2.5 px-4 py-2.5">
          <button
            (click)="toggle()"
            class="flex items-center gap-2.5 flex-1 min-w-0 text-left cursor-pointer"
            [attr.aria-expanded]="open()"
          >
            <mat-icon class="text-indigo-400 text-xl shrink-0">calendar_month</mat-icon>
            <span class="text-sm font-semibold text-white shrink-0">Kalendarz domowy</span>
            <span class="flex-1 min-w-0 text-xs text-slate-400 truncate">
              @if (!open() && nextLabel()) {
                · {{ nextLabel() }}
              }
            </span>
          </button>
          @if (cal.events().length) {
            <span class="text-[11px] font-mono px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-300 border border-indigo-500/30 shrink-0">
              {{ cal.events().length }}
            </span>
          }
          <button (click)="manageOpen.set(true)" title="Zarządzaj moimi kalendarzami" aria-label="Zarządzaj kalendarzami" class="text-slate-400 hover:text-white p-1 rounded-lg hover:bg-slate-800 transition-colors cursor-pointer shrink-0">
            <mat-icon class="text-lg">settings</mat-icon>
          </button>
          <button (click)="toggle()" aria-label="Rozwiń lub zwiń" class="text-slate-400 shrink-0 cursor-pointer p-1">
            <mat-icon class="transition-transform" [class.rotate-180]="open()">expand_more</mat-icon>
          </button>
        </div>

        @if (open()) {
          <div class="px-4 pb-3 pt-1 border-t border-slate-800 space-y-3 max-h-[46vh] overflow-y-auto">
            @if (!cal.enabled() || !cal.sources().length) {
              <p class="text-xs text-slate-400 py-2 leading-relaxed">
                Brak podłączonego kalendarza. Dodaj go w
                <span class="text-slate-300 font-medium">Ustawienia → Kalendarz</span>
                (wklej link iCal, np. „sekretny adres" z Kalendarza Google).
              </p>
            } @else if (!groups().length) {
              <p class="text-xs text-slate-400 py-2">Brak nadchodzących wydarzeń.</p>
            } @else {
              @for (g of groups(); track g.key) {
                <div>
                  <div class="text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-1">{{ g.label }}</div>
                  <div class="space-y-1">
                    @for (e of g.items; track e.id) {
                      <div class="flex items-start gap-2.5 px-2 py-1.5 rounded-lg hover:bg-slate-800/40">
                        <span class="mt-1.5 w-2 h-2 rounded-full shrink-0" [style.background-color]="e.color"></span>
                        <div class="w-16 shrink-0 text-xs font-mono text-slate-300 pt-0.5">{{ timeLabel(e) }}</div>
                        <div class="min-w-0 flex-1">
                          <div class="text-sm text-white leading-snug">{{ e.title }}</div>
                          @if (e.location) {
                            <div class="text-[11px] text-slate-400 truncate flex items-center gap-1">
                              <mat-icon class="text-[13px] !w-3.5 !h-3.5 text-slate-500">place</mat-icon>{{ e.location }}
                            </div>
                          }
                        </div>
                      </div>
                    }
                  </div>
                </div>
              }
            }
          </div>
        }
      </div>

      @if (manageOpen()) {
        <div class="fixed inset-0 z-[55] bg-black/50" (click)="manageOpen.set(false)" aria-hidden="true"></div>
        <div class="fixed z-[60] inset-x-3 top-14 bottom-14 sm:inset-x-auto sm:left-auto sm:right-6 sm:top-20 sm:bottom-20 sm:w-[min(34rem,calc(100vw-3rem))] rounded-2xl bg-slate-900 border border-slate-700 shadow-2xl flex flex-col overflow-hidden" role="dialog" aria-label="Moje kalendarze">
          <div class="flex items-center gap-2 px-4 py-3 border-b border-slate-800 shrink-0">
            <mat-icon class="text-indigo-400">calendar_month</mat-icon>
            <h3 class="font-bold text-white">Moje kalendarze</h3>
            <button (click)="manageOpen.set(false)" aria-label="Zamknij" class="ml-auto text-slate-400 hover:text-white p-1 rounded-lg hover:bg-slate-800 cursor-pointer"><mat-icon>close</mat-icon></button>
          </div>
          <div class="flex-1 min-h-0 overflow-y-auto p-4">
            <app-calendar-settings />
          </div>
        </div>
      }
    </section>
  `,
})
export class CalendarWidget {
  private readonly platformId = inject(PLATFORM_ID);
  readonly cal = inject(Calendar);
  readonly open = signal<boolean>(this.initialOpen());
  readonly manageOpen = signal<boolean>(false);

  private initialOpen(): boolean {
    if (!isPlatformBrowser(this.platformId)) return false;
    try {
      return localStorage.getItem(OPEN_KEY) === '1';
    } catch {
      return false;
    }
  }

  toggle(): void {
    const v = !this.open();
    this.open.set(v);
    if (isPlatformBrowser(this.platformId)) {
      try {
        localStorage.setItem(OPEN_KEY, v ? '1' : '0');
      } catch {
        /* prywatny tryb — ignoruj */
      }
    }
  }

  readonly nextLabel = computed<string>(() => {
    const n = this.cal.next();
    if (!n) return '';
    return `${this.dayLabel(new Date(n.start))} ${this.timeLabel(n)} — ${n.title}`.trim();
  });

  readonly groups = computed<DayGroup[]>(() => {
    const byDay = new Map<string, CalendarEvent[]>();
    for (const e of this.cal.events()) {
      const d = new Date(e.start);
      const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
      const arr = byDay.get(key);
      if (arr) arr.push(e);
      else byDay.set(key, [e]);
    }
    const out: DayGroup[] = [];
    for (const [key, items] of byDay) {
      out.push({ key, label: this.dayLabel(new Date(items[0].start)), items });
    }
    return out;
  });

  dayLabel(d: Date): string {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const day = new Date(d);
    day.setHours(0, 0, 0, 0);
    const diff = Math.round((day.getTime() - today.getTime()) / 86400000);
    if (diff === 0) return 'Dziś';
    if (diff === 1) return 'Jutro';
    try {
      return d.toLocaleDateString('pl-PL', { weekday: 'short', day: 'numeric', month: 'short' });
    } catch {
      return d.toISOString().slice(0, 10);
    }
  }

  timeLabel(e: CalendarEvent): string {
    if (e.allDay) return 'cały dzień';
    try {
      return new Date(e.start).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }
}
