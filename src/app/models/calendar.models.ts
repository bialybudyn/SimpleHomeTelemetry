/** Kalendarz domowy — typy współdzielone backend/front. Google podłączany przez subskrypcję iCal (read-only). */

export interface CalendarSource {
  id: string;
  name: string;
  /** Sekretny adres iCal (zawiera prywatny token) — maskowany w odpowiedziach API. */
  url: string;
  /** Kolor kropki w widgecie (hex). */
  color: string;
  enabled: boolean;
}

export interface CalendarConfig {
  enabled: boolean;
  sources: CalendarSource[];
  /** Ile minut przed wydarzeniem wysłać przypomnienie (0 = bez przypomnień). */
  reminderLeadMin: number;
  /** Ile dni do przodu parsować/pokazywać. */
  horizonDays: number;
}

export const DEFAULT_CALENDAR_CONFIG: CalendarConfig = {
  enabled: false,
  sources: [],
  reminderLeadMin: 30,
  horizonDays: 45,
};

export interface CalendarEvent {
  /** Stabilny id wystąpienia (uid + początek) — do dedup i kluczy przypomnień. */
  id: string;
  sourceId: string;
  sourceName: string;
  color: string;
  title: string;
  /** ISO 8601. */
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
}

export interface CalendarSourceStatus {
  id: string;
  name: string;
  color: string;
  enabled: boolean;
  ok: boolean;
  lastSync: string | null;
  error: string | null;
  eventCount: number;
}

export interface CalendarSnapshot {
  enabled: boolean;
  /** Najbliższe wydarzenia (posortowane rosnąco). */
  events: CalendarEvent[];
  sources: CalendarSourceStatus[];
}
