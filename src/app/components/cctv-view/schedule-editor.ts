import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import type { CameraSchedule, ScheduleState, SunInfo } from '../../models/cctv-schedule.models';

interface Preset {
  id: string;
  l: string;
  t: string;
  make: (cur: CameraSchedule) => CameraSchedule;
}

const DAYS = [
  { d: 1, l: 'Pn' },
  { d: 2, l: 'Wt' },
  { d: 3, l: 'Śr' },
  { d: 4, l: 'Cz' },
  { d: 5, l: 'Pt' },
  { d: 6, l: 'So' },
  { d: 0, l: 'Nd' },
];
const WEEKDAYS = [1, 2, 3, 4, 5];
const WEEKEND = [0, 6];

function plusHours(hhmm: string, h: number): string {
  const [a, b] = hhmm.split(':').map(Number);
  const m = (((a * 60 + b + h * 60) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

function lengthMin(from: string, to: string): number {
  const [a, b] = from.split(':').map(Number);
  const [c, d] = to.split(':').map(Number);
  const x = c * 60 + d - (a * 60 + b);
  return x <= 0 ? x + 1440 : x;
}

/**
 * Edytor harmonogramu kamery: gotowe ustawienia (słońce, noc/dzień, 8 h), własne godziny,
 * dni tygodnia i zapas dla wschodu/zachodu. Każda zmiana idzie od razu do `changed`
 * (null = całą dobę); zapis robi rodzic.
 */
@Component({
  selector: 'app-schedule-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-2 text-xs">
      <div class="flex flex-wrap gap-1.5">
        @for (p of presets; track p.id) {
          <button type="button" (click)="emit(p.make(s()))" [disabled]="disabled()" [title]="p.t"
            class="px-2.5 py-1 rounded-lg border cursor-pointer disabled:opacity-50"
            [class]="presetId() === p.id ? 'bg-sky-600 border-sky-500 text-white' : 'border-slate-700 text-slate-300 hover:bg-white/5'">{{ p.l }}</button>
        }
      </div>

      @if (s().kind === 'hours') {
        <div class="flex flex-wrap items-center gap-2 text-slate-300">
          <span class="text-slate-400">od</span>
          <input type="time" [value]="s().from ?? ''" [disabled]="disabled()" (change)="setHours($any($event.target).value, s().to)" aria-label="Od"
            class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-white" />
          <span class="text-slate-400">do</span>
          <input type="time" [value]="s().to ?? ''" [disabled]="disabled()" (change)="setHours(s().from, $any($event.target).value)" aria-label="Do"
            class="px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-white" />
          @if (s().from && s().to) { <span class="text-slate-500">({{ hoursLabel() }})</span> }
        </div>
      }
      @if (s().kind === 'night' || s().kind === 'day') {
        <div class="flex flex-wrap items-center gap-2 text-slate-300">
          <span class="text-slate-400">zapas</span>
          <input type="number" step="15" min="-180" max="180" [value]="s().offset_min ?? 0" [disabled]="disabled()"
            (change)="emit({ kind: s().kind, offset_min: +$any($event.target).value, days: s().days })" aria-label="Zapas w minutach"
            class="w-20 px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-white" />
          <span class="text-slate-500">min z obu stron (np. 30 = zaczyna pół godziny wcześniej i kończy później)</span>
        </div>
        @if (sunLabel(); as l) { <div class="text-[11px] text-slate-500">{{ l }}</div> }
      }

      <div class="flex flex-wrap items-center gap-1">
        <span class="text-slate-400 mr-1">dni</span>
        @for (d of days; track d.d) {
          <button type="button" (click)="toggleDay(d.d)" [disabled]="disabled()"
            class="w-8 py-0.5 rounded-md border cursor-pointer disabled:opacity-50"
            [class]="dayOn(d.d) ? 'bg-slate-700 border-slate-500 text-white' : 'border-slate-800 text-slate-500 hover:bg-white/5'">{{ d.l }}</button>
        }
        <button type="button" (click)="setDays(null)" [disabled]="disabled()" class="ml-1 px-1.5 text-slate-400 hover:text-white cursor-pointer">codziennie</button>
        <button type="button" (click)="setDays(weekdays)" [disabled]="disabled()" class="px-1.5 text-slate-400 hover:text-white cursor-pointer">pn–pt</button>
        <button type="button" (click)="setDays(weekend)" [disabled]="disabled()" class="px-1.5 text-slate-400 hover:text-white cursor-pointer">weekend</button>
      </div>

      @if (stateLabel(); as l) { <div class="text-[11px]" [class]="state()?.active ? 'text-emerald-300' : 'text-slate-400'">{{ l }}</div> }
    </div>
  `,
})
export class ScheduleEditor {
  readonly value = input<CameraSchedule | undefined | null>(undefined);
  readonly sun = input<SunInfo | null>(null);
  /** Stan z serwera (dla zapisanego harmonogramu). */
  readonly state = input<ScheduleState | undefined>(undefined);
  /** Co robi kamera, gdy harmonogram jest aktywny — do opisu stanu („nagrywa”, „czuwa”). */
  readonly verb = input<string>('działa');
  readonly disabled = input<boolean>(false);
  readonly changed = output<CameraSchedule | null>();

  readonly days = DAYS;
  readonly weekdays = WEEKDAYS;
  readonly weekend = WEEKEND;

  readonly s = computed<CameraSchedule>(() => this.value() ?? { kind: 'always' });

  readonly presets: Preset[] = [
    { id: 'always', l: 'Całą dobę', t: 'Bez ograniczeń godzinowych', make: (c) => ({ kind: 'always', days: c.days }) },
    { id: 'night', l: 'Od zachodu do wschodu', t: 'Według słońca — sama przesuwa się z porami roku', make: (c) => ({ kind: 'night', days: c.days, offset_min: c.kind === 'night' || c.kind === 'day' ? c.offset_min : undefined }) },
    { id: 'day', l: 'Od wschodu do zachodu', t: 'Według słońca — tylko za dnia', make: (c) => ({ kind: 'day', days: c.days, offset_min: c.kind === 'night' || c.kind === 'day' ? c.offset_min : undefined }) },
    { id: 'n22', l: 'Noc 22–6', t: 'Codziennie od 22:00 do 6:00', make: (c) => ({ kind: 'hours', from: '22:00', to: '06:00', days: c.days }) },
    { id: 'd622', l: 'Dzień 6–22', t: 'Codziennie od 6:00 do 22:00', make: (c) => ({ kind: 'hours', from: '06:00', to: '22:00', days: c.days }) },
    {
      id: 'h8',
      l: '8 h',
      t: 'Osiem godzin od wybranej godziny (np. gdy jesteś w pracy) — zmień „od”, koniec przesunie się sam',
      make: (c) => {
        const from = c.kind === 'hours' && c.from ? c.from : '08:00';
        return { kind: 'hours', from, to: plusHours(from, 8), days: c.days };
      },
    },
    { id: 'custom', l: 'Własne godziny', t: 'Dowolne godziny od–do', make: (c) => ({ kind: 'hours', from: c.from ?? '20:00', to: c.to ?? '07:00', days: c.days }) },
  ];

  readonly presetId = computed(() => {
    const s = this.s();
    if (s.kind !== 'hours') return s.kind;
    if (s.from === '22:00' && s.to === '06:00') return 'n22';
    if (s.from === '06:00' && s.to === '22:00') return 'd622';
    if (s.from && s.to && lengthMin(s.from, s.to) === 480) return 'h8';
    return 'custom';
  });

  readonly hoursLabel = computed(() => {
    const s = this.s();
    if (!s.from || !s.to) return '';
    const m = lengthMin(s.from, s.to);
    const h = Math.floor(m / 60);
    return `${h} h${m % 60 ? ` ${m % 60} min` : ''}${s.to <= s.from ? ', przez północ' : ''}`;
  });

  readonly sunLabel = computed(() => {
    const sun = this.sun();
    if (!sun?.sunrise || !sun.sunset) return '';
    return `Dziś wschód ${this.hm(sun.sunrise)}, zachód ${this.hm(sun.sunset)}.`;
  });

  readonly stateLabel = computed(() => {
    const st = this.state();
    if (!st) return '';
    if (st.active) return st.next ? `Teraz ${this.verb()} — do ${this.when(st.next)}.` : `${this.cap(this.verb())} całą dobę.`;
    return st.next ? `Teraz nie ${this.verb()} — zacznie ${this.when(st.next)}.` : `Teraz nie ${this.verb()}.`;
  });

  emit(s: CameraSchedule): void {
    const out: CameraSchedule = { kind: s.kind };
    if (s.kind === 'hours') {
      out.from = s.from;
      out.to = s.to;
    }
    if ((s.kind === 'night' || s.kind === 'day') && s.offset_min) out.offset_min = s.offset_min;
    if (s.days?.length && s.days.length < 7) out.days = [...s.days].sort();
    this.changed.emit(out.kind === 'always' && !out.days ? null : out);
  }

  setHours(from: string | undefined, to: string | undefined): void {
    const cur = this.s();
    if (!from || !to) return;
    // „8 h”: przesunięcie początku przesuwa koniec
    if (this.presetId() === 'h8' && from !== cur.from && to === cur.to) to = plusHours(from, 8);
    this.emit({ ...cur, kind: 'hours', from, to });
  }

  dayOn(d: number): boolean {
    const days = this.s().days;
    return !days?.length || days.includes(d);
  }

  toggleDay(d: number): void {
    const cur = this.s().days?.length ? [...this.s().days!] : [0, 1, 2, 3, 4, 5, 6];
    const next = cur.includes(d) ? cur.filter((x) => x !== d) : [...cur, d];
    if (!next.length) return;
    this.setDays(next);
  }

  setDays(days: number[] | null): void {
    this.emit({ ...this.s(), days: days ?? undefined });
  }

  private hm(iso: string): string {
    return new Date(iso).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
  }

  private when(iso: string): string {
    const d = new Date(iso);
    const today = new Date();
    const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
    const day =
      d.toDateString() === today.toDateString()
        ? 'dziś'
        : d.toDateString() === tomorrow.toDateString()
          ? 'jutro'
          : d.toLocaleDateString('pl-PL', { weekday: 'short', day: 'numeric', month: 'numeric' });
    return `${day} ${this.hm(iso)}`;
  }

  private cap(s: string): string {
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
}
