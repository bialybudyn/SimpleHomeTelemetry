import type { Db } from './db';
import type { DeviceRegistry } from './registry';
import type { Automation } from '../app/models/automation.models';
import { tokens, wordMatch } from './voice/parse';
import { MAX_FLOORS, MAX_FLOOR_LEN, type Floor } from '../app/models/floors.models';

export const FLOORS_KEY = 'floors';

/**
 * Pomieszczenia domu: jedna lista (Ustawienia → Pomieszczenia), do której przypisuje się urządzenia,
 * automatyzacje i sceny. Pierwsze uruchomienie przepisuje pomieszczenia nadane wcześniej urządzeniom.
 */

export const ROOMS_KEY = 'rooms';
export const MAX_ROOMS = 100;
export const MAX_ROOM_LEN = 40;

export class RoomError extends Error {}

/** Nazwa pomieszczenia: przycięta, pojedyncze spacje; '' → null. Za długa → błąd. */
export function cleanRoom(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') throw new RoomError('Nieprawidłowa nazwa pomieszczenia.');
  const s = v.trim().replace(/\s+/g, ' ');
  if (s.length > MAX_ROOM_LEN) throw new RoomError(`Nazwa pomieszczenia: maks. ${MAX_ROOM_LEN} znaków.`);
  return s || null;
}

const key = (s: string) => s.toLocaleLowerCase('pl-PL');

interface RulesLike {
  list: () => Automation[];
  update: (id: string, patch: Partial<Automation>) => Automation | undefined;
}

export class RoomsService {
  constructor(
    private readonly db: Db,
    private readonly registry: DeviceRegistry,
    private readonly rules: RulesLike,
  ) {}

  /** Lista pomieszczeń (przy pierwszym odczycie: z pomieszczeń już nadanych urządzeniom i automatyzacjom). */
  list(): string[] {
    const stored = this.db.getSetting<string[] | null>(ROOMS_KEY, null);
    if (Array.isArray(stored)) return stored;
    const found = new Map<string, string>();
    for (const d of this.registry.all()) if (d.room && !d.is_deleted) found.set(key(d.room), d.room);
    for (const a of this.rules.list()) if (a.room) found.set(key(a.room), a.room);
    const list = [...found.values()].sort((a, b) => a.localeCompare(b, 'pl'));
    this.db.setSetting(ROOMS_KEY, list);
    return list;
  }

  /** Pomieszczenie z listy w jej pisowni (np. „salon” → „Salon”); nieznane dopisuje do listy. */
  ensure(room: string | null): string | null {
    if (!room) return null;
    const list = this.list();
    const hit = list.find((r) => key(r) === key(room));
    if (hit) return hit;
    if (list.length >= MAX_ROOMS) throw new RoomError(`Najwyżej ${MAX_ROOMS} pomieszczeń.`);
    this.db.setSetting(ROOMS_KEY, [...list, room]);
    return room;
  }

  /**
   * Zapis listy. `renames` (stara nazwa → nowa) przenosi urządzenia i automatyzacje; pomieszczenia usunięte
   * z listy znikają z urządzeń i automatyzacji. Zwraca liczbę zmienionych urządzeń i automatyzacji.
   */
  save(input: unknown, renamesInput: unknown = {}): { rooms: string[]; devices: number; automations: number } {
    if (!Array.isArray(input)) throw new RoomError('Brak listy pomieszczeń.');
    if (input.length > MAX_ROOMS) throw new RoomError(`Najwyżej ${MAX_ROOMS} pomieszczeń.`);
    const rooms: string[] = [];
    for (const v of input) {
      const r = cleanRoom(v);
      if (!r) continue;
      if (rooms.some((x) => key(x) === key(r))) throw new RoomError(`Pomieszczenie „${r}” jest na liście dwa razy.`);
      rooms.push(r);
    }
    const renames = new Map<string, string>();
    if (renamesInput && typeof renamesInput === 'object' && !Array.isArray(renamesInput)) {
      for (const [from, to] of Object.entries(renamesInput as Record<string, unknown>)) {
        const t = cleanRoom(to);
        if (t) renames.set(key(from), t);
      }
    }
    const resolve = (room: string | null | undefined): string | null => {
      if (!room) return null;
      const renamed = renames.get(key(room)) ?? room;
      return rooms.find((r) => key(r) === key(renamed)) ?? null;
    };
    let devices = 0;
    for (const d of this.registry.all()) {
      if (!d.room) continue;
      const next = resolve(d.room);
      if (next !== d.room) {
        this.registry.upsert(d.ieee_address, { room: next });
        devices++;
      }
    }
    let automations = 0;
    for (const a of this.rules.list()) {
      if (!a.room) continue;
      const next = resolve(a.room);
      if (next !== a.room) {
        this.rules.update(a.id, { room: next });
        automations++;
      }
    }
    // piętra (zapisane przed zmianą listy): przemianowane pomieszczenia idą za nazwą, usunięte znikają
    const oldFloors = this.floors();
    this.db.setSetting(ROOMS_KEY, rooms);
    this.db.setSetting(FLOORS_KEY, oldFloors.map((f) => ({ name: f.name, rooms: f.rooms.map((r) => resolve(r)).filter((r): r is string => !!r) })));
    return { rooms, devices, automations };
  }

