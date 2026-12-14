import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Db } from '../db';
import { Recorder, recordArgs } from '../cctv/recorder';
import type { CameraConfig } from '../cctv/service';

const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);
const cam = (over: Partial<CameraConfig> = {}): CameraConfig => ({ id: 'cam1', name: 'Taras', url: 'rtsp://u:p@1.2.3.4/x', sub_url: 'rtsp://u:p@1.2.3.4/sub', enabled: true, record: 'continuous', ...over });

describe('CCTV: nagrywanie i rotacja', () => {
  let dir = '';
  let db: Db;
  afterEach(() => {
    db?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const setup = (cams: CameraConfig[], now = () => T0) => {
    dir = mkdtempSync(join(tmpdir(), 'rec-'));
    db = new Db(':memory:');
    const spawned: { args: string[]; proc: EventEmitter & { kill: (s?: string) => void; killed?: string } }[] = [];
    const rec = new Recorder(db, { configsWithSecrets: () => cams }, null, null, {
      dir,
      now,
      spawn: (args) => {
        const proc = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill(s?: string) { proc.killed = s; proc.emit('exit'); } }) as never as EventEmitter & { kill: (s?: string) => void; killed?: string };
        spawned.push({ args, proc });
        return proc as never;
      },
    });
    /** Plik minutowy: start (ms), koniec (mtime), rozmiar. */
    const file = (id: string, startMs: number, size = 1000, endMs = startMs + 60_000) => {
      mkdirSync(join(dir, id), { recursive: true });
      const p = join(dir, id, `${Math.floor(startMs / 1000)}.mp4`);
      writeFileSync(p, Buffer.alloc(size));
      utimesSync(p, endMs / 1000, endMs / 1000);
    };
    const names = (id: string) => readdirSync(join(dir, id)).sort();
    return { rec, spawned, file, names };
  };

  it('ffmpeg kopiuje obraz bez przekodowania i tnie na minutowe pliki', () => {
    const a = recordArgs('rtsp://x/y', '/d/%s.mp4');
    expect(a).toEqual(expect.arrayContaining(['-c:v', 'copy', '-f', 'segment', '-segment_time', '60', '-strftime', '1', '/d/%s.mp4']));
    expect(a.join(' ')).toContain('frag_keyframe');
  });

  it('uruchamia tylko kamery z włączonym nagrywaniem; strumień pomocniczy na życzenie', () => {
    const cams = [cam(), cam({ id: 'cam2', record: 'off' }), cam({ id: 'cam3', record_quality: 'sub' })];
    const { rec, spawned } = setup(cams);
    rec.sync();
    expect(spawned.map((s) => s.args[s.args.indexOf('-i') + 1])).toEqual(['rtsp://u:p@1.2.3.4/x', 'rtsp://u:p@1.2.3.4/sub']);
    cams[0].record = 'off';
    rec.sync();
    expect(spawned[0].proc.killed).toBe('SIGINT');
    expect(rec.isRecording('cam1')).toBe(false);
    rec.stop();
  });

  it('rotacja: starsze niż limit dni i ponad limit miejsca znikają, najstarsze pierwsze', () => {
    const { rec, file, names } = setup([cam({ record: 'continuous' })]);
    rec.setSettings({ maxDays: 2, maxGb: 1 });
    file('cam1', T0 - 3 * 86_400_000); // za stary
    file('cam1', T0 - 3600_000, 600 * 1024 ** 2);
    file('cam1', T0 - 1800_000, 600 * 1024 ** 2);
    rec.rotate();
    // 1,2 GB > 1 GB: najstarszy z pozostałych też idzie
    expect(names('cam1')).toEqual([`${(T0 - 1800_000) / 1000}.mp4`]);
  });

  it('tryb „tylko zdarzenia”: zostają minuty wokół wykrycia i alarmów', () => {
    const { rec, file, names } = setup([cam({ record: 'events' })]);
    rec.setSettings({ eventPadSec: 30 });
    const m = (k: number) => T0 - 60 * 60_000 + k * 60_000; // kolejne minuty godzinę temu
    for (let k = 0; k < 6; k++) file('cam1', m(k));
    rec.addEvent('cam1', 'person', 'Kamera wykryła osobę', m(2) + 10_000); // ±30 s → minuty 1 i 2
    db.sql.prepare("INSERT INTO notifications (ts, type, level, message, data) VALUES (?, 'door', 'critical', 'Otwarte drzwi', '{}')").run(m(4) + 40_000); // → minuty 4 i 5 (zapas sięga następnej)
    file('cam1', T0 - 20_000, 1000, T0); // świeży plik: decyzja jeszcze nie zapadła
    rec.rotate();
    expect(names('cam1')).toEqual([m(1), m(2), m(4), m(5), T0 - 20_000].map((t) => `${t / 1000}.mp4`));
  });

  it('oś czasu: pliki w przedziale, zdarzenia kamery i alarmy panelu; zdarzenie nie dubluje się', () => {
    const { rec, file } = setup([cam()]);
    file('cam1', T0 - 120_000);
    file('cam1', T0 - 60_000);
    rec.addEvent('cam1', 'sensor', 'Czujnik ruchu', T0 - 90_000);
    rec.addEvent('cam1', 'sensor', 'Czujnik ruchu', T0 - 85_000); // w oknie dedupe
    rec.addEvent('cam2', 'person', 'inna kamera', T0 - 90_000);
    db.sql.prepare("INSERT INTO notifications (ts, type, level, message, data) VALUES (?, 'leak', 'critical', 'Zalanie', ?)").run(T0 - 70_000, JSON.stringify({ device_name: 'Łazienka' }));
    db.sql.prepare("INSERT INTO notifications (ts, type, level, message, data) VALUES (?, 'battery', 'warning', 'Bateria', '{}')").run(T0 - 70_000);
    const t = rec.timeline('cam1', T0 - 100_000, T0);
    expect(t.segments.map((s) => s.file)).toEqual([`${(T0 - 120_000) / 1000}.mp4`, `${(T0 - 60_000) / 1000}.mp4`]);
    expect(t.events.map((e) => `${e.kind}:${e.label}`)).toEqual(['sensor:Czujnik ruchu', 'alarm:Łazienka: Zalanie']);
  });

  it('nazwa pliku do odtworzenia: tylko prawdziwe nagrania, bez wychodzenia z katalogu', () => {
    const { rec, file } = setup([cam()]);
    file('cam1', T0);
    expect(rec.filePath('cam1', `${T0 / 1000}.mp4`)).toBeTruthy();
    expect(rec.filePath('cam1', '../../etc/passwd')).toBeNull();
    expect(rec.filePath('..', `${T0 / 1000}.mp4`)).toBeNull();
  });
});
