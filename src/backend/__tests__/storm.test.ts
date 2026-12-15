import { afterEach, describe, expect, it } from 'vitest';
import { deflateSync } from 'node:zlib';
import { Db } from '../db';
import { LightningSource, LIGHTNING_ZOOM, blobs, distanceKm, type Strike } from '../weather/lightning';
import { StormWatch, STORM_RESET_MS, powiatCenter } from '../weather/storm';

/** Najprostszy koder PNG RGBA (do udawanych kafelków). */
function png(w: number, h: number, dots: { x: number; y: number }[]): Buffer {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (const d of dots) for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
    const x = d.x + dx, y = d.y + dy;
    if (x < 0 || y < 0 || x >= w || y >= h) continue;
    raw.set([255, 255, 0, 255], y * (w * 4 + 1) + 1 + x * 4);
  }
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = table[(c ^ x) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const t = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(t));
    return Buffer.concat([len, t, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const HOME = { lat: 51.4, lon: 21.15 };

describe('Wyładowania PERUN z kafelków IMGW', () => {
  it('znaczniki → punkty na mapie i odległość od domu', async () => {
    const empty = png(256, 256, []);
    // Kafelek z domem (z=8): znacznik dokładnie w miejscu domu i drugi ~40 px dalej na wschód
    const n = 2 ** LIGHTNING_ZOOM;
    const fx = ((HOME.lon + 180) / 360) * n;
    const r = (HOME.lat * Math.PI) / 180;
    const fy = ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n;
    const tx = Math.floor(fx), ty = Math.floor(fy);
    const px = Math.floor((fx - tx) * 256), py = Math.floor((fy - ty) * 256);
    const urls: string[] = [];
    const src = new LightningSource(async (url) => {
      urls.push(url);
      if (url.includes(`/${LIGHTNING_ZOOM}/${ty}/${tx}.png`)) return png(256, 256, [{ x: px, y: py }, { x: Math.min(250, px + 40), y: py }]);
      return empty;
    }, () => Date.parse('2026-07-15T15:07:00Z'));
    expect(blobs(png(20, 20, [{ x: 5, y: 5 }, { x: 14, y: 14 }]).subarray(0, 0), 0, 0)).toEqual([]);
    const res = await src.near(HOME, 30, 5);
    expect(res.stamp).toBe('20260715T150500');
    expect(res.strikes.length).toBe(2);
    expect(res.strikes[0].km).toBeLessThan(0.6);
    expect(res.strikes[1].km).toBeGreaterThan(10);
    expect(res.strikes[1].km).toBeLessThan(25);
    expect(urls[0]).toContain('lightnings-5-minute-base-20260715T150500Z/5/10/17.png');
  });

  it('środek powiatu i odległości', () => {
    const c = powiatCenter('1463')!; // Radom
    expect(distanceKm(c, { lat: 51.4027, lon: 21.1471 })).toBeLessThan(5);
  });
});

describe('Alarm burzowy: raz na burzę', () => {
  let db: Db;
  afterEach(() => db?.close());

  it('pierwsze wyładowanie w promieniu → jeden alarm; kolejne nic; po godzinie ciszy znów uzbrojony', async () => {
    db = new Db(':memory:');
    let t = Date.parse('2026-07-15T15:00:00Z');
    let strikes: Strike[] = [];
    const fake = { near: async () => ({ stamp: '20260715T150000', strikes }) } as unknown as LightningSource;
    const storm = new StormWatch(db, () => '1463', fake, () => t);
    const alarms: number[] = [];
    storm.onStorm(({ km }) => alarms.push(km));
    const at = (km: number): Strike => ({ lat: 51.4, lon: 21.2, time: '2026-07-15T15:00:00Z', km });

    await storm.check(); // wyłączony — nic
    storm.setSettings({ enabled: true, radiusKm: 15 });
    expect(() => storm.setSettings({ radiusKm: 7 })).toThrow('Promień');
    expect(storm.home()?.source).toBe('powiat');

    strikes = [at(40)]; // daleko: tylko widać
    await storm.check();
    expect(alarms).toEqual([]);
    expect(storm.status().nearest?.km).toBe(40);

    strikes = [at(12), at(30)];
    t += 300_000;
    await storm.check();
    strikes = [at(3)];
    for (let i = 0; i < 5; i++) {
      t += 300_000;
      await storm.check();
    }
    expect(alarms).toEqual([12]); // tylko raz, mimo bliższych wyładowań
    expect(storm.status().alarmedAt).toBeTruthy();

    strikes = [at(25)]; // poza promieniem, ale za krótko
    t += 30 * 60_000;
    await storm.check();
    expect(storm.status().alarmedAt).toBeTruthy();
    t += STORM_RESET_MS;
    await storm.check();
    expect(storm.status().alarmedAt).toBeNull();
    strikes = [at(8)];
    t += 300_000;
    await storm.check();
    expect(alarms).toEqual([12, 8]);

    storm.setHome(51.41, 21.16);
    expect(storm.home()).toEqual({ lat: 51.41, lon: 21.16, source: 'home' });
    expect(() => storm.setHome(52.52, 13.4)).toThrow('poza Polską');
  });
});