  /** Piętra z pomieszczeniami (tylko pomieszczenia z listy; każde najwyżej na jednym piętrze). */
  floors(): Floor[] {
    const stored = this.db.getSetting<Floor[] | null>(FLOORS_KEY, null);
    if (!Array.isArray(stored)) return [];
    const rooms = this.list();
    const used = new Set<string>();
    return stored
      .filter((f) => f && typeof f.name === 'string' && f.name.trim())
      .map((f) => ({
        name: f.name,
        rooms: (Array.isArray(f.rooms) ? f.rooms : [])
          .map((r) => rooms.find((x) => typeof r === 'string' && key(x) === key(r)))
          .filter((r): r is string => !!r && !used.has(key(r)) && !!used.add(key(r))),
      }));
  }

  /** Zapis pięter: [{ name, rooms }] w kolejności wyświetlania. */
  saveFloors(input: unknown): Floor[] {
    if (!Array.isArray(input)) throw new RoomError('Brak listy pięter.');
    if (input.length > MAX_FLOORS) throw new RoomError(`Najwyżej ${MAX_FLOORS} pięter.`);
    const rooms = this.list();
    const out: Floor[] = [];
    const used = new Set<string>();
    for (const f of input as Record<string, unknown>[]) {
      const name = typeof f?.['name'] === 'string' ? f['name'].trim().replace(/\s+/g, ' ') : '';
      if (!name) continue;
      if (name.length > MAX_FLOOR_LEN) throw new RoomError(`Nazwa piętra: maks. ${MAX_FLOOR_LEN} znaków.`);
      if (out.some((x) => key(x.name) === key(name))) throw new RoomError(`Piętro „${name}” jest na liście dwa razy.`);
      const fr: string[] = [];
      for (const r of Array.isArray(f['rooms']) ? (f['rooms'] as unknown[]) : []) {
        const hit = rooms.find((x) => typeof r === 'string' && key(x) === key(r));
        if (!hit) continue;
        if (used.has(key(hit))) throw new RoomError(`Pomieszczenie „${hit}” jest na dwóch piętrach.`);
        used.add(key(hit));
        fr.push(hit);
      }
      out.push({ name, rooms: fr });
    }
    this.db.setSetting(FLOORS_KEY, out);
    return out;
  }

  /** Piętro pomieszczenia (null — bez piętra). */
  floorOf(room: string | null | undefined): string | null {
    if (!room) return null;
    return this.floors().find((f) => f.rooms.some((r) => key(r) === key(room)))?.name ?? null;
  }

  /**
   * Pomieszczenie z nazwy automatyzacji („Włączenie świateł Kanciapa” → Kanciapa, „Wykrywanie Albert” → Pokój Alberta).
   * Tylko automatyzacje bez pomieszczenia; `apply` zapisuje propozycje.
   */
  assignByName(apply: boolean): { id: string; name: string; room: string }[] {
    const rooms = this.list();
    const out: { id: string; name: string; room: string }[] = [];
    for (const a of this.rules.list()) {
      if (a.room) continue;
      const room = matchRoom(a.name, rooms);
      if (!room) continue;
      out.push({ id: a.id, name: a.name, room });
      if (apply) this.rules.update(a.id, { room });
    }
    return out;
  }
}

/** Pomieszczenie, którego słowa występują w nazwie (najwięcej trafień, przy remisie najmniej brakujących słów). */
export function matchRoom(name: string, rooms: string[]): string | null {
  const words = tokens(name).filter((w) => w.length >= 3);
  let best: { room: string; hit: number; miss: number } | null = null;
  for (const room of rooms) {
    const rt = tokens(room).filter((x) => !/^(pokoj|pokoju|pomieszczenie)$/.test(x));
    if (!rt.length) continue;
    const hit = rt.filter((r) => words.some((w) => wordMatch(w, r))).length;
    if (!hit) continue;
    const miss = rt.length - hit;
    if (!best || hit > best.hit || (hit === best.hit && miss < best.miss)) best = { room, hit, miss };
  }
  return best?.room ?? null;
}
