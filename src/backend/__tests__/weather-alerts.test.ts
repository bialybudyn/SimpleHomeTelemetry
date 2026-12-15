import { afterEach, describe, expect, it } from 'vitest';
import { Db } from '../db';
import { WeatherAlerts, alertSentence, alertsSummary, powiatAt, powiatList, powiatName } from '../weather/alerts';
import { parseImgwWarning, type ImgwWarning } from '../imgw';
import { createBackend, type Backend } from '../context';

const warn = (id: string, event: string, level: number, teryt: string[]): ImgwWarning =>
  parseImgwWarning(
    { id, nazwa_zdarzenia: event, stopien: String(level), prawdopodobienstwo: '80', obowiazuje_od: '2026-12-15 15:00:00', obowiazuje_do: '2099-12-15 22:00:00', tresc: 'Prognozowane są burze.', teryt },
    'meteo',
  );

describe('Ostrzeżenia IMGW dla powiatu domu', () => {
  let db: Db;
  afterEach(() => db?.close());

  it('powiat z położenia: miasto na prawach powiatu wygrywa z otaczającym powiatem', () => {
    expect(powiatList()).toHaveLength(380);
    expect(powiatAt(52.2297, 21.0122)).toBe('1465'); // Warszawa
    expect(powiatAt(51.4027, 21.1471)).toBe('1463'); // Radom
    expect(powiatAt(51.583, 21.548)).toBe('1407'); // Kozienice
    expect(powiatAt(52.081, 21.024)).toBe('1418'); // Piaseczno
    expect(powiatAt(52.52, 13.405)).toBeNull(); // Berlin
    expect(powiatName('1407')).toBe('powiat kozienicki (mazowieckie)');
  });

  it('nowe ostrzeżenie zgłasza raz; wybór powiatu nie zgłasza starych; próg stopnia', async () => {
    db = new Db(':memory:');
    let list = [warn('a', 'Opady marznące', 1, ['1407', '1418'])];
    const alerts = new WeatherAlerts(db, async () => ({ meteo: list }));
    const got: string[] = [];
    alerts.onAlert((a) => got.push(`${a.event}/${a.level}`));
    await alerts.setSettings({ teryt: '1407', minLevel: 2 });
    expect(alerts.active().map((a) => a.event)).toEqual(['Opady marznące']);
    expect(got).toEqual([]);
    list = [...list, warn('b', 'Burze z gradem', 2, ['1407']), warn('c', 'Upał', 3, ['1465']), warn('d', 'Silny wiatr', 1, ['1407'])];
    await alerts.check();
    await alerts.check();
    expect(got).toEqual(['Burze z gradem/2']); // raz; „Silny wiatr” poniżej progu, „Upał” w innym powiecie
    expect(alerts.active().map((a) => a.event)).toEqual(['Burze z gradem', 'Opady marznące', 'Silny wiatr']);
    await expect(alerts.setSettings({ teryt: '9999' })).rejects.toThrow('Nieznany powiat');
    const s = alertSentence(alerts.active()[0], new Date(2099, 11, 15, 10));
    expect(s).toBe('Ostrzeżenie IMGW 2 stopnia: Burze z gradem. Od 15.12 o 15:00 do dziś o 22:00. Prognozowane są burze.');
    expect(alertsSummary([])).toContain('Brak ostrzeżeń');
  });
});

describe('Automatyzacje: wyzwalacz „ostrzeżenie IMGW” i wstawki w treści', () => {
  let b: Backend;
  afterEach(() => {
    b?.stop();
    b?.db.close();
  });

  it('uruchamia regułę od stopnia i dla zjawiska, podstawia {zjawisko}, {stopien} i {ostrzezenie}', async () => {
    b = createBackend(':memory:', { fetchOutdoor: async () => null });
    b.rules.create({
      id: 'r1', name: 'Burza', enabled: true,
      trigger: { kind: 'weather_warning', minLevel: 2, match: 'burz' },
      conditions: { logic: 'AND', items: [] },
      actions: [{ kind: 'notification', level: 'warning', subject: 'Uwaga: {zjawisko} ({stopien}°)', message: '{ostrzezenie}' }],
    });
    const a = { id: 'x', event: 'Burze z gradem', level: 2, probability: 80, from: '2026-12-15 15:00:00', to: '2026-12-15 22:00:00', published: null, text: '', comment: '', office: '' };
    b.rules.onWeatherAlert({ ...a, level: 1 }, 'za niskie');
    b.rules.onWeatherAlert({ ...a, event: 'Upał' }, 'inne zjawisko');
    b.rules.onWeatherAlert(a, 'Ostrzeżenie IMGW 2 stopnia: Burze z gradem.');
    await new Promise((r) => setTimeout(r, 20));
    const n = b.notifier.list().filter((x) => x.type === 'automation');
    expect(n.map((x) => x.message)).toEqual(['Ostrzeżenie IMGW 2 stopnia: Burze z gradem.']);
    expect(b.rules.get('r1')?.lastResult).toContain('powiadomienie "Uwaga: Burze z gradem (2°)"');
    expect(b.rules.expand('{ostrzezenia} {nieznane}')).toBe('Brak ostrzeżeń meteorologicznych IMGW dla twojego powiatu. {nieznane}');
  });
});
