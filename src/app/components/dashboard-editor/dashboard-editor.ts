import { ChangeDetectionStrategy, Component, inject, input, output } from '@angular/core';
import { CdkDrag, CdkDragDrop, CdkDragHandle, CdkDropList } from '@angular/cdk/drag-drop';
import { Icon } from '../../utils/icon';
import { DashboardLayout } from '../../services/dashboard-layout';

export interface LayoutRow {
  id: string;
  label: string;
  icon: string;
  /** Można schować z Pulpitu (sekcje); undefined = wiersz bez oka. */
  hidden?: boolean;
}

export interface LayoutList {
  key: string;
  title: string;
  rows: LayoutRow[];
}

export interface LayoutMove {
  list: LayoutList;
  from: number;
  to: number;
}

/** Tryb układania Pulpitu: sekcje i pomieszczenia jako niskie paski, które łatwo przeciągnąć także na telefonie. */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-dashboard-editor',
  imports: [Icon, CdkDropList, CdkDrag, CdkDragHandle],
  styles: `
    .cdk-drag-preview { box-shadow: 0 12px 32px rgb(0 0 0 / 0.6); border-color: #06b6d4; }
    .cdk-drag-placeholder { opacity: 0.35; }
    .cdk-drag-animating { transition: transform 180ms ease-out; }
    .cdk-drop-list-dragging .row:not(.cdk-drag-placeholder) { transition: transform 180ms ease-out; }
    @media (prefers-reduced-motion: reduce) { .row, .cdk-drag-animating { transition: none !important; } }
  `,
  template: `
    <section class="mb-8 rounded-2xl bg-slate-900 border border-cyan-800" aria-label="Układanie Pulpitu">
      <div class="sticky top-[4.5rem] z-30 flex flex-wrap items-center gap-2 p-4 rounded-t-2xl bg-slate-900 border-b border-slate-800">
        <div class="flex-1 min-w-[10rem]">
          <h2 class="text-base font-bold text-white">Ułóż Pulpit</h2>
          <div class="text-xs" aria-live="polite" [class.text-slate-400]="layout.saveState() !== 'error'" [class.text-amber-300]="layout.saveState() === 'error'">
            @switch (layout.saveState()) {
              @case ('saving') { Zapisuję… }
              @case ('saved') { Zapisano na Twoim koncie }
              @case ('error') { Nie udało się zapisać. <button type="button" class="underline cursor-pointer" (click)="layout.save()">Spróbuj ponownie</button> }
              @default { Układ widzisz tylko Ty }
            }
          </div>
        </div>
        <button type="button" (click)="layout.reset()" class="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-sm cursor-pointer">Domyślny układ</button>
        <button type="button" (click)="done.emit()" class="px-4 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white text-sm font-bold cursor-pointer">Gotowe</button>
      </div>
      <div class="p-4 grid gap-6 lg:grid-cols-2 items-start">
        @for (list of lists(); track list.key) {
          <div>
            <h3 class="mb-2 text-sm font-bold text-slate-200">{{ list.title }}</h3>
            <div cdkDropList [cdkDropListData]="list" cdkDropListLockAxis="y" (cdkDropListDropped)="drop($event)" class="space-y-2">
              @for (r of list.rows; track r.id; let i = $index) {
                <div cdkDrag class="row flex items-center gap-2 pr-2 rounded-xl bg-slate-950 border border-slate-800">
                  <button type="button" cdkDragHandle class="w-11 h-11 shrink-0 flex items-center justify-center text-slate-400 hover:text-cyan-300 cursor-grab active:cursor-grabbing"
                    [attr.aria-label]="'Przesuń: ' + r.label + ' (strzałki w górę i w dół)'" title="Przeciągnij albo użyj strzałek"
                    (keydown.arrowUp)="nudge(list, i, -1, $event)" (keydown.arrowDown)="nudge(list, i, 1, $event)">
                    <mat-icon>drag_indicator</mat-icon>
                  </button>
                  <mat-icon class="shrink-0" [class.text-cyan-400]="!r.hidden" [class.text-slate-600]="r.hidden">{{ r.icon }}</mat-icon>
                  <span class="flex-1 min-w-0 truncate text-sm" [class.text-slate-100]="!r.hidden" [class.text-slate-500]="r.hidden">{{ r.label }}</span>
                  @if (r.hidden !== undefined) {
                    <button type="button" (click)="toggled.emit(r.id)" class="w-11 h-11 shrink-0 flex items-center justify-center rounded-lg cursor-pointer hover:bg-slate-800"
                      [class.text-slate-300]="!r.hidden" [class.text-slate-500]="r.hidden"
                      [attr.aria-label]="(r.hidden ? 'Pokaż na Pulpicie: ' : 'Schowaj z Pulpitu: ') + r.label" [title]="r.hidden ? 'Pokaż na Pulpicie' : 'Schowaj z Pulpitu'">
                      <mat-icon>{{ r.hidden ? 'visibility_off' : 'visibility' }}</mat-icon>
                    </button>
                  }
                </div>
              }
            </div>
          </div>
        }
      </div>
      <p class="px-4 pb-4 text-xs text-slate-400">Kafelki urządzeń poniżej też przesuniesz: chwyć uchwyt w prawym górnym rogu kafelka.</p>
    </section>
  `,
})
export class DashboardEditor {
  readonly layout = inject(DashboardLayout);
  readonly lists = input.required<LayoutList[]>();
  readonly moved = output<LayoutMove>();
  readonly toggled = output<string>();
  readonly done = output<void>();

  drop(e: CdkDragDrop<LayoutList>): void {
    if (e.previousIndex !== e.currentIndex) this.moved.emit({ list: e.container.data, from: e.previousIndex, to: e.currentIndex });
  }

  nudge(list: LayoutList, i: number, by: -1 | 1, e: Event): void {
    e.preventDefault();
    if (i + by < 0 || i + by >= list.rows.length) return;
    const handle = e.currentTarget as HTMLElement;
    this.moved.emit({ list, from: i, to: i + by });
    setTimeout(() => handle.focus());
  }
}
