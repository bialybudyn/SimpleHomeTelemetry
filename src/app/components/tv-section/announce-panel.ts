import { ChangeDetectionStrategy, Component, OnDestroy, PLATFORM_ID, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Icon } from '../../utils/icon';
import type { AnnounceInfo, AnnounceSettings } from '../../models/announce.models';
import { StormSettingsPanel } from '../weather-view/storm-settings';
import { Hint } from '../../utils/hint';

/**
 * Komunikaty głosowe na telewizorach z Chromecastem: wpisz tekst → odsłuchaj w przeglądarce
 * albo powiedz na telewizorze. Ustawienia: telewizory, głos, głośność, alarmy, cisza nocna.
 */
@Component({
  selector: 'app-announce-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Hint, Icon, StormSettingsPanel],
  template: `
    <details class="mt-5 rounded-2xl border border-violet-900/40 bg-slate-900/40 p-4 text-sm" (toggle)="onToggle($any($event.target).open)">
      <summary class="cursor-pointer flex items-center gap-2 font-bold text-white text-sm">
        <mat-icon class="text-violet-400 text-lg !w-5 !h-5">campaign</mat-icon>
        Komunikaty głosowe na telewizorze
        @if (info(); as i) {
          <span class="text-xs font-normal text-slate-400">— {{ i.settings.targets.length ? i.settings.targets.length + ' TV' : 'nie wybrano telewizora' }}{{ i.settings.alarms ? ', mówi alarmy' : '' }}</span>
        }
      </summary>

      @if (info(); as i) {
        <div class="mt-3 space-y-3">
          @if (!i.ready) {
            <div class="p-2 rounded-lg bg-amber-950/40 border border-amber-800/60 text-xs text-amber-200">Brak syntezy mowy na serwerze (Piper z głosem w /opt/piper).</div>
          }

          <div class="flex flex-col sm:flex-row gap-2">
            <input type="text" [value]="text()" (input)="text.set($any($event.target).value)" maxlength="400" placeholder="Np. Obiad gotowy!"
              (keydown.enter)="say()" class="flex-1 px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-white text-sm" aria-label="Treść komunikatu" />
            <div class="flex gap-2">
              <button (click)="preview()" [disabled]="busy() || !text().trim()" class="px-3 py-2 rounded-xl border border-slate-700 text-slate-200 text-xs flex items-center gap-1 hover:bg-white/5 disabled:opacity-50 cursor-pointer" title="Odtwórz tutaj, w przeglądarce">
                <mat-icon class="text-sm !w-4 !h-4">headphones</mat-icon>Odsłuchaj
              </button>
              <button (click)="say()" [disabled]="busy() || !text().trim() || !i.settings.targets.length" class="px-3 py-2 rounded-xl bg-violet-600 hover:bg-violet-500 text-white text-xs font-bold flex items-center gap-1 disabled:opacity-50 cursor-pointer">
                <mat-icon class="text-sm !w-4 !h-4">record_voice_over</mat-icon>Powiedz na TV
              </button>
            </div>
          </div>
          <p appHint class="text-[11px] text-slate-500">Telewizor przerywa to, co gra, pokazuje treść na ekranie i czyta ją, a potem zamyka odtwarzacz. Wyłączony telewizor panel najpierw budzi (Wake-on-LAN).</p>

          <div class="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            <div class="space-y-1.5">
              <div class="text-slate-400">Telewizory</div>
              @for (t of i.targets; track t.id) {
                <label class="flex items-center gap-2 text-slate-200" [class.opacity-60]="!t.cast">
                  <input type="checkbox" class="accent-violet-500" [checked]="i.settings.targets.includes(t.id)" (change)="toggleTarget(t.id, $any($event.target).checked)" />
                  {{ t.name }}
                  <span class="text-[11px]" [class]="t.cast ? 'text-emerald-400' : 'text-slate-500'">{{ t.cast ? 'Chromecast' : 'bez Chromecasta' }}</span>
                </label>
              }
            </div>
            <div class="space-y-2">
              <label class="flex items-center gap-2 text-slate-400">Głos
                <select [value]="i.settings.voice || defaultVoice(i)" (change)="save({ voice: $any($event.target).value })" class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-white">
                  @for (v of i.voices; track v) { <option [value]="v">{{ voiceName(v) }}</option> }
                </select>
              </label>
              <label class="flex items-center gap-2 text-slate-400">Głośność komunikatu
                <input type="range" min="5" max="100" step="5" [value]="i.settings.volume ?? 40" (change)="save({ volume: +$any($event.target).value })" class="accent-violet-500" />
                <span class="text-slate-200 w-9">{{ i.settings.volume ?? '—' }}%</span>
              </label>
              <label class="flex items-center gap-2 text-slate-200">
                <input type="checkbox" class="accent-violet-500" [checked]="i.settings.alarms" (change)="save({ alarms: $any($event.target).checked })" />
                Mów alarmy panelu (drzwi, zalanie, dym, osoba na kamerze…)
              </label>
              <label class="flex items-center gap-2 text-slate-200">
                <input type="checkbox" class="accent-violet-500" [checked]="i.settings.wake" (change)="save({ wake: $any($event.target).checked })" />
                Włączaj wyłączony telewizor
              </label>
              <div class="flex flex-wrap items-center gap-2 text-slate-400">Cisza nocna dla alarmów
                <input type="time" [value]="i.settings.quiet_from" (change)="save({ quiet_from: $any($event.target).value, quiet_to: i.settings.quiet_to || '07:00' })" class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-white" aria-label="Cisza od" />
                –
                <input type="time" [value]="i.settings.quiet_to" (change)="save({ quiet_to: $any($event.target).value, quiet_from: i.settings.quiet_from || '22:00' })" class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-white" aria-label="Cisza do" />
                @if (i.settings.quiet_from) { <button (click)="save({ quiet_from: '', quiet_to: '' })" class="text-slate-400 hover:text-white cursor-pointer">wyłącz</button> }
              </div>
            </div>
          </div>
          <div class="rounded-xl border border-yellow-900/40 bg-yellow-950/10 p-3">
            <app-storm-settings />
          </div>
          <p class="text-[11px] text-slate-500">Komunikat można też dodać jako akcję w Automatyzacjach.</p>
          @if (i.lastError) { <div class="text-[11px] text-amber-300">Ostatni błąd: {{ i.lastError }}</div> }
          @if (message(); as m) { <div class="text-xs" [class]="m.ok ? 'text-emerald-300' : 'text-rose-300'">{{ m.text }}</div> }
        </div>
      } @else {
        <div class="mt-3 text-xs text-slate-500">Wczytywanie…</div>
      }
    </details>
  `,
})
export class AnnouncePanel implements OnDestroy {
  private readonly http = inject(HttpClient);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  readonly info = signal<AnnounceInfo | null>(null);
  readonly text = signal('');
  readonly busy = signal(false);
  readonly message = signal<{ text: string; ok: boolean } | null>(null);
  private audio: HTMLAudioElement | null = null;
  private audioUrl: string | null = null;

