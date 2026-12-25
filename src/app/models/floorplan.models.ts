/**
 * Plan domu: wielokąty pomieszczeń rysowane w Ustawieniach → Pomieszczenia i pokazywane na Pulpicie
 * zamiast grafu urządzeń. Współrzędne są znormalizowane (0..1), więc skalują się do dowolnego rozmiaru.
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
  /** Identyfikatory kamer przypisanych do pomieszczenia (kamery nie mają pola „pomieszczenie”). */
  cameras?: string[];
}

export interface FloorPlan {
  rooms: FloorPlanRoom[];
}

export const MAX_PLAN_ROOMS = 200;
export const MAX_PLAN_POINTS = 60;
export const MIN_PLAN_POINTS = 3;
