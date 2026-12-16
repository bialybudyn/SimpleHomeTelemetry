import { describe, expect, it } from 'vitest';
import { aggregateSeries, assessTargets, targetSegments, TARGET_OFF } from '../heating/logic';
import { newHeatingController } from '../../app/models/heating.models';

const H = 3600_000;
const M = 60_000;
const base = new Date(2026, 11, 16, 0, 0).getTime();

describe('piec: historia temperatury zadanej i ocena dogrzania', () => {
  it('odcinki z zapisu, przerwa przy wyłączeniu, wcześniejszy czas z harmonogramu', () => {
    const c = { ...newHeatingController(), mode: 'auto' as const };
    const from = base; // 00:00
    const to = base + 12 * H;
    const rec = [
      { ts: base + 6 * H, value: 21 },
      { ts: base + 8 * H, value: 21 }, // powtórka co 15 min — bez nowego odcinka
      { ts: base + 9 * H, value: TARGET_OFF },
      { ts: base + 10 * H, value: 19 },
    ];
    const seg = targetSegments(rec, c, from, to);
    // 00:00–05:30 noc 17, 05:30–06:00 komfort 21 (oba z harmonogramu w środę)
    expect(seg.filter((s) => s.estimated).map((s) => s.target)).toEqual([17, 21]);
    expect(seg.filter((s) => s.estimated).map((s) => (s.from - base) / M)).toEqual([0, 330]); // 05:30 dokładnie
    const real = seg.filter((s) => !s.estimated);
    // 21 z harmonogramu (05:30) i z zapisu (06:00) to jeden odcinek do 09:00
    expect(seg[1]).toMatchObject({ target: 21, to: base + 9 * H });
    expect(real.map((s) => [s.target, (s.from - base) / H, (s.to - base) / H])).toEqual([
      [null, 9, 10],
      [19, 10, 12],
    ]);
    // Z wartością sprzed okna — bez odtwarzania z harmonogramu
    const seg2 = targetSegments(rec, c, from, to, { ts: base - H, value: 18 });
    expect(seg2[0]).toMatchObject({ target: 18, estimated: false, from });
  });

  it('temperatura sterująca: średnia świeżych odczytów co 5 min', () => {
    const a = [{ ts: base, value: 20 }, { ts: base + 10 * M, value: 21 }];
    const b = [{ ts: base, value: 18 }];
    const s = aggregateSeries([a, b], 'avg', base, base + 60 * M, 30 * M);
    expect(s[0]).toEqual({ ts: base, value: 19 });
    expect(s.find((p) => p.ts === base + 10 * M)?.value).toBe(19.5);
    expect(s.find((p) => p.ts === base + 40 * M)?.value).toBe(21); // czujnik b przeterminowany
    expect(aggregateSeries([a, b], 'min', base, base, 30 * M)[0].value).toBe(18);
  });

  it('ocena: dogrzane o której, nie doszło, już ciepło, trwa', () => {
    const segs = [
      { from: base, to: base + 2 * H, target: 21, estimated: false },
      { from: base + 2 * H, to: base + 4 * H, target: 22, estimated: false },
      { from: base + 4 * H, to: base + 6 * H, target: 17, estimated: false },
      { from: base + 6 * H, to: base + 7 * H, target: 21, estimated: false },
    ];
    const temps: { ts: number; value: number }[] = [];
    for (let t = base; t <= base + 7 * H; t += 5 * M) {
      const h = (t - base) / H;
      const v = h < 1 ? 19 + 2 * h : h < 4 ? 21.2 : h < 6 ? 20 : 18 + (h - 6);
      temps.push({ ts: t, value: Math.round(v * 10) / 10 });
    }
    const r = assessTargets(segs, temps, base + 7 * H);
    expect(r.map((a) => a.target)).toEqual([21, 17, 22, 21]); // najnowszy pierwszy
    const [now, warm, missed, reached] = r;
    expect(reached.reachedAt).not.toBeNull();
    expect((reached.reachedAt! - base) / M).toBeGreaterThanOrEqual(55);
    expect(missed).toMatchObject({ reachedAt: null, maxTemp: 21.2, alreadyWarm: false });
    expect(warm).toMatchObject({ alreadyWarm: true });
    expect(now.ongoing).toBe(true);
  });
});
