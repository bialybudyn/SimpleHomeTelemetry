import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Db } from '../db';
import { Recorder } from '../cctv/recorder';
import { CctvService, type CameraConfig } from '../cctv/service';
import { sanitizeSchedule, scheduleActive, scheduleState } from '../cctv/schedule';
import { sunTimes } from '../rules/sun';

const WAW = { lat: 52.2297, lon: 21.0122 };
/** 18.12.2026 to piątek. */
const local = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m);

describe('CCTV: harmonogram kamery', () => {
  let dir = '';
  let db: Db | null = null;
  afterEach(() => {
    db?.close();
    db = null;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  it('brak harmonogramu i „całą dobę” = zawsze', () => {
    expect(scheduleActive(undefined, local(15, 3), WAW)).toBe(true);
    expect(scheduleState({ kind: 'always' }, local(15, 3), WAW)).toEqual({ active: true, next: null });
  });

  it('godziny przez północ i wybrane dni: noc z piątku trwa do sobotniego rana', () => {
    const s = { kind: 'hours' as const, from: '22:00', to: '06:00', days: [5] };
    expect(scheduleActive(s, local(18, 23), WAW)).toBe(true);
    expect(scheduleActive(s, local(19, 5, 59), WAW)).toBe(true);
    expect(scheduleActive(s, local(19, 6), WAW)).toBe(false);
    expect(scheduleActive(s, local(19, 23), WAW)).toBe(false);
    expect(scheduleActive(s, local(17, 23), WAW)).toBe(false);
    // Czwartek w południe: najbliższe włączenie w piątek o 22:00
    expect(scheduleState(s, local(17, 12), WAW)).toEqual({ active: false, next: local(18, 22).toISOString() });
  });

  it('od zachodu do wschodu słońca, z zapasem', () => {
    const night = { kind: 'night' as const };
    const sunset = sunTimes(local(15, 12), WAW.lat, WAW.lon).sunset!;
    const sunrise16 = sunTimes(local(16, 12), WAW.lat, WAW.lon).sunrise!;
    expect(scheduleActive(night, local(15, 12), WAW)).toBe(false);
    expect(scheduleState(night, local(15, 12), WAW)).toEqual({ active: false, next: sunset.toISOString() });
    expect(scheduleActive(night, local(15, 22), WAW)).toBe(true);
    expect(scheduleState(night, local(15, 22), WAW).next).toBe(sunrise16.toISOString());
    const before = new Date(sunset.getTime() - 20 * 60_000);
    expect(scheduleActive(night, before, WAW)).toBe(false);
    expect(scheduleActive({ kind: 'night', offset_min: 30 }, before, WAW)).toBe(true);
    expect(scheduleActive({ kind: 'day' }, local(15, 12), WAW)).toBe(true);
    expect(scheduleActive({ kind: 'day' }, local(15, 22), WAW)).toBe(false);
  });

  it('walidacja: całą dobę = brak, zła godzina i brak dni to błąd', () => {
    expect(sanitizeSchedule({ kind: 'always' })).toBeUndefined();
    expect(sanitizeSchedule(null)).toBeUndefined();
    expect(sanitizeSchedule({ kind: 'always', days: [0, 6] })).toEqual({ kind: 'always', days: [0, 6] });
    expect(sanitizeSchedule({ kind: 'hours', from: '6:00', to: '14:00', days: [0, 1, 2, 3, 4, 5, 6] })).toEqual({ kind: 'hours', from: '06:00', to: '14:00' });
    expect(sanitizeSchedule({ kind: 'night', offset_min: '30' })).toEqual({ kind: 'night', offset_min: 30 });
    expect(() => sanitizeSchedule({ kind: 'hours', from: '25:00', to: '06:00' })).toThrow(/GG:MM/);
    expect(() => sanitizeSchedule({ kind: 'day', days: [] })).toThrow(/dzień/);
    expect(() => sanitizeSchedule({ kind: 'sometimes' })).toThrow(/Nieznany/);
  });

  it('nagrywanie: poza harmonogramem ffmpeg nie startuje, w nim — tak', () => {
    dir = mkdtempSync(join(tmpdir(), 'sched-'));
    db = new Db(':memory:');
    let now = local(15, 12).getTime();
    const cams: CameraConfig[] = [
      { id: 'c1', name: 'Taras', url: 'rtsp://u:p@1.2.3.4/x', sub_url: '', enabled: true, record: 'events', record_schedule: { kind: 'hours', from: '22:00', to: '06:00' } },
    ];
    const spawned: string[][] = [];
    const rec = new Recorder(db, { configsWithSecrets: () => cams }, null, null, {
      dir,
      now: () => now,
      spawn: (args) => {
        spawned.push(args);
        return Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill() {} }) as never;
      },
    });
    rec.sync();
    expect(spawned).toHaveLength(0);
    now = local(15, 22, 30).getTime();
    rec.sync();
    expect(spawned).toHaveLength(1);
    rec.stop();
  });

  it('dawne godziny czuwania przechodzą do harmonogramu; stan harmonogramów w odpowiedzi', () => {
    db = new Db(':memory:');
    const cctv = new CctvService(db, {});
    db.setSetting('cctv_cameras', [{ id: 'c1', name: 'Taras', url: 'rtsp://u:p@1.2.3.4/x', sub_url: '', enabled: true, person_alarm: true, person_alarm_from: '22:00', person_alarm_to: '06:00' }]);
    const pub = cctv.update('c1', { record: 'events', record_schedule: { kind: 'night' } });
    expect(pub.alarm_schedule).toEqual({ kind: 'hours', from: '22:00', to: '06:00' });
    expect(pub.record_schedule).toEqual({ kind: 'night' });
    expect(pub.person_alarm_from).toBeUndefined();
    expect(pub.record_state?.active).toBeTypeOf('boolean');
    const cleared = cctv.update('c1', { alarm_schedule: null as never, record_schedule: { kind: 'always' } });
    expect(cleared.alarm_schedule).toBeUndefined();
    expect(cleared.record_schedule).toBeUndefined();
    expect(cleared.alarm_state).toEqual({ active: true, next: null });
  });
});

