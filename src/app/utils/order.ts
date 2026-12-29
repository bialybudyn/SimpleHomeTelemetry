/** Ustawia elementy według zapisanej kolejności; te spoza niej zostają na końcu w dotychczasowym porządku. */
export function applyOrder<T>(items: readonly T[], order: readonly string[], idOf: (item: T) => string): T[] {
  if (!order.length) return [...items];
  const pos = new Map(order.map((id, i) => [id, i]));
  const at = (item: T) => pos.get(idOf(item)) ?? Infinity;
  return items
    .map((item, i) => ({ item, i, p: at(item) }))
    .sort((a, b) => (a.p === b.p ? a.i - b.i : a.p - b.p))
    .map((x) => x.item);
}

/**
 * Przesuwa element widocznego podzbioru (np. kafelki jednego pokoju) z `from` na `to`.
 * Pozostałe pozycje `all` się nie ruszają, a zapamiętane, lecz teraz nieobecne identyfikatory zostają na końcu.
 */
export function moveWithin(all: readonly string[], subset: readonly string[], from: number, to: number, saved: readonly string[] = []): string[] {
  const moved = [...subset];
  const [x] = moved.splice(from, 1);
  if (x !== undefined) moved.splice(Math.max(0, Math.min(to, moved.length)), 0, x);
  const inSubset = new Set(subset);
  const known = new Set(all);
  let i = 0;
  return [...all.map((id) => (inSubset.has(id) ? moved[i++] : id)), ...saved.filter((id) => !known.has(id))];
}