  onToggle(open: boolean): void {
    if (open && !this.info()) void this.load();
  }

  async load(): Promise<void> {
    if (!this.browser) return;
    try {
      this.info.set(await firstValueFrom(this.http.get<AnnounceInfo>('/api/announce')));
    } catch (err) {
      this.flash(this.err(err), false);
    }
  }

  defaultVoice(i: AnnounceInfo): string {
    return i.voices.find((v) => v.includes('gosia')) ?? i.voices[0] ?? '';
  }

  voiceName(v: string): string {
    const m = /^([a-z]{2})_[A-Z]{2}-([a-z]+)-/.exec(v);
    if (!m) return v;
    const names: Record<string, string> = { gosia: 'Gosia (kobieta)', darkman: 'Darkman (mężczyzna)' };
    return names[m[2]] ?? m[2];
  }

  toggleTarget(id: string, on: boolean): void {
    const cur = this.info()?.settings.targets ?? [];
    void this.save({ targets: on ? [...cur, id] : cur.filter((x) => x !== id) });
  }

  async save(patch: Partial<AnnounceSettings>): Promise<void> {
    try {
      const r = await firstValueFrom(this.http.put<AnnounceInfo & { success: boolean }>('/api/announce', patch));
      this.info.set(r);
    } catch (err) {
      this.flash(this.err(err), false);
      void this.load();
    }
  }

  async preview(): Promise<void> {
    this.busy.set(true);
    try {
      const blob = await firstValueFrom(this.http.post('/api/announce/preview', { text: this.text(), voice: this.info()?.settings.voice || undefined }, { responseType: 'blob' }));
      this.stopAudio();
      this.audioUrl = URL.createObjectURL(blob);
      this.audio = new Audio(this.audioUrl);
      await this.audio.play();
    } catch (err) {
      this.flash(await this.errAsync(err), false);
    } finally {
      this.busy.set(false);
    }
  }

  async say(): Promise<void> {
    if (!this.text().trim() || this.busy()) return;
    this.busy.set(true);
    this.flash('Mówię na telewizorze…', true);
    try {
      await firstValueFrom(this.http.post('/api/announce/say', { text: this.text() }));
      this.flash('Powiedziane.', true);
    } catch (err) {
      this.flash(this.err(err), false);
    } finally {
      this.busy.set(false);
      void this.load();
    }
  }

  ngOnDestroy(): void {
    this.stopAudio();
  }

  private stopAudio(): void {
    this.audio?.pause();
    this.audio = null;
    if (this.audioUrl) URL.revokeObjectURL(this.audioUrl);
    this.audioUrl = null;
  }

  private flash(text: string, ok: boolean): void {
    this.message.set({ text, ok });
  }

  private err(err: unknown): string {
    if (err instanceof HttpErrorResponse) return (err.error as { message?: string } | null)?.message ?? `Błąd serwera (${err.status}).`;
    return err instanceof Error ? err.message : String(err);
  }

  /** Błąd z odpowiedzi typu blob (podsłuch) — treść JSON trzeba odczytać. */
  private async errAsync(err: unknown): Promise<string> {
    if (err instanceof HttpErrorResponse && err.error instanceof Blob) {
      try {
        return (JSON.parse(await err.error.text()) as { message?: string }).message ?? `Błąd serwera (${err.status}).`;
      } catch {
        return `Błąd serwera (${err.status}).`;
      }
    }
    return this.err(err);
  }
}
