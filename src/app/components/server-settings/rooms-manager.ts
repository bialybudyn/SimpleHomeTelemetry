import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Icon } from '../../utils/icon';
import { Rooms } from '../../services/rooms';
import { Telemetry } from '../../services/telemetry';
import { ConfirmDialog } from '../../services/confirm-dialog';
import { Hint } from '../../utils/hint';

interface Row {
  /** Nazwa przy wczytaniu (null = nowe pomieszczenie). */
  original: string | null;
  name: string;
  /** Numer piętra na liście pięter (−1 = bez piętra). */
  floor: number;
}

/** Ustawienia → Pomieszczenia: lista pomieszczeń domu, zmiana nazw (przenosi urządzenia) i usuwanie. */
@Component({
  selector: 'app-rooms-manager',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Hint, Icon],
  template: `
    <section class="p-5 rounded-2xl bg-slate-900/80 border border-slate-800 space-y-4">
      <div class="flex items-start gap-3">
        <mat-icon class="text-cyan-400 shrink-0">meeting_room</mat-icon>
        <div>
          <h3 class="text-sm font-bold text-white">Pomieszczenia</h3>
          <p appHint class="text-xs text-slate-400 mt-1 leading-relaxed">
            Urządzenia przypiszesz w okienku urządzenia (kliknij kafelek), automatyzacje i sceny — w ich edytorze.
            Pomieszczenie pokazuje się na kafelku i pozwala mówić „włącz światło w salonie”.
            Zmiana nazwy przenosi przypisane urządzenia i automatyzacje.
          </p>
        </div>
      </div>

      @if (msg(); as m) {
        <div class="p-2.5 rounded-xl text-xs border" [class]="m.ok ? 'bg-emerald-950/40 border-emerald-800/60 text-emerald-200' : 'bg-rose-950/40 border-rose-800/60 text-rose-200'">{{ m.text }}</div>
      }

      <div class="space-y-1.5">
        @for (row of rows(); track $index) {
          <div class="flex items-center gap-2">
            <input
              type="text"
              maxlength="40"
              class="flex-1 px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm outline-none focus:border-cyan-500"
              [value]="row.name"
              (input)="rename($index, $any($event.target).value)"
              [attr.aria-label]="'Nazwa pomieszczenia ' + ($index + 1)"
            />
            @if (floorRows().length) {
              <select class="px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-slate-200 text-xs outline-none focus:border-cyan-500 max-w-[9rem]"
                (change)="setFloor($index, +$any($event.target).value)" [attr.aria-label]="'Piętro: ' + row.name">
                <option value="-1" [selected]="row.floor < 0">— piętro —</option>
                @for (f of floorRows(); track $index; let fi = $index) {
                  <option [value]="fi" [selected]="row.floor === fi">{{ f || '(bez nazwy)' }}</option>
                }
              </select>
            }
            <span class="text-[11px] text-slate-500 w-28 text-right shrink-0">{{ usage(row) }}</span>
            <button type="button" (click)="remove($index)" class="text-rose-400 hover:text-rose-300 cursor-pointer p-1" [attr.aria-label]="'Usuń ' + row.name">
              <mat-icon class="!text-base !w-4 !h-4">delete</mat-icon>
            </button>
          </div>
        } @empty {
          <div class="text-xs text-slate-500">Brak pomieszczeń. Dodaj pierwsze poniżej.</div>
        }
      </div>

      <div class="flex items-center gap-2">
        <input
          #add
          type="text"
          maxlength="40"
          placeholder="Nowe pomieszczenie, np. Salon"
          class="flex-1 px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm outline-none focus:border-cyan-500"
          (keydown.enter)="addRoom(add.value); add.value = ''"
        />
        <button type="button" (click)="addRoom(add.value); add.value = ''" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-sm font-semibold cursor-pointer">Dodaj</button>
      </div>

      <div class="pt-3 border-t border-slate-800 space-y-2">
        <div class="flex items-center gap-2">
          <mat-icon class="text-cyan-400 !text-base !w-4 !h-4">layers</mat-icon>
          <h4 class="text-xs font-bold text-white">Piętra</h4>
          <span class="text-[11px] text-slate-500">— grupowanie na Pulpicie, automatyzacje i głos dla całego piętra („wyłącz oświetlenie na górze”, „zgaś światło parter”)</span>
        </div>
        @for (f of floorRows(); track $index) {
          <div class="flex items-center gap-2">
            <input type="text" maxlength="30" class="flex-1 px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm outline-none focus:border-cyan-500"
              [value]="f" (input)="renameFloor($index, $any($event.target).value)" [attr.aria-label]="'Nazwa piętra ' + ($index + 1)" />
            <span class="text-[11px] text-slate-500 w-28 text-right shrink-0">{{ floorCount($index) }}</span>
            <button type="button" (click)="moveFloor($index, -1)" [disabled]="$index === 0" class="text-slate-400 hover:text-white disabled:opacity-30 cursor-pointer p-1" [attr.aria-label]="'W górę ' + f"><mat-icon class="!text-base !w-4 !h-4">arrow_upward</mat-icon></button>
            <button type="button" (click)="removeFloor($index)" class="text-rose-400 hover:text-rose-300 cursor-pointer p-1" [attr.aria-label]="'Usuń piętro ' + f"><mat-icon class="!text-base !w-4 !h-4">delete</mat-icon></button>
          </div>
        }
        <div class="flex items-center gap-2">
          <input #addF type="text" maxlength="30" placeholder="Nowe piętro, np. Parter, Góra, Strych"
            class="flex-1 px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm outline-none focus:border-cyan-500"
            (keydown.enter)="addFloor(addF.value); addF.value = ''" />
          <button type="button" (click)="addFloor(addF.value); addF.value = ''" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-sm font-semibold cursor-pointer">Dodaj piętro</button>
        </div>
        @if (floorRows().length) {
          <div appHint class="text-[11px] text-slate-500">Piętro pomieszczenia wybierzesz na liście powyżej. Głos rozumie też „góra / piętro”, „dół / parter” i „strych / poddasze”.</div>
        }
      </div>

      <div class="flex justify-end gap-2">
        <button type="button" (click)="reset()" [disabled]="!dirty()" class="px-4 py-2 rounded-xl text-sm font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer disabled:opacity-40">Cofnij zmiany</button>
        <button type="button" (click)="save()" [disabled]="!dirty() || saving()" class="px-4 py-2 rounded-xl text-sm font-bold bg-cyan-600 hover:bg-cyan-500 text-white cursor-pointer disabled:opacity-40">Zapisz</button>
      </div>
    </section>
  `,
})
export class RoomsManager {
  private readonly rooms = inject(Rooms);
  private readonly telemetry = inject(Telemetry);
  private readonly confirm = inject(ConfirmDialog);

