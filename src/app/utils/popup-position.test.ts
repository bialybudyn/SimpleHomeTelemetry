import { describe, expect, it } from 'vitest';
import { popupPosition } from './popup-position';

const page = { width: 1200, height: 800 };
const full = { top: 0, height: 800 };
const at = (top: number, left = 100, width = 200) => ({ left, top, bottom: top + 36, width });

describe('położenie listy urządzeń', () => {
  it('otwiera się pod przyciskiem, a przy dole ekranu nad nim', () => {
    expect(popupPosition(at(100), full, page)).toMatchObject({ top: 140, bottom: null, maxHeight: 380 });
    expect(popupPosition(at(700), full, page)).toMatchObject({ top: null, bottom: 104, maxHeight: 380 });
  });

  it('mieści się w szerokości ekranu', () => {
    const p = popupPosition(at(100, 300, 80), { top: 0, height: 700 }, { width: 360, height: 700 });
    expect(p.width).toBe(260);
    expect(p.left + p.width).toBeLessThanOrEqual(352);
  });

  it('przy otwartej klawiaturze zajmuje widoczną część ekranu', () => {
    const p = popupPosition(at(150), { top: 0, height: 320 }, { width: 360, height: 700 });
    expect(p).toMatchObject({ top: 8, bottom: null, maxHeight: 304 });
  });
});
