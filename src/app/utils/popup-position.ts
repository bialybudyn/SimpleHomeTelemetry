export interface PopupPosition {
  left: number;
  width: number;
  maxHeight: number;
  /** Dokładnie jedno z pól: od góry albo od dołu okna. */
  top: number | null;
  bottom: number | null;
}

const GAP = 4;
const MARGIN = 8;
/** Poniżej tej wysokości lista jest nieczytelna — wtedy zajmuje całe widoczne miejsce (telefon z klawiaturą). */
const MIN_HEIGHT = 200;
const MAX_HEIGHT = 380;
const MIN_WIDTH = 260;

/**
 * Położenie rozwijanej listy względem przycisku: pod nim, nad nim albo przypięta do góry ekranu.
 * `visible` = widoczny fragment okna (na telefonie bez klawiatury), `page` = pełne okno.
 */
export function popupPosition(
  anchor: { left: number; top: number; bottom: number; width: number },
  visible: { top: number; height: number },
  page: { width: number; height: number },
): PopupPosition {
  const width = Math.min(Math.max(anchor.width, MIN_WIDTH), page.width - 2 * MARGIN);
  const left = Math.max(MARGIN, Math.min(anchor.left, page.width - width - MARGIN));
  const below = visible.top + visible.height - anchor.bottom - GAP - MARGIN;
  const above = anchor.top - visible.top - GAP - MARGIN;
  if (Math.max(below, above) < MIN_HEIGHT) {
    return { left, width, top: visible.top + MARGIN, bottom: null, maxHeight: Math.min(MAX_HEIGHT, visible.height - 2 * MARGIN) };
  }
  if (below >= Math.min(above, MAX_HEIGHT)) return { left, width, top: anchor.bottom + GAP, bottom: null, maxHeight: Math.min(MAX_HEIGHT, below) };
  return { left, width, top: null, bottom: page.height - anchor.top + GAP, maxHeight: Math.min(MAX_HEIGHT, above) };
}