  readonly rows = signal<Row[]>([]);
  readonly floorRows = signal<string[]>([]);
  readonly msg = signal<{ ok: boolean; text: string } | null>(null);
  readonly saving = signal(false);

  readonly dirty = computed(() => {
    const r = this.rows();
    const cur = this.rooms.list();
    return r.length !== cur.length || r.some((x, i) => x.original !== cur[i] || x.name.trim() !== cur[i]) || JSON.stringify(this.buildFloors()) !== JSON.stringify(this.rooms.floors());
  });

  constructor() {
    void this.rooms.load(true).then(() => this.reset());
  }

  reset(): void {
    const floors = this.rooms.floors();
    this.floorRows.set(floors.map((f) => f.name));
    this.rows.set(this.rooms.list().map((r) => ({ original: r, name: r, floor: floors.findIndex((f) => f.rooms.includes(r)) })));
  }

  private buildFloors(): { name: string; rooms: string[] }[] {
    const rows = this.rows();
    return this.floorRows()
      .map((name, i) => ({ name: name.trim().replace(/\s+/g, ' '), rooms: rows.filter((r) => r.floor === i && r.name.trim()).map((r) => r.name.trim().replace(/\s+/g, ' ')) }))
      .filter((f) => f.name);
  }

  setFloor(i: number, floor: number): void {
    this.rows.update((list) => list.map((r, k) => (k === i ? { ...r, floor } : r)));
  }

