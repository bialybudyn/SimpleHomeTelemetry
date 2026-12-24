import { ChangeDetectionStrategy, Component, PLATFORM_ID, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { Icon } from '../../utils/icon';
import { Calendar } from '../../services/calendar';
import { DEFAULT_CALENDAR_CONFIG, type CalendarConfig, type CalendarSource, type CalendarSourceStatus } from '../../models/calendar.models';

const PALETTE = ['#38bdf8', '#34d399', '#f472b6', '#fbbf24', '#a78bfa', '#fb7185', '#2dd4bf'];

/** Ustawienia kalendarza domowego (admin): źródła iCal (read-only), czas przypomnień, odświeżanie, stan synchronizacji. */
@Component({
  selector: 'app-calendar-settings',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon],
  template: `
    <div class="space-y-5">
      <div class="p-5 rounded-2xl bg-slate-900/60 border border-slate-800 space-y-4">
        <div class="flex items-center gap-2">
          <mat-icon class="text-base !w-5 !h-5 text-indigo-400">calendar_month</mat-icon>
          <h3 class="text-lg font-bold text-white">Kalendarz domowy</h3>
        </div>
        <p class="text-xs text-slate-400 leading-relaxed">
          Podłącz kalendarz przez link iCal (read-only). W Kalendarzu Google: <span class="text-slate-300">Ustawienia kalendarza → Integracja kalendarza → Prywatny adres w formacie iCal</span>.
          <span class="text-amber-300">Ten link jest sekretny — kto go ma, widzi Twój kalendarz. Serwer nie pokazuje go ponownie.</span>
        </p>

        <label class="flex items-center gap-2 cursor-pointer select-none">
          <input type="checkbox" [checked]="form().enabled" (change)="patch({ enabled: checked($event) })" class="w-4 h-4 accent-indigo-500" />
          <span class="text-sm text-slate-200">Kalendarz włączony</span>
        </label>

        <!-- Źródła -->
        <div class="space-y-3">
          <label class="lbl">Źródła (linki iCal)</label>
          @for (s of form().sources; track $index; let i = $index) {
            <div class="p-3 rounded-xl bg-slate-950/50 border border-slate-800 space-y-2">
              <div class="flex flex-wrap items-center gap-2">
                <input type="color" [value]="s.color || '#38bdf8'" (input)="setSource(i, { color: val($event) })" class="w-8 h-8 rounded cursor-pointer bg-transparent border border-slate-700" aria-label="Kolor" />
                <input class="field !w-auto flex-1 min-w-[8rem]" [value]="s.name" (input)="setSource(i, { name: val($event) })" placeholder="Nazwa (np. Rodzinny)" />
                <label class="flex items-center gap-1 text-xs text-slate-300 cursor-pointer">
                  <input type="checkbox" [checked]="s.enabled" (change)="setSource(i, { enabled: checked($event) })" class="w-4 h-4 accent-indigo-500" />aktywne
                </label>
                <button (click)="removeSource(i)" class="text-rose-400 hover:text-rose-300 cursor-pointer" aria-label="Usuń źródło"><mat-icon class="text-sm !w-4 !h-4">delete</mat-icon></button>
              </div>
              <input
                class="field w-full"
                [value]="s.url"
                (input)="setSource(i, { url: val($event) })"
                [placeholder]="s.id ? 'Link ustawiony — wklej nowy, aby zmienić' : 'Wklej link iCal (https://…/basic.ics)'"
                autocomplete="off"
                spellcheck="false"
              />
              @if (statusFor(s.id); as st) {
                <div class="text-[11px] flex flex-wrap items-center gap-x-3 gap-y-0.5">
                  @if (st.error) {
                    <span class="text-rose-400 flex items-center gap-1"><mat-icon class="text-[13px] !w-3.5 !h-3.5">error</mat-icon>{{ st.error }}</span>
                  } @else if (st.ok) {
                    <span class="text-emerald-400 flex items-center gap-1"><mat-icon class="text-[13px] !w-3.5 !h-3.5">check_circle</mat-icon>OK · {{ st.eventCount }} wydarzeń</span>
                  }
                  @if (st.lastSync) { <span class="text-slate-500">synchronizacja: {{ syncLabel(st.lastSync) }}</span> }
                </div>
              }
            </div>
          }
          @if (!form().sources.length) { <div class="text-[11px] text-slate-500">Brak źródeł — dodaj poniżej.</div> }
          <button (click)="addSource()" class="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-200 text-xs cursor-pointer flex items-center gap-1 w-max"><mat-icon class="text-sm !w-4 !h-4">add</mat-icon>Dodaj kalendarz</button>
        </div>

        <!-- Przypomnienia / okno -->
        <div class="flex flex-wrap gap-4 border-t border-slate-800 pt-3">
          <div class="space-y-1">
            <label class="lbl">Przypomnienie przed wydarzeniem (min)</label>
            <div class="flex items-center gap-2">
              <input type="number" min="0" max="1440" step="5" class="field !w-24" [value]="form().reminderLeadMin" (input)="patch({ reminderLeadMin: num($event) })" />
              <span class="text-[11px] text-slate-500">0 = bez przypomnień (tylko w kalendarzu)</span>
            </div>
          </div>
          <div class="space-y-1">
            <label class="lbl">Pokazuj na ile dni do przodu</label>
            <input type="number" min="1" max="400" step="1" class="field !w-24" [value]="form().horizonDays" (input)="patch({ horizonDays: num($event) })" />
          </div>
        </div>

        <div class="flex items-center gap-3">
          <button (click)="save()" [disabled]="cal.saving()" class="px-4 py-2 rounded-lg bg-indigo-600 text-white text-sm font-semibold cursor-pointer disabled:opacity-50">Zapisz</button>
          <button (click)="refresh()" [disabled]="refreshing()" class="px-3 py-2 rounded-lg bg-slate-800 text-slate-200 text-sm cursor-pointer flex items-center gap-1 disabled:opacity-50"><mat-icon class="text-sm !w-4 !h-4">sync</mat-icon>Odśwież teraz</button>
          @if (msg()) { <span class="text-emerald-400 text-xs">{{ msg() }}</span> }
          @if (err()) { <span class="text-rose-400 text-xs">{{ err() }}</span> }
        </div>
      </div>
    </div>
  `,
})
export class CalendarSettings {
  readonly cal = inject(Calendar);
  readonly form = signal<CalendarConfig>({ ...DEFAULT_CALENDAR_CONFIG, sources: [] });
  readonly msg = signal<string | null>(null);
  readonly err = signal<string | null>(null);
  readonly refreshing = signal(false);

