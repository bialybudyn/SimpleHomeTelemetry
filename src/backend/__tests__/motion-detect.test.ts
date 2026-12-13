import { describe, expect, it } from 'vitest';
import { MotionDetector } from '../cctv/motion-detect';

const W = 160;
const H = 90;
const frame = (fill = 100, rect?: { x: number; y: number; w: number; h: number; v: number }) => {
  const f = new Uint8Array(W * H).fill(fill);
  if (rect) for (let y = rect.y; y < rect.y + rect.h; y++) for (let x = rect.x; x < rect.x + rect.w; x++) f[y * W + x] = rect.v;
  return f;
};
const warm = (d: MotionDetector, f = frame()) => {
  for (let i = 0; i < 4; i++) d.feed(f);
};

describe('CCTV: wykrywanie ruchu w klatkach', () => {
  it('spokojny kadr: brak ruchu; obiekt po prawej: środek po prawej', () => {
    const d = new MotionDetector({ width: W, height: H });
    expect(d.feed(frame()).kind).toBe('warmup');
    warm(d);
    expect(d.feed(frame()).kind).toBe('none');
    const r = d.feed(frame(100, { x: 120, y: 40, w: 25, h: 40, v: 200 }));
    expect(r.kind).toBe('motion');
    if (r.kind !== 'motion') return;
    expect(r.blob.x).toBeGreaterThan(0.5);
    expect(r.blob.y).toBeLessThan(0); // dolna połowa kadru
    expect(r.blob.area).toBeGreaterThan(0);
  });

  it('obiekt w lewym górnym rogu pod zegarem → ujemne x, dodatnie y', () => {
    const d = new MotionDetector({ width: W, height: H });
    warm(d);
    const r = d.feed(frame(100, { x: 5, y: 12, w: 30, h: 25, v: 10 }));
    expect(r.kind).toBe('motion');
    if (r.kind === 'motion') {
      expect(r.blob.x).toBeLessThan(-0.5);
      expect(r.blob.y).toBeGreaterThan(0.3);
    }
  });

  it('zegar w górnym pasku i szum nie są ruchem', () => {
    const d = new MotionDetector({ width: W, height: H });
    warm(d);
    expect(d.feed(frame(100, { x: 0, y: 0, w: 60, h: 8, v: 255 })).kind).toBe('none');
    const noisy = frame();
    for (let i = 0; i < noisy.length; i += 7) noisy[i] = 112; // drobny szum matrycy
    expect(d.feed(noisy).kind).toBe('none');
  });

  it('zmiana światła w całym kadrze to nie obiekt — tło od nowa', () => {
    const d = new MotionDetector({ width: W, height: H });
    warm(d);
    expect(d.feed(frame(180)).kind).toBe('lighting');
    expect(d.feed(frame(180)).kind).toBe('warmup');
  });

  it('czułość: mały obiekt widzi tylko wysoka', () => {
    const small = frame(100, { x: 70, y: 50, w: 20, h: 20, v: 160 });
    const high = new MotionDetector({ width: W, height: H, sensitivity: 'high' });
    const low = new MotionDetector({ width: W, height: H, sensitivity: 'low' });
    warm(high);
    warm(low);
    expect(high.feed(small).kind).toBe('motion');
    expect(low.feed(small).kind).toBe('none');
  });
});
