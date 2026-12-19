/** Uzbrojenie domu: armed + od kiedy i kto (panel, głos, automatyzacja). */
export interface ArmState {
  armed: boolean;
  since: string | null;
  by: string | null;
}
