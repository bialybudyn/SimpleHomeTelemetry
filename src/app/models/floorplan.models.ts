/**
 * Plan domu: wielokąty pomieszczeń oraz elementy (okna, wyjścia, schody) rysowane w Ustawieniach →
 * Pomieszczenia i pokazywane na Pulpicie zamiast grafu urządzeń. Współrzędne są znormalizowane (0..1),
 * więc skalują się do dowolnego rozmiaru i do przybliżenia (zoom).
 */
export interface FloorPlanPoint {
  x: number; // 0..1 (lewo→prawo)
  y: number; // 0..1 (góra→dół)
}

/** Jedno pomieszczenie na planie: do którego piętra i pomieszczenia należy oraz jego kształt. */
export interface FloorPlanRoom {
  /** Nazwa piętra (z listy pięter w Pomieszczeniach). */
  floor: string;
  /** Nazwa pomieszczenia (z listy pomieszczeń). */
  room: string;
  /** Wierzchołki wielokąta (min. 3). */
  points: FloorPlanPoint[];
  /** Identyfikatory kamer przypisanych do pomieszczenia (dodatkowo do przypisania w ustawieniach kamery). */
  cameras?: string[];
  /** Identyfikatory skonfigurowanych pieców (regulatorów ogrzewania) przypisanych do pomieszczenia. */
  heaters?: string[];
  /** Pozycja etykiety (nazwy) pomieszczenia; brak = środek wielokąta. */
  label?: FloorPlanPoint;
  /** Pozycje ikon kamer na planie (id kamery → punkt); brak = automatycznie przy środku. */
  camPos?: Record<string, FloorPlanPoint>;
}

/** Rodzaj elementu architektonicznego na planie. */
export type FloorPlanFeatureType = 'window' | 'door' | 'stairs';

export const FEATURE_TYPES: FloorPlanFeatureType[] = ['window', 'door', 'stairs'];

/** Okno / wyjście / schody: element stawiany w punkcie, z opcjonalnym obrotem (stopnie). */
export interface FloorPlanFeature {
  floor: string;
  type: FloorPlanFeatureType;
  x: number; // 0..1 środek
  y: number; // 0..1 środek
  /** Obrót w stopniach (0 = poziomo). */
  rot?: number;
}

export interface FloorPlan {
  rooms: FloorPlanRoom[];
  features?: FloorPlanFeature[];
}

export const MAX_PLAN_ROOMS = 200;
export const MAX_PLAN_POINTS = 60;
export const MIN_PLAN_POINTS = 3;
export const MAX_PLAN_FEATURES = 400;