  constructor() {
    if (isPlatformBrowser(inject(PLATFORM_ID))) void this.init();
  }

  private async init(): Promise<void> {
    await Promise.all([this.cal.loadConfig(), this.cal.load()]);
    const c = this.cal.config();
    if (c) this.form.set({ ...c, sources: c.sources.map((s) => ({ ...s })) });
  }

  val(e: Event): string {
    return (e.target as HTMLInputElement).value;
  }
  num(e: Event): number {
    return Number((e.target as HTMLInputElement).value) || 0;
  }
  checked(e: Event): boolean {
    return (e.target as HTMLInputElement).checked;
  }

  patch(p: Partial<CalendarConfig>): void {
    this.form.update((f) => ({ ...f, ...p }));
  }

  statusFor(id: string): CalendarSourceStatus | undefined {
    return id ? this.cal.sources().find((s) => s.id === id) : undefined;
  }

  setSource(i: number, p: Partial<CalendarSource>): void {
    this.form.update((f) => {
      const sources = f.sources.map((s, idx) => (idx === i ? { ...s, ...p } : s));
      return { ...f, sources };
    });
  }

  addSource(): void {
    this.form.update((f) => ({
      ...f,
      sources: [...f.sources, { id: '', name: '', url: '', color: PALETTE[f.sources.length % PALETTE.length], enabled: true }],
    }));
  }

  removeSource(i: number): void {
    this.form.update((f) => ({ ...f, sources: f.sources.filter((_, idx) => idx !== i) }));
  }

  syncLabel(iso: string): string {
    try {
      return new Date(iso).toLocaleString('pl-PL', { hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' });
    } catch {
      return iso;
    }
  }

  async save(): Promise<void> {
    this.msg.set(null);
    this.err.set(null);
    const ok = await this.cal.saveConfig(this.form());
    if (ok) {
      const c = this.cal.config();
      if (c) this.form.set({ ...c, sources: c.sources.map((s) => ({ ...s })) });
      this.msg.set('Zapisano.');
    } else {
      this.err.set('Nie udało się zapisać — sprawdź poprawność linku iCal (musi zaczynać się od https://).');
    }
  }

  async refresh(): Promise<void> {
    this.refreshing.set(true);
    this.msg.set(null);
    this.err.set(null);
    try {
      await this.cal.refresh();
      this.msg.set('Odświeżono.');
    } finally {
      this.refreshing.set(false);
    }
  }
}
