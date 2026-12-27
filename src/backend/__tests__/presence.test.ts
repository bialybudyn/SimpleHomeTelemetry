import { afterEach, describe, expect, it } from 'vitest';
import { createBackend, type Backend } from '../context';
import type { Automation } from '../../app/models/automation.models';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('obecność domowników (geofencing sieciowy)', () => {
  let b: Backend;
  afterEach(() => {
    b?.stop();
    b?.db.close();
  });

  async function setup() {
    b = createBackend(':memory:', { fetchOutdoor: async () => null });
    b.start();
    const dad = await b.accounts.create('tata', 'dlugie-haslo-123', 'admin');
    const mom = await b.accounts.create('mama', 'dlugie-haslo-123', 'user');
    b.presence.setConfig({ homeCidrs: ['10.0.0.0/24'], awayTimeoutMin: 0 });
    const count = (m: string) => b.notifier.list().filter((n) => n.message === m).length;
    return { dad, mom, count };
  }

  it('LAN → dom; dom jest trwały bez dowodu wyjścia; dopiero adres spoza domu → poza', async () => {
    const { dad } = await setup();
    expect(b.presence.snapshot().anyoneHome).toBe(false);

    b.presence.observe(dad.id, '10.0.0.21');
    const snap = b.presence.snapshot();
    expect(snap.anyoneHome).toBe(true);
    expect(snap.homeCount).toBe(1);
    expect(snap.people.find((p) => p.accountId === dad.id)?.home).toBe(true);
    expect(snap.configured).toBe(true);

    // loopback i adres spoza konfiguracji są ignorowane; dom trwa (brak dowodu wyjścia)
    b.presence.observe(dad.id, '127.0.0.1');
    expect(b.presence.isHome(String(dad.id))).toBe(true);

    // realny dowód spoza domu (ZeroTier/internet) → poza domem
    b.presence.observe(dad.id, '10.10.8.74');
    expect(b.presence.isHome(String(dad.id))).toBe(false);
    expect(b.presence.snapshot().anyoneHome).toBe(false);
  });

  it('bez skonfigurowanej podsieci obecność nie działa', async () => {
    b = createBackend(':memory:', { fetchOutdoor: async () => null });
    b.start();
    const x = await b.accounts.create('ktos', 'dlugie-haslo-123', 'user');
    b.presence.observe(x.id, '10.0.0.21');
    const snap = b.presence.snapshot();
    expect(snap.configured).toBe(false);
    expect(snap.anyoneHome).toBe(false);
  });

  it('wyzwalacz „ktokolwiek: przyjście/wyjście” odpala tylko przy zmianie zajętości domu', async () => {
    const { dad, mom, count } = await setup();
    const arrive: Automation = {
      id: 'arr', name: 'ktoś wrócił', enabled: true, cooldownSec: 0,
      trigger: { kind: 'presence', who: 'anyone', event: 'arrive' },
      conditions: { logic: 'AND', items: [] },
      actions: [{ kind: 'notification', level: 'info', subject: 'Dom', message: 'ktos-wrocil' }],
    };
    const leave: Automation = {
      id: 'lea', name: 'dom pusty', enabled: true, cooldownSec: 0,
      trigger: { kind: 'presence', who: 'anyone', event: 'leave' },
      conditions: { logic: 'AND', items: [] },
      actions: [{ kind: 'notification', level: 'info', subject: 'Dom', message: 'dom-pusty' }],
    };
    b.rules.create(arrive);
    b.rules.create(leave);

    b.presence.observe(dad.id, '10.0.0.21'); // 0→1: przyjście
    await wait(30);
    expect(count('ktos-wrocil')).toBe(1);

    b.presence.observe(mom.id, '10.0.0.22'); // 1→2: bez zmiany zajętości
    await wait(30);
    expect(count('ktos-wrocil')).toBe(1);

    b.presence.observe(dad.id, '10.10.8.1'); // 2→1: wciąż ktoś w domu
    await wait(30);
    expect(count('dom-pusty')).toBe(0);

    b.presence.observe(mom.id, '10.10.8.1'); // 1→0: dom opustoszał
    await wait(30);
    expect(count('dom-pusty')).toBe(1);
  });

  it('wyzwalacz dla konkretnej osoby + warunek-strażnik „obecność”', async () => {
    const { dad, mom, count } = await setup();
    const rule: Automation = {
      id: 'p1', name: 'tata wrócił, gdy mamy nie ma', enabled: true, cooldownSec: 0,
      trigger: { kind: 'presence', who: dad.id, event: 'arrive' },
      conditions: { logic: 'AND', items: [{ kind: 'presence', who: mom.id, state: 'away' }] },
      actions: [{ kind: 'notification', level: 'info', subject: 'x', message: 'tata-sam' }],
    };
    b.rules.create(rule);

    // mama w domu → warunek (mama poza domem) niespełniony → nie odpala
    b.presence.observe(mom.id, '10.0.0.30');
    await wait(30);
    b.presence.observe(dad.id, '10.0.0.21');
    await wait(30);
    expect(count('tata-sam')).toBe(0);

    // obie osoby wychodzą, potem tata wraca sam → warunek spełniony → odpala
    b.presence.observe(mom.id, '10.10.8.1');
    await wait(30);
    b.presence.observe(dad.id, '10.10.8.1');
    await wait(30);
    b.presence.observe(dad.id, '10.0.0.21');
    await wait(30);
    expect(count('tata-sam')).toBe(1);
  });

  it('GPS: wejście/wyjście z geofence oraz priorytet GPS nad siecią', async () => {
    const { dad } = await setup();
    b.presence.report(dad.id, { event: 'enter' });
    expect(b.presence.isHome(String(dad.id))).toBe(true);
    expect(b.presence.snapshot().people.find((p) => p.accountId === dad.id)?.source).toBe('gps');

    b.presence.report(dad.id, { event: 'exit' });
    expect(b.presence.isHome(String(dad.id))).toBe(false);

    // sieć mówi „dom", ale świeży GPS „poza” wygrywa
    b.presence.observe(dad.id, '10.0.0.21');
    expect(b.presence.isHome(String(dad.id))).toBe(false);
    // kolejne wejście GPS → znów dom
    b.presence.report(dad.id, { event: 'enter' });
    expect(b.presence.isHome(String(dad.id))).toBe(true);
  });

  it('Wi-Fi: zgodny BSSID/SSID → dom; inny AP → poza; Wi-Fi > sieć', async () => {
    b = createBackend(':memory:', { fetchOutdoor: async () => null });
    b.start();
    const dad = await b.accounts.create('tata', 'dlugie-haslo-123', 'admin');
    b.presence.setConfig({ homeCidrs: ['10.0.0.0/24'], homeSsids: ['DomowaSiec'], homeBssids: ['AA:BB:CC:DD:EE:FF'] });

    // samo skonfigurowanie Wi-Fi już włącza wykrywanie
    expect(b.presence.snapshot().configured).toBe(true);

    // zgodny BSSID (inna wielkość liter / myślniki) → dom, źródło wifi
    b.presence.report(dad.id, { bssid: 'aa-bb-cc-dd-ee-ff' });
    let p = () => b.presence.snapshot().people.find((x) => x.accountId === dad.id)!;
    expect(p().home).toBe(true);
    expect(p().source).toBe('wifi');

    // obcy AP → poza, mimo że sieć (LAN) mówiłaby „dom”
    b.presence.observe(dad.id, '10.0.0.21');
    b.presence.report(dad.id, { bssid: '11:22:33:44:55:66' });
    expect(p().home).toBe(false);
    expect(p().source).toBe('wifi');

    // zgodny SSID → dom
    b.presence.report(dad.id, { ssid: 'DomowaSiec' });
    expect(p().home).toBe(true);

    // brak Wi-Fi (komórka) nie jest dowodem „poza”: zostaje świeży sygnał Wi-Fi „dom”
    b.presence.report(dad.id, { wifi: false });
    expect(p().home).toBe(true);
  });

  it('GPS: pozycja względem geofence + udostępnianie na mapę', async () => {
    b = createBackend(':memory:', { fetchOutdoor: async () => null });
    b.start();
    const dad = await b.accounts.create('tata', 'dlugie-haslo-123', 'admin');
    b.presence.setConfig({ homeLat: 52.0, homeLon: 21.0, homeRadiusM: 150 });

    // bez podsieci, ale z geofence → skonfigurowane; geofence do mapy znany
    const snap0 = b.presence.snapshot();
    expect(snap0.configured).toBe(true);
    expect(snap0.home).toEqual({ lat: 52.0, lon: 21.0, radiusM: 150 });

    // pozycja w domu (ten sam punkt) → dom; udostępnianie → pozycja na mapie
    b.presence.report(dad.id, { lat: 52.0, lon: 21.0, accuracyM: 8, sharing: true });
    let p = b.presence.snapshot().people.find((x) => x.accountId === dad.id)!;
    expect(p.home).toBe(true);
    expect(p.sharing).toBe(true);
    expect(p.lat).toBe(52.0);
    expect(p.distanceM).toBe(0);

    // pozycja ~1 km na północ → poza domem
    b.presence.report(dad.id, { lat: 52.009, lon: 21.0, sharing: true });
    p = b.presence.snapshot().people.find((x) => x.accountId === dad.id)!;
    expect(p.home).toBe(false);
    expect(p.distanceM).toBeGreaterThan(700);

    // wyłączenie udostępniania → pozycja znika z mapy (ale stan dom/poza zostaje),
    // natomiast OSTATNIA znana pozycja zostaje (czerwona pinezka „ostatnio tu")
    b.presence.report(dad.id, { sharing: false });
    p = b.presence.snapshot().people.find((x) => x.accountId === dad.id)!;
    expect(p.lat).toBeNull();
    expect(p.sharing).toBe(false);
    expect(p.lastLat).toBe(52.009);
    expect(p.lastLon).toBe(21.0);
    expect(p.lastFix).not.toBeNull();
  });
});
