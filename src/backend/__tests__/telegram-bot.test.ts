import { describe, expect, it } from 'vitest';
import { TelegramBot } from '../telegram-bot';
import type { NotificationConfig } from '../notifications';

const cfg = { telegram_enabled: true, telegram_token: '111:ABC', telegram_chat_id: '42' } as NotificationConfig;

function setup(snapFail = false) {
  const calls: { method: string; body: unknown }[] = [];
  const power: { id: string; on: boolean }[] = [];
  const sirens: { id: string; on: boolean }[] = [];
  const announced: string[] = [];
  const scheduled: { at: number; label: string; action: unknown; repeat?: 'daily' }[] = [];
  let armed = false;
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    const method = String(url).split('/').pop()!;
    calls.push({ method, body: init?.body instanceof FormData ? Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : 'FILE'])) : JSON.parse(String(init?.body ?? '{}')) });
    return new Response('{"ok":true,"result":true}', { status: 200 });
  }) as typeof fetch;
  const bot = new TelegramBot({
    config: () => cfg,
    cameras: () => [{ id: 'a', name: 'Taras' }, { id: 'b', name: 'PTZ Schody' }],
    snapshot: async (id) => (snapFail && id === 'b' ? { error: 'brak obrazu' } : Buffer.from([0xff, 0xd8, 0xff])),
    devices: () => [{ id: 'g', name: 'Oświetlenie Ganek', on: false }, { id: 's', name: 'Gniazdo Salon', on: true }],
    setPower: async (id, on) => (power.push({ id, on }), on ? 'włączone' : 'wyłączone'),
    cameraAlarm: async (id, on) => (sirens.push({ id, on }), on ? 'syrena włączona' : 'syrena wyłączona'),
    listen: async (id) => (id === 'b' ? { error: 'brak mikrofonu' } : Buffer.from([0x4f, 0x67, 0x67, 0x53])),
    scheduleOnce: (at, label, action, repeat) => (scheduled.push({ at, label, action, repeat }), { id: 'os_1', at, label, action, ...(repeat ? { repeat } : {}) }),
    pendingJobs: () => scheduled.map((s, i) => ({ id: `os_${i}`, at: s.at, label: s.label, action: s.action as never, ...(s.repeat ? { repeat: s.repeat } : {}) })),
    cancelJobs: () => scheduled.splice(0).length,
    armed: () => armed,
    setArmed: (on) => ((armed = on), on ? 'dom uzbrojony' : 'dom rozbrojony'),
    announce: async (text) => (announced.push(text), 'wysłane na telewizor (1)'),
    homeStatus: () => '🏠 Dom — 🔓 rozbrojony\nUrządzenia: 5/6 online\n🌡️ 21.3°C · piec grzeje 🔥',
    inverterText: () => '☀️ Falownik\nProdukcja PV: 1500 W',
    heatingText: () => '🌡️ Ogrzewanie:\nPiec: 21.3°C 🔥 grzeje',
    fetch: fakeFetch,
    now: () => new Date('2026-12-20T18:30:00Z'),
  });
  return { bot, calls, power, sirens, scheduled, announced, isArmed: () => armed };
}

const owner = { chat: { id: 42, type: 'private', first_name: 'Bartek' } } as const;
const lastText = (calls: { method: string; body: unknown }[]) => String((calls.filter((c) => c.method === 'sendMessage').at(-1)!.body as { text: string }).text);

