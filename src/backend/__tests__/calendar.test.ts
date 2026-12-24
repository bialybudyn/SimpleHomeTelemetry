import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBackend, type Backend } from '../context';

const SECRET_URL = 'https://calendar.google.com/calendar/ical/abc123SEKRET/private-xyz/basic.ics';
const UID = 1;

describe('Kalendarz domowy — per konto, konfiguracja i sekrety', () => {
  let b: Backend;

  beforeEach(() => {
    b = createBackend(':memory:');
  });
  afterEach(() => {
    b?.stop();
    b?.db.close();
  });

  it('zapisuje źródło konta i nadaje mu id oraz kolor', () => {
    const cfg = b.calendar.setConfig(UID, {
      enabled: false, // bez pobierania sieciowego w teście
      reminderLeadMin: 20,
      horizonDays: 30,
      sources: [{ id: '', name: 'Dom', url: SECRET_URL, color: '', enabled: true }],
    });
    expect(cfg.sources).toHaveLength(1);
    expect(cfg.sources[0].name).toBe('Dom');
    expect(cfg.sources[0].id).toBeTruthy();
    expect(cfg.sources[0].color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(cfg.reminderLeadMin).toBe(20);
  });

  it('NIGDY nie zwraca sekretnego adresu iCal w API', () => {
    b.calendar.setConfig(UID, { enabled: false, sources: [{ id: '', name: 'Dom', url: SECRET_URL, color: '#38bdf8', enabled: true }] });
    const cfg = b.calendar.config(UID);
    expect(cfg.sources[0].url).toBe('');
    expect(JSON.stringify(cfg)).not.toContain('SEKRET');
    expect(JSON.stringify(b.calendar.snapshot(UID))).not.toContain('SEKRET');
  });

  it('puste url przy istniejącym id zachowuje zapisany adres (źródło nie znika)', () => {
    const first = b.calendar.setConfig(UID, { enabled: false, sources: [{ id: '', name: 'Dom', url: SECRET_URL, color: '#38bdf8', enabled: true }] });
    const id = first.sources[0].id;
    const second = b.calendar.setConfig(UID, { enabled: false, sources: [{ id, name: 'Dom (zmiana nazwy)', url: '', color: '#38bdf8', enabled: true }] });
    expect(second.sources).toHaveLength(1);
    expect(second.sources[0].id).toBe(id);
    expect(second.sources[0].name).toBe('Dom (zmiana nazwy)');
  });

  it('odrzuca źródło bez poprawnego linku http(s)', () => {
    const cfg = b.calendar.setConfig(UID, { enabled: false, sources: [{ id: '', name: 'Złe', url: 'ftp://nope', color: '#38bdf8', enabled: true }] });
    expect(cfg.sources).toHaveLength(0);
  });

  it('konta są rozdzielone: konto 2 nie widzi kalendarza konta 1', () => {
    b.calendar.setConfig(1, { enabled: false, sources: [{ id: '', name: 'Kalendarz Taty', url: SECRET_URL, color: '#38bdf8', enabled: true }] });
    expect(b.calendar.config(1).sources).toHaveLength(1);
    expect(b.calendar.config(2).sources).toHaveLength(0);
    expect(b.calendar.snapshot(2).sources).toHaveLength(0);
    expect(b.calendar.snapshot(2).events).toEqual([]);
  });

  it('migawka wyłączonego konta = pusta', () => {
    const snap = b.calendar.snapshot(UID);
    expect(snap.enabled).toBe(false);
    expect(snap.events).toEqual([]);
  });
});