describe('CCTV: harmonogram działania kamery', () => {
  it('poza harmonogramem: brak podglądu i zdjęcia (z powodem), bez nagrywania; w harmonogramie normalnie', async () => {
    const db = new Db(':memory:');
    const hm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const later = new Date(Date.now() + 2 * 3600_000);
    const later2 = new Date(Date.now() + 3 * 3600_000);
    const cctv = new CctvService(db, {});
    const cam = cctv.add({ name: 'Taras', url: 'rtsp://u:p@1.2.3.4/x', record: 'continuous', active_schedule: { kind: 'hours', from: hm(later), to: hm(later2) } });
    expect(cctv.cameras()[0].active_state).toEqual({ active: false, next: expect.any(String) });
    const res = cctv.subscribe(cam.id, 'sub', () => undefined);
    expect(res).toEqual({ error: expect.stringMatching(/harmonogramem — włączy się .*o \d\d:\d\d/) });
    expect(await cctv.snapshot(cam.id)).toEqual({ error: expect.stringMatching(/harmonogramem/) });
    const spawned: string[][] = [];
    const rec = new Recorder(db, cctv, null, null, {
      dir: mkdtempSync(join(tmpdir(), 'act-')),
      spawn: (args) => (spawned.push(args), Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill() {} }) as never),
    });
    rec.sync();
    expect(spawned).toHaveLength(0);
    cctv.update(cam.id, { active_schedule: null as never });
    expect(cctv.offReason(cam.id)).toBeNull();
    rec.sync();
    expect(spawned).toHaveLength(1);
    rec.stop();
    db.close();
  });
});
