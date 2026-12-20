import { describe, expect, it } from 'vitest';
import { TelegramBot } from '../telegram-bot';
import type { NotificationConfig } from '../notifications';

const cfg = { telegram_enabled: true, telegram_token: '111:ABC', telegram_chat_id: '42' } as NotificationConfig;

function setup(snapFail = false) {
  const calls: { method: string; body: unknown }[] = [];
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    const method = String(url).split('/').pop()!;
    calls.push({ method, body: init?.body instanceof FormData ? Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : 'FILE'])) : JSON.parse(String(init?.body ?? '{}')) });
    return new Response('{"ok":true,"result":true}', { status: 200 });
  }) as typeof fetch;
  const bot = new TelegramBot({
    config: () => cfg,
    cameras: () => [{ id: 'a', name: 'Taras' }, { id: 'b', name: 'PTZ Schody' }],
    snapshot: async (id) => (snapFail && id === 'b' ? { error: 'brak obrazu' } : Buffer.from([0xff, 0xd8, 0xff])),
    fetch: fakeFetch,
    now: () => new Date('2026-12-20T18:30:00Z'),
  });
  return { bot, calls };
}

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
    expect(calls.filter((c) => c.method === 'sendPhoto')).toHaveLength(1);
    expect((calls.find((c) => c.method === 'sendPhoto')!.body as Record<string, string>)['caption']).toBe('PTZ Schody · 19:30');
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
    expect((calls.find((c) => c.method === 'sendPhoto')!.body as Record<string, string>)['caption']).toBe('Ktoś przy bramie\nTaras · 19:30');
    expect(String((calls.find((c) => c.method === 'sendMessage')!.body as { text: string }).text)).toContain('PTZ Schody: brak obrazu');
  });
});
