import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { Icon } from '../../utils/icon';
import { Telemetry } from '../../services/telemetry';
import { defaultSchedule, newHeatingController, type HeatingController, type HeatingSchedulePoint } from '../../models/heating.models';

type StepId = 'name' | 'boiler' | 'source' | 'sensors' | 'aggregate' | 'trv' | 'temps' | 'schedule' | 'windows' | 'extras' | 'safety' | 'summary';
type SchedulePlan = 'keep' | 'away' | 'home';

const STEPS: { id: StepId; title: string; icon: string }[] = [
  { id: 'name', title: 'Jak nazwać ten piec?', icon: 'badge' },
  { id: 'boiler', title: 'Wybierz przełącznik od pieca', icon: 'power' },
  { id: 'source', title: 'Skąd panel ma wiedzieć, że trzeba grzać?', icon: 'help' },
  { id: 'sensors', title: 'Wybierz czujnik lub czujniki temperatury', icon: 'thermostat' },
  { id: 'aggregate', title: 'Jak liczyć temperaturę z kilku czujników?', icon: 'functions' },
  { id: 'trv', title: 'Głowice termostatyczne na grzejnikach', icon: 'heat_pump' },
  { id: 'temps', title: 'Jakie temperatury lubisz?', icon: 'device_thermostat' },
  { id: 'schedule', title: 'Kiedy jesteś w domu?', icon: 'calendar_month' },
  { id: 'windows', title: 'Czy otwarte okno ma wstrzymywać grzanie?', icon: 'sensor_window' },
  { id: 'extras', title: 'Lato i wcześniejszy start', icon: 'auto_awesome' },
  { id: 'safety', title: 'Bezpieczeństwo', icon: 'health_and_safety' },
  { id: 'summary', title: 'Podsumowanie', icon: 'task_alt' },
];

/** Harmonogram „cały dzień w domu”: komfort od rana do wieczora, noc w nocy. */
function homeSchedule(p: HeatingController['presets']): HeatingSchedulePoint[][] {
  const day = [
    { time: '00:00', temp: p.night },
    { time: '06:30', temp: p.comfort },
    { time: '22:30', temp: p.night },
  ];
  return Array.from({ length: 7 }, () => day.map((x) => ({ ...x })));
}

