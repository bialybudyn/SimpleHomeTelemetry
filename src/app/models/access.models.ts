/**
 * Dostęp konta ograniczony do wybranych pomieszczeń (np. konta dzieci). Wspólne dla serwera i panelu.
 *
 * Konto bez ograniczenia (access = null) widzi wszystko, tak jak dotąd. Administrator nigdy nie ma
 * ograniczenia. Konto ograniczone widzi i steruje tylko urządzeniami z wybranych pomieszczeń;
 * pozostałe działy panelu dostaje tylko wtedy, gdy są zaznaczone.
 */

export const ACCESS_SECTIONS = ['cctv', 'alarm', 'heating', 'energy', 'weather'] as const;
export type AccessSection = (typeof ACCESS_SECTIONS)[number];

export const ACCESS_SECTION_LABELS: Record<AccessSection, { label: string; hint: string }> = {
  cctv: { label: 'Kamery', hint: 'podgląd, zdjęcia, nagrania i obracanie' },
  alarm: { label: 'Alarm', hint: 'uzbrajanie i rozbrajanie domu' },
  heating: { label: 'Ogrzewanie', hint: 'temperatura zadana pieca' },
  energy: { label: 'Energia', hint: 'falownik i produkcja prądu' },
  weather: { label: 'Pogoda', hint: 'prognoza, radar, ostrzeżenia' },
};

export interface AccountAccess {
  /** Pomieszczenia, których urządzenia konto widzi i steruje. */
  rooms: string[];
  /** Dodatkowe działy panelu. */
  sections: AccessSection[];
}

export const MAX_ACCESS_ROOMS = 100;

const key = (s: string) => s.trim().toLocaleLowerCase('pl-PL');

/** Dostęp z formularza/bazy: null = pełny; nieprawidłowe wartości odrzucone. */
export function normalizeAccess(v: unknown): AccountAccess | null {
  if (v === null || v === undefined || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const seen = new Set<string>();
  const rooms: string[] = [];
  for (const r of Array.isArray(o['rooms']) ? o['rooms'] : []) {
    if (typeof r !== 'string') continue;
    const name = r.trim().replace(/\s+/g, ' ');
    if (!name || name.length > 40 || seen.has(key(name))) continue;
    seen.add(key(name));
    rooms.push(name);
    if (rooms.length >= MAX_ACCESS_ROOMS) break;
  }
  const sections = ACCESS_SECTIONS.filter((s) => Array.isArray(o['sections']) && (o['sections'] as unknown[]).includes(s));
  return { rooms, sections };
}

/** Czy konto może korzystać z działu (pełny dostęp: zawsze). */
export function canUse(access: AccountAccess | null | undefined, section: AccessSection): boolean {
  return !access || access.sections.includes(section);
}

/** Czy konto widzi pomieszczenie (pełny dostęp: zawsze). */
export function roomAllowed(access: AccountAccess | null | undefined, room: string | null | undefined): boolean {
  if (!access) return true;
  if (!room) return false;
  const k = key(room);
  return access.rooms.some((r) => key(r) === k);
}

/** Czy konto widzi urządzenie: tylko z przypisanych pomieszczeń (urządzenia bez pomieszczenia — nie). */
export function deviceAllowed(access: AccountAccess | null | undefined, d: { room?: string | null } | null | undefined): boolean {
  if (!access) return true;
  return !!d && roomAllowed(access, d.room);
}
