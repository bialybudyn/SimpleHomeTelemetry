import { describe, expect, it } from 'vitest';
import { parseGfsCsv } from '../weather/grid';

describe('siatka GFS (ERDDAP)', () => {
  it('przelicza jednostki, przesuwa długość na −180…180 i układa wiersze od południa', () => {
    const g = { nx: 2, ny: 2, lonMin: -2, latMin: 0, lonStep: 2, latStep: 2 };
    const csv = [
      'time,latitude,longitude,tmp2m,ugrd10m,vgrd10m,prmslmsl',
      'UTC,degrees_north,degrees_east,K,m s-1,m s-1,Pa',
      '2026-12-16T00:00:00Z,2.0,0.0,283.15,0,-5,101325',
      '2026-12-16T00:00:00Z,2.0,358.0,273.15,5,0,100000',
      '2026-12-16T00:00:00Z,0.0,0.0,293.15,0,0,102000',
      '2026-12-16T00:00:00Z,0.0,358.0,NaN,0,0,101000',
    ].join('\n');
    const r = parseGfsCsv(csv, g, '2026-12-16T00:00:00Z');
    // indeks = wiersz (od południa) * nx + kolumna (od −2°)
    expect(r.temp).toEqual([null, 20, 0, 10]);
    expect(r.pressure).toEqual([1010, 1020, 1000, 1013.3]);
    const wind = r.wind as { data: number[] }[];
    // leaflet-velocity: wiersze od północy; punkt (2°N, 0°) wieje na południe (v = −5)
    expect(wind[0].data[1]).toBeCloseTo(0);
    expect(wind[1].data[1]).toBeCloseTo(-5);
    // punkt (2°N, −2°) wieje na wschód (u = 5)
    expect(wind[0].data[0]).toBeCloseTo(5);
  });

  it('odrzuca niepełną siatkę', () => {
    const csv = 'a\nb\n2026,0,0,280,0,0,100000\n';
    expect(() => parseGfsCsv(csv, { nx: 2, ny: 2, lonMin: -2, latMin: 0, lonStep: 2, latStep: 2 })).toThrow(/niepełna/);
  });
});