/**
 * Kreator konfiguracji pieca: pytanie po pytaniu przez najważniejsze ustawienia.
 * Pracuje na kopii; wynik oddaje przez `done`, zapis robi okno pieca.
 */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-heating-wizard',
  imports: [Icon],
  template: `
    <div class="space-y-4">
      <!-- Postęp -->
      <div class="space-y-1.5">
        <div class="flex items-center justify-between text-[11px] text-slate-400">
          <span>Krok {{ index() + 1 }} z {{ steps().length }}</span>
          <button (click)="cancel.emit()" class="hover:text-white cursor-pointer underline-offset-2 hover:underline">{{ start().id ? 'Wróć do ustawień' : 'Pomiń kreator, ustawię sam' }}</button>
        </div>
        <div class="h-1.5 rounded-full bg-slate-800 overflow-hidden"><div class="h-full bg-orange-500 transition-all" [style.width.%]="((index() + 1) / steps().length) * 100"></div></div>
      </div>

      <div class="flex items-start gap-3">
        <div class="w-10 h-10 rounded-xl bg-orange-500/15 text-orange-400 flex items-center justify-center shrink-0"><mat-icon>{{ step().icon }}</mat-icon></div>
        <h4 class="text-lg font-bold text-white pt-1.5">{{ step().title }}</h4>
      </div>

      @switch (step().id) {
        @case ('name') {
          <p class="hint">Przejdziemy razem przez ustawienia pieca. Każdą odpowiedź zmienisz później w zakładce „Ustawienia”.</p>
          <input class="field" [value]="d().name" (input)="patch({ name: val($event) })" placeholder="np. Piec gazowy" />
        }

        @case ('boiler') {
          <p class="hint">Przekaźnik podłączony do zacisków termostatu pokojowego w piecu (np. SONOFF MINI-ZBD). Panel będzie go włączał, gdy trzeba grzać.</p>
          <div class="space-y-1.5">
            @for (r of relays(); track r.ieee_address) {
              <button (click)="patch({ boilerId: r.ieee_address })" class="opt" [class.opt-on]="d().boilerId === r.ieee_address">
                <mat-icon class="text-base">{{ d().boilerId === r.ieee_address ? 'radio_button_checked' : 'radio_button_unchecked' }}</mat-icon>
                <span class="flex-1 text-left">{{ r.friendly_name }}</span><span class="text-[11px] text-slate-500">{{ r.model }}</span>
              </button>
            } @empty { <div class="text-xs text-rose-300">Nie ma żadnego przekaźnika. Najpierw sparuj przełącznik pieca.</div> }
          </div>
        }

        @case ('source') {
          <div class="space-y-1.5">
            <button (click)="patch({ demandSource: 'sensors' })" class="opt" [class.opt-on]="d().demandSource === 'sensors'">
              <mat-icon class="text-base">thermostat</mat-icon>
              <span class="flex-1 text-left"><b>Z czujników temperatury</b><span class="block hint !mt-0">Piec grzeje, gdy w domu jest chłodniej niż w harmonogramie. Najprostsze, polecane.</span></span>
            </button>
            <button (click)="patch({ demandSource: 'trv' })" class="opt" [class.opt-on]="d().demandSource === 'trv'">
              <mat-icon class="text-base">heat_pump</mat-icon>
              <span class="flex-1 text-left"><b>Z głowic na grzejnikach</b><span class="block hint !mt-0">Piec grzeje, gdy którakolwiek głowica TRV zgłasza grzanie.</span></span>
            </button>
            <button (click)="patch({ demandSource: 'both' })" class="opt" [class.opt-on]="d().demandSource === 'both'">
              <mat-icon class="text-base">join_full</mat-icon>
              <span class="flex-1 text-left"><b>Z czujników lub głowic</b><span class="block hint !mt-0">Wystarczy, że jedno z nich chce ciepła.</span></span>
            </button>
          </div>
        }

        @case ('sensors') {
          <p class="hint">Zaznacz czujniki w pomieszczeniach, które mają być ogrzane. Nie zaznaczaj czujnika z zewnątrz ani z kotłowni.</p>
          <div class="pick">
            @for (s of tempSensors(); track s.ieee_address) {
              <label class="pick-row"><input type="checkbox" [checked]="d().sensorIds.includes(s.ieee_address)" (change)="toggle('sensorIds', s.ieee_address)" /><span class="flex-1">{{ s.friendly_name }}</span><span class="font-mono text-slate-500">{{ s.last_temperature }}°C</span></label>
            } @empty { <span class="text-slate-500 text-xs">Brak czujników temperatury.</span> }
          </div>
        }

        @case ('aggregate') {
          <p class="hint">Masz {{ d().sensorIds.length }} czujniki. Panel musi z nich zrobić jedną temperaturę do porównania z harmonogramem.</p>
          <div class="space-y-1.5">
            <button (click)="patch({ aggregate: 'avg' })" class="opt" [class.opt-on]="d().aggregate === 'avg'">
              <mat-icon class="text-base">functions</mat-icon>
              <span class="flex-1 text-left"><b>Średnia z czujników</b><span class="block hint !mt-0">Cały dom jako całość. Najmniej taktowania pieca.</span></span>
            </button>
            <button (click)="patch({ aggregate: 'min' })" class="opt" [class.opt-on]="d().aggregate === 'min'">
              <mat-icon class="text-base">ac_unit</mat-icon>
              <span class="flex-1 text-left"><b>Najzimniejsze pomieszczenie</b><span class="block hint !mt-0">Grzej, aż najchłodniejszy pokój dojdzie do celu. Cieplej w całym domu, więcej gazu.</span></span>
            </button>
          </div>
          @if (d().aggregate === 'avg') {
            <div class="p-3 rounded-xl bg-slate-950/60 border border-slate-800 space-y-2">
              <div class="text-sm text-white font-bold">Czy pilnować minimum w każdym pomieszczeniu?</div>
              <p class="hint !mt-0">Średnia może wyjść 19°C, choć w jednym pokoju jest 16°C. Z minimum piec włączy się, gdy którykolwiek czujnik spadnie poniżej progu.</p>
              <div class="flex flex-wrap items-center gap-2">
                <button (click)="patch({ roomMinTemp: d().roomMinTemp ?? 18 })" class="btn-mini" [class.!bg-orange-600]="d().roomMinTemp !== null">Tak</button>
                <button (click)="patch({ roomMinTemp: null })" class="btn-mini" [class.!bg-orange-600]="d().roomMinTemp === null">Nie, sama średnia</button>
                @if (d().roomMinTemp !== null) {
                  <span class="text-xs text-slate-400 ml-2">nie mniej niż</span>
                  <input type="number" step="0.5" min="5" max="30" class="field !w-20" [value]="d().roomMinTemp" (change)="patch({ roomMinTemp: num($event) })" /><span class="text-xs text-slate-400">°C</span>
                }
              </div>
              @if (d().roomMinTemp !== null) {
                <p class="hint">Minimum nie przekracza temperatury z harmonogramu: w nocy przy 17°C piec nie będzie dogrzewał pokoju do {{ d().roomMinTemp }}°C.</p>
              }
            </div>
          }
        }

        @case ('trv') {
          <p class="hint">
            @if (d().demandSource === 'sensors') { Opcjonalne. Głowice mogą dostawać temperaturę z harmonogramu pieca. }
            @else { Zaznacz głowice, które mogą włączać piec. }
          </p>
          <div class="pick">
            @for (t of trvs(); track t.ieee_address) {
              <label class="pick-row"><input type="checkbox" [checked]="d().trvIds.includes(t.ieee_address)" (change)="toggle('trvIds', t.ieee_address)" /><span class="flex-1">{{ t.friendly_name }}</span><span class="text-slate-500">{{ t.running_state === 'heat' ? 'grzeje' : '' }}</span></label>
            }
          </div>
          @if (d().trvIds.length) {
            <div class="p-3 rounded-xl bg-slate-950/60 border border-slate-800 space-y-2">
              <div class="text-sm text-white font-bold">Czy ustawiać na głowicach temperaturę z harmonogramu pieca?</div>
              <div class="flex gap-2">
                <button (click)="patch({ syncTrvSetpoints: true })" class="btn-mini" [class.!bg-orange-600]="d().syncTrvSetpoints">Tak</button>
                <button (click)="patch({ syncTrvSetpoints: false })" class="btn-mini" [class.!bg-orange-600]="!d().syncTrvSetpoints">Nie, ustawiam je osobno</button>
              </div>
            </div>
          }
        }

        @case ('temps') {
          <p class="hint">Trzy temperatury, z których powstanie harmonogram.</p>
          <div class="grid grid-cols-3 gap-2">
            <label class="tcard"><span>☀ Komfort</span><span class="hint !mt-0">gdy jesteś w domu</span><input type="number" step="0.5" class="field mt-1" [value]="d().presets.comfort" (change)="preset('comfort', num($event))" /></label>
            <label class="tcard"><span>🍃 Eko</span><span class="hint !mt-0">gdy nikogo nie ma</span><input type="number" step="0.5" class="field mt-1" [value]="d().presets.eco" (change)="preset('eco', num($event))" /></label>
            <label class="tcard"><span>☾ Noc</span><span class="hint !mt-0">podczas snu</span><input type="number" step="0.5" class="field mt-1" [value]="d().presets.night" (change)="preset('night', num($event))" /></label>
          </div>
        }

        @case ('schedule') {
          <div class="space-y-1.5">
            @if (start().id) {
              <button (click)="plan.set('keep')" class="opt" [class.opt-on]="plan() === 'keep'">
                <mat-icon class="text-base">event_available</mat-icon>
                <span class="flex-1 text-left"><b>Zostaw obecny harmonogram</b><span class="block hint !mt-0">Nic w nim nie zmieniam.</span></span>
              </button>
            }
            <button (click)="plan.set('away')" class="opt" [class.opt-on]="plan() === 'away'">
              <mat-icon class="text-base">work</mat-icon>
              <span class="flex-1 text-left"><b>W tygodniu poza domem</b><span class="block hint !mt-0">Dni robocze: komfort 5:30–8:00 i 15:30–22:30, w środku eko. Weekend: komfort 7:30–23:00.</span></span>
            </button>
            <button (click)="plan.set('home')" class="opt" [class.opt-on]="plan() === 'home'">
              <mat-icon class="text-base">home</mat-icon>
              <span class="flex-1 text-left"><b>Cały dzień w domu</b><span class="block hint !mt-0">Codziennie komfort 6:30–22:30, potem noc.</span></span>
            </button>
          </div>
          <p class="hint">Godziny poprawisz potem w zakładce „Harmonogram”.</p>
        }

        @case ('windows') {
          <p class="hint">Zaznacz kontaktrony okien. Gdy okno będzie otwarte dłużej niż podany czas, piec przestanie grzać.</p>
          <div class="pick">
            @for (w of contacts(); track w.ieee_address) {
              <label class="pick-row"><input type="checkbox" [checked]="d().windowSensorIds.includes(w.ieee_address)" (change)="toggle('windowSensorIds', w.ieee_address)" /><span class="flex-1">{{ w.friendly_name }}</span><span class="text-slate-500">{{ w.contact === false ? 'otwarte' : 'zamknięte' }}</span></label>
            }
          </div>
          @if (d().windowSensorIds.length) {
            <label class="flex items-center gap-2 text-xs text-slate-400">po<input type="number" min="0" class="field !w-20" [value]="d().windowDelaySec / 60" (change)="patch({ windowDelaySec: num($event) * 60 })" />min otwarcia</label>
          }
        }

        @case ('extras') {
          <div class="p-3 rounded-xl bg-slate-950/60 border border-slate-800 space-y-2">
            <div class="text-sm text-white font-bold">Czy wyłączać grzanie, gdy na dworze jest ciepło?</div>
            <div class="flex flex-wrap items-center gap-2">
              <button (click)="patch({ summerCutoff: d().summerCutoff ?? 16 })" class="btn-mini" [class.!bg-orange-600]="d().summerCutoff !== null">Tak</button>
              <button (click)="patch({ summerCutoff: null })" class="btn-mini" [class.!bg-orange-600]="d().summerCutoff === null">Nie</button>
              @if (d().summerCutoff !== null) {
                <span class="text-xs text-slate-400 ml-2">od</span><input type="number" class="field !w-20" [value]="d().summerCutoff" (change)="patch({ summerCutoff: num($event) })" /><span class="text-xs text-slate-400">°C na zewnątrz</span>
              }
            </div>
            @if (d().summerCutoff !== null) {
              <select class="field" (change)="patch({ outdoorSensorId: val($event) || null })">
                <option value="" [selected]="!d().outdoorSensorId">temperatura z prognozy (lokalizacja z automatyzacji)</option>
                @for (s of tempSensors(); track s.ieee_address) { <option [value]="s.ieee_address" [selected]="d().outdoorSensorId === s.ieee_address">czujnik: {{ s.friendly_name }}</option> }
              </select>
            }
          </div>
          <div class="p-3 rounded-xl bg-slate-950/60 border border-slate-800 space-y-2">
            <div class="text-sm text-white font-bold">Czy włączać piec wcześniej, żeby było ciepło na czas?</div>
            <p class="hint !mt-0">Panel uczy się, jak szybko nagrzewa się dom. Gdy w harmonogramie jest komfort na 6:30, zacznie grzać wcześniej.</p>
            <div class="flex gap-2">
              <button (click)="patch({ optimumStart: true })" class="btn-mini" [class.!bg-orange-600]="d().optimumStart">Tak</button>
              <button (click)="patch({ optimumStart: false })" class="btn-mini" [class.!bg-orange-600]="!d().optimumStart">Nie, dokładnie o godzinie</button>
            </div>
          </div>
        }

        @case ('safety') {
          <div class="grid sm:grid-cols-2 gap-3">
            <label class="block"><span class="lbl">Ochrona przed zamarzaniem (°C)</span><input type="number" step="0.5" class="field" [value]="d().frostTemp" (change)="patch({ frostTemp: num($event) })" />
              <span class="hint">Poniżej tej temperatury piec grzeje zawsze, nawet wyłączony.</span></label>
            <label class="block"><span class="lbl">Histereza (°C)</span><input type="number" step="0.1" min="0.1" max="2" class="field" [value]="d().hysteresis" (change)="patch({ hysteresis: num($event) })" />
              <span class="hint">Przy celu 21°C piec rusza przy {{ fmt(21 - d().hysteresis) }}°C.</span></label>
          </div>
          <div class="p-3 rounded-xl bg-slate-950/60 border border-slate-800 space-y-2">
            <div class="text-sm text-white font-bold">Co robić, gdy żaden czujnik nie podaje temperatury?</div>
            <div class="flex flex-wrap items-center gap-2">
              <button (click)="patch({ failsafe: 'off' })" class="btn-mini" [class.!bg-orange-600]="d().failsafe === 'off'">Wyłączyć piec</button>
              <button (click)="patch({ failsafe: 'duty' })" class="btn-mini" [class.!bg-orange-600]="d().failsafe === 'duty'">Grzać część każdej godziny</button>
              @if (d().failsafe === 'duty') {
                <input type="number" class="field !w-20" [value]="d().failsafeDutyPercent" (change)="patch({ failsafeDutyPercent: num($event) })" /><span class="text-xs text-slate-400">%</span>
              }
            </div>
          </div>
          <label class="flex items-start gap-2 text-xs text-slate-200 p-3 rounded-xl bg-slate-950/60 border border-slate-800">
            <input type="checkbox" class="mt-0.5" [checked]="d().heartbeat" (change)="patch({ heartbeat: chk($event) })" />
            <span>Sygnał „żyję” (zalecane)<span class="hint">Gdy serwer panelu przestanie działać, przekaźnik sam wyłączy piec po {{ d().heartbeatMin }} min.</span></span>
          </label>
        }

        @case ('summary') {
          <div class="rounded-xl border border-slate-800 divide-y divide-slate-800 text-xs">
            @for (row of summary(); track row[0]) {
              <div class="flex gap-3 px-3 py-2"><span class="w-40 shrink-0 text-slate-500">{{ row[0] }}</span><span class="text-slate-200">{{ row[1] }}</span></div>
            }
          </div>
          <p class="hint">Po zapisaniu regulator od razu zacznie sterować piecem.</p>
        }
      }

      @if (problem(); as p) { <div class="text-xs text-amber-300">{{ p }}</div> }

      <div class="flex items-center gap-2 pt-2">
        @if (index() > 0) {
          <button (click)="go(-1)" class="btn-secondary flex items-center gap-1"><mat-icon class="text-base">arrow_back</mat-icon>Wstecz</button>
        }
        <div class="ml-auto">
          @if (step().id === 'summary') {
            <button (click)="finish()" [disabled]="saving()" class="btn-primary flex items-center gap-1"><mat-icon class="text-base">check</mat-icon>{{ saving() ? 'Zapisywanie…' : start().id ? 'Zapisz' : 'Utwórz piec' }}</button>
          } @else {
            <button (click)="go(1)" [disabled]="!!problem()" class="btn-primary flex items-center gap-1">Dalej<mat-icon class="text-base">arrow_forward</mat-icon></button>
          }
        </div>
      </div>
    </div>
  `,
  styles: [
    `.lbl { display:block; font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:.05em; color:#94a3b8; margin-bottom:.35rem; }
     .hint { display:block; font-size:11px; color:#64748b; margin-top:.25rem; line-height:1.35; font-weight:400; }
     .hint.hint-clamp:not(.hint-open) { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:1; overflow:hidden; }
     .field { width:100%; background:#020617; border:1px solid #334155; border-radius:.6rem; padding:.45rem .6rem; color:#e2e8f0; font-size:.85rem; }
     .field:focus { outline:none; border-color:#f97316; }
     .opt { width:100%; display:flex; align-items:center; gap:.6rem; padding:.6rem .75rem; border-radius:.8rem; background:#0f172a; border:1px solid #1e293b; color:#cbd5e1; font-size:13px; cursor:pointer; }
     .opt:hover { border-color:#475569; }
     .opt-on { background:rgba(234,88,12,.15); border-color:#ea580c; color:#fed7aa; }
     .tcard { display:flex; flex-direction:column; padding:.6rem; border-radius:.8rem; background:rgba(2,6,23,.6); border:1px solid #1e293b; font-size:12px; font-weight:700; color:#e2e8f0; }
     .pick { max-height:14rem; overflow-y:auto; border:1px solid #1e293b; border-radius:.6rem; padding:.25rem; background:rgba(2,6,23,.5); }
     .pick-row { display:flex; align-items:center; gap:.5rem; padding:.4rem .5rem; font-size:12px; color:#e2e8f0; border-radius:.4rem; cursor:pointer; }
     .pick-row:hover { background:#0f172a; }
     input[type=checkbox] { accent-color:#f97316; width:1rem; height:1rem; }
     .btn-mini { padding:.3rem .65rem; border-radius:.5rem; background:#1e293b; color:#cbd5e1; font-size:12px; cursor:pointer; }
     .btn-primary { background:#ea580c; color:#fff; font-weight:700; font-size:.85rem; padding:.5rem 1rem; border-radius:.75rem; cursor:pointer; }
     .btn-primary:disabled { opacity:.45; cursor:default; }
     .btn-secondary { background:#1e293b; color:#cbd5e1; font-size:.85rem; padding:.5rem 1rem; border-radius:.75rem; cursor:pointer; }`,
  ],
})
export class HeatingWizard {
  private readonly telemetry = inject(Telemetry);