  floorCount(i: number): string {
    const n = this.rows().filter((r) => r.floor === i).length;
    return n === 0 ? 'brak pomieszczeń' : n === 1 ? '1 pomieszczenie' : `${n} ${n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? 'pomieszczenia' : 'pomieszczeń'}`;
  }

  renameFloor(i: number, name: string): void {
    this.floorRows.update((list) => list.map((f, k) => (k === i ? name : f)));
  }

  addFloor(name: string): void {
    const n = name.trim().replace(/\s+/g, ' ');
    if (!n) return;
    if (this.floorRows().some((f) => f.trim().toLocaleLowerCase('pl-PL') === n.toLocaleLowerCase('pl-PL'))) {
      this.msg.set({ ok: false, text: `Piętro „${n}” już jest na liście.` });
      return;
    }
    this.msg.set(null);
    this.floorRows.update((list) => [...list, n]);
  }

  moveFloor(i: number, dir: number): void {
    const j = i + dir;
    if (j < 0 || j >= this.floorRows().length) return;
    this.floorRows.update((list) => {
      const next = [...list];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
    this.rows.update((list) => list.map((r) => ({ ...r, floor: r.floor === i ? j : r.floor === j ? i : r.floor })));
  }

  removeFloor(i: number): void {
    this.floorRows.update((list) => list.filter((_, k) => k !== i));
    this.rows.update((list) => list.map((r) => ({ ...r, floor: r.floor === i ? -1 : r.floor > i ? r.floor - 1 : r.floor })));
  }

  /** „3 urządzenia” — ile urządzeń ma to pomieszczenie (wg nazwy przy wczytaniu). */
  usage(row: Row): string {
    if (!row.original) return 'nowe';
    const n = this.telemetry.devices().filter((d) => d.room === row.original).length;
    return n === 0 ? 'brak urządzeń' : n === 1 ? '1 urządzenie' : `${n} ${n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? 'urządzenia' : 'urządzeń'}`;
  }

  rename(i: number, name: string): void {
    this.rows.update((list) => list.map((r, k) => (k === i ? { ...r, name } : r)));
  }

  addRoom(name: string): void {
    const n = name.trim().replace(/\s+/g, ' ');
    if (!n) return;
    if (this.rows().some((r) => r.name.trim().toLocaleLowerCase('pl-PL') === n.toLocaleLowerCase('pl-PL'))) {
      this.msg.set({ ok: false, text: `„${n}” już jest na liście.` });
      return;
    }
    this.msg.set(null);
    this.rows.update((list) => [...list, { original: null, name: n, floor: -1 }]);
  }

  async remove(i: number): Promise<void> {
    const row = this.rows()[i];
    const n = row.original ? this.telemetry.devices().filter((d) => d.room === row.original).length : 0;
    if (n > 0) {
      const ok = await this.confirm.ask({
        title: `Usunąć pomieszczenie „${row.name}”?`,
        message: `Przypisane urządzenia (${n}) zostaną bez pomieszczenia po zapisaniu.`,
        confirmLabel: 'Usuń',
        danger: true,
        icon: 'delete',
      });
      if (!ok) return;
    }
    this.rows.update((list) => list.filter((_, k) => k !== i));
  }

  async save(): Promise<void> {
    const rows = this.rows().map((r) => ({ ...r, name: r.name.trim().replace(/\s+/g, ' ') })).filter((r) => r.name);
    const renames: Record<string, string> = {};
    for (const r of rows) if (r.original && r.original !== r.name) renames[r.original] = r.name;
    this.saving.set(true);
    const res = await this.rooms.save(rows.map((r) => r.name), renames, this.buildFloors());
    this.saving.set(false);
    this.msg.set({ ok: res.ok, text: res.message });
    if (res.ok) this.reset();
  }
}
