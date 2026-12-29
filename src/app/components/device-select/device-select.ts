import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { Icon } from '../../utils/icon';
import type { Device } from '../../models/telemetry.models';
import { deviceMatches } from '../../services/device-search';
import { popupPosition, type PopupPosition } from '../../utils/popup-position';

let nextId = 0;

/**
 * Rozwijana lista urządzeń z polem szukania (zamiast zwykłego <select>).
 * Szuka po nazwie, pomieszczeniu, modelu i rodzaju, bez polskich znaków. Lista jest w warstwie
 * „popover”, więc nie ucinają jej okienka z przewijaniem.
 */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-device-select',
  imports: [Icon],
  host: { '(click)': '$event.stopPropagation()' },
  template: `
    <button
      #trigger
      type="button"
      class="trigger"
      [attr.popovertarget]="id"
      [disabled]="disabled()"
      [attr.aria-label]="label() ? label() + ': ' + buttonText() : null"
      aria-haspopup="listbox"
      [attr.aria-expanded]="open()"
    >
      <span class="truncate" [class.text-slate-400]="!selected()">{{ buttonText() }}</span>
      <mat-icon class="text-base !w-4 !h-4 shrink-0 text-slate-400">expand_more</mat-icon>
    </button>
    <div
      #panel
      popover="auto"
      class="panel"
      [id]="id"
      [style.left.px]="pos()?.left"
      [style.width.px]="pos()?.width"
      [style.max-height.px]="pos()?.maxHeight"
      [style.top]="pos()?.top != null ? pos()!.top + 'px' : 'auto'"
      [style.bottom]="pos()?.bottom != null ? pos()!.bottom + 'px' : 'auto'"
      [class.upwards]="pos()?.bottom != null"
      (beforetoggle)="onBeforeToggle($any($event).newState)"
      (toggle)="onToggle($any($event).newState)"
      (click)="$event.preventDefault()"
      (keydown)="onKey($event)"
    >
      @if (open()) {
        <div class="p-2 shrink-0">
          <div class="search">
            <mat-icon class="text-base !w-4 !h-4 shrink-0 text-slate-400">search</mat-icon>
            <input
              #search
              type="text"
              role="combobox"
              autocomplete="off"
              spellcheck="false"
              placeholder="Szukaj: nazwa, pokój, rodzaj…"
              aria-label="Szukaj urządzenia"
              aria-expanded="true"
              [attr.aria-controls]="id + '-list'"
              [attr.aria-activedescendant]="rows().length ? id + '-' + active() : null"
              [value]="query()"
              (input)="setQuery(search.value)"
            />
            @if (query()) {
              <button type="button" (click)="setQuery(''); search.focus()" class="shrink-0 text-slate-400 hover:text-white cursor-pointer" aria-label="Wyczyść szukanie">
                <mat-icon class="text-base !w-4 !h-4">close</mat-icon>
              </button>
            }
          </div>
        </div>
        <div class="overflow-y-auto overscroll-contain px-1 pb-1 min-h-0" role="listbox" [id]="id + '-list'" [attr.aria-label]="label() || 'Urządzenia'">
          @for (r of rows(); track r.id) {
            <button
              type="button"
              role="option"
              tabindex="-1"
              class="row"
              [id]="id + '-' + $index"
              [class.active]="$index === active()"
              [attr.aria-selected]="r.id === value()"
              (click)="choose(r.id)"
            >
              <span class="min-w-0 flex-1 truncate" [class.text-slate-400]="!r.id">{{ r.name }}</span>
              @if (r.detail) {
                <span class="shrink-0 max-w-[45%] truncate text-[11px] text-slate-500">{{ r.detail }}</span>
              }
              @if (r.id === value()) {
                <mat-icon class="text-base !w-4 !h-4 shrink-0 text-cyan-400">check</mat-icon>
              }
            </button>
          } @empty {
            <div class="px-3 py-3 text-xs text-slate-400">Nic nie pasuje do „{{ query() }}”.</div>
          }
        </div>
      }
    </div>
  `,
  styles: `
    :host { display: inline-block; max-width: 100%; min-width: 0; vertical-align: middle; }
    :host(.block) { display: block; }
    .trigger { display: flex; width: 100%; align-items: center; justify-content: space-between; gap: .4rem; text-align: left; background: #020617; border: 1px solid #334155; border-radius: .6rem; padding: .45rem .6rem; color: #e2e8f0; font-size: .85rem; cursor: pointer; }
    :host(.compact) .trigger { padding: .25rem .4rem; font-size: .75rem; border-radius: .35rem; }
    .trigger:focus-visible { outline: none; border-color: #22d3ee; }
    .trigger:disabled { opacity: .6; cursor: not-allowed; }
    .panel { position: fixed; right: auto; margin: 0; padding: 0; overflow: hidden; background: #020617; border: 1px solid #475569; border-radius: .75rem; color: #e2e8f0; box-shadow: 0 20px 40px rgb(0 0 0 / .6); font-size: .85rem; font-weight: 400; }
    .panel:popover-open { display: flex; flex-direction: column; }
    .panel.upwards:popover-open { flex-direction: column-reverse; }
    .search { display: flex; align-items: center; gap: .4rem; background: #0f172a; border: 1px solid #334155; border-radius: .6rem; padding: .4rem .6rem; }
    .search:focus-within { border-color: #22d3ee; }
    /* 16 px: mniejsza czcionka powoduje przybliżanie strony na iPhonie */
    .search input { flex: 1; min-width: 0; background: transparent; border: 0; outline: none; color: #fff; font-size: 16px; }
    .row { display: flex; width: 100%; align-items: center; gap: .5rem; text-align: left; padding: .5rem .65rem; border-radius: .5rem; cursor: pointer; }
    .row:hover { background: #0f172a; }
    .row.active { background: #1e293b; }
  `,
})
export class DeviceSelect {
  readonly devices = input.required<Device[]>();
  readonly value = input<string>('');
  /** Tekst pozycji „nic nie wybrano”; null = pustego wyboru nie ma. */
  readonly emptyLabel = input<string | null>('— urządzenie —');
  readonly label = input<string>('');
  readonly disabled = input(false);
  /** Dopisek przy nazwie (np. temperatura). Domyślnie pomieszczenie, widoczne tylko na liście. */
  readonly detail = input<((d: Device) => string) | null>(null);
  readonly valueChange = output<string>();