  /** Punkt wyjścia: istniejący regulator albo nowy. */
  readonly start = input<HeatingController>(newHeatingController());
  readonly saving = input(false);
  readonly done = output<HeatingController>();
  readonly cancel = output<void>();

  readonly d = signal<HeatingController>(newHeatingController());
  readonly plan = signal<SchedulePlan>('away');
  private readonly current = signal<StepId>('name');

  private readonly devices = computed(() => this.telemetry.devices().filter((x) => !x.is_deleted));
  readonly relays = computed(() => this.devices().filter((x) => x.category === 'switch' || x.category === 'plug'));
  readonly tempSensors = computed(() => this.devices().filter((x) => typeof x.last_temperature === 'number' && x.category !== 'climate'));
  readonly trvs = computed(() => this.devices().filter((x) => x.category === 'climate'));
  readonly contacts = computed(() => this.devices().filter((x) => x.category === 'contact'));

  /** Kroki zależne od odpowiedzi (np. pytanie o średnią tylko przy kilku czujnikach). */
  readonly steps = computed(() => {
    const d = this.d();
    return STEPS.filter((s) => {
      switch (s.id) {
        case 'sensors':
          return d.demandSource !== 'trv';
        case 'aggregate':
          return d.demandSource !== 'trv' && d.sensorIds.length > 1;
        case 'trv':
          return this.trvs().length > 0 || d.demandSource !== 'sensors';
        case 'windows':
          return this.contacts().length > 0;
        default:
          return true;
      }
    });
  });
  readonly index = computed(() => Math.max(0, this.steps().findIndex((s) => s.id === this.current())));
  readonly step = computed(() => this.steps()[this.index()]);

