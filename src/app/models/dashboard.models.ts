/** Układ Pulpitu zapisany na koncie: kolejność i ukrycie sekcji, kolejność pomieszczeń / rodzajów i kafelków. */
export interface DashboardLayout {
  /** Kolejność sekcji Pulpitu; nieznane i nowe sekcje lądują na końcu. */
  sections: string[];
  /** Sekcje schowane z Pulpitu. */
  hidden: string[];
  /** Kolejność grup kafelków: pomieszczenia („room:Salon”) i rodzaje („climate”). */
  groups: string[];
  /** Kolejność kafelków urządzeń (identyfikatory), wspólna dla widoku rodzajów i pomieszczeń. */
  tiles: string[];
}

export const EMPTY_LAYOUT: DashboardLayout = { sections: [], hidden: [], groups: [], tiles: [] };

/** Sekcje Pulpitu w domyślnej kolejności. */
export const DASHBOARD_SECTIONS = ['calendar', 'search', 'scenes', 'presence', 'weather', 'heating', 'house', 'devices', 'wifi'] as const;
export type DashboardSectionId = (typeof DASHBOARD_SECTIONS)[number];

const MAX_ITEMS = 2000;
const MAX_LENGTH = 200;

const ids = (v: unknown): string[] =>
  Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= MAX_LENGTH))].slice(0, MAX_ITEMS) : [];

export function normalizeLayout(v: unknown): DashboardLayout {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  return { sections: ids(o['sections']), hidden: ids(o['hidden']), groups: ids(o['groups']), tiles: ids(o['tiles']) };
}