  readonly id = `device-select-${nextId++}`;
  readonly open = signal(false);
  readonly query = signal('');
  readonly active = signal(0);
  readonly pos = signal<PopupPosition | null>(null);

  private readonly trigger = viewChild.required<ElementRef<HTMLElement>>('trigger');
  private readonly panel = viewChild.required<ElementRef<HTMLElement>>('panel');
  private readonly search = viewChild<ElementRef<HTMLInputElement>>('search');

  readonly selected = computed(() => this.devices().find((d) => d.ieee_address === this.value()));
  readonly buttonText = computed(() => {
    const d = this.selected();
    if (d) return this.detail() ? `${this.nameOf(d)} — ${this.detail()!(d)}` : this.nameOf(d);
    return this.value() ? '— urządzenia nie ma na liście —' : (this.emptyLabel() ?? '— wybierz —');
  });

  readonly rows = computed(() => {
    if (!this.open()) return [];
    const q = this.query();
    const detail = this.detail() ?? ((d: Device) => d.room ?? '');
    const list = this.devices()
      .filter((d) => deviceMatches(d, q))
      .map((d) => ({ id: d.ieee_address, name: this.nameOf(d), detail: detail(d) }))
      .sort((a, b) => a.name.localeCompare(b.name, 'pl', { numeric: true }));
    const empty = this.emptyLabel();
    return empty !== null && !q.trim() ? [{ id: '', name: empty, detail: '' }, ...list] : list;
  });

  private readonly reposition = (e?: Event): void => {
    // Przewijanie samej listy nie zmienia położenia
    if (e?.target instanceof Node && this.panel().nativeElement.contains(e.target)) return;
    const r = this.trigger().nativeElement.getBoundingClientRect();
    const page = document.documentElement;
    const vv = window.visualViewport;
    this.pos.set(
      popupPosition(
        r,
        { top: vv?.offsetTop ?? 0, height: vv?.height ?? page.clientHeight },
        { width: page.clientWidth, height: page.clientHeight },
      ),
    );
  };

  /** Kliknięcie obok zamyka samą listę (jak w <select>) — nie może przy okazji zamknąć okienka pod spodem. */
  private readonly onPointerDown = (e: Event): void => {
    const t = e.target as Node;
    if (this.panel().nativeElement.contains(t) || this.trigger().nativeElement.contains(t)) return;
    const done = (): void => {
      document.removeEventListener('click', swallow, true);
      document.removeEventListener('pointerdown', done, true);
    };
    const swallow = (c: Event): void => {
      c.stopPropagation();
      c.preventDefault();
      done();
    };
    document.addEventListener('click', swallow, true);
    setTimeout(() => document.addEventListener('pointerdown', done, { capture: true, once: true }));
  };

  constructor() {
    inject(DestroyRef).onDestroy(() => this.unlisten());
  }

  private nameOf(d: Device): string {
    return d.friendly_name || d.ieee_address;
  }

  onBeforeToggle(state: string): void {
    if (state === 'open') {
      this.query.set('');
      this.open.set(true);
      this.active.set(Math.max(0, this.rows().findIndex((r) => r.id === this.value())));
      this.reposition();
      document.addEventListener('pointerdown', this.onPointerDown, true);
      window.addEventListener('scroll', this.reposition, true);
      window.addEventListener('resize', this.reposition);
      window.visualViewport?.addEventListener('resize', this.reposition);
    } else {
      this.unlisten();
    }
  }

  onToggle(state: string): void {
    if (state !== 'open') {
      this.open.set(false);
      return;
    }
    this.scrollToActive();
    // Na telefonie klawiatura od razu zasłoniłaby listę — tam pole trzeba dotknąć
    if (window.matchMedia('(pointer: fine)').matches) this.search()?.nativeElement.focus();
  }

  setQuery(q: string): void {
    this.query.set(q);
    this.active.set(0);
    this.scrollToActive();
  }

  onKey(e: KeyboardEvent): void {
    // Klawisze z listy nie mogą zamykać okienka pod spodem (Escape) ani uruchamiać skrótów panelu
    e.stopPropagation();
    const n = this.rows().length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (n) this.active.update((i) => (i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
      this.scrollToActive();
    } else if (e.key === 'Enter' && e.target === this.search()?.nativeElement) {
      e.preventDefault();
      const row = this.rows()[this.active()];
      if (row) this.choose(row.id);
    }
  }

  choose(id: string): void {
    (this.panel().nativeElement as HTMLElement & { hidePopover(): void }).hidePopover();
    if (id !== this.value()) this.valueChange.emit(id);
  }

  private scrollToActive(): void {
    requestAnimationFrame(() => document.getElementById(`${this.id}-${this.active()}`)?.scrollIntoView({ block: 'nearest' }));
  }

  private unlisten(): void {
    if (typeof window === 'undefined') return;
    document.removeEventListener('pointerdown', this.onPointerDown, true);
    window.removeEventListener('scroll', this.reposition, true);
    window.removeEventListener('resize', this.reposition);
    window.visualViewport?.removeEventListener('resize', this.reposition);
  }
}