  /** Co blokuje przejście dalej (null = można iść). */
  readonly problem = computed<string | null>(() => {
    const d = this.d();
    switch (this.step().id) {
      case 'name':
        return d.name.trim() ? null : 'Podaj nazwę.';
      case 'boiler':
        return d.boilerId ? null : 'Wybierz przełącznik pieca.';
      case 'sensors':
        return d.sensorIds.length ? null : 'Zaznacz co najmniej jeden czujnik.';
      case 'trv':
        return d.demandSource !== 'sensors' && !d.trvIds.length ? 'Zaznacz co najmniej jedną głowicę.' : null;
      case 'temps': {
        const p = d.presets;
        return [p.comfort, p.eco, p.night].every((t) => t >= 5 && t <= 30) ? null : 'Temperatury muszą być od 5 do 30°C.';
      }
      default:
        return null;
    }
  });

  readonly summary = computed<[string, string][]>(() => {
    const d = this.d();
    const name = (id: string) => this.devices().find((x) => x.ieee_address === id)?.friendly_name ?? id;
    const list = (ids: string[]) => (ids.length ? ids.map(name).join(', ') : '—');
    const source = { sensors: 'czujniki temperatury', trv: 'głowice TRV', both: 'czujniki lub głowice' }[d.demandSource];
    const plan = { keep: 'bez zmian', away: 'w tygodniu poza domem', home: 'cały dzień w domu' }[this.plan()];
    const rows: [string, string][] = [
      ['Nazwa', d.name],
      ['Przełącznik pieca', d.boilerId ? name(d.boilerId) : '—'],
      ['Kiedy grzać', source],
    ];
    if (d.demandSource !== 'trv') {
      rows.push(['Czujniki', list(d.sensorIds)]);
      if (d.sensorIds.length > 1) {
        rows.push(['Temperatura z czujników', d.aggregate === 'min' ? 'najzimniejsze pomieszczenie' : 'średnia']);
        if (d.aggregate === 'avg') rows.push(['Minimum w pomieszczeniu', d.roomMinTemp !== null ? `${this.fmt(d.roomMinTemp)}°C` : 'nie pilnuj']);
      }
    }
    if (d.trvIds.length) rows.push(['Głowice', `${list(d.trvIds)}${d.syncTrvSetpoints ? ' · temperatura z harmonogramu' : ''}`]);
    rows.push(['Temperatury', `komfort ${this.fmt(d.presets.comfort)}°, eko ${this.fmt(d.presets.eco)}°, noc ${this.fmt(d.presets.night)}°`]);
    rows.push(['Harmonogram', plan]);
    if (this.contacts().length) rows.push(['Okna', d.windowSensorIds.length ? `${list(d.windowSensorIds)} · po ${this.fmt(d.windowDelaySec / 60)} min` : 'nie wstrzymują']);
    rows.push(['Tryb letni', d.summerCutoff !== null ? `od ${this.fmt(d.summerCutoff)}°C na zewnątrz` : 'wyłączony']);
    rows.push(['Wcześniejszy start', d.optimumStart ? 'tak' : 'nie']);
    rows.push(['Ochrona przed zamarzaniem', `${this.fmt(d.frostTemp)}°C`]);
    rows.push(['Bez czujników', d.failsafe === 'duty' ? `grzej ${d.failsafeDutyPercent}% godziny` : 'wyłącz piec']);
    rows.push(['Sygnał „żyję”', d.heartbeat ? 'tak' : 'nie']);
    return rows;
  });

