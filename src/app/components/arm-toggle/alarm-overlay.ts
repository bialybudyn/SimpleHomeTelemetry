import { ChangeDetectionStrategy, Component, DestroyRef, PLATFORM_ID, computed, effect, inject, signal, untracked } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { Icon } from '../../utils/icon';
import { Telemetry } from '../../services/telemetry';
import { PinPad } from './pin-pad';
import { AlarmPhotos } from './alarm-photos';

/** Powrót do aplikacji po tylu ms w tle liczy się jak jej włączenie. */
const REOPEN_AFTER_MS = 60_000;

/**
 * Alarm na każdym otwartym panelu: odliczanie na wyjście, odliczanie na rozbrojenie po wejściu
 * (pikanie) i ALARM — czerwony ekran z syreną (Web Audio; przeglądarka gra dopiero po pierwszym
 * dotknięciu strony, dlatego panel na ścianie wystarczy raz dotknąć po załadowaniu).
 * Po włączeniu aplikacji przy uzbrojonym domu najpierw jest ekran rozbrajania (PIN).
 */
@Component({
  selector: 'app-alarm-overlay',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, PinPad, AlarmPhotos],
  template: `
    @if (status(); as s) {
      @if (s.phase === 'alarm') {
        <div class="fixed inset-0 z-[200] flex items-center justify-center p-6 bg-rose-950/95 alarm-flash" role="alertdialog" aria-live="assertive" aria-label="Alarm">
          <div class="max-w-lg w-full text-center space-y-5">
            <mat-icon class="!text-7xl !w-20 !h-20 text-white">crisis_alert</mat-icon>
            <div class="text-5xl font-black text-white tracking-tight">ALARM</div>
            <div class="text-xl text-rose-100 font-semibold">{{ s.sensor }}</div>
            <div class="text-sm text-rose-200">Syrena jeszcze {{ left() }} · potem dom dalej czuwa</div>
            <app-alarm-photos [center]="true" [minutes]="15" />
            @if (audioBlocked()) {
              <button (click)="unlock()" class="px-4 py-2 rounded-xl bg-white/10 text-white text-sm cursor-pointer">Włącz dźwięk syreny na tym urządzeniu</button>
            }
            @if (pinFor()) {
              <div class="pt-2 flex flex-col items-center gap-2">
                <app-pin-pad [dark]="true" [label]="pinFor() === 'silence' ? 'PIN — wycisz syrenę' : 'PIN — rozbrój alarm'" [busy]="busy()" [error]="error()" (submitted)="act(pinFor()!, $event)" />
                <button (click)="pinFor.set(null)" class="text-sm text-rose-100 underline cursor-pointer">Wróć</button>
              </div>
            } @else {
            @if (error(); as e) { <div class="text-sm text-white font-semibold">{{ e }}</div> }
            <div class="flex flex-wrap justify-center gap-3 pt-2">
              <button (click)="disarm()" [disabled]="busy()" class="px-6 py-3 rounded-2xl bg-white text-rose-900 text-lg font-black cursor-pointer disabled:opacity-50 flex items-center gap-2">
                <mat-icon>lock_open</mat-icon>Rozbrój
              </button>
              <button (click)="silence()" [disabled]="busy()" class="px-5 py-3 rounded-2xl bg-rose-800 hover:bg-rose-700 text-white font-bold cursor-pointer disabled:opacity-50 flex items-center gap-2">
                <mat-icon>volume_off</mat-icon>Wycisz (dalej uzbrojony)
              </button>
            </div>
            }
          </div>
        </div>
      } @else if (prompt() && (s.phase === 'armed' || s.phase === 'entry')) {
        <div class="fixed inset-0 z-[200] overflow-y-auto bg-slate-950" role="dialog" aria-modal="true" aria-label="Rozbrój alarm">
          <div class="min-h-full flex flex-col items-center justify-center gap-5 p-6 text-center">
            <mat-icon class="!text-6xl !w-16 !h-16 text-rose-500">shield</mat-icon>
            <div>
              <div class="text-2xl font-black text-white">Dom uzbrojony</div>
              @if (s.phase === 'entry') {
                <div class="mt-1 text-amber-300 font-bold">{{ s.sensor }}: syrena za {{ left() }}</div>
              } @else if (s.lastAlarm; as la) {
                <div class="mt-1 text-sm text-rose-300">Ostatni alarm: {{ la.sensor }}</div>
              }
            </div>
            @if (s.pin) {
              <app-pin-pad label="Wpisz PIN, żeby rozbroić alarm" [busy]="busy()" [error]="error()" (submitted)="act('disarm', $event)" />
            } @else {
              <button type="button" (click)="act('disarm')" [disabled]="busy()" class="px-6 py-3 rounded-2xl bg-rose-600 hover:bg-rose-500 text-white text-lg font-black cursor-pointer disabled:opacity-50 flex items-center gap-2">
                <mat-icon>lock_open</mat-icon>Rozbrój alarm
              </button>
              @if (error(); as e) { <div class="text-sm font-semibold text-rose-400">{{ e }}</div> }
            }
            <button type="button" (click)="keepArmed()" class="px-4 py-2 text-sm text-slate-300 underline cursor-pointer">Zostaw uzbrojony</button>
          </div>
        </div>
      } @else if (s.phase === 'entry') {
        <div class="fixed inset-x-0 top-0 z-[200] p-3" role="alert">
          <div class="max-w-2xl mx-auto p-4 rounded-2xl bg-amber-500 text-slate-950 shadow-2xl flex flex-wrap items-center gap-3">
            <mat-icon class="!text-3xl !w-8 !h-8">timer</mat-icon>
            <div class="flex-1 min-w-0">
              <div class="font-black text-lg">Rozbrój alarm: {{ left() }}</div>
              <div class="text-sm font-semibold">{{ s.sensor }} — po czasie włączy się syrena.</div>
            </div>
            @if (pinFor() !== 'disarm') {
              <button (click)="disarm()" [disabled]="busy()" class="px-5 py-3 rounded-xl bg-slate-950 text-white font-black cursor-pointer disabled:opacity-50">Rozbrój</button>
            }
            @if (pinFor() === 'disarm') {
              <div class="basis-full flex justify-center py-2"><app-pin-pad label="PIN — rozbrój alarm" [busy]="busy()" [error]="error()" (submitted)="act('disarm', $event)" /></div>
            } @else if (error(); as e) { <div class="basis-full text-sm font-bold">{{ e }}</div> }
          </div>
        </div>
      } @else if (s.phase === 'exit') {
        <div class="fixed inset-x-0 bottom-0 z-[150] p-3">
          <div class="max-w-xl mx-auto p-3 rounded-2xl bg-slate-900 border border-rose-700 text-white shadow-2xl flex flex-wrap items-center gap-3">
            <mat-icon class="text-rose-400">directions_walk</mat-icon>
            <div class="flex-1 text-sm"><b>Uzbrajanie za {{ left() }}</b> — wyjdź i zamknij drzwi.@if (s.open.length) { <span class="text-amber-300"> Otwarte: {{ s.open.join(', ') }}</span> }</div>
            @if (pinFor() !== 'disarm') {
              <button (click)="disarm()" [disabled]="busy()" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-sm cursor-pointer disabled:opacity-50">Anuluj</button>
            }
            @if (pinFor() === 'disarm') {
              <div class="basis-full flex flex-col items-center py-2 gap-1">
                <app-pin-pad label="PIN — anuluj uzbrajanie" [busy]="busy()" [error]="error()" (submitted)="act('disarm', $event)" />
                <button (click)="pinFor.set(null)" class="text-xs text-slate-400 underline cursor-pointer">Wróć</button>
              </div>
            }
          </div>
        </div>
      }
    }
  `,
  styles: `
    @keyframes alarm-flash { 0%, 100% { background-color: rgb(76 5 25 / 0.96); } 50% { background-color: rgb(190 18 60 / 0.96); } }
    .alarm-flash { animation: alarm-flash 0.8s infinite; }
    @media (prefers-reduced-motion: reduce) { .alarm-flash { animation: none; } }
  `,
})
export class AlarmOverlay {
  private readonly telemetry = inject(Telemetry);
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));
  readonly status = computed(() => this.telemetry.alarmStatus());
  readonly busy = signal(false);
  readonly audioBlocked = signal(false);
  /** Czeka na PIN: do rozbrojenia albo wyciszenia. */
  readonly pinFor = signal<'disarm' | 'silence' | null>(null);
  readonly error = signal<string | null>(null);
  /** Ekran rozbrajania po włączeniu aplikacji (do rozbrojenia albo „Zostaw uzbrojony”). */
  readonly prompt = signal(false);
  private readonly phase = computed(() => this.status()?.phase);
  /** Aplikacja właśnie włączona: czekamy na pierwszy stan alarmu z serwera. */
  private opened = true;
  private hiddenAt: number | null = null;
  private readonly tick = signal(Date.now());
  private ctx: AudioContext | null = null;
  private sound: { stop(): void } | null = null;
  private soundKind: 'siren' | 'beep' | null = null;

  readonly left = computed(() => {
    this.tick();
    const u = this.status()?.until;
    if (!u) return '';
    const s = Math.max(0, Math.ceil((Date.parse(u) - Date.now()) / 1000));
    return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
  });

  constructor() {
    if (!this.browser) return;
    const timer = setInterval(() => this.tick.set(Date.now()), 500);
    const unlock = () => this.unlock();
    document.addEventListener('pointerdown', unlock, { passive: true });
    document.addEventListener('keydown', unlock);
    const visibility = () => this.visibilityChanged();
    document.addEventListener('visibilitychange', visibility);
    inject(DestroyRef).onDestroy(() => {
      clearInterval(timer);
      document.removeEventListener('pointerdown', unlock);
      document.removeEventListener('keydown', unlock);
      document.removeEventListener('visibilitychange', visibility);
      this.stopSound();
    });
    effect(() => {
      const phase = this.status()?.phase;
      const siren = this.telemetry.alarmConfig()?.panelSiren !== false;
      const want = phase === 'alarm' && siren ? 'siren' : phase === 'entry' && siren ? 'beep' : null;
      if (want !== this.soundKind) this.play(want);
    });
    // nowa faza: klawiatura i błąd od zera (samo odświeżenie stanu nie kasuje komunikatu o złym PIN-ie)
    effect(() => {
      const phase = this.phase();
      untracked(() => {
        this.pinFor.set(null);
        this.error.set(null);
        if (phase === 'off' || phase === 'exit') this.prompt.set(false);
        if (phase === 'alarm' && this.prompt()) this.promptInAlarm();
      });
    });
    // pierwszy stan po włączeniu aplikacji: uzbrojony dom od razu pyta o PIN
    effect(() => {
      const s = this.status();
      if (!s || !this.opened) return;
      this.opened = false;
      if (s.phase === 'armed' || s.phase === 'entry') this.prompt.set(true);
      else if (s.phase === 'alarm') untracked(() => this.promptInAlarm());
    });
  }

  /** Trwa alarm: ekran alarmu ma już własną klawiaturę, wystarczy ją otworzyć. */
  private promptInAlarm(): void {
    this.prompt.set(false);
    if (this.status()?.pin) this.pinFor.set('disarm');
  }

  private visibilityChanged(): void {
    if (document.hidden) {
      this.hiddenAt = Date.now();
      return;
    }
    const away = this.hiddenAt === null ? 0 : Date.now() - this.hiddenAt;
    this.hiddenAt = null;
    if (away < REOPEN_AFTER_MS) return;
    this.opened = true;
    this.telemetry.fetchArmState();
  }

  keepArmed(): void {
    this.prompt.set(false);
    this.error.set(null);
  }

  /** Przeglądarka pozwala grać dopiero po geście użytkownika. */
  unlock(): void {
    try {
      this.ctx ??= new AudioContext();
      void this.ctx.resume().then(() => {
        this.audioBlocked.set(false);
        if (this.soundKind && !this.sound) this.play(this.soundKind);
      });
    } catch {
      // brak Web Audio
    }
  }

  private play(kind: 'siren' | 'beep' | null): void {
    this.stopSound();
    this.soundKind = kind;
    if (!kind) return;
    try {
      this.ctx ??= new AudioContext();
    } catch {
      return;
    }
    const ctx = this.ctx;
    if (ctx.state !== 'running') {
      this.audioBlocked.set(true);
      void ctx.resume().then(() => this.audioBlocked.set(false)).catch(() => undefined);
    }
    const gain = ctx.createGain();
    gain.connect(ctx.destination);
    const osc = ctx.createOscillator();
    osc.connect(gain);
    if (kind === 'siren') {
      // wycie 650–1450 Hz, cykl 1,2 s
      osc.type = 'sawtooth';
      gain.gain.value = 0.35;
      const t0 = ctx.currentTime;
      for (let i = 0; i < 1500; i++) {
        osc.frequency.setValueAtTime(650, t0 + i * 1.2);
        osc.frequency.linearRampToValueAtTime(1450, t0 + i * 1.2 + 0.6);
        osc.frequency.linearRampToValueAtTime(650, t0 + i * 1.2 + 1.2);
      }
    } else {
      // pikanie co sekundę
      osc.type = 'square';
      osc.frequency.value = 2200;
      const t0 = ctx.currentTime;
      gain.gain.setValueAtTime(0, t0);
      for (let i = 0; i < 600; i++) {
        gain.gain.setValueAtTime(0.25, t0 + i);
        gain.gain.setValueAtTime(0, t0 + i + 0.15);
      }
    }
    osc.start();
    this.sound = {
      stop: () => {
        try {
          osc.stop();
          osc.disconnect();
          gain.disconnect();
        } catch {
          // już zatrzymany
        }
      },
    };
  }

  private stopSound(): void {
    this.sound?.stop();
    this.sound = null;
  }

  disarm(): void {
    if (this.status()?.pin) this.ask('disarm');
    else void this.act('disarm');
  }

  silence(): void {
    if (this.status()?.pin) this.ask('silence');
    else void this.act('silence');
  }

  private ask(what: 'disarm' | 'silence'): void {
    this.error.set(null);
    this.pinFor.set(what);
  }

  async act(what: 'disarm' | 'silence', pin?: string): Promise<void> {
    this.busy.set(true);
    this.error.set(null);
    try {
      if (what === 'disarm') await this.telemetry.setArmed(false, pin);
      else await this.telemetry.silenceAlarm(pin);
      this.pinFor.set(null);
      this.prompt.set(false);
    } catch (err) {
      this.error.set(this.telemetry.alarmError(err, 'Nie udało się.'));
    } finally {
      this.busy.set(false);
    }
  }
}
