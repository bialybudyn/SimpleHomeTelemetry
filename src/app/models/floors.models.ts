/** Piętro domu: nazwa i pomieszczenia (kolejność pięter = kolejność na Pulpicie). */
export interface Floor {
  name: string;
  rooms: string[];
}

export const MAX_FLOORS = 10;
export const MAX_FLOOR_LEN = 30;