  constructor() {
    // Tylko przy zmianie pieca — po nieudanym zapisie kreator zostaje na podsumowaniu
    let loadedId: string | undefined;
    effect(() => {
      const s = this.start();
      if (s.id === loadedId) return;
      loadedId = s.id;
      untracked(() => {
        const d = structuredClone(s);
        // Nowy piec: podpowiedzi zamiast pustych pól
        if (!s.id) {
          if (!d.boilerId && this.relays().length === 1) d.boilerId = this.relays()[0].ieee_address;
          if (d.roomMinTemp === null) d.roomMinTemp = 18;
        }
        this.d.set(d);
        this.plan.set(s.id ? 'keep' : 'away');
        this.current.set('name');
      });
    });
  }

  fmt(v: number): string {
    return (Math.round(v * 10) / 10).toLocaleString('pl-PL', { maximumFractionDigits: 1 });
  }
  val(e: Event): string {
    return (e.target as HTMLInputElement).value;
  }
  num(e: Event): number {
    return Number((e.target as HTMLInputElement).value);
  }
  chk(e: Event): boolean {
    return (e.target as HTMLInputElement).checked;
  }

  patch(p: Partial<HeatingController>): void {
    this.d.update((d) => ({ ...d, ...p }));
  }
  preset(key: 'comfort' | 'eco' | 'night', v: number): void {
    this.d.update((d) => ({ ...d, presets: { ...d.presets, [key]: v } }));
  }
  toggle(key: 'sensorIds' | 'trvIds' | 'windowSensorIds', id: string): void {
    this.d.update((d) => ({ ...d, [key]: d[key].includes(id) ? d[key].filter((x) => x !== id) : [...d[key], id] }));
  }

  go(delta: number): void {
    if (delta > 0 && this.problem()) return;
    const steps = this.steps();
    const next = steps[Math.max(0, Math.min(steps.length - 1, this.index() + delta))];
    this.current.set(next.id);
  }

  finish(): void {
    const d = structuredClone(this.d());
    // Pytania pominięte przez odpowiedzi nie zostawiają starych wyborów
    if (d.demandSource === 'trv') d.sensorIds = [];
    if (this.plan() === 'away') d.schedule = defaultSchedule(d.presets);
    else if (this.plan() === 'home') d.schedule = homeSchedule(d.presets);
    this.done.emit(d);
  }
}