describe('bot Telegram', () => {
  it('/foto od właściciela: album ze wszystkich kamer', async () => {
    const { bot, calls } = setup();
    await bot.handle({ chat: { id: 42, type: 'private', first_name: 'Bartek' }, text: '/foto' });
    const album = calls.find((c) => c.method === 'sendMediaGroup');
    expect(album).toBeTruthy();
    const media = JSON.parse((album!.body as Record<string, string>)['media']) as { caption: string }[];
    expect(media.map((m) => m.caption)).toEqual(['Taras · 19:30', 'PTZ Schody · 19:30']);
  });

  it('/foto z nazwą (bez polskich znaków i wielkości liter) wysyła jedno zdjęcie', async () => {
    const { bot, calls } = setup();
    await bot.handle({ chat: { id: 42, type: 'private' }, text: '/foto@sht_bot schody' });
    expect(calls.filter((c) => c.method === 'sendDocument')).toHaveLength(1);
    expect((calls.find((c) => c.method === 'sendDocument')!.body as Record<string, string>)['caption']).toBe('PTZ Schody · 19:30');
  });

  it('obcy czat jest ignorowany, ale zapamiętany do wyboru Chat ID', async () => {
    const { bot, calls } = setup();
    await bot.handle({ chat: { id: 7, type: 'private', first_name: 'Obcy' }, text: '/foto' });
    expect(calls).toHaveLength(0);
    expect(bot.chats()).toEqual([{ id: '7', type: 'private', name: 'Obcy' }]);
  });

  it('akcja automatyzacji: podpis i informacja o nieudanym zdjęciu', async () => {
    const { bot, calls } = setup(true);
    const r = await bot.sendCameras(['a', 'b'], 'Ktoś przy bramie');
    expect(r).toBe('zdjęcia na Telegram: 1, nieudane: 1');
    expect((calls.find((c) => c.method === 'sendDocument')!.body as Record<string, string>)['caption']).toBe('Ktoś przy bramie\nTaras · 19:30');
    expect(String((calls.find((c) => c.method === 'sendMessage')!.body as { text: string }).text)).toContain('PTZ Schody: brak obrazu');
  });

  it('/wlacz po nazwie włącza urządzenie od razu', async () => {
    const { bot, power, calls } = setup();
    await bot.handle({ ...owner, text: '/wlacz Ganek' });
    expect(power).toEqual([{ id: 'g', on: true }]);
    expect(lastText(calls)).toContain('Oświetlenie Ganek: włącz');
  });

  it('/wylacz działa bez polskich znaków', async () => {
    const { bot, power } = setup();
    await bot.handle({ ...owner, text: '/wylacz oswietlenie ganek' });
    expect(power).toEqual([{ id: 'g', on: false }]);
  });

  it('„o 18:00” w przyszłości planuje zlecenie, nie włącza od razu', async () => {
    const { bot, power, scheduled, calls } = setup();
    // teraz 19:30 czasu warszawskiego → 20:00 jest w przyszłości
    await bot.handle({ ...owner, text: '/wlacz Ganek o 20:00' });
    expect(power).toHaveLength(0);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].label).toBe('Oświetlenie Ganek: włącz');
    expect(scheduled[0].action).toEqual({ kind: 'power', deviceId: 'g', on: true });
    expect(lastText(calls)).toContain('dziś o 20:00');
  });

  it('godzina, która już minęła, nie planuje i ostrzega', async () => {
    const { bot, power, scheduled, calls } = setup();
    await bot.handle({ ...owner, text: '/wlacz Ganek o 19:00' });
    expect(power).toHaveLength(0);
    expect(scheduled).toHaveLength(0);
    expect(lastText(calls)).toContain('już dziś minęła');
  });

  it('nieznane urządzenie podpowiada listę', async () => {
    const { bot, power, calls } = setup();
    await bot.handle({ ...owner, text: '/wlacz piwnica' });
    expect(power).toHaveLength(0);
    expect(lastText(calls)).toContain('Nie znam urządzenia');
  });

  it('/urzadzenia pokazuje stan', async () => {
    const { bot, calls } = setup();
    await bot.handle({ ...owner, text: '/urzadzenia' });
    const t = lastText(calls);
    expect(t).toContain('🟢 Gniazdo Salon');
    expect(t).toContain('⚪ Oświetlenie Ganek');
  });

  it('/syrena Taras włącza, „stop” wyłącza', async () => {
    const { bot, sirens } = setup();
    await bot.handle({ ...owner, text: '/syrena Taras' });
    await bot.handle({ ...owner, text: '/syrena Taras stop' });
    expect(sirens).toEqual([{ id: 'a', on: true }, { id: 'a', on: false }]);
  });

  it('/podsluch wysyła wiadomość głosową', async () => {
    const { bot, calls } = setup();
    await bot.handle({ ...owner, text: '/podsluch Taras 6' });
    expect(calls.some((c) => c.method === 'sendVoice')).toBe(true);
  });

  it('/podsluch z kamery bez mikrofonu zwraca błąd', async () => {
    const { bot, calls } = setup();
    await bot.handle({ ...owner, text: '/podsluch Schody' });
    expect(calls.some((c) => c.method === 'sendVoice')).toBe(false);
    expect(lastText(calls)).toContain('brak mikrofonu');
  });

  it('/plan pokazuje zaplanowane i anuluje', async () => {
    const { bot, calls } = setup();
    await bot.handle({ ...owner, text: '/wlacz Ganek o 20:00' });
    await bot.handle({ ...owner, text: '/plan' });
    expect(lastText(calls)).toContain('Oświetlenie Ganek: włącz');
    await bot.handle({ ...owner, text: '/plan anuluj' });
    expect(lastText(calls)).toContain('Skasowano');
  });

  it('/status zwraca podsumowanie domu', async () => {
    const { bot, calls } = setup();
    await bot.handle({ ...owner, text: '/status' });
    expect(lastText(calls)).toContain('🏠 Dom');
  });

  it('/uzbroj i /rozbroj przestawiają alarm; powtórka mówi, że już', async () => {
    const { bot, calls, isArmed } = setup();
    await bot.handle({ ...owner, text: '/uzbroj' });
    expect(isArmed()).toBe(true);
    expect(lastText(calls)).toContain('uzbrojony');
    await bot.handle({ ...owner, text: '/uzbroj' });
    expect(lastText(calls)).toContain('już uzbrojony');
    await bot.handle({ ...owner, text: '/rozbroj' });
    expect(isArmed()).toBe(false);
  });

  it('/falownik i /temperatura zwracają odczyty', async () => {
    const { bot, calls } = setup();
    await bot.handle({ ...owner, text: '/falownik' });
    expect(lastText(calls)).toContain('Falownik');
    await bot.handle({ ...owner, text: '/temperatura' });
    expect(lastText(calls)).toContain('Ogrzewanie');
  });

  it('/powiedz od razu mówi na telewizorze', async () => {
    const { bot, announced } = setup();
    await bot.handle({ ...owner, text: '/powiedz Kolacja gotowa' });
    expect(announced).toEqual(['Kolacja gotowa']);
  });

  it('/powiedz o godzinie planuje komunikat', async () => {
    const { bot, announced, scheduled } = setup();
    await bot.handle({ ...owner, text: '/powiedz Pobudka o 20:00' });
    expect(announced).toHaveLength(0);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].action).toEqual({ kind: 'announce', text: 'Pobudka' });
  });

  it('„codziennie o 20:00” planuje powtarzalne', async () => {
    const { bot, scheduled, calls } = setup();
    await bot.handle({ ...owner, text: '/wlacz Ganek codziennie o 20:00' });
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].repeat).toBe('daily');
    expect(lastText(calls)).toContain('codziennie o 20:00');
  });

  it('„codziennie” po minionej godzinie planuje na jutro, nie zgłasza błędu', async () => {
    const { bot, scheduled, calls } = setup();
    // teraz 19:30 warszawskiego; 10:00 już minęło, ale codziennie → jutro
    await bot.handle({ ...owner, text: '/wlacz Ganek codziennie o 10:00' });
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].repeat).toBe('daily');
    expect(scheduled[0].at).toBeGreaterThan(new Date('2026-12-20T18:30:00Z').getTime());
    expect(lastText(calls)).not.toContain('minęła');
  });

  it('/foto o godzinie planuje zdjęcie', async () => {
    const { bot, scheduled } = setup();
    await bot.handle({ ...owner, text: '/foto Taras o 20:00' });
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].action).toEqual({ kind: 'photo', cameraIds: ['a'] });
  });
});
