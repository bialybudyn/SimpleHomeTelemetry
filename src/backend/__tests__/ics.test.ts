import { describe, expect, it } from 'vitest';
import { parseIcs } from '../calendar/ics';

const WIN_START = new Date(Date.UTC(2026, 0, 1));
const WIN_END = new Date(Date.UTC(2027, 0, 1));

function ics(...lines: string[]): string {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//', ...lines, 'END:VCALENDAR'].join('\r\n');
}

describe('parser iCal (ics.ts)', () => {
  it('wydarzenie czasowe UTC', () => {
    const occ = parseIcs(
      ics('BEGIN:VEVENT', 'UID:a@x', 'SUMMARY:Spotkanie', 'DTSTART:20260615T120000Z', 'DTEND:20260615T130000Z', 'END:VEVENT'),
      WIN_START,
      WIN_END,
    );
    expect(occ).toHaveLength(1);
    expect(occ[0].title).toBe('Spotkanie');
    expect(occ[0].allDay).toBe(false);
    expect(occ[0].start.getTime()).toBe(Date.UTC(2026, 5, 15, 12, 0, 0));
    expect(occ[0].end.getTime()).toBe(Date.UTC(2026, 5, 15, 13, 0, 0));
  });

  it('wydarzenie całodniowe (VALUE=DATE)', () => {
    const occ = parseIcs(
      ics('BEGIN:VEVENT', 'UID:b', 'SUMMARY:Urodziny', 'DTSTART;VALUE=DATE:20260620', 'DTEND;VALUE=DATE:20260621', 'END:VEVENT'),
      WIN_START,
      WIN_END,
    );
    expect(occ).toHaveLength(1);
    expect(occ[0].allDay).toBe(true);
    expect(occ[0].start.getFullYear()).toBe(2026);
    expect(occ[0].start.getMonth()).toBe(5);
    expect(occ[0].start.getDate()).toBe(20);
  });

  it('TZID Europe/Warsaw — zima = UTC+1', () => {
    const occ = parseIcs(
      ics('BEGIN:VEVENT', 'UID:c', 'SUMMARY:Zima', 'DTSTART;TZID=Europe/Warsaw:20261224T120000', 'DTEND;TZID=Europe/Warsaw:20261224T130000', 'END:VEVENT'),
      WIN_START,
      WIN_END,
    );
    expect(occ[0].start.getTime()).toBe(Date.UTC(2026, 11, 24, 11, 0, 0));
  });

  it('TZID Europe/Warsaw — lato = UTC+2', () => {
    const occ = parseIcs(
      ics('BEGIN:VEVENT', 'UID:c2', 'SUMMARY:Lato', 'DTSTART;TZID=Europe/Warsaw:20260701T120000', 'DTEND;TZID=Europe/Warsaw:20260701T130000', 'END:VEVENT'),
      WIN_START,
      WIN_END,
    );
    expect(occ[0].start.getTime()).toBe(Date.UTC(2026, 6, 1, 10, 0, 0));
  });

  it('rozwija złożone linie (fold)', () => {
    const occ = parseIcs(
      ics('BEGIN:VEVENT', 'UID:d', 'SUMMARY:Bardzo długi tytuł który został', ' zawinięty w dwie linie', 'DTSTART:20260615T080000Z', 'END:VEVENT'),
      WIN_START,
      WIN_END,
    );
    expect(occ[0].title).toBe('Bardzo długi tytuł który zostałzawinięty w dwie linie');
  });

  it('RRULE WEEKLY BYDAY + EXDATE', () => {
    const occ = parseIcs(
      ics(
        'BEGIN:VEVENT',
        'UID:e',
        'SUMMARY:Treningi',
        'DTSTART:20260601T160000Z',
        'DTEND:20260601T170000Z',
        'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20260630T000000Z',
        'EXDATE:20260603T160000Z',
        'END:VEVENT',
      ),
      new Date(Date.UTC(2026, 5, 1)),
      new Date(Date.UTC(2026, 5, 30)),
    );
    const days = occ.map((o) => o.start.getUTCDate());
    expect(days).not.toContain(3);
    expect(occ.length).toBeGreaterThanOrEqual(7);
    expect(occ.every((o) => o.title === 'Treningi')).toBe(true);
  });

  it('RRULE DAILY COUNT=3', () => {
    const occ = parseIcs(
      ics('BEGIN:VEVENT', 'UID:f', 'SUMMARY:Leki', 'DTSTART:20260610T090000Z', 'DTEND:20260610T090500Z', 'RRULE:FREQ=DAILY;COUNT=3', 'END:VEVENT'),
      WIN_START,
      WIN_END,
    );
    expect(occ).toHaveLength(3);
    expect(occ.map((o) => o.start.getUTCDate())).toEqual([10, 11, 12]);
  });

  it('STATUS:CANCELLED pomijane', () => {
    const occ = parseIcs(
      ics('BEGIN:VEVENT', 'UID:g', 'SUMMARY:Odwołane', 'DTSTART:20260615T120000Z', 'STATUS:CANCELLED', 'END:VEVENT'),
      WIN_START,
      WIN_END,
    );
    expect(occ).toHaveLength(0);
  });

  it('poza oknem → pomijane', () => {
    const occ = parseIcs(ics('BEGIN:VEVENT', 'UID:h', 'SUMMARY:Stare', 'DTSTART:20200101T120000Z', 'END:VEVENT'), WIN_START, WIN_END);
    expect(occ).toHaveLength(0);
  });

  it('DURATION zamiast DTEND', () => {
    const occ = parseIcs(
      ics('BEGIN:VEVENT', 'UID:i', 'SUMMARY:Godzina', 'DTSTART:20260615T120000Z', 'DURATION:PT1H30M', 'END:VEVENT'),
      WIN_START,
      WIN_END,
    );
    expect(occ[0].end.getTime() - occ[0].start.getTime()).toBe(90 * 60 * 1000);
  });
});
